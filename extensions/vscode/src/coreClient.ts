// VS Code 侧的 Core 客户端：spawn 子进程、管帧、双向 RPC、实现 request/editor。
//
// 这个文件是「Core 不碰 fs」这条约束的另一半——所有真实文件/终端操作都落在这里，
// 因为只有这里拿得到 IDE 的未保存 buffer、undo 栈和终端。

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'

import {
  FrameDecoder,
  Methods,
  RpcErrorCodes,
  encodeFrame,
  type Diff,
  type EditorOp,
  type Event,
  type FsListResult,
  type FsReadResult,
  type FsSearchResult,
  type FsStatResult,
  type FsWriteResult,
  type InitializeParams,
  type InitializeResult,
  type PermissionDecision,
  type PermissionRequest,
  type ProviderConfigureResult,
  type ProviderEntry,
} from '@vibecoding/protocol'
import * as vscode from 'vscode'

import { listDirectory, searchFiles, type FileOpsHost } from './fileOps.js'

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

  async start(workspaceRoots: string[]): Promise<InitializeResult> {
    if (this.child) throw new Error('Core 已在运行')

    const binary = this.resolveBinary()
    this.opts.output.appendLine(`[client] 启动 Core: ${binary}`)
    this.opts.onStatus('starting')

    const args = vscode.workspace.getConfiguration('vibecoding').get<string[]>('coreArgs', ['--stdio'])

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
      capabilities: { diffPreview: true, terminal: true, diagnostics: true },
    }

    const result = (await this.request(Methods.initialize, params)) as InitializeResult
    this.initialized = result.compatible
    this.opts.onStatus(result.compatible ? 'ready' : 'failed', result.message)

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

  // ── 出站请求 ──────────────────────────────────────────

  request(method: string, params?: unknown): Promise<unknown> {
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
      }, 60_000)
      this.pending.set(id, { resolve, reject, timer })
    })
  }

  async prompt(sessionId: string, text: string, context: unknown[] = []): Promise<string> {
    const res = (await this.request(Methods.sessionPrompt, { sessionId, text, context })) as {
      turnId: string
    }
    return res.turnId
  }

  /** 下发提供方配置（密钥只在内存里，落盘由壳负责） */
  async configureProvider(params: {
    provider: string
    baseUrl?: string
    model?: string
    apiKey?: string
  }): Promise<ProviderEntry> {
    const res = (await this.request(Methods.providerConfigure, params)) as ProviderConfigureResult
    return res.entry
  }

  async createSession(mode: 'plan' | 'act' | 'yolo' = 'act'): Promise<string> {
    const res = (await this.request(Methods.sessionCreate, { mode })) as { sessionId: string }
    return res.sessionId
  }

  /** 已握手且子进程还活着 */
  isRunning(): boolean {
    return this.initialized && this.child !== undefined && this.child.exitCode === null
  }

  async stop(): Promise<void> {
    this.disposed = true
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
      if (method === Methods.event) this.opts.onEvent(msg['params'] as Event)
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

  private async handleEditorOp(op: EditorOp): Promise<unknown> {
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
      default:
        // terminal/run、diagnostics/get 留到 M1，明确拒绝而不是假装成功
        throw new Error(`M0 尚未实现编辑器操作: ${op.op}`)
    }
  }

  private uri(pathOrUri: string): vscode.Uri {
    return pathOrUri.startsWith('file:')
      ? vscode.Uri.parse(pathOrUri)
      : vscode.Uri.file(pathOrUri)
  }

  private async fsStat(path: string): Promise<FsStatResult> {
    const uri = this.uri(path)
    try {
      const s = await vscode.workspace.fs.stat(uri)
      return {
        exists: true,
        isFile: (s.type & vscode.FileType.File) !== 0,
        isDirectory: (s.type & vscode.FileType.Directory) !== 0,
        size: s.size,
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

  /** 绝对路径 → 工作区相对路径（协议里工具侧统一用相对路径，跨机可读） */
  private toWorkspaceRelative(absolute: string): string {
    const rel = relative(this.workspaceRoot(), absolute).split(sep).join('/')
    return rel === '' ? '.' : rel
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
      /**
       * 用 findFiles 而不是自己遍历整棵树：这样 .gitignore / files.exclude /
       * search.exclude 的语义由 VS Code 给出，我们不用再实现一遍（也实现不对）。
       */
      async findFiles(options) {
        // 限定在第一个工作区根内找：多根工作区里 `**/*` 会跨根，
        // 拿回来的相对路径会变成 `../另一个仓/x`，对模型毫无意义
        const folder = vscode.workspace.workspaceFolders?.[0]
        if (!folder) throw new Error('没有打开的工作区文件夹，无法检索文件')
        const pattern = new vscode.RelativePattern(folder, options.glob ?? '**/*')
        const uris = await vscode.workspace.findFiles(pattern, undefined, 2000)
        return uris.map((u) => self.toWorkspaceRelative(u.fsPath)).filter((p) => !p.startsWith('../'))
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