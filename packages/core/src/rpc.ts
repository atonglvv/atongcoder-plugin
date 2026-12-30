// 双向 JSON-RPC 对端。
//
// 「双向」是这套架构的关键：壳调 Core（initialize / session/prompt），
// Core 也调壳（request/editor / request/permission）。
// 所以这里不是「服务端」，而是「对端」——两边的 id 空间独立。

import {
  encodeFrame,
  FrameDecoder,
  RpcErrorCodes,
  type JsonRpcId,
  type RpcErrorObject,
} from '@vibecoding/protocol'

import type { Readable, Writable } from 'node:stream'

export type RequestHandler = (params: unknown, method: string) => Promise<unknown> | unknown
export type NotificationHandler = (params: unknown, method: string) => void

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message)
    this.name = 'RpcError'
  }
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (err: RpcError) => void
  timer: ReturnType<typeof setTimeout> | undefined
}

export interface PeerOptions {
  input: Readable
  output: Writable
  /** 反向调用（Core → 壳）的默认超时。壳卡住时必须能失败，不能永久挂起。 */
  callTimeoutMs?: number
  /** 未捕获的协议层错误出口，默认写 stderr */
  onFatal?: (err: Error) => void
}

export class Peer {
  private readonly decoder = new FrameDecoder()
  private readonly pending = new Map<JsonRpcId, PendingCall>()
  private nextId = 1
  private closed = false

  private requestHandler: RequestHandler | undefined
  private notificationHandler: NotificationHandler | undefined

  constructor(private readonly opts: PeerOptions) {
    opts.input.on('data', (chunk: Buffer | string) => {
      this.onData(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk)
    })
    opts.input.on('end', () => this.onClose())
    opts.input.on('error', (err: Error) => this.fatal(err))
  }

  onRequest(handler: RequestHandler): void {
    this.requestHandler = handler
  }

  onNotification(handler: NotificationHandler): void {
    this.notificationHandler = handler
  }

  /**
   * Core → 壳 的请求，等待对端响应。
   * `opts.timeoutMs` 用于「等人」这类天然更慢的往返（审批），不能套用默认 60s。
   */
  call(method: string, params: unknown, opts?: { timeoutMs?: number }): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new RpcError(RpcErrorCodes.peerUnavailable, '对端已关闭'))
    }
    const id = this.nextId++
    const timeoutMs = opts?.timeoutMs ?? this.opts.callTimeoutMs ?? 60_000

    return new Promise<unknown>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id)
              reject(new RpcError(RpcErrorCodes.timeout, `调用 ${method} 超时（${timeoutMs}ms）`))
            }, timeoutMs)
          : undefined

      this.pending.set(id, { resolve, reject, timer })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return
    this.write(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params })
  }

  respondResult(id: JsonRpcId, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result })
  }

  respondError(id: JsonRpcId, error: RpcErrorObject): void {
    this.write({ jsonrpc: '2.0', id, error })
  }

  dispose(): void {
    this.closed = true
    for (const [, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer)
      p.reject(new RpcError(RpcErrorCodes.peerUnavailable, 'Core 正在关闭'))
    }
    this.pending.clear()
  }

  // ── 内部 ──────────────────────────────────────────────

  private write(message: unknown): void {
    try {
      this.opts.output.write(Buffer.from(encodeFrame(message)))
    } catch (err) {
      this.fatal(err as Error)
    }
  }

  private onData(chunk: Uint8Array): void {
    let messages: unknown[]
    try {
      messages = this.decoder.push(chunk)
    } catch (err) {
      // 帧层错误无法恢复：管道已错位，只能致命退出，让壳重启 Core。
      this.fatal(err as Error)
      return
    }
    for (const raw of messages) {
      void this.dispatch(raw)
    }
  }

  private dispatch(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) {
      this.respondError(0, {
        code: RpcErrorCodes.invalidRequest,
        message: '消息不是对象',
      })
      return
    }
    const msg = raw as Record<string, unknown>
    const hasId = 'id' in msg && msg['id'] !== undefined

    // 响应（对端回应我们的反向调用）
    if (!('method' in msg) && hasId) {
      this.settle(msg)
      return
    }

    if (typeof msg['method'] !== 'string') {
      this.respondError(hasId ? (msg['id'] as JsonRpcId) : 0, {
        code: RpcErrorCodes.invalidRequest,
        message: '缺少 method',
      })
      return
    }

    const method = msg['method']
    const params = msg['params']

    if (!hasId) {
      // 通知：不回应
      try {
        this.notificationHandler?.(params, method)
      } catch (err) {
        this.fatal(err as Error)
      }
      return
    }

    const id = msg['id'] as JsonRpcId
    const handler = this.requestHandler
    if (!handler) {
      this.respondError(id, {
        code: RpcErrorCodes.methodNotFound,
        message: `未注册任何请求处理器（method=${method}）`,
      })
      return
    }

    Promise.resolve()
      .then(() => handler(params, method))
      .then(
        (result) => this.respondResult(id, result ?? null),
        (err: unknown) => {
          if (err instanceof RpcError) {
            this.respondError(id, { code: err.code, message: err.message, data: err.data })
          } else {
            const e = err as Error
            this.respondError(id, {
              code: RpcErrorCodes.internalError,
              message: e?.message ?? String(err),
            })
          }
        },
      )
  }

  private settle(msg: Record<string, unknown>): void {
    const id = msg['id'] as JsonRpcId
    const p = this.pending.get(id)
    if (!p) return // 已超时或未知 id：忽略，不视为致命
    this.pending.delete(id)
    if (p.timer) clearTimeout(p.timer)

    const err = msg['error'] as RpcErrorObject | undefined
    if (err) {
      p.reject(new RpcError(err.code, err.message, err.data))
    } else {
      p.resolve(msg['result'])
    }
  }

  private onClose(): void {
    this.dispose()
  }

  private fatal(err: Error): void {
    if (this.opts.onFatal) this.opts.onFatal(err)
    else process.stderr.write(`[core] 致命错误: ${err.stack ?? err.message}\n`)
  }
}