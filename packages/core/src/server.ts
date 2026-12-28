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
  InitializeParams,
  InitializeResult,
  Methods,
  PromptParams,
  RpcErrorCodes,
  SessionCreateParams,
  SessionCreateResult,
  SUPPORTED_PROTOCOL_VERSIONS,
  PROTOCOL_VERSION,
  type Event,
} from '@vibecoding/protocol'

import { EditorGateway } from './editor-gateway.js'
import { RpcError, type Peer } from './rpc.js'
import { CORE_VERSION } from './version.js'

interface Session {
  id: string
  mode: 'plan' | 'act' | 'yolo'
  createdAt: string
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
        return { ok: true } // M0：无进行中的真实流，预留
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
    this.sessions.set(id, {
      id,
      mode: parsed.data.mode,
      createdAt: new Date().toISOString(),
    })
    return { sessionId: id, model: 'none', provider: 'none' }
  }

  private sessionPrompt(rawParams: unknown): { turnId: string } {
    const init = this.requireInit()
    const parsed = PromptParams.safeParse(rawParams)
    if (!parsed.success) {
      throw new RpcError(RpcErrorCodes.invalidParams, 'session/prompt 参数不合法', {
        issues: parsed.error.issues,
      })
    }
    const p = parsed.data
    if (!this.sessions.has(p.sessionId)) {
      throw new RpcError(RpcErrorCodes.invalidParams, `未知会话: ${p.sessionId}`)
    }

    const turnId = `turn_${++this.turnSeq}`

    // 立刻返回 turnId，正文走事件流（与最终协议一致）
    void this.runTurn(turnId, p.text, init)

    return { turnId }
  }

  /**
   * M0 的一轮：证明「Core 不碰 fs」这条约束在代码里真的成立。
   * 它没有直接读文件，而是反向调用壳去 stat 工作区根目录。
   */
  private async runTurn(turnId: string, text: string, init: InitState): Promise<void> {
    try {
      this.emit({ type: 'text', turnId, partId: 'p1', part: `收到：${text}\n` })

      const root = init.workspaceRoots[0]
      if (!root) {
        throw new Error('握手未提供 workspaceRoots')
      }

      this.emit({
        type: 'toolCall',
        turnId,
        callId: `call_${turnId}`,
        tool: 'editor.fsStat',
        argsPreview: root,
        risk: 'read',
        status: 'running',
      })

      const stat = await this.editor.fsStat(root)

      this.emit({
        type: 'toolCall',
        turnId,
        callId: `call_${turnId}`,
        tool: 'editor.fsStat',
        argsPreview: root,
        risk: 'read',
        status: stat.exists ? 'done' : 'failed',
        resultPreview: stat.exists
          ? `已确认存在（${stat.isDirectory ? '目录' : '文件'}）`
          : '路径不存在',
      })

      this.emit({
        type: 'text',
        turnId,
        partId: 'p2',
        part: stat.exists
          ? `\n✅ 反向调用链路可用：壳确认工作区存在（${init.platform}）。\n` +
            `M0 骨架打通：壳 → Core → 壳 → Core。\n`
          : `\n⚠️ 壳报告工作区不存在：${root}\n`,
      })

      this.emit({ type: 'turnEnd', turnId, stopReason: 'endTurn' })
    } catch (err) {
      const e = err as Error
      this.emit({
        type: 'error',
        turnId,
        code: 'INTERNAL',
        retryable: false,
        detail: e.message,
        hint: '检查壳的 request/editor 处理器是否覆盖 fs/stat',
      })
      this.emit({ type: 'turnEnd', turnId, stopReason: 'error' })
    }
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