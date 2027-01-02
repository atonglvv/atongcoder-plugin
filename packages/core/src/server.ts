// Core 的方法分发与会话状态。
//
// M0 范围（刻意最小，但每一层都是真的）：
//   - initialize       握手 + 版本校验（不兼容时如实告知，不静默降级）
//   - session/create   建会话
//   - session/prompt   走一次真实的反向调用链：Core → 壳 → fs/stat → 回到 Core
//   - shutdown         优雅退出
// 尚无 LLM。M0 的目标是证明「协议 + 双向调用 + 两端壳」这条骨架能通，
// 而不是证明 Agent 会写代码。

import {
  CancelParams,
  CheckpointRestoreParams,
  EditorChangedParams,
  InitializeParams,
  InitializeResult,
  InlineEditParams,
  Methods,
  ModelCancelParams,
  ModelCompleteParams,
  PolicyUpdateParams,
  PromptParams,
  ProviderConfigureParams,
  ProviderProbeParams,
  RpcErrorCodes,
  SessionArchive,
  SessionCreateParams,
  SessionCreateResult,
  SessionLoadParams,
  ToolInvokeParams,
  SUPPORTED_PROTOCOL_VERSIONS,
  effectivePolicyModes,
  effectivePolicyTools,
  summarizePolicy,
  PROTOCOL_VERSION,
  type CheckpointInfo,
  type CheckpointRestoreResult,
  type ContextItem,
  type Event,
  type InlineEditResult,
  type ModelCompleteResult,
  type Policy,
  type ProviderConfigureResult,
  type SessionLoadResult,
  type ProviderProbeResult,
  type ToolInvokeResult,
} from '@vibecoding/protocol'

import { CheckpointError, TurnCheckpoint } from './checkpoint.js'
import { EditorGateway } from './editor-gateway.js'
import { CodeIndex, type IndexStats } from './index/code-index.js'
import { INDEX_CACHE_KEY } from './index/cache.js'
import { HttpEmbeddingProvider } from './index/embedding.js'
import { INDEX_VECTOR_CACHE_KEY } from './index/vector-cache.js'
import { NetworkTransport } from './network.js'
import { PermissionBroker } from './permission-broker.js'
import { PermissionEngine } from './permission.js'
import { ProviderRegistry, type ResolvedProvider } from './provider/registry.js'
import { streamAnthropicChat } from './provider/anthropic.js'
import {
  ProviderError,
  streamChat,
  type ChatMessage,
  type ToolCall,
  type ToolCallDelta,
  type ToolDef,
} from './provider/openai.js'
import { budgetForModel, buildContext } from './context.js'
import {
  MAX_SUMMARY_CHARS,
  SMALL_WINDOW_TOOL_RESULT_CHARS,
  clipToolResults,
  compactHistory,
  historyBudgetForModel,
  isSmallContext,
  mergeSummary,
  messageChars,
  summarySystemMessage,
} from './compaction.js'
import { estimateCost, systemPrompt } from './prompt.js'
import {
  INLINE_MAX_SELECTION_CHARS,
  buildInlineEditMessages,
  cleanInlineReplacement,
} from './inline-edit.js'
import { RpcError, type Peer } from './rpc.js'
import { TOOL_CATALOG, ToolLayer, type ToolOutcome } from './tools.js'
import { archiveSession, restoreSession, sessionToLoadResult, type SessionRecord } from './session-archive.js'
import { CORE_VERSION } from './version.js'

/** 一轮里最多跑多少个「模型→工具」来回。超过就停：宁可少做事，也不能无限烧钱 */
const MAX_TOOL_STEPS = 12
/** 同名同参数的调用重复到这个次数就判定原地打转 */
const LOOP_REPEAT_LIMIT = 3

interface InitState {
  clientName: 'vscode' | 'jetbrains'
  platform: string
  workspaceRoots: string[]
  /** 企业管理策略（若壳传入了策略文件） */
  policy?: Policy
  policySource?: string
  policyPath?: string
  capabilities: {
    diffPreview: boolean
    terminal: boolean
    diagnostics: boolean
    /** 壳是否实现了 checkpoint/*（决定写之前能不能建回滚点） */
    checkpoint: boolean
    /** 壳是否实现了 storage/*（决定是否自动持久化会话存档） */
    storage: boolean
  }
}

export class AgentServer {
  private readonly editor: EditorGateway
  private readonly sessions = new Map<string, SessionRecord>()
  /** sessionId → 存档写入链：连续写入必须保序，否则旧快照可能覆盖新快照 */
  private readonly persistChains = new Map<string, Promise<void>>()
  private init: InitState | undefined
  private sessionSeq = 0
  private turnSeq = 0
  private readonly providers = new ProviderRegistry()
  /** turnId → 取消句柄。取消必须真能中断网络流，不能只是打个标记 */
  private readonly inflight = new Map<string, AbortController>()
  /** 正在执行的会话权限引擎：策略热更新后立即替换其策略，避免本轮余下工具调用沿用旧策略 */
  private readonly activePermissions = new Set<PermissionEngine>()
  /** 进程级网络出口；initialize 时按壳传入的配置创建，之后所有模型/embedding 请求共用 */
  private network: NetworkTransport | undefined
  /** completionId → 取消句柄（无会话的单次补全） */
  private readonly completions = new Map<string, AbortController>()

  /** L1 代码索引：懒建，一次进程一份（窗口/工作区变化需要重建时走 index/build） */
  private readonly index: CodeIndex

  constructor(private readonly peer: Peer) {
    this.editor = new EditorGateway(peer, () => this.init?.policy)
    this.index = new CodeIndex(
      {
        glob: async (pattern, limit) => await this.editor.fsGlob(pattern, limit),
        read: async (path) => {
          const r = await this.editor.fsRead(path, 'buffer')
          return { text: r.text, version: r.version, truncated: r.truncated }
        },
        stat: async (path) => {
          const r = await this.editor.fsStat(path)
          return { exists: r.exists, ...(r.version === undefined ? {} : { version: r.version }) }
        },
      },
      {
        store: {
          load: async () => {
            if (this.init?.capabilities.storage !== true) return null
            return (await this.editor.storageRead(INDEX_CACHE_KEY)).content
          },
          save: async (content) => {
            if (this.init?.capabilities.storage !== true) return
            await this.editor.storageWrite(INDEX_CACHE_KEY, content)
          },
        },
        vectorStore: {
          load: async () => {
            if (this.init?.capabilities.storage !== true) return null
            return (await this.editor.storageRead(INDEX_VECTOR_CACHE_KEY)).content
          },
          save: async (content) => {
            if (this.init?.capabilities.storage !== true) return
            await this.editor.storageWrite(INDEX_VECTOR_CACHE_KEY, content)
          },
        },
        onPersistError: (err) => {
          process.stderr.write(`[core] 索引缓存读写失败（不影响检索）: ${(err as Error).message}\n`)
        },
        extraSensitivePaths: () => this.init?.policy?.sensitivePaths,
        onProgress: (p) => {
          // 索引进度必须能被看见：建索引可能几秒到几十秒，
          // 不报进度的话用户只会觉得"卡住了"
          this.emit({
            type: 'indexStatus',
            phase: p.phase,
            done: p.done,
            total: p.total,
            ...(p.message === undefined ? {} : { message: p.message }),
          })
        },
      },
    )
  }

  /** 壳 → Core 的通知（无响应）；未知通知忽略，坏参数不崩溃。 */
  handleNotification(method: string, rawParams: unknown): void {
    if (method !== Methods.editorChanged) return
    const parsed = EditorChangedParams.safeParse(rawParams)
    if (!parsed.success) {
      process.stderr.write(`[core] 忽略非法 editor/changed 通知: ${parsed.error.message}\n`)
      return
    }
    const path = parsed.data.path
    if (
      path.startsWith('/') ||
      /^[A-Za-z]:/.test(path) ||
      path.replaceAll('\\', '/').split('/').includes('..')
    ) {
      return
    }
    if (!this.index.built) return
    void this.index.refresh(path).catch((err: unknown) => {
      process.stderr.write(`[core] 文档变更刷新索引失败 ${path}: ${(err as Error).message}\n`)
    })
  }

  /** 统一入口：按 method 分发。未注册的方法返回 methodNotFound（不误报 success）。 */
  async handle(method: string, rawParams: unknown): Promise<unknown> {
    switch (method) {
      case Methods.initialize:
        return this.initialize(rawParams)
      case Methods.policyUpdate:
        return this.policyUpdate(rawParams)
      case Methods.sessionCreate:
        return this.sessionCreate(rawParams)
      case Methods.sessionPrompt:
        return this.sessionPrompt(rawParams)
      case Methods.sessionCancel:
        return this.sessionCancel(rawParams)
      case Methods.sessionLoad:
        return this.sessionLoad(rawParams)
      case Methods.providerList:
        return this.providers.list()
      case Methods.providerConfigure:
        return this.providerConfigure(rawParams)
      case Methods.providerProbe:
        return this.providerProbe(rawParams)
      case Methods.checkpointList:
        return this.checkpointList(rawParams)
      case Methods.checkpointRestore:
        return this.checkpointRestore(rawParams)
      case Methods.indexBuild:
        return this.indexBuild(rawParams)
      case Methods.modelComplete:
        return this.modelComplete(rawParams)
      case Methods.modelCancel:
        return this.modelCancel(rawParams)
      case Methods.inlineEdit:
        return this.inlineEdit(rawParams)
      case Methods.toolInvoke:
        return this.toolInvokeTool(rawParams)
      case Methods.shutdown:
        return this.shutdown()
      default:
        throw new RpcError(RpcErrorCodes.methodNotFound, `未知方法: ${method}`)
    }
  }

  /** 壳检测到策略文件变化后替换当前策略；必须是完整、已由壳校验的策略对象 */
  private async policyUpdate(rawParams: unknown): Promise<{ policy?: ReturnType<typeof summarizePolicy> }> {
    this.requireInit()
    const parsed = PolicyUpdateParams.safeParse(rawParams)
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'policy/update 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const init = this.requireInit()
    const p = parsed.data
    if (p.policy === undefined) {
      delete init.policy
      delete init.policySource
      delete init.policyPath
    } else {
      init.policy = p.policy
      init.policySource = p.policySource ?? 'policy/update'
      if (p.policyPath === undefined) delete init.policyPath
      else init.policyPath = p.policyPath
      process.stderr.write(
        `[core] 企业策略已热更新 source=${init.policySource} tools=${effectivePolicyTools(init.policy).join(',')} modes=${effectivePolicyModes(init.policy).join(',')}\n`,
      )
    }
    if (p.policy === undefined) {
      process.stderr.write('[core] 企业策略已移除（壳确认策略文件不存在）\n')
    }
    for (const permission of this.activePermissions) {
      permission.setPolicy(init.policy, init.policySource, init.policyPath)
    }
    return p.policy === undefined
      ? {}
      : { policy: summarizePolicy(p.policy, init.policySource ?? 'policy/update') }
  }

  // ── 单独调用只读工具（VS Code 原生 Chat 的 LanguageModelTool 用）──
  //
  // 这里刻意只放只读工具：原生 Chat 自己负责改文件/跑终端，Core 不再开第二条
  // 写入或执行通道。调用仍走 ToolLayer 的参数校验、路径围栏与权限判定，
  // 但不是会话、不调模型、不触发审批（只读工具在 act 模式下本就放行）。
  private async toolInvokeTool(rawParams: unknown): Promise<ToolInvokeResult> {
    this.requireInit()
    const parsed = ToolInvokeParams.safeParse(rawParams)
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'tool/invoke 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const readOnly = new Set([
      'read_file',
      'list_dir',
      'search_files',
      'find_symbol',
      'file_outline',
      'get_diagnostics',
    ])
    if (!readOnly.has(parsed.data.name)) {
      throw new RpcError(
        RpcErrorCodes.unsupportedOp,
        `tool/invoke 只开放只读工具，拒绝: ${parsed.data.name}`,
      )
    }
    const tools = new ToolLayer(
      this.editor,
      new PermissionEngine({
        workspaceRoots: this.init?.workspaceRoots ?? [],
        mode: 'act',
        policy: this.init?.policy,
        policySource: this.init?.policySource,
        policyPath: this.init?.policyPath,
      }),
      undefined,
      this.index,
      { autoDiagnostics: this.init?.capabilities.diagnostics ?? false },
    )
    const outcome = await tools.invoke({
      tool: parsed.data.name,
      args: parsed.data.args,
      turnId: 'tool-invoke',
      callId: 'tool-invoke',
    })
    if (outcome.status === 'done') {
      const text =
        typeof outcome.result === 'string'
          ? outcome.result
          : (JSON.stringify(outcome.result, null, 2) ?? String(outcome.result))
      return { status: 'done', text }
    }
    if (outcome.status === 'denied') {
      return { status: 'denied', text: outcome.reason }
    }
    return { status: 'failed', text: outcome.error }
  }

  // ── checkpoint 查询 / 回滚（执行仍在壳里，Core 只做转发与校验）──────

  private async checkpointList(rawParams: unknown): Promise<CheckpointInfo[]> {
    this.requireInit()
    const limit = Number((rawParams as { limit?: unknown } | undefined)?.limit ?? 20)
    if (!this.init?.capabilities.checkpoint) {
      throw new RpcError(RpcErrorCodes.unsupportedOp, '当前 IDE 壳未实现 checkpoint，没有可回滚的版本')
    }
    const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 200) : 20
    return await this.editor.checkpointList(safeLimit)
  }

  private async checkpointRestore(rawParams: unknown): Promise<CheckpointRestoreResult> {
    this.requireInit()
    const params = CheckpointRestoreParams.safeParse(rawParams)
    if (!params.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'checkpoint/restore 参数不合法', {
        issues: params.error.issues,
      })
    }
    if (!this.init?.capabilities.checkpoint) {
      throw new RpcError(RpcErrorCodes.unsupportedOp, '当前 IDE 壳未实现 checkpoint，无法回滚')
    }
    return await this.editor.checkpointRestore(params.data.checkpointId, params.data.strategy)
  }

  // ── 单次模型补全（VS Code LanguageModelChatProvider 用）──────
  //
  // 这条路径刻意不建会话、不跑工具循环、不触发权限：调用方（VS Code 原生 Chat）
  // 自己负责工具执行与用户审批；Core 只负责把消息发给已配置的 provider 并把
  // 流式文本/工具调用原样返回。这样不会绕开 Agent 主路径的权限模型。

  private async modelComplete(rawParams: unknown): Promise<ModelCompleteResult> {
    this.requireInit()
    const parsed = ModelCompleteParams.safeParse(rawParams)
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'model/complete 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const params = parsed.data
    const resolved = this.providers.resolve(params.model)
    if ('error' in resolved) {
      throw new RpcError(RpcErrorCodes.invalidParams, resolved.error, { hint: resolved.hint })
    }

    const messages: ChatMessage[] = params.messages.map((m) => {
      const base: ChatMessage = { role: m.role, content: m.content }
      if (m.toolCalls && m.toolCalls.length > 0) {
        base.tool_calls = m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: c.arguments },
        }))
      }
      if (m.toolCallId !== undefined) base.tool_call_id = m.toolCallId
      return base
    })
    const tools: ToolDef[] | undefined = params.tools?.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }))

    const controller = new AbortController()
    this.completions.set(params.completionId, controller)
    let text = ''
    let finishReason: string | null = null
    let usage = { input: 0, output: 0, cacheRead: 0 }
    const calls = new Map<number, { id: string; name: string; args: string }>()
    try {
      const options = {
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        model: resolved.model,
        messages,
        signal: controller.signal,
        network: this.getNetwork(),
        maxTokens: params.maxTokens ?? resolved.caps.maxOutput,
        ...(tools && tools.length > 0 ? { tools } : {}),
        ...(params.toolChoice ? { toolChoice: params.toolChoice } : {}),
      }
      const stream =
        resolved.provider === 'anthropic' ? streamAnthropicChat(options) : streamChat(options)
      for await (const chunk of stream) {
        if (chunk.text) {
          text += chunk.text
          this.emit({ type: 'modelDelta', completionId: params.completionId, text: chunk.text })
        }
        if (chunk.toolCalls) {
          for (const delta of chunk.toolCalls) accumulateCall(calls, delta)
        }
        if (chunk.usage) {
          usage = {
            input: chunk.usage.input,
            output: chunk.usage.output,
            cacheRead: chunk.usage.cacheRead,
          }
        }
        if (chunk.finishReason) finishReason = chunk.finishReason
      }
    } catch (err) {
      if (controller.signal.aborted) {
        throw new RpcError(RpcErrorCodes.timeout, '模型补全已取消')
      }
      if (err instanceof ProviderError) {
        throw new RpcError(RpcErrorCodes.internalError, err.message, {
          code: err.code,
          hint: err.hint,
        })
      }
      throw err
    } finally {
      this.completions.delete(params.completionId)
    }

    return {
      model: resolved.model,
      provider: resolved.provider,
      text,
      toolCalls: [...calls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, c], i) => ({
          id: c.id || `call_${i + 1}`,
          name: c.name,
          arguments: c.args,
        })),
      finishReason,
      usage,
    }
  }

  // ── 内联改写（Cmd/Ctrl+I）────────────────────────────────
  //
  // 与 model/complete 一样不建会话、不跑工具循环、不触发权限；但输出再收窄一层：
  // 只返回「选区替换文本」，不把模型输出直接写回任何地方。预览、确认和 baseVersion
  // 冲突检查都由壳在应用前完成。

  private async inlineEdit(rawParams: unknown): Promise<InlineEditResult> {
    this.requireInit()
    const parsed = InlineEditParams.safeParse(rawParams)
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'inline/edit 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const params = parsed.data
    const selectedChars = params.selectionEnd - params.selectionStart
    if (selectedChars > INLINE_MAX_SELECTION_CHARS) {
      throw new RpcError(
        RpcErrorCodes.invalidParams,
        `选区过大（${selectedChars} 字符），单次内联改写最多 ${INLINE_MAX_SELECTION_CHARS} 字符`,
      )
    }
    const resolved = this.providers.resolve(params.model)
    if ('error' in resolved) {
      throw new RpcError(RpcErrorCodes.invalidParams, resolved.error, { hint: resolved.hint })
    }
    if (params.requestId && this.completions.has(params.requestId)) {
      throw new RpcError(RpcErrorCodes.invalidParams, `requestId 重复: ${params.requestId}`)
    }

    const controller = new AbortController()
    if (params.requestId) this.completions.set(params.requestId, controller)
    let text = ''
    let finishReason: string | null = null
    let usage = { input: 0, output: 0, cacheRead: 0 }
    try {
      const options = {
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        model: resolved.model,
        messages: buildInlineEditMessages(params),
        signal: controller.signal,
        network: this.getNetwork(),
        maxTokens: Math.min(resolved.caps.maxOutput, 16_000),
      }
      const stream =
        resolved.provider === 'anthropic' ? streamAnthropicChat(options) : streamChat(options)
      for await (const chunk of stream) {
        if (chunk.text) text += chunk.text
        if (chunk.usage) {
          usage = {
            input: chunk.usage.input,
            output: chunk.usage.output,
            cacheRead: chunk.usage.cacheRead,
          }
        }
        if (chunk.finishReason) finishReason = chunk.finishReason
      }
    } catch (err) {
      if (controller.signal.aborted) {
        throw new RpcError(RpcErrorCodes.timeout, '内联改写已取消')
      }
      if (err instanceof ProviderError) {
        throw new RpcError(RpcErrorCodes.internalError, err.message, {
          code: err.code,
          hint: err.hint,
        })
      }
      throw err
    } finally {
      if (params.requestId) this.completions.delete(params.requestId)
    }

    if (finishReason === 'length') {
      throw new RpcError(
        RpcErrorCodes.internalError,
        '模型输出被截断，未生成完整改写；请缩小选区或简化指令后重试',
      )
    }
    const replacement = cleanInlineReplacement(text)
    if (replacement.trim() === '') {
      throw new RpcError(RpcErrorCodes.internalError, '模型没有返回可用的改写结果')
    }

    return {
      path: params.path,
      replacement,
      model: resolved.model,
      provider: resolved.provider,
      finishReason,
      usage,
    }
  }

  private modelCancel(rawParams: unknown): boolean {
    const parsed = ModelCancelParams.safeParse(rawParams)
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'model/cancel 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const controller = this.completions.get(parsed.data.completionId)
    if (!controller) return false
    controller.abort()
    return true
  }

  // ── 代码索引（L1 · 词法符号 + BM25，不是向量检索）────────

  /**
   * `index/build`：显式建/重建索引。
   * 参数 `force=true` 时丢弃旧索引重建（默认复用已建好的）。
   */
  private async indexBuild(rawParams: unknown): Promise<IndexStats & { reused: boolean }> {
    this.requireInit()
    const force = (rawParams as { force?: unknown } | undefined)?.force === true
    if (!force && this.index.built) {
      if (this.index.semanticEnabled) await this.index.syncSemanticVectors()
      return { ...this.index.snapshot, reused: true }
    }
    const stats = force ? await this.index.build() : await this.index.ensureBuilt()
    if (this.index.semanticEnabled) await this.index.syncSemanticVectors()
    return { ...this.index.snapshot, reused: false }
  }

  // ── 握手 ──────────────────────────────────────────────

  private initialize(rawParams: unknown): InitializeResult {
    const params = InitializeParams.safeParse(rawParams)
    if (!params.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'initialize 参数不合法', {
        issues: params.error.issues,
      })
    }
    const p = params.data

    const compatible = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
      p.protocolVersion,
    )

    let network: NetworkTransport
    try {
      network = new NetworkTransport(p.network ?? {})
    } catch (err) {
      throw new RpcError(
        RpcErrorCodes.invalidParams,
        `网络配置不合法：${err instanceof Error ? err.message : String(err)}`,
      )
    }
    const networkSummary = network.summary()
    process.stderr.write(
      `[core] 网络配置 proxy=${networkSummary.proxyHost ?? 'direct'} strictSSL=${networkSummary.strictSSL} extraCA=${networkSummary.extraCaCount} noProxy=${networkSummary.noProxyCount}\n`,
    )
    this.network = network

    const policySource = p.policy === undefined ? undefined : (p.policySource ?? 'initialize')
    this.init = {
      clientName: p.client.name,
      platform: p.client.platform,
      workspaceRoots: p.client.workspaceRoots,
      ...(p.policy === undefined
        ? {}
        : {
            policy: p.policy,
            policySource,
            ...(p.policyPath === undefined ? {} : { policyPath: p.policyPath }),
          }),
      capabilities: {
        diffPreview: p.capabilities.diffPreview,
        terminal: p.capabilities.terminal,
        diagnostics: p.capabilities.diagnostics,
        checkpoint: p.capabilities.checkpoint === true,
        storage: p.capabilities.storage === true,
      },
    }

    if (!compatible) {
      // 关键：不抛错、不静默降级。返回 compatible=false + 人话，让壳原样展示。
      return {
        protocolVersion: PROTOCOL_VERSION,
        coreVersion: CORE_VERSION,
        capabilities: this.coreCaps(),
        compatible: false,
        message:
          `协议版本不匹配：壳 ${p.protocolVersion}，Core ${PROTOCOL_VERSION}。` +
          `请把插件与 Core 升级到同一版本（本 Core 支持 ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}）。`,
      }
    }

    if (p.policy !== undefined && policySource !== undefined) {
      process.stderr.write(
        `[core] 企业策略已生效 source=${policySource} tools=${effectivePolicyTools(p.policy).join(',')} modes=${effectivePolicyModes(p.policy).join(',')}\n`,
      )
    }

    // 握手成功后推一条通知，证明 Core → 壳 的通知通道已通（M0 验收项之一）
    this.emit({
      type: 'indexStatus',
      phase: 'idle',
      done: 0,
      total: 0,
      message: '索引待命（首次按符号检索或 index/build 时建立）',
    })

    return {
      protocolVersion: PROTOCOL_VERSION,
      coreVersion: CORE_VERSION,
      capabilities: this.coreCaps(),
      compatible: true,
      ...(p.policy === undefined || policySource === undefined
        ? {}
        : { policy: summarizePolicy(p.policy, policySource) }),
    }
  }

  private coreCaps() {
    return {
      streaming: true,
      // 只有壳真的实现了才有回滚点；JetBrains 侧没有，就如实说没有
      checkpoint: this.init?.capabilities.checkpoint ?? false,
      mcpServer: false,
      // L2 语义检索能力已实现，但只有配置 embeddingModel 后才启用；
      // L1 词法索引始终可用（find_symbol / file_outline 靠它）
      semanticIndex: true,
      codeIndex: true,
      inlineEdit: true,
    }
  }

  // ── 会话 ──────────────────────────────────────────────

  private requireInit(): InitState {
    if (!this.init) {
      throw new RpcError(RpcErrorCodes.invalidRequest, '尚未 initialize，拒绝其它调用')
    }
    return this.init
  }

  private getNetwork(): NetworkTransport {
    if (this.network === undefined) this.network = new NetworkTransport({})
    return this.network
  }

  private assertPolicyMode(mode: 'plan' | 'act' | 'yolo'): void {
    const policy = this.requireInit().policy
    if (policy === undefined) return
    const allowed = effectivePolicyModes(policy)
    if (!allowed.includes(mode)) {
      throw new RpcError(
        RpcErrorCodes.invalidParams,
        `企业策略禁止执行模式 ${mode}（允许：${allowed.join(', ')}）`,
      )
    }
  }

  private async sessionCreate(rawParams: unknown): Promise<SessionCreateResult> {
    this.requireInit()
    const parsed = SessionCreateParams.safeParse(rawParams ?? {})
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'session/create 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    this.assertPolicyMode(parsed.data.mode)
    const id = `sess_${++this.sessionSeq}`
    const planned =
      parsed.data.model === undefined && parsed.data.mode === 'plan'
        ? this.providers.resolvePlan()
        : null
    const resolved = planned ?? this.providers.resolve(parsed.data.model)
    // 没有可用模型时不拦着开会话：用户可能还没填 key，壳需要能创建会话再去设置里配。
    // 但要在返回值里如实写 none，别假装已选好模型。
    const model = 'error' in resolved ? 'none' : resolved.model
    const provider = 'error' in resolved ? 'none' : resolved.provider
    const session: SessionRecord = {
      id,
      mode: parsed.data.mode,
      createdAt: new Date().toISOString(),
      messages: [],
      summary: '',
      model,
      provider,
    }
    this.sessions.set(id, session)
    if (this.requireInit().capabilities.storage === true) await this.persistSession(session)
    return { sessionId: id, model, provider }
  }

  /**
   * session/load：先找内存，再找壳存储里的完整存档。
   * 只有真正恢复出会话才返回成功；没有存档就明确报错，不偷偷新建空会话。
   */
  private async sessionLoad(rawParams: unknown): Promise<SessionLoadResult> {
    this.requireInit()
    const parsed = SessionLoadParams.safeParse(rawParams)
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'session/load 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const id = parsed.data.sessionId
    // 即使存档缺失/损坏，也不能把用户仍保存着的 id 再发给新会话覆盖掉
    const seq = Number(id.slice('sess_'.length))
    if (Number.isInteger(seq) && seq > this.sessionSeq) this.sessionSeq = seq
    const live = this.sessions.get(id)
    if (live) {
      this.assertPolicyMode(live.mode)
      return sessionToLoadResult(live)
    }
    if (this.requireInit().capabilities.storage !== true) {
      throw new RpcError(RpcErrorCodes.unsupportedOp, '当前 IDE 壳未声明 storage 能力，无法读取会话存档')
    }

    let stored
    try {
      stored = await this.editor.storageRead(`session_${id}`)
    } catch (err) {
      throw new RpcError(RpcErrorCodes.unsupportedOp, `当前 IDE 壳未能读取会话存档: ${(err as Error).message}`)
    }
    if (stored.content === null) {
      throw new RpcError(RpcErrorCodes.invalidParams, `没有可恢复的会话存档: ${id}`)
    }
    let json: unknown
    try {
      json = JSON.parse(stored.content)
    } catch {
      throw new RpcError(RpcErrorCodes.invalidParams, `会话存档不是合法 JSON: ${id}`)
    }
    const archive = SessionArchive.safeParse(json)
    if (!archive.success || archive.data.sessionId !== id) {
      throw new RpcError(RpcErrorCodes.invalidParams, `会话存档损坏或版本不兼容: ${id}`)
    }
    const session = restoreSession(archive.data)
    this.assertPolicyMode(session.mode)
    this.sessions.set(id, session)
    return sessionToLoadResult(session)
  }

  /** 存档写入按会话串行；失败只记 stderr，不打断用户正在进行的对话。 */
  private persistSession(session: SessionRecord): Promise<void> {
    // 老壳/最小宿主没有声明 storage 时不发反向请求，避免会话创建被 60s 超时拖住
    if (this.requireInit().capabilities.storage !== true) return Promise.resolve()
    const archive = JSON.stringify(archiveSession(session))
    const previous = this.persistChains.get(session.id) ?? Promise.resolve()
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        const res = await this.editor.storageWrite(`session_${session.id}`, archive)
        if (!res.ok) throw new Error('壳拒绝写入会话存档')
      })
      .catch((err) => {
        process.stderr.write(`[core] 会话存档写入失败 ${session.id}: ${(err as Error).message}\n`)
      })
    this.persistChains.set(session.id, next)
    return next
  }

  private sessionPrompt(rawParams: unknown): { turnId: string } {
    this.requireInit()
    const parsed = PromptParams.safeParse(rawParams)
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'session/prompt 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const p = parsed.data
    const session = this.sessions.get(p.sessionId)
    if (!session) {
      throw new RpcError(RpcErrorCodes.invalidParams, `未知会话: ${p.sessionId}`)
    }

    const turnId = `turn_${++this.turnSeq}`
    const controller = new AbortController()
    this.inflight.set(turnId, controller)

    // 立刻返回 turnId，正文走事件流（与最终协议一致）
    void this.runTurn(turnId, session, p.text, p.context, controller.signal)

    return { turnId }
  }

  /**
   * 一轮对话：真的调模型，真的流式回显。
   *
   * 循环结构：模型 → （可选）工具调用 → 工具结果回灌 → 模型 …… 直到模型不再要工具。
   * 三条刹车：步数上限（MAX_TOOL_STEPS）、同参重复（LOOP_REPEAT_LIMIT）、用户取消。
   * 每次工具调用都要走权限引擎，拒绝时**不发 IPC**（见 tools.ts）。
   * 失败路径一律带错误码——只有一个"失败了"的话，用户和我们都不知道该改哪儿。
   */
  private async runTurn(
    turnId: string,
    session: SessionRecord,
    text: string,
    context: ContextItem[],
    signal: AbortSignal,
  ): Promise<void> {
    let partSeq = 0
    const nextPartId = (): string => `p${++partSeq}`
    let permission: PermissionEngine | undefined

    try {
      const resolved = this.providers.resolve(session.model === 'none' ? undefined : session.model)
      if ('error' in resolved) {
        this.emit({
          type: 'error',
          turnId,
          code: 'PROVIDER_AUTH',
          retryable: false,
          detail: resolved.error,
          hint: resolved.hint,
        })
        this.emit({ type: 'turnEnd', turnId, stopReason: 'error' })
        return
      }

      session.model = resolved.model
      session.provider = resolved.provider

      // 上下文构建：@文件/@文件夹走壳的 fs（Core 不碰 fs），预算按模型窗口算
      const built = await buildContext({
        text,
        items: context,
        budgetChars: budgetForModel(resolved.caps.maxContext),
        ...(this.requireInit().policy?.sensitivePaths === undefined
          ? {}
          : { sensitivePaths: this.requireInit().policy?.sensitivePaths }),
        gateway: {
          readFile: async (path) => {
            const r = await this.editor.fsRead(path, 'buffer')
            return { text: r.text, eol: r.eol, version: r.version, dirty: false }
          },
          glob: async (pattern, limit) => {
            const r = await this.editor.fsGlob(pattern, limit)
            return { files: r.files, truncated: r.truncated }
          },
        },
      })
      this.emit({
        type: 'context',
        turnId,
        budgetChars: built.stats.budgetChars,
        usedChars: built.stats.usedChars,
        items: built.stats.items,
        skipped: built.stats.skipped,
        references: built.stats.references,
      })
      session.messages.push({ role: 'user', content: built.message })
      await this.persistSession(session)

      permission = new PermissionEngine({
        workspaceRoots: this.requireInit().workspaceRoots,
        mode: session.mode,
        policy: this.requireInit().policy,
        policySource: this.requireInit().policySource,
        policyPath: this.requireInit().policyPath,
      })
      this.activePermissions.add(permission)
      const tools = new ToolLayer(
        this.editor,
        permission,
        new PermissionBroker(this.peer),
        this.index,
        {
          autoDiagnostics: this.requireInit().capabilities.diagnostics === true,
          terminalSecrets: () => this.providers.secretValues(),
        },
      )
      const checkpoint = new TurnCheckpoint(
        this.editor,
        turnId,
        this.requireInit().capabilities.checkpoint,
        (info) =>
          this.emit({
            type: 'checkpoint',
            turnId,
            filesChanged: info.filesChanged,
            added: info.added,
            removed: info.removed,
          }),
      )
      let stopReason: 'endTurn' | 'cancelled' | 'error' | 'maxSteps' | 'loopDetected' = 'endTurn'
      const totals = { input: 0, output: 0, cacheRead: 0 }
      let sawUsage = false
      const repeat = new Map<string, number>()

      /** 端点明确拒收 tools 时降级为纯对话（只降一次），并把这件事如实告诉用户 */
      let useTools = true
      const smallWindow = isSmallContext(resolved.caps.maxContext)
      const baseSystemPrompt = systemPrompt(this.requireInit())
      const systemContent = smallWindow
        ? baseSystemPrompt +
          '\n\n注意：当前模型上下文窗口较小，请小步推进：每次只读/改必要的文件，工具结果可能被截断，需要准确内容时重新读取。'
        : baseSystemPrompt

      for (let step = 1; ; step++) {
        if (signal.aborted) {
          stopReason = 'cancelled'
          break
        }
        if (step > MAX_TOOL_STEPS) {
          stopReason = 'maxSteps'
          this.emit({
            type: 'error',
            turnId,
            code: 'INTERNAL',
            retryable: false,
            detail: `本轮已执行 ${MAX_TOOL_STEPS} 步工具调用，强制停止`,
            hint: '把任务拆小，或明确告诉模型分几步做',
          })
          break
        }

        // 历史超预算时先压缩最老的完整轮次；最近几轮原样保留。
        // 小上下文模型额外把历史工具结果截短（只影响发出去的副本/压缩后的历史，不丢工具配对）。
        const historyInput = smallWindow
          ? clipToolResults(session.messages, SMALL_WINDOW_TOOL_RESULT_CHARS)
          : session.messages
        const compacted = compactHistory(historyInput, session.summary, {
          budgetChars: historyBudgetForModel(resolved.caps.maxContext),
        })
        let historyForRequest = compacted.messages
        if (compacted.changed) {
          let finalSummary = compacted.summary
          let summaryChars = compacted.summaryChars
          let afterChars = compacted.afterChars
          const summaryTarget = this.providers.resolveSummary()
          if (summaryTarget && compacted.droppedMessages.length > 0 && compacted.summary !== '') {
            const generated = await this.summarizeHistory(summaryTarget, compacted.summary, signal)
            if (generated !== null) {
              finalSummary = mergeSummary('', generated, MAX_SUMMARY_CHARS)
              summaryChars = finalSummary.length
              afterChars =
                finalSummary.length + compacted.messages.reduce((n, m) => n + messageChars(m), 0)
            }
          }
          session.messages = compacted.messages
          session.summary = finalSummary
          await this.persistSession(session)
          this.emit({
            type: 'compaction',
            turnId,
            beforeChars: compacted.beforeChars,
            afterChars,
            summarizedMessages: compacted.summarizedMessages,
            summaryChars,
          })
        }
        historyForRequest = compacted.messages

        const allowedTools = effectivePolicyTools(this.requireInit().policy)
        const toolDefs: ToolDef[] = TOOL_CATALOG.filter((t) => allowedTools.includes(t.name)).map((t) => ({
          type: 'function' as const,
          function: { name: t.name, description: t.description, parameters: t.params },
        }))
        let assistant = ''
        const calls = new Map<number, { id: string; name: string; args: string }>()
        const options = {
          baseUrl: resolved.baseUrl,
          apiKey: resolved.apiKey,
          model: resolved.model,
          messages: [
            { role: 'system' as const, content: systemContent },
            ...(session.summary !== '' ? [summarySystemMessage(session.summary)] : []),
            ...historyForRequest,
          ],
          signal,
          network: this.getNetwork(),
          maxTokens: resolved.caps.maxOutput,
          ...(useTools ? { tools: toolDefs } : {}),
        }
        try {
          const stream =
            resolved.provider === 'anthropic' ? streamAnthropicChat(options) : streamChat(options)
          // 有些兼容端点在收到 tools 时直接 4xx。这时不该让整轮对话失败：
          // 关掉工具重问一次，并明确告知"本轮没有工具可用"。
          for await (const chunk of stream) {
            if (chunk.reasoning) {
              this.emit({ type: 'reasoning', turnId, partId: nextPartId(), part: chunk.reasoning })
            }
            if (chunk.text) {
              assistant += chunk.text
              this.emit({ type: 'text', turnId, partId: nextPartId(), part: chunk.text })
            }
            if (chunk.toolCalls) {
              for (const delta of chunk.toolCalls) accumulateCall(calls, delta)
            }
            if (chunk.usage) {
              sawUsage = true
              totals.input += chunk.usage.input
              totals.output += chunk.usage.output
              totals.cacheRead += chunk.usage.cacheRead
            }
            if (chunk.finishReason === 'length') {
              this.emit({
                type: 'error',
                turnId,
                code: 'PROVIDER_CONTEXT_OVERFLOW',
                retryable: true,
                detail: '输出达到 max_tokens 上限被截断',
                hint: '让模型分步输出，或换 maxOutput 更大的模型',
              })
            }
          }
        } catch (err) {
          if (useTools && assistant === '' && calls.size === 0 && isToolsRejected(err)) {
            useTools = false
            step -= 1 // 降级重试不算新的一步
            this.emit({
              type: 'error',
              turnId,
              code: 'INTERNAL',
              retryable: false,
              detail: `端点不接受工具调用参数（${err instanceof Error ? err.message : String(err)}），本轮已降级为纯对话`,
              hint: '换一个支持 function calling 的模型，或继续用纯对话模式',
            })
            continue
          }
          throw err
        }

        if (calls.size === 0) {
          // 模型没有要工具：这一轮就是最终回答
          session.messages.push({ role: 'assistant', content: assistant })
          await this.persistSession(session)
          break
        }

        // 带工具调用的 assistant 消息必须原样进历史，否则下一轮模型看不到自己调过什么
        const ordered = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c)
        const toolCalls: ToolCall[] = ordered.map((c) => ({
          id: c.id,
          type: 'function' as const,
          function: { name: c.name, arguments: c.args },
        }))
        session.messages.push({
          role: 'assistant',
          content: assistant === '' ? null : assistant,
          tool_calls: toolCalls,
        })
        await this.persistSession(session)

        for (const call of ordered) {
          const args = parseToolArgs(call.args)
          const key = `${call.name}:${JSON.stringify(args ?? call.args)}`
          const seen = (repeat.get(key) ?? 0) + 1
          repeat.set(key, seen)
          if (seen > LOOP_REPEAT_LIMIT) {
            stopReason = 'loopDetected'
            this.emit({
              type: 'error',
              turnId,
              code: 'LOOP_DETECTED',
              retryable: false,
              detail: `同一调用重复 ${seen} 次：${call.name} ${key.slice(0, 120)}`,
              hint: '模型在原地打转，已停止本轮',
            })
            break
          }

          const spec = TOOL_CATALOG.find((t) => t.name === call.name)
          const risk = spec?.risk ?? 'read'
          const mutates = spec?.mutates === true
          this.emit({
            type: 'toolCall',
            turnId,
            callId: call.id,
            tool: call.name,
            argsPreview: previewArgs(args ?? call.args),
            risk,
            status: 'pending',
          })

          if (!isKnownTool(call.name)) {
            const outcome = {
              status: 'failed' as const,
              error: `未知工具：${call.name}`,
            }
            session.messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify({ error: outcome.error }),
            })
            this.emit({
              type: 'toolCall',
              turnId,
              callId: call.id,
              tool: call.name,
              argsPreview: previewArgs(args ?? call.args),
              risk,
              status: 'failed',
              resultPreview: outcome.error,
            })
            continue
          }

          const startedAt = Date.now()
          if (args === null) {
            const outcome: ToolOutcome = {
              status: 'failed',
              preview: '参数不是合法 JSON',
              error: '参数不是合法 JSON',
              risk,
            }
            this.emitToolOutcome(turnId, call.id, call.name, outcome, startedAt, null)
            session.messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify({ error: outcome.error, hint: 'arguments 必须是 JSON 对象' }),
            })
            continue
          }

          // 状态必须按真实时序推进：等人批准时不能先显示"执行中"
          const emitStatus = (status: 'awaitingApproval' | 'approved' | 'running'): void => {
            this.emit({
              type: 'toolCall',
              turnId,
              callId: call.id,
              tool: call.name,
              argsPreview: previewArgs(args),
              risk,
              status,
            })
          }

          // 会改文件的工具：先确保有回滚点。建不出来就**不写**（fail closed），
          // 而不是"先写下去、回滚以后再说"——那时已经晚了。
          if (mutates) {
            try {
              await checkpoint.beforeWrite()
            } catch (err) {
              const detail = err instanceof CheckpointError ? err.message : (err as Error).message
              const outcome: ToolOutcome = { status: 'failed', preview: detail, error: detail, risk }
              this.emitToolOutcome(turnId, call.id, call.name, outcome, startedAt, args)
              session.messages.push({
                role: 'tool',
                tool_call_id: call.id,
                content: toolResultContent(outcome),
              })
              continue
            }
          }

          const outcome = await tools.invoke({
            tool: call.name,
            args,
            turnId,
            callId: call.id,
            onAsk: () => emitStatus('awaitingApproval'),
            onApproved: () => emitStatus('approved'),
            onStart: () => emitStatus('running'),
            signal,
          })

          this.emitToolOutcome(turnId, call.id, call.name, outcome, startedAt, args)
          session.messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: toolResultContent(outcome),
          })
        }

        await this.persistSession(session)
        if (stopReason !== 'endTurn') break
      }

      // 取消也要 settle：那之前可能已经写进去几个文件了
      const settleError = await checkpoint.settle()
      if (settleError) {
        this.emit({
          type: 'error',
          turnId,
          code: 'INTERNAL',
          retryable: false,
          detail: `写入已完成，但没能记下"写完之后"的快照：${settleError}`,
          hint: '回滚这份快照时会把所有差异当冲突，不会擅自覆盖你的文件',
        })
      }

      if (stopReason === 'cancelled') {
        this.emit({ type: 'turnEnd', turnId, stopReason: 'cancelled' })
        return
      }

      if (sawUsage) {
        this.emit({
          type: 'tokenUsage',
          turnId,
          input: totals.input,
          output: totals.output,
          cacheRead: totals.cacheRead,
          cacheWrite: 0,
          costUsd: estimateCost({ pricing: resolved.pricing }, totals),
        })
      }

      this.emit({ type: 'turnEnd', turnId, stopReason })
    } catch (err) {
      if (err instanceof ProviderError) {
        if (err.code === 'CANCELLED') {
          this.emit({ type: 'turnEnd', turnId, stopReason: 'cancelled' })
          return
        }
        this.emit({
          type: 'error',
          turnId,
          code: err.code,
          retryable: err.retryable,
          detail: err.message,
          hint: err.hint,
        })
        this.emit({ type: 'turnEnd', turnId, stopReason: 'error' })
        return
      }
      const e = err as Error
      this.emit({
        type: 'error',
        turnId,
        code: 'INTERNAL',
        retryable: false,
        detail: e.message,
      })
      this.emit({ type: 'turnEnd', turnId, stopReason: 'error' })
    } finally {
      this.inflight.delete(turnId)
      if (permission !== undefined) this.activePermissions.delete(permission)
    }
  }

  /**
   * 可选的摘要路由：用配置的小/本地模型把压缩摘要再浓缩一遍。
   * 只负责返回文本；调用失败返回 null，由调用方回退确定性摘要（不能因为摘要失败让整轮断掉）。
   */
  private async summarizeHistory(
    target: ResolvedProvider,
    source: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    const maxContext = target.caps.maxContext > 0 ? target.caps.maxContext : 32_000
    const maxInput = Math.max(2_000, Math.min(12_000, Math.floor(maxContext * 4 * 0.5)))
    const clipped = source.length > maxInput ? source.slice(source.length - maxInput) : source
    const options = {
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      model: target.model,
      messages: [
        {
          role: 'system' as const,
          content:
            '你是对话摘要助手。把给定的会话摘要压缩成简洁的中文要点，保留用户目标、已修改文件、' +
            '工具结论、失败/未完成事项；不要编造摘要里没有内容；只输出摘要正文。',
        },
        { role: 'user' as const, content: clipped },
      ],
      signal,
      network: this.getNetwork(),
      maxTokens: Math.min(1024, target.caps.maxOutput > 0 ? target.caps.maxOutput : 1024),
    }
    let out = ''
    try {
      const stream =
        target.provider === 'anthropic' ? streamAnthropicChat(options) : streamChat(options)
      for await (const chunk of stream) {
        if (chunk.text) out += chunk.text
      }
    } catch (err) {
      if (err instanceof ProviderError && err.code === 'CANCELLED') throw err
      return null
    }
    const text = out.trim()
    return text === '' ? null : text
  }

  /** 单次工具结果 → toolCall 事件的终态（done / denied / failed） */
  private emitToolOutcome(
    turnId: string,
    callId: string,
    tool: string,
    outcome: ToolOutcome,
    startedAt: number,
    args: Record<string, unknown> | null,
  ): void {
    const base = {
      type: 'toolCall' as const,
      turnId,
      callId,
      tool,
      argsPreview: previewArgs(args),
      risk: outcome.risk,
      durationMs: Date.now() - startedAt,
    }
    if (outcome.status === 'done') {
      this.emit({ ...base, status: 'done', resultPreview: outcome.preview })
    } else if (outcome.status === 'denied') {
      this.emit({ ...base, status: 'denied', resultPreview: outcome.reason })
    } else {
      this.emit({ ...base, status: 'failed', resultPreview: outcome.error })
    }
  }

  private sessionCancel(rawParams: unknown): { ok: boolean; cancelled: boolean } {
    const parsed = CancelParams.safeParse(rawParams ?? {})
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'session/cancel 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const { turnId } = parsed.data
    if (turnId) {
      const controller = this.inflight.get(turnId)
      if (!controller) return { ok: true, cancelled: false }
      controller.abort()
      return { ok: true, cancelled: true }
    }
    // 没指定 turn：把该会话所有在跑的轮次都停掉（UI 的"停止"按钮点击时常拿不到 turnId）
    let any = false
    for (const controller of this.inflight.values()) {
      controller.abort()
      any = true
    }
    return { ok: true, cancelled: any }
  }

  private providerConfigure(rawParams: unknown): ProviderConfigureResult {
    const parsed = ProviderConfigureParams.safeParse(rawParams)
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'provider/configure 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const result = this.providers.configure(parsed.data)
    // 日志只记"配了谁、有没有 key"，绝不回显 key 本身
    process.stderr.write(
      `[core] provider 配置: ${result.entry.provider} baseUrl=${result.entry.baseUrl} ` +
        `hasApiKey=${result.entry.hasApiKey}\n`,
    )
    this.syncEmbeddingProvider()
    return result
  }

  private syncEmbeddingProvider(): void {
    const resolved = this.providers.resolveEmbedding()
    if (resolved === null) {
      this.index.setEmbedding(undefined)
      return
    }
    if ('error' in resolved) {
      process.stderr.write(`[core] 语义索引未启用：${resolved.error}（${resolved.hint}）\n`)
      this.index.setEmbedding(undefined, `${resolved.error}（${resolved.hint}）`)
      return
    }
    this.index.setEmbedding(
      new HttpEmbeddingProvider({
        providerId: resolved.provider,
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        model: resolved.model,
        network: this.getNetwork(),
      }),
    )
    process.stderr.write(
      `[core] 语义索引已配置: provider=${resolved.provider} model=${resolved.model}\n`,
    )
  }

  private async providerProbe(rawParams: unknown): Promise<ProviderProbeResult> {
    const parsed = ProviderProbeParams.safeParse(rawParams ?? {})
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'provider/probe 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const resolved = this.providers.resolve(parsed.data.model)
    if ('error' in resolved) {
      throw new RpcError(RpcErrorCodes.invalidParams, resolved.error, { hint: resolved.hint })
    }

    const started = Date.now()
    let reply = ''
    try {
      // 只用 1 个 token：探测要便宜，不能拿用户的钱包做连通性测试
      const probeOptions = {
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        model: resolved.model,
        messages: [{ role: 'user' as const, content: 'ping' }],
        network: this.getNetwork(),
        maxTokens: 1,
      }
      const probeStream =
        resolved.provider === 'anthropic' ? streamAnthropicChat(probeOptions) : streamChat(probeOptions)
      for await (const chunk of probeStream) {
        if (chunk.text) reply += chunk.text
      }
    } catch (err) {
      if (err instanceof ProviderError) {
        const code =
          err.code === 'PROVIDER_AUTH' ? RpcErrorCodes.invalidParams : RpcErrorCodes.internalError
        throw new RpcError(code, `${err.code}: ${err.message}`, {
          hint: err.hint,
          retryable: err.retryable,
        })
      }
      throw err
    }

    return { ok: true, model: resolved.model, latencyMs: Date.now() - started, reply }
  }

  private async shutdown(): Promise<{ ok: true }> {
    // 退出前把排队中的会话存档与索引缓存写完，否则重启后会丢失
    await Promise.all([...this.persistChains.values()])
    await this.index.flushPersistence()
    // 先回响应再退出，避免壳看到「连接断开但没收到 ack」
    const peer = this.peer
    setTimeout(() => {
      peer.dispose()
      process.exit(0)
    }, 50)
    return { ok: true }
  }

  private emit(evt: Event): void {
    this.peer.notify(Methods.event, evt)
  }
}

// ── 工具调用的零碎处理 ────────────────────────────────────

function accumulateCall(
  calls: Map<number, { id: string; name: string; args: string }>,
  delta: ToolCallDelta,
): void {
  const current = calls.get(delta.index) ?? { id: '', name: '', args: '' }
  if (delta.id && current.id === '') current.id = delta.id
  if (delta.name) current.name += delta.name
  if (delta.argumentsDelta) current.args += delta.argumentsDelta
  calls.set(delta.index, current)
}

/** 模型给的 arguments 是字符串，解析失败必须如实失败，不能猜 */
function parseToolArgs(raw: string): Record<string, unknown> | null {
  if (raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * 端点是不是明确拒收了 tools 参数？
 * 只在 400/422 这种"请求体不被接受"上判——500/超时/限流都不该降级，
 * 那些重试或换模型能解决，降级只会把真问题藏起来。
 */
function isToolsRejected(err: unknown): boolean {
  return (
    err instanceof ProviderError &&
    (err.status === 400 || err.status === 422) &&
    /tool|function/i.test(err.message)
  )
}

function isKnownTool(name: string): name is (typeof TOOL_CATALOG)[number]['name'] {
  return TOOL_CATALOG.some((t) => t.name === name)
}

const MAX_ARGS_PREVIEW = 200

function previewArgs(args: Record<string, unknown> | string | null): string {
  const text = typeof args === 'string' ? args : JSON.stringify(args)
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length <= MAX_ARGS_PREVIEW ? oneLine : `${oneLine.slice(0, MAX_ARGS_PREVIEW)}…`
}

/**
 * 工具结果回灌给模型的格式。
 * 失败与拒绝也要明确写出来——模型看到"被拒绝"才会换个做法，
 * 看到空字符串只会沉默地再试一次。
 */
function toolResultContent(outcome: ToolOutcome): string {
  if (outcome.status === 'done') return JSON.stringify(outcome.result)
  if (outcome.status === 'denied') {
    return JSON.stringify({ error: 'denied', reason: outcome.reason, ruleHits: outcome.ruleHits })
  }
  return JSON.stringify({ error: outcome.error })
}
