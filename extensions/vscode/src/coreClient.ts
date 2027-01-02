// VS Code 侧的 Core 客户端：spawn 子进程、管帧、双向 RPC、实现 request/editor。
//
// 这个文件是「Core 不碰 fs」这条约束的另一半——所有真实文件/终端操作都落在这里，
// 因为只有这里拿得到 IDE 的未保存 buffer、undo 栈和终端。

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import {
  FrameDecoder,
  Methods,
  safeFallbackPolicy,
  sensitivePathReason,
  summarizePolicy,
  RpcErrorCodes,
  encodeFrame,
  type DiagnosticItem,
  type DiagnosticsResult,
  type Diff,
  type EditorOp,
  type Event,
  type FsGlobResult,
  type FsListResult,
  type FsReadResult,
  type FsSearchResult,
  type FsStatResult,
  type FsWriteResult,
  type CheckpointInfo,
  type CheckpointRestoreResult,
  type InitializeParams,
  type InitializeResult,
  type InlineEditParams,
  type InlineEditResult,
  type ModelCompleteMessage,
  type ModelCompleteParams,
  type ModelCompleteResult,
  type PermissionDecision,
  type PermissionRequest,
  type ProviderConfigureResult,
  type ProviderEntry,
  type ProviderListResult,
  type SessionLoadResult,
  TerminalCancelParams,
  type TerminalResult,
  type ToolInvokeResult,
  type ToolName,
  type Mode,
  type PolicySummary,
  type NetworkConfig,
} from '@vibecoding/protocol'
import * as vscode from 'vscode'

import { CheckpointStore, type CheckpointHost } from './checkpoints.js'
import { getDiagnostics, type DiagnosticsHost, type RawDiagnostic } from './diagnostics.js'
import { globFiles, listDirectory, searchFiles, type FileOpsHost } from './fileOps.js'
import { resolveTerminalCwd, runTerminal, type TerminalHost } from './terminal.js'
import {
  loadPolicyFile,
  nativeChatAllowed as policyAllowsNativeChat,
  watchPolicyFile,
  type LoadedPolicy,
} from './policy.js'

export type Platform =
  | 'win32-x64'
  | 'darwin-arm64'
  | 'darwin-x64'
  | 'linux-x64'
  | 'linux-arm64'

/**
 * 注意：扩展以 extensionKind=["workspace"] 运行。
 * 在 Remote-SSH / Dev Container / WSL 场景下，这段代码跑在**远端**，
 * 所以 process.platform 恰好就是所需的远端平台——这正是我们要的。
 * 千万不要改用 vscode.env.remoteName 去推断「本地」平台。
 */
export function detectPlatform(): Platform {
  const arch = process.arch
  const p = process.platform
  if (p === 'darwin' && arch === 'arm64') return 'darwin-arm64'
  if (p === 'darwin') return 'darwin-x64'
  if (p === 'win32') return 'win32-x64'
  if (p === 'linux' && arch === 'arm64') return 'linux-arm64'
  return 'linux-x64'
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

export interface CoreClientOptions {
  extensionPath: string
  /**
   * 扩展的 globalStorage 目录：checkpoint 的影子 git 仓库放这里。
   * 放工作区里会污染用户仓库；放临时目录会被清掉，回滚就成了空头支票。
   */
  globalStoragePath: string
  output: vscode.OutputChannel
  onEvent: (evt: Event) => void
  onStatus: (status: 'starting' | 'ready' | 'failed' | 'stopped', detail?: string) => void
  /**
   * 握手成功后、首次使用前的准备工作（当前就是下发 provider 配置）。
   * 放在这里而不是面板里：配置是"连接的一部分"，任何入口启动 Core 都该做一次。
   */
  onReady?: () => Promise<void>
  /**
   * 面板里的审批 UI。返回 undefined 表示"面板没开/看不到"，由这里退回原生 modal。
   * 这个协议让审批逻辑仍然只在一个地方收口：壳决定怎么问，Core 只认决策。
   */
  askPermission?: (req: PermissionRequest) => Promise<PermissionDecision | undefined>
}

export class CoreClient {
  private child: ChildProcess | undefined
  private readonly decoder = new FrameDecoder()
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private initialized = false
  private disposed = false
  /** 所有入口（面板 / 原生 Chat / 只读工具）共用一次启动，避免并发启动互相踩 */
  private startPromise: Promise<InitializeResult> | undefined
  /** 每个工作区一份影子仓库（懒建：没用到 checkpoint 就一个文件都不写） */
  private readonly stores = new Map<string, CheckpointStore>()
  /** 会话存储按工作区隔离，避免不同项目的 sess_1 互相覆盖 */
  private storageScope = ''
  /** 正在执行的 terminal/run：按 Core 生成的 terminalId 关联取消信号 */
  private readonly activeTerminals = new Map<string, AbortController>()
  private readonly eventListeners = new Set<(evt: Event) => void>()
  /** 握手返回的生效策略摘要；没有策略时默认三档都可用 */
  private policySummary: PolicySummary | undefined
  /** 当前策略文件的轮询监听停止函数 */
  private stopPolicyWatch: (() => void) | undefined
  /** 同一条策略错误只提示一次，避免每次轮询都弹窗 */
  private policyLastError = ''

  constructor(private readonly opts: CoreClientOptions) {}

  /** 解析 Core 可执行文件路径：显式配置 > 扩展内置 bin > 开发期 dist */
  private resolveBinary(): string {
    const configured = vscode.workspace
      .getConfiguration('vibecoding')
      .get<string>('corePath', '')
      .trim()
    if (configured) return configured

    const platform = detectPlatform()
    const exe = platform.startsWith('win32') ? '.exe' : ''
    const name = `vibecoding-core-${platform}${exe}`

    const candidates = [
      // 发布形态：打进 vsix 的 bin/
      join(this.opts.extensionPath, 'bin', name),
      // 开发形态：monorepo 里的编译产物
      join(this.opts.extensionPath, '..', '..', 'dist', 'core', name),
    ]
    for (const c of candidates) {
      if (existsSync(c)) return c
    }
    throw new Error(
      `找不到 Core 可执行文件 ${name}。\n` +
        `已查找:\n${candidates.map((c) => `  - ${c}`).join('\n')}\n` +
        `请在设置 vibecoding.corePath 指定路径，或先运行 pnpm core:pack。`,
    )
  }

  /**
   * 幂等启动：已经连上就直接返回；正在启动就复用同一个 promise；
   * 失败时原样抛出（协议不兼容时带 Core 的 message）。
   */
  async ensureStarted(workspaceRoots: string[]): Promise<void> {
    if (this.isRunning()) return
    if (workspaceRoots.length === 0) throw new Error('请先打开一个工作区文件夹')
    if (!this.startPromise) {
      this.startPromise = this.start(workspaceRoots).finally(() => {
        this.startPromise = undefined
      })
    }
    const result = await this.startPromise
    if (!result.compatible) throw new Error(result.message ?? '协议不兼容')
  }

  /** 读取工作区的网络设置；未配置的项交给 Core 的环境变量兜底。 */
  private readNetworkConfig(): NetworkConfig | undefined {
    const cfg = vscode.workspace.getConfiguration('vibecoding')
    const network: NetworkConfig = {}
    const proxyUrl = cfg.get<string>('proxy', '').trim()
    if (proxyUrl !== '') network.proxyUrl = proxyUrl
    const noProxy = cfg
      .get<string[]>('noProxy', [])
      .map((item) => item.trim())
      .filter((item) => item !== '')
    if (noProxy.length > 0) network.noProxy = noProxy
    const caFile = cfg.get<string>('extraCaFile', '').trim()
    if (caFile !== '') {
      if (!isAbsolute(caFile)) throw new Error('vibecoding.extraCaFile 需要填写绝对路径')
      let pem: string
      try {
        pem = readFileSync(caFile, 'utf8')
      } catch (err) {
        throw new Error(`读取额外 CA 证书失败（${caFile}）：${err instanceof Error ? err.message : String(err)}`)
      }
      if (pem.trim() === '') throw new Error(`额外 CA 证书文件为空：${caFile}`)
      if (pem.length > 1_000_000) throw new Error(`额外 CA 证书文件过大（上限 1MB）：${caFile}`)
      network.caCertificates = [pem]
    }
    const inspected = typeof cfg.inspect === 'function' ? cfg.inspect<boolean>('strictSSL') : undefined
    const strictSSL =
      inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue
    if (strictSSL !== undefined) network.strictSSL = strictSSL
    return Object.keys(network).length === 0 ? undefined : network
  }

  async start(workspaceRoots: string[]): Promise<InitializeResult> {
    if (this.child) throw new Error('Core 已在运行')

    const loadedPolicy = loadPolicyFile(workspaceRoots)
    if (loadedPolicy.error !== undefined) {
      this.opts.output.appendLine(`[policy] ${loadedPolicy.error}`)
      this.opts.onStatus('failed', loadedPolicy.error)
      throw new Error(loadedPolicy.error)
    }
    if (loadedPolicy.policy !== undefined) {
      this.opts.output.appendLine(
        `[policy] 已加载策略 source=${loadedPolicy.source ?? 'unknown'} tools=${loadedPolicy.policy.allowedTools?.join(',') ?? 'all'}`,
      )
    }

    this.storageScope = createHash('sha256')
      .update([...workspaceRoots].map((r) => resolve(r)).sort().join('\n'))
      .digest('hex')
      .slice(0, 16)
    const binary = this.resolveBinary()
    this.opts.output.appendLine(`[client] 启动 Core: ${binary}`)
    this.opts.onStatus('starting')

    const args = vscode.workspace.getConfiguration('vibecoding').get<string[]>('coreArgs', ['--stdio'])
    const network = this.readNetworkConfig()
    if (network !== undefined) {
      this.opts.output.appendLine(
        `[network] proxy=${network.proxyUrl ?? '未显式配置'} extraCA=${network.caCertificates?.length ?? 0} strictSSL=${network.strictSSL ?? '跟随环境变量'}`,
      )
    }

    this.child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] })

    this.child.on('error', (err) => {
      this.opts.output.appendLine(`[client] Core 进程错误: ${err.message}`)
      this.opts.onStatus('failed', err.message)
      this.failAllPending(err)
    })

    this.child.on('exit', (code, signal) => {
      this.opts.output.appendLine(`[client] Core 退出 code=${code} signal=${signal}`)
      this.initialized = false
      if (!this.disposed) {
        this.opts.onStatus('stopped', `core 退出（code=${code}）`)
        this.failAllPending(new Error(`Core 已退出（code=${code}）`))
      }
    })

    this.child.stdout?.on('data', (chunk: Buffer) => this.onData(chunk))

    const logStderr = vscode.workspace
      .getConfiguration('vibecoding')
      .get<boolean>('logCoreStderr', true)
    this.child.stderr?.on('data', (chunk: Buffer) => {
      if (logStderr) this.opts.output.append(chunk.toString())
    })

    const params: InitializeParams = {
      protocolVersion: '0.1.0',
      client: {
        name: 'vscode',
        ideVersion: vscode.version,
        clientVersion: '0.0.1',
        platform: detectPlatform(),
        workspaceRoots,
      },
      capabilities: { diffPreview: true, terminal: true, diagnostics: true, checkpoint: true, storage: true },
      ...(network === undefined ? {} : { network }),
      ...(loadedPolicy.policy === undefined
        ? {}
        : {
            policy: loadedPolicy.policy,
            policySource: loadedPolicy.source,
            policyPath: loadedPolicy.path,
          }),
    }

    const result = (await this.request(Methods.initialize, params)) as InitializeResult
    this.policySummary = result.compatible ? result.policy : undefined
    this.initialized = result.compatible
    this.opts.onStatus(result.compatible ? 'ready' : 'failed', result.message)

    if (result.compatible) this.startPolicyWatch(workspaceRoots)

    if (result.compatible && this.opts.onReady) {
      // 配置失败不能拖垮启动：面板会以"未配置"的错误码提示用户，链路仍然可用
      try {
        await this.opts.onReady()
      } catch (err) {
        this.opts.output.appendLine(`[provider] 下发配置失败（不阻断启动）: ${(err as Error).message}`)
      }
    }
    return result
  }

  /** 监听策略文件变化；无效更新保留上一份有效策略，无有效策略时落到只读兜底 */
  private startPolicyWatch(workspaceRoots: string[]): void {
    this.stopPolicyWatch?.()
    this.stopPolicyWatch = watchPolicyFile(workspaceRoots, process.env, (loaded) => {
      void this.onPolicyFileChanged(loaded)
    })
  }

  private reportPolicyError(message: string): void {
    this.opts.output.appendLine(`[policy] ${message}`)
    if (message === this.policyLastError) return
    this.policyLastError = message
    void vscode.window.showWarningMessage(message)
  }

  private async onPolicyFileChanged(loaded: LoadedPolicy): Promise<void> {
    if (!this.isRunning()) return
    try {
      if (loaded.error !== undefined) {
        if (this.policySummary !== undefined) {
          this.reportPolicyError(`策略文件更新无效，继续使用上一份有效策略：${loaded.error}`)
          return
        }
        const fallback = safeFallbackPolicy()
        const source = 'fallback:invalid-policy'
        this.reportPolicyError(`策略文件更新无效且此前没有有效策略，已切换到只读安全兜底：${loaded.error}`)
        await this.request(Methods.policyUpdate, {
          policy: fallback,
          policySource: source,
          ...(loaded.path === undefined ? {} : { policyPath: loaded.path }),
        })
        this.policySummary = summarizePolicy(fallback, source)
        return
      }

      this.policyLastError = ''
      const params = loaded.policy === undefined
        ? {}
        : {
            policy: loaded.policy,
            policySource: loaded.source ?? 'policy/update',
            ...(loaded.path === undefined ? {} : { policyPath: loaded.path }),
          }
      await this.request(Methods.policyUpdate, params)
      this.policySummary = loaded.policy === undefined
        ? undefined
        : summarizePolicy(loaded.policy, loaded.source ?? 'policy/update')
      this.opts.output.appendLine(
        loaded.policy === undefined
          ? '[policy] 策略文件已移除，已取消企业策略'
          : `[policy] 企业策略已热更新 source=${loaded.source ?? 'unknown'}`,
      )
    } catch (err) {
      this.reportPolicyError(`企业策略热更新失败：${(err as Error).message}`)
    }
  }

  // ── 出站请求 ──────────────────────────────────────────

  request(method: string, params?: unknown, timeoutMs = 60_000): Promise<unknown> {
    if (!this.child?.stdin) {
      return Promise.reject(new Error('Core 未启动'))
    }
    if (method !== Methods.initialize && !this.initialized) {
      return Promise.reject(new Error('Core 尚未完成握手'))
    }
    const id = this.nextId++
    this.write(params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`调用 ${method} 超时`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
    })
  }

  /** 壳 → Core 的无响应通知；连接未就绪时静默丢弃（下次读文件/建索引会拿到最新内容） */
  notifyEditorChanged(path: string): void {
    if (!this.isRunning()) return
    try {
      this.write({ jsonrpc: '2.0', method: Methods.editorChanged, params: { path } })
    } catch (err) {
      this.opts.output.appendLine(`[index] 发送 editor/changed 失败: ${(err as Error).message}`)
    }
  }

  async prompt(sessionId: string, text: string, context: unknown[] = []): Promise<string> {
    const res = (await this.request(Methods.sessionPrompt, { sessionId, text, context })) as {
      turnId: string
    }
    return res.turnId
  }

  /** 下发提供方配置（密钥只在内存里，落盘由壳负责） */
  /** 订阅 Core 事件（除全局 onEvent 之外的多播通道，供 LM Provider 监听 modelDelta） */
  onEvent(listener: (evt: Event) => void): { dispose: () => void } {
    this.eventListeners.add(listener)
    return { dispose: () => this.eventListeners.delete(listener) }
  }

  async listProviders(): Promise<ProviderListResult> {
    return (await this.request(Methods.providerList)) as ProviderListResult
  }

  async completeModel(params: ModelCompleteParams, timeoutMs = 300_000): Promise<ModelCompleteResult> {
    return (await this.request(Methods.modelComplete, params, timeoutMs)) as ModelCompleteResult
  }

  async cancelModel(completionId: string): Promise<void> {
    await this.request(Methods.modelCancel, { completionId })
  }

  /** 内联改写：等待模型一次性返回选区替换文本；壳负责 diff、确认与写入 */
  async inlineEdit(params: InlineEditParams, timeoutMs = 180_000): Promise<InlineEditResult> {
    return (await this.request(Methods.inlineEdit, params, timeoutMs)) as InlineEditResult
  }

  /** 调用 Core 的一个只读工作区工具（原生 Chat 的 LanguageModelTool 用） */
  async invokeTool(name: ToolName, args: Record<string, unknown>): Promise<ToolInvokeResult> {
    return (await this.request(Methods.toolInvoke, { name, args })) as ToolInvokeResult
  }

  async configureProvider(params: {
    provider: string
    baseUrl?: string
    model?: string
    apiKey?: string
    summaryModel?: string
    planModel?: string
    embeddingModel?: string
  }): Promise<ProviderEntry> {
    const res = (await this.request(Methods.providerConfigure, params)) as ProviderConfigureResult
    return res.entry
  }

  /** 企业策略生效时，原生 Chat 不暴露 Vibecoding 模型（fail closed） */
  nativeChatAllowed(): boolean {
    return policyAllowsNativeChat(this.policySummary)
  }

  /** 策略限制下用于新建会话的模式：优先 act，被禁则取策略允许的第一档 */
  defaultSessionMode(): Mode {
    const allowed = this.policySummary?.allowedModes
    if (allowed === undefined || allowed.length === 0) return 'act'
    return allowed.includes('act') ? 'act' : allowed[0]!
  }

  async createSession(mode: 'plan' | 'act' | 'yolo' = this.defaultSessionMode()): Promise<string> {
    const res = (await this.request(Methods.sessionCreate, { mode })) as { sessionId: string }
    return res.sessionId
  }

  /** 从 Core 内存或本机会话存档恢复；没有完整存档时由调用方决定是否新建 */
  async loadSession(sessionId: string): Promise<SessionLoadResult> {
    return (await this.request(Methods.sessionLoad, { sessionId })) as SessionLoadResult
  }

  /** 可回滚的版本列表（新的在前） */
  async listCheckpoints(limit = 20): Promise<CheckpointInfo[]> {
    const res = (await this.request(Methods.checkpointList, { limit })) as CheckpointInfo[]
    return Array.isArray(res) ? res : []
  }

  /** 回滚到某个版本。默认 merge：用户手改过的文件只报冲突、不覆盖 */
  async restoreCheckpoint(
    checkpointId: string,
    strategy: 'merge' | 'hard' = 'merge',
  ): Promise<CheckpointRestoreResult> {
    return (await this.request(Methods.checkpointRestore, {
      checkpointId,
      strategy,
    })) as CheckpointRestoreResult
  }

  /** 已握手且子进程还活着 */
  isRunning(): boolean {
    return this.initialized && this.child !== undefined && this.child.exitCode === null
  }

  async stop(): Promise<void> {
    this.disposed = true
    this.stopPolicyWatch?.()
    this.stopPolicyWatch = undefined
    try {
      await this.request(Methods.shutdown)
    } catch {
      // 已在退出路径上，忽略
    }
    const child = this.child
    this.child = undefined
    this.initialized = false
    if (child && child.exitCode === null) {
      // 给它 500ms 自己退，否则强杀，避免残留孤儿进程
      const killed = new Promise<void>((resolve) => {
        child.once('exit', () => resolve())
        setTimeout(() => {
          child.kill('SIGKILL')
          resolve()
        }, 500)
      })
      child.stdin?.end()
      await killed
    }
  }

  // ── 入站 ──────────────────────────────────────────────

  private write(msg: unknown): void {
    this.child?.stdin?.write(Buffer.from(encodeFrame(msg)))
  }

  private onData(chunk: Buffer): void {
    let messages: unknown[]
    try {
      messages = this.decoder.push(chunk)
    } catch (err) {
      this.opts.output.appendLine(`[client] 帧解析失败: ${(err as Error).message}`)
      // 管道已错位，无法恢复：杀掉 Core 让上层重启
      this.child?.kill('SIGKILL')
      return
    }
    for (const raw of messages) void this.dispatch(raw as Record<string, unknown>)
  }

  private async dispatch(msg: Record<string, unknown>): Promise<void> {
    const hasId = 'id' in msg && msg['id'] !== undefined
    const method = msg['method']

    // 响应
    if (method === undefined && hasId) {
      const id = Number(msg['id'])
      const p = this.pending.get(id)
      if (!p) return
      this.pending.delete(id)
      clearTimeout(p.timer)
      const err = msg['error'] as { code: number; message: string } | undefined
      if (err) p.reject(new Error(`[${err.code}] ${err.message}`))
      else p.resolve(msg['result'])
      return
    }

    if (typeof method !== 'string') return

    if (!hasId) {
      if (method === Methods.event) {
        const evt = msg['params'] as Event
        this.opts.onEvent(evt)
        for (const listener of this.eventListeners) listener(evt)
      } else if (method === Methods.terminalCancel) {
        const parsed = TerminalCancelParams.safeParse(msg['params'])
        if (parsed.success) this.cancelTerminal(parsed.data.terminalId)
        else this.opts.output.appendLine('[terminal] 收到不合法的 terminal/cancel，已忽略')
      }
      return
    }

    // Core → 壳 的反向请求
    const id = msg['id']
    try {
      let result: unknown
      if (method === Methods.requestEditor) {
        result = await this.handleEditorOp(msg['params'] as EditorOp)
      } else if (method === Methods.requestPermission) {
        result = await this.handlePermission(msg['params'] as PermissionRequest)
      } else {
        this.respondError(id, RpcErrorCodes.methodNotFound, `壳未实现 ${method}`)
        return
      }
      this.write({ jsonrpc: '2.0', id, result })
    } catch (err) {
      this.respondError(id, RpcErrorCodes.unsupportedOp, (err as Error).message)
    }
  }

  private respondError(id: unknown, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  // ── request/editor 实现 ───────────────────────────────

  /** 壳侧最后一道敏感路径防线：即使 Core 被绕过，也不让敏感文件进入读取/写入/诊断。 */
  private async assertNotSensitivePath(path: string): Promise<void> {
    const deny = (reason: string): never => {
      throw new Error(`敏感路径禁止访问：${path}（${reason}）`)
    }
    const lexical = sensitivePathReason(path)
    if (lexical !== undefined) deny(lexical)
    const absolute = this.uri(path).fsPath
    let real: string | undefined
    try {
      real = await realpath(absolute)
    } catch {
      // 新文件/尚未存在的目标：解析最近的父目录，防止经符号链接父目录写入敏感目录
      try {
        real = join(await realpath(dirname(absolute)), basename(absolute))
      } catch {
        // 路径不存在时按词法结果处理
      }
    }
    if (real !== undefined) {
      const rel = relative(this.workspaceRoot(), real)
      const target = rel.startsWith('..') || isAbsolute(rel) ? real : rel.split('\\').join('/')
      const resolved = sensitivePathReason(target)
      if (resolved !== undefined) deny(resolved)
      const byAbsolute = sensitivePathReason(real)
      if (byAbsolute !== undefined) deny(byAbsolute)
    }
  }

  private async assertEditorOpAllowed(op: EditorOp): Promise<void> {
    switch (op.op) {
      case 'fs/stat':
      case 'fs/read':
      case 'fs/write':
      case 'open/show':
      case 'fs/list':
        await this.assertNotSensitivePath(op.path)
        return
      case 'diagnostics/get':
        for (const path of op.paths) await this.assertNotSensitivePath(path)
        return
      case 'terminal/run':
        if (op.cwd !== undefined && op.cwd !== '') await this.assertNotSensitivePath(op.cwd)
        return
      default:
        return
    }
  }

  /** 取消一条正在执行的 terminal/run；不存在的 id 直接忽略（可能刚结束）。 */
  private cancelTerminal(terminalId: string): void {
    const controller = this.activeTerminals.get(terminalId)
    if (controller !== undefined) controller.abort()
  }

  private async terminalRunOp(
    op: Extract<EditorOp, { op: 'terminal/run' }>,
  ): Promise<TerminalResult> {
    // 必须在第一个 await 之前登记：terminal/run 与 terminal/cancel 是两条独立的帧，
    // 取消可能在本条 op 做 cwd 校验时就到达。
    const controller = new AbortController()
    if (op.terminalId !== undefined) this.activeTerminals.set(op.terminalId, controller)
    try {
      await this.assertEditorOpAllowed(op)
      return await this.terminalRun(op, controller.signal)
    } finally {
      if (op.terminalId !== undefined) this.activeTerminals.delete(op.terminalId)
    }
  }

  private async handleEditorOp(op: EditorOp): Promise<unknown> {
    if (op.op === 'terminal/run') return await this.terminalRunOp(op)
    await this.assertEditorOpAllowed(op)
    switch (op.op) {
      case 'fs/stat':
        return this.fsStat(op.path)
      case 'fs/read':
        return this.fsRead(op.path, op.prefer)
      case 'fs/write':
        return this.fsWrite(op.path, op.content, op.baseVersion, op.eol)
      case 'open/show':
        return this.openShow(op.path, op.line)
      case 'fs/previewDiff':
        return this.previewDiff(op.diff)
      case 'fs/list':
        return this.fsList(op) as Promise<FsListResult>
      case 'fs/search':
        return this.fsSearch(op) as Promise<FsSearchResult>
      case 'fs/glob':
        return this.fsGlob(op) as Promise<FsGlobResult>
      case 'diagnostics/get':
        return this.diagnosticsGet(op.paths) as Promise<DiagnosticsResult>
      case 'storage/read':
        return this.storageRead(op.key)
      case 'storage/write':
        return this.storageWrite(op.key, op.content)
      case 'checkpoint/create': {
        const store = await this.checkpointStore()
        const info = await store.create({ turnId: op.turnId, label: op.label })
        this.opts.output.appendLine(`[checkpoint] 已建快照 ${info.id}（${info.label}）`)
        return info
      }
      case 'checkpoint/settle': {
        const store = await this.checkpointStore()
        await store.settle(op.checkpointId)
        return { ok: true }
      }
      case 'checkpoint/list': {
        const store = await this.checkpointStore()
        return (await store.list(op.limit)) as CheckpointInfo[]
      }
      case 'checkpoint/restore': {
        const store = await this.checkpointStore()
        const result = (await store.restore(op.checkpointId, op.strategy)) as CheckpointRestoreResult
        this.opts.output.appendLine(
          `[checkpoint] 回滚 ${op.checkpointId}（${op.strategy}）：恢复 ${result.restored.length} 个文件，` +
            `冲突 ${result.conflicts.length} 个`,
        )
        return result
      }
      default:
        // 协议里当前所有 op 都已实现，这里的 op 类型被收窄成 never；
        // 但协议以后新增 op 时若忘了实现，必须明确拒绝而不是假装成功
        throw new Error(`尚未实现编辑器操作: ${(op as { op: string }).op}`)
    }
  }

  // ── 会话存档（globalStorage，限制在 sessions 子目录内）──────────
  // Core 不碰 fs：会话历史由壳存到这里，重启后 session/load 再读回去。
  // 写临时文件后 rename，避免进程被杀时留下半个 JSON。

  private storageFile(key: string): string {
    if (key.length > 200 || !/^[A-Za-z0-9._-]+$/.test(key)) throw new Error(`非法存档 key: ${key}`)
    if (this.storageScope === '') throw new Error('会话存储尚未初始化（Core 还没启动）')
    return join(this.opts.globalStoragePath, 'sessions', this.storageScope, `${key}.json`)
  }

  private async storageRead(key: string): Promise<{ content: string | null }> {
    try {
      return { content: await readFile(this.storageFile(key), 'utf8') }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { content: null }
      throw err
    }
  }

  private async storageWrite(key: string, content: string): Promise<{ ok: true }> {
    const target = this.storageFile(key)
    await mkdir(join(this.opts.globalStoragePath, 'sessions', this.storageScope), { recursive: true })
    const temp = `${target}.${process.pid}.tmp`
    await writeFile(temp, content, 'utf8')
    await rename(temp, target)
    return { ok: true }
  }

  // ── checkpoint（影子 git 仓库）──────────────────────

  private async checkpointStore(): Promise<CheckpointStore> {
    const root = this.workspaceRoot()
    const cached = this.stores.get(root)
    if (cached) return cached
    // 每个工作区一个独立仓库：换项目时快照不能串味
    const key = createHash('sha256').update(root).digest('hex').slice(0, 16)
    const gitDir = join(this.opts.globalStoragePath, 'checkpoints', key)
    const host: CheckpointHost = {
      gitDir,
      workTree: root,
      ensureGitDir: async () => {
        if (existsSync(join(gitDir, 'HEAD'))) return
        await mkdir(gitDir, { recursive: true })
        // --bare：不建 .git 子目录、不要工作区结构，我们全程用 --git-dir/--work-tree
        await this.runGit(['init', '--bare', '-q', gitDir], root)
        // 关掉换行转换：否则内容比对会被 autocrlf 弄脏，回滚会误判"用户改过"
        await this.runGit(['--git-dir', gitDir, 'config', 'core.autocrlf', 'false'], root)
      },
      runGit: (args, options) => this.runGit(args, root, options?.env),
      readWorkingFile: async (path) => {
        try {
          const buf = await vscode.workspace.fs.readFile(this.uri(path))
          return new TextDecoder().decode(buf)
        } catch {
          return null
        }
      },
      deleteWorkingFile: async (path) => {
        try {
          await vscode.workspace.fs.delete(this.uri(path), { useTrash: true })
        } catch {
          // 已经不在了就算了：回滚到"它不存在"本来就是目标状态
        }
      },
    }
    const store = new CheckpointStore(host)
    this.stores.set(root, store)
    return store
  }

  private runGit(
    args: string[],
    cwd: string,
    extraEnv?: Record<string, string>,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
      execFile(
        'git',
        args,
        {
          cwd,
          maxBuffer: 64 * 1024 * 1024,
          env: { ...process.env, ...(extraEnv ?? {}) },
          encoding: 'utf8',
        },
        (err, stdout, stderr) => {
          if (err) {
            const code = typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1
            resolve({ code, stdout: stdout ?? '', stderr: stderr ?? String(err.message) })
            return
          }
          resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
        },
      )
    })
  }

  /**
   * 协议里的路径可能是相对工作区根的（Core 侧工具统一用相对路径），
   * 也可能是绝对路径或 file: URI（面板跳转）。这里统一收口成 URI。
   * 曾经直接把相对路径丢给 vscode.Uri.file——真机上会变成 `file:src/x.ts`，
   * stat 报"不存在"、读取直接 ENOENT；冒烟测试用内存 stub 时看不出来。
   */
  private uri(pathOrUri: string): vscode.Uri {
    if (pathOrUri.startsWith('file:')) return vscode.Uri.parse(pathOrUri)
    if (isAbsolute(pathOrUri)) return vscode.Uri.file(pathOrUri)
    return vscode.Uri.file(this.toAbsolute(pathOrUri))
  }

  private rawUri(pathOrUri: string): vscode.Uri {
    return pathOrUri.startsWith('file:')
      ? vscode.Uri.parse(pathOrUri)
      : vscode.Uri.file(pathOrUri)
  }

  private async fsStat(path: string): Promise<FsStatResult> {
    const uri = this.uri(path)
    // 索引校准用：有打开缓冲区时必须返回和 fsRead(buffer) 一致的 doc 版本
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString())
    if (doc) {
      const text = doc.getText()
      return {
        exists: true,
        isFile: true,
        isDirectory: false,
        size: Buffer.byteLength(text, 'utf8'),
        version: this.versionOf(text, doc),
      }
    }
    try {
      const s = await vscode.workspace.fs.stat(uri)
      const isFile = (s.type & vscode.FileType.File) !== 0
      let version: string | undefined
      if (isFile) {
        try {
          const bytes = await vscode.workspace.fs.readFile(uri)
          version = this.versionOf(Buffer.from(bytes).toString('utf8'))
        } catch {
          // 读不到内容就只报存在：Core 会退回 fs/read 再试，不误判没变
        }
      }
      return {
        exists: true,
        isFile,
        isDirectory: (s.type & vscode.FileType.Directory) !== 0,
        size: s.size,
        ...(version === undefined ? {} : { version }),
      }
    } catch {
      return { exists: false, isFile: false, isDirectory: false }
    }
  }

  /** 版本串：打开中的文档用 `doc:<version>`，磁盘内容用 `sha1:<hash>`。
   *  写入前必须重算并比对，否则会覆盖用户在 Agent 思考期间的手改。 */
  private versionOf(text: string, doc?: vscode.TextDocument): string {
    if (doc) return `doc:${doc.version}`
    return `sha1:${createHash('sha1').update(text, 'utf8').digest('hex')}`
  }

  private detectEol(text: string): '\n' | '\r\n' {
    return text.includes('\r\n') ? '\r\n' : '\n'
  }

  private async fsRead(path: string, prefer: 'buffer' | 'disk'): Promise<FsReadResult> {
    const uri = this.uri(path)
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString())

    if (doc && prefer === 'buffer') {
      const text = doc.getText()
      return {
        text,
        version: this.versionOf(text, doc),
        eol: this.detectEol(text),
        fromBuffer: true,
        truncated: false,
      }
    }

    const bytes = await vscode.workspace.fs.readFile(uri)
    const text = Buffer.from(bytes).toString('utf8')
    return {
      text,
      version: this.versionOf(text),
      eol: this.detectEol(text),
      fromBuffer: false,
      truncated: false,
    }
  }

  private async fsWrite(
    path: string,
    content: string,
    baseVersion: string,
    eol: '\n' | '\r\n',
  ): Promise<FsWriteResult> {
    const uri = this.uri(path)
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString())

    // 乐观锁：当前版本必须等于 Agent 读到的版本
    let currentVersion: string
    if (doc) {
      currentVersion = this.versionOf(doc.getText(), doc)
    } else {
      try {
        const bytes = await vscode.workspace.fs.readFile(uri)
        currentVersion = this.versionOf(Buffer.from(bytes).toString('utf8'))
      } catch {
        currentVersion = 'sha1:missing'
      }
    }

    if (currentVersion !== baseVersion) {
      // 绝不强行覆盖：把冲突交回调用方（Core 会转成 TOOL_WRITE_CONFLICT 事件给用户看）
      return { ok: false, newVersion: currentVersion, appliedVia: 'fs', conflict: true }
    }

    const normalized = this.normalizeEol(content, eol)

    if (doc) {
      // 走 WorkspaceEdit：进入 IDE undo 栈，用户一次 Ctrl+Z 即可回滚
      const edit = new vscode.WorkspaceEdit()
      edit.replace(uri, new vscode.Range(0, 0, doc.lineCount, 0), normalized)
      const applied = await vscode.workspace.applyEdit(edit)
      if (!applied) throw new Error('WorkspaceEdit 未被应用')
      const after = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString())
      return {
        ok: true,
        newVersion: this.versionOf(after?.getText() ?? normalized, after),
        appliedVia: 'workspaceEdit',
      }
    }

    await vscode.workspace.fs.writeFile(uri, Buffer.from(normalized, 'utf8'))
    return { ok: true, newVersion: this.versionOf(normalized), appliedVia: 'fs' }
  }

  /** 统一行尾：Core 传来的 content 用 \n，落盘按文件原本的 eol */
  private normalizeEol(content: string, eol: '\n' | '\r\n'): string {
    const lf = content.replace(/\r\n/g, '\n')
    return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf
  }

  // ── 列目录 / 检索（M1 工具层的壳侧实现）───────────────
  //
  // 实现放在 fileOps.ts 里，因为那部分能用真实临时目录在 Node 中测试；
  // 这里只做 VS Code 能力适配。

  /** 工作区根：多根时用第一个（与 Core 侧权限引擎的约定一致） */
  private workspaceRoot(): string {
    const folder = vscode.workspace.workspaceFolders?.[0]
    if (!folder) throw new Error('没有打开的工作区文件夹，无法读取文件')
    return folder.uri.fsPath
  }

  private toAbsolute(pathOrRel: string): string {
    if (isAbsolute(pathOrRel)) return pathOrRel
    const root = this.workspaceRoot()
    return pathOrRel === '' || pathOrRel === '.' ? root : join(root, pathOrRel)
  }

  private fileOpsHost(): FileOpsHost {
    const self = this
    return {
      async readDirectory(dir) {
        const uri = self.uri(self.toAbsolute(dir))
        const children = await vscode.workspace.fs.readDirectory(uri)
        return await Promise.all(
          children.map(async ([name, type]) => {
            const entry: { name: string; isDirectory: boolean; size?: number } = {
              name,
              isDirectory: (type & vscode.FileType.Directory) !== 0,
            }
            if ((type & vscode.FileType.File) !== 0) {
              try {
                entry.size = (await vscode.workspace.fs.stat(vscode.Uri.joinPath(uri, name))).size
              } catch {
                // 拿不到大小不影响列目录，忽略
              }
            }
            return entry
          }),
        )
      },
      async readFile(path) {
        const bytes = await vscode.workspace.fs.readFile(self.uri(self.toAbsolute(path)))
        return Buffer.from(bytes).toString('utf8')
      },
    }
  }

  private async fsList(op: {
    path: string
    depth: number
    limit: number
    includeHidden: boolean
  }): Promise<FsListResult> {
    return await listDirectory(this.fileOpsHost(), op)
  }

  private async fsSearch(op: {
    query: string
    isRegex: boolean
    caseSensitive: boolean
    glob?: string
    maxResults: number
  }): Promise<FsSearchResult> {
    return await searchFiles(this.fileOpsHost(), op)
  }

  private async fsGlob(op: { pattern: string; limit: number }): Promise<FsGlobResult> {
    return await globFiles(this.fileOpsHost(), op.pattern, op.limit)
  }

  // ── IDE 诊断（diagnostics/get 的壳侧适配）─────────────
  //
  // 判定"有没有问题"的逻辑（等待窗口、跳过、截断）都在 diagnostics.ts，
  // 因为那部分能被 Node 单测钉住；这里只负责把 VS Code 的两个 API 递进去。

  private diagnosticsHost(): DiagnosticsHost {
    const self = this
    return {
      async open(path) {
        const uri = self.uri(path)
        // 只有被打开过的文档语言服务才会分析；打不开就抛，让上层跳过这个路径
        await vscode.workspace.openTextDocument(uri)
        // asRelativePath 给的是工作区相对路径；Windows 上是反斜杠，协议统一 `/`
        return vscode.workspace.asRelativePath(uri, false).split('\\').join('/')
      },
      async read(path) {
        const diagnostics = vscode.languages.getDiagnostics(self.uri(path))
        const items: RawDiagnostic[] = diagnostics.map((d) => ({
          // 这里保留 IDE 的 0-based 语义，1-based 的换算统一在纯逻辑里做
          line: d.range.start.line,
          column: d.range.start.character,
          severity: d.severity,
          message: d.message,
          source: d.source,
          code: d.code,
        }))
        return items
      },
    }
  }

  private async diagnosticsGet(paths: string[]): Promise<DiagnosticsResult> {
    return await getDiagnostics(this.diagnosticsHost(), paths)
  }

  /** 供上下文采集用：带等待窗口的诊断（error/warning 之外会被上层过滤掉） */
  async promptDiagnostics(paths: string[]): Promise<DiagnosticsResult> {
    return await this.diagnosticsGet(paths)
  }

  // ── 终端执行（terminal/run 的壳侧适配）───────────────
  //
  // 行为（超时/信号/有界累积/交互式启发式）全在 terminal.ts 里，那部分能用假进程单测；
  // 这里只做两件事：把 cwd 收口到工作区内，以及把 node:child_process 递进去。

  private async terminalRun(
    op: {
      command: string
      cwd: string
      timeoutMs: number
      maxOutputBytes: number
    },
    signal: AbortSignal,
  ): Promise<TerminalResult> {
    const cwd = this.resolveCwd(op.cwd)
    const host: TerminalHost = {
      // extensionKind=workspace：Remote-SSH/Dev Container 下这里跑在远端，
      // process.platform 恰好就是命令真正要跑的平台，别去推断"本地"平台
      platform: process.platform,
      env: process.env,
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
      now: () => Date.now(),
      spawn: (spec, options) => {
        const child = spawn(spec.file, spec.args, {
          cwd: options.cwd,
          // stdin 一律 ignore：Agent 的命令不能挂在等输入上（没有 TTY 也没人替它敲回车）
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          // runTerminal 已清洗掉凭据类环境变量，这里必须用它给的那份，不能回退 process.env
          env: options.env,
        })
        return {
          onStdout: (cb) => child.stdout?.on('data', (chunk: Buffer) => cb(chunk)),
          onStderr: (cb) => child.stderr?.on('data', (chunk: Buffer) => cb(chunk)),
          // 用 close 而不是 exit：exit 之后管道里可能还有没读完的数据，
          // close 才表示 stdout/stderr 都到底了（否则尾行会丢）
          onExit: (cb) => child.on('close', (code, signal) => cb(code, signal)),
          kill: (signal) => {
            child.kill(signal)
          },
        }
      },
    }
    const result = await runTerminal(
      host,
      {
        command: op.command,
        cwd,
        timeoutMs: op.timeoutMs,
        maxOutputBytes: op.maxOutputBytes,
      },
      { signal },
    )
    this.opts.output.appendLine(
      `[terminal] ${op.command}（cwd=${cwd}）→ exit=${String(result.exitCode)}` +
        `${result.timedOut ? ' 超时' : ''}${result.cancelled ? ' 已取消' : ''}` +
        `${result.truncated ? ' 输出已截断' : ''}` +
        `${result.interactiveDetected ? ' 疑似交互式' : ''}`,
    )
    return result
  }

  /**
   * 把 `terminal/run` 的 cwd 收口到工作区根内（含符号链接解析）。
   *
   * 为什么必须拦：终端一旦在工作区外执行，Agent 就能改到用户别处的文件，审批弹窗也提示不到。
   * 规则：相对路径按工作区根解析；词法越界与 realpath 越界都拒绝；cwd 必须真实存在。
   */
  private resolveCwd(raw: string): string {
    return resolveTerminalCwd(this.workspaceRoot(), raw ?? '', realpathSync)
  }

  private async openShow(path: string, line?: number): Promise<{ ok: true }> {
    const doc = await vscode.workspace.openTextDocument(this.uri(path))
    const editor = await vscode.window.showTextDocument(doc)
    if (line !== undefined) {
      const pos = new vscode.Position(Math.max(0, line), 0)
      editor.selection = new vscode.Selection(pos, pos)
      editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter)
    }
    return { ok: true }
  }

  private async previewDiff(diff: Diff): Promise<{ ok: true }> {
    // 用 diff 视图展示，而不是直接落盘：用户必须能先看再决定
    const left = await vscode.workspace.openTextDocument({
      content: diff.before,
      language: 'plaintext',
    })
    const right = await vscode.workspace.openTextDocument({
      content: diff.after,
      language: 'plaintext',
    })
    await vscode.commands.executeCommand(
      'vscode.diff',
      left.uri,
      right.uri,
      `Vibecoding: ${diff.path} (+${diff.stats.added} −${diff.stats.removed})`,
    )
    return { ok: true }
  }

  // ── request/permission 实现 ───────────────────────────

  private async handlePermission(req: PermissionRequest): Promise<PermissionDecision> {
    const detail = req.diff
      ? `将修改 ${req.diff.path}（+${req.diff.stats.added} −${req.diff.stats.removed}）`
      : `${req.tool} ${JSON.stringify(req.args).slice(0, 200)}`

    // read 级只记日志（读文件不该打断用户）；
    // destructive 无论什么模式都必须问（与 Core 侧 ALWAYS_ASK 双重保障）
    if (req.risk === 'read' && !req.forceAskReason) {
      this.opts.output.appendLine(`[perm] 自动放行 read: ${detail}`)
      return { requestId: req.requestId, decision: 'approve' }
    }

    // 有 diff 就先摆出来：用户得先看到要改什么，再决定同不同意
    if (req.diff) {
      try {
        await this.previewDiff(req.diff)
      } catch (err) {
        this.opts.output.appendLine(`[perm] diff 预览打开失败：${(err as Error).message}`)
      }
    }

    this.opts.output.appendLine(`[perm] 请求审批 ${req.risk}: ${detail}`)
    const fromPanel = await this.opts.askPermission?.(req)
    if (fromPanel) {
      this.opts.output.appendLine(`[perm] 面板决定：${fromPanel.decision}`)
      return fromPanel
    }

    const isDestructive = req.risk === 'destructive'
    const choice = await vscode.window.showWarningMessage(
      `Agent 请求：${detail}`,
      { modal: true, detail: isDestructive ? '此操作被标记为不可恢复。' : `风险等级：${req.risk}` },
      '允许',
      '拒绝',
    )

    return choice === '允许'
      ? { requestId: req.requestId, decision: 'approve' }
      : { requestId: req.requestId, decision: 'deny', reason: '用户在 VS Code 中拒绝' }
  }

  private failAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }
}