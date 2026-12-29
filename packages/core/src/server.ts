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
  InitializeParams,
  InitializeResult,
  Methods,
  PromptParams,
  ProviderConfigureParams,
  ProviderProbeParams,
  RpcErrorCodes,
  SessionCreateParams,
  SessionCreateResult,
  SUPPORTED_PROTOCOL_VERSIONS,
  PROTOCOL_VERSION,
  type ContextItem,
  type Event,
  type ProviderConfigureResult,
  type ProviderProbeResult,
} from '@vibecoding/protocol'

import { EditorGateway } from './editor-gateway.js'
import { ProviderRegistry } from './provider/registry.js'
import { ProviderError, streamChat, type ChatMessage } from './provider/openai.js'
import { composeUserMessage, estimateCost, systemPrompt } from './prompt.js'
import { RpcError, type Peer } from './rpc.js'
import { CORE_VERSION } from './version.js'

interface Session {
  id: string
  mode: 'plan' | 'act' | 'yolo'
  createdAt: string
  /** 会话内累积的对话历史（M1 先全量重放，不做裁剪） */
  messages: ChatMessage[]
  model: string
  provider: string
}

interface InitState {
  clientName: 'vscode' | 'jetbrains'
  platform: string
  workspaceRoots: string[]
  capabilities: {
    diffPreview: boolean
    terminal: boolean
    diagnostics: boolean
  }
}

export class AgentServer {
  private readonly editor: EditorGateway
  private readonly sessions = new Map<string, Session>()
  private init: InitState | undefined
  private sessionSeq = 0
  private turnSeq = 0
  private readonly providers = new ProviderRegistry()
  /** turnId → 取消句柄。取消必须真能中断网络流，不能只是打个标记 */
  private readonly inflight = new Map<string, AbortController>()

  constructor(private readonly peer: Peer) {
    this.editor = new EditorGateway(peer)
  }

  /** 统一入口：按 method 分发。未注册的方法返回 methodNotFound（不误报 success）。 */
  async handle(method: string, rawParams: unknown): Promise<unknown> {
    switch (method) {
      case Methods.initialize:
        return this.initialize(rawParams)
      case Methods.sessionCreate:
        return this.sessionCreate(rawParams)
      case Methods.sessionPrompt:
        return this.sessionPrompt(rawParams)
      case Methods.sessionCancel:
        return this.sessionCancel(rawParams)
      case Methods.providerList:
        return this.providers.list()
      case Methods.providerConfigure:
        return this.providerConfigure(rawParams)
      case Methods.providerProbe:
        return this.providerProbe(rawParams)
      case Methods.shutdown:
        return this.shutdown()
      default:
        throw new RpcError(RpcErrorCodes.methodNotFound, `未知方法: ${method}`)
    }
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

    this.init = {
      clientName: p.client.name,
      platform: p.client.platform,
      workspaceRoots: p.client.workspaceRoots,
      capabilities: {
        diffPreview: p.capabilities.diffPreview,
        terminal: p.capabilities.terminal,
        diagnostics: p.capabilities.diagnostics,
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

    // 握手成功后推一条通知，证明 Core → 壳 的通知通道已通（M0 验收项之一）
    this.emit({
      type: 'indexStatus',
      phase: 'idle',
      done: 0,
      total: 0,
      message: '索引未启用（M0 范围）',
    })

    return {
      protocolVersion: PROTOCOL_VERSION,
      coreVersion: CORE_VERSION,
      capabilities: this.coreCaps(),
      compatible: true,
    }
  }

  private coreCaps() {
    return {
      streaming: true,
      checkpoint: false, // M0 未实现，如实声明 false
      mcpServer: false,
      semanticIndex: false,
    }
  }

  // ── 会话 ──────────────────────────────────────────────

  private requireInit(): InitState {
    if (!this.init) {
      throw new RpcError(RpcErrorCodes.invalidRequest, '尚未 initialize，拒绝其它调用')
    }
    return this.init
  }

  private sessionCreate(rawParams: unknown): SessionCreateResult {
    this.requireInit()
    const parsed = SessionCreateParams.safeParse(rawParams ?? {})
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'session/create 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const id = `sess_${++this.sessionSeq}`
    const resolved = this.providers.resolve(parsed.data.model)
    // 没有可用模型时不拦着开会话：用户可能还没填 key，壳需要能创建会话再去设置里配。
    // 但要在返回值里如实写 none，别假装已选好模型。
    const model = 'error' in resolved ? 'none' : resolved.model
    const provider = 'error' in resolved ? 'none' : resolved.provider
    this.sessions.set(id, {
      id,
      mode: parsed.data.mode,
      createdAt: new Date().toISOString(),
      messages: [],
      model,
      provider,
    })
    return { sessionId: id, model, provider }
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
   * 这一轮没有工具调用、没有 Agent 循环——那是下一步。M1 这一步的验收标准是
   * 「一句话进去，字一个个出来，取消能真断」。所有失败路径都要有错误码，
   * 不能只有一个"失败了"，不然用户和我们都不知道该改哪儿。
   */
  private async runTurn(
    turnId: string,
    session: Session,
    text: string,
    context: ContextItem[],
    signal: AbortSignal,
  ): Promise<void> {
    let partSeq = 0
    const nextPartId = (): string => `p${++partSeq}`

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
      session.messages.push({ role: 'user', content: composeUserMessage(text, context) })

      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt(this.requireInit()) },
        ...session.messages,
      ]

      let assistant = ''
      let reasoning = ''
      let stopReason: 'endTurn' | 'cancelled' | 'error' = 'endTurn'
      let usage: { input: number; output: number; cacheRead: number } | undefined

      const stream = streamChat({
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        model: resolved.model,
        messages,
        signal,
        maxTokens: resolved.caps.maxOutput,
      })

      for await (const chunk of stream) {
        if (chunk.reasoning) {
          reasoning += chunk.reasoning
          this.emit({ type: 'reasoning', turnId, partId: nextPartId(), part: chunk.reasoning })
        }
        if (chunk.text) {
          assistant += chunk.text
          this.emit({ type: 'text', turnId, partId: nextPartId(), part: chunk.text })
        }
        if (chunk.usage) usage = chunk.usage
        if (chunk.finishReason === 'length') {
          // 被 max_tokens 截断：这不是正常结束，必须说出来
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

      session.messages.push({ role: 'assistant', content: assistant })

      if (usage) {
        this.emit({
          type: 'tokenUsage',
          turnId,
          input: usage.input,
          output: usage.output,
          cacheRead: usage.cacheRead,
          cacheWrite: 0,
          costUsd: estimateCost({ pricing: resolved.pricing }, usage),
        })
      }

      this.emit({ type: 'turnEnd', turnId, stopReason })
      void reasoning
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
    return result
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
      for await (const chunk of streamChat({
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        model: resolved.model,
        messages: [{ role: 'user', content: 'ping' }],
        maxTokens: 1,
      })) {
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

  private shutdown(): { ok: true } {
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