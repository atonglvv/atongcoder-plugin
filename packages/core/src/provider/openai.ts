// OpenAI 兼容 /chat/completions 的流式客户端。
//
// 只做一件事：把 SSE 流翻译成我们的增量块。业务策略（重试、降级、成本）不在这里。
//
// 网络请求统一走 Core 的 NetworkTransport（见 network.ts）：企业代理、自签 CA 与
// strictSSL 必须显式可测，不能依赖全局 fetch 在各运行时里不同的代理实现。

import type { ErrorCode } from '@vibecoding/protocol'

import { defaultNetworkTransport, type NetworkTransport } from '../network.js'
import { chatCompletionsUrl } from './catalog.js'
import { SseParser } from './sse.js'

export interface ToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  /**
   * assistant 只发起工具调用时 content 会是 null——不是空串。
   * 用 '' 冒充会让部分端点把历史当成"说了句空话"，行为不稳定。
   */
  content: string | null
  tool_calls?: ToolCall[]
  tool_call_id?: string
}

/** 交给模型的工具定义（OpenAI function calling 的形状） */
export interface ToolDef {
  type: 'function'
  function: { name: string; description: string; parameters: Record<string, unknown> }
}

/** 流里的 tool_calls 是分片到达的：同一 index 的 name/arguments 要自己拼 */
export interface ToolCallDelta {
  index: number
  id?: string
  name?: string
  argumentsDelta?: string
}

export interface Usage {
  input: number
  output: number
  cacheRead: number
}

export interface StreamChunk {
  /** 正文增量（可能为空串：某些块只带 usage 或 finish_reason） */
  text?: string
  /** 思考链增量（DeepSeek reasoner 的 reasoning_content） */
  reasoning?: string
  /** 结束原因，通常是 'stop' / 'length' */
  finishReason?: string
  usage?: Usage
  /** 工具调用分片 */
  toolCalls?: ToolCallDelta[]
  /** 收到 [DONE] */
  done?: boolean
}

export class ProviderError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly retryable: boolean,
    message: string,
    readonly hint?: string,
    /** HTTP 状态码（有的话）。用来区分"端点明确不收这个请求体"与"端点挂了" */
    readonly status?: number,
  ) {
    super(message)
    this.name = 'ProviderError'
  }
}

export interface StreamOptions {
  baseUrl: string
  apiKey: string
  model: string
  messages: ChatMessage[]
  signal?: AbortSignal
  maxTokens?: number
  temperature?: number
  /** 非空时请求带上 tools；模型可能返回 tool_calls 而不是正文 */
  tools?: ToolDef[]
  toolChoice?: 'auto' | 'none' | 'required'
  /** 让服务端在最后一个块里带 usage；DeepSeek/OpenAI 都支持，不支持的端点会忽略 */
  includeUsage?: boolean
  /** 进程级网络配置；省略时使用环境变量兜底（CLI/单测） */
  network?: NetworkTransport
}

/** 发起一次流式对话，逐个产出增量。异常一律转成 ProviderError（带错误码）。 */
export async function* streamChat(opts: StreamOptions): AsyncGenerator<StreamChunk> {
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream: true,
  }
  if (opts.maxTokens !== undefined) body.max_tokens = opts.maxTokens
  if (opts.temperature !== undefined) body.temperature = opts.temperature
  if (opts.includeUsage !== false) body.stream_options = { include_usage: true }
  if (opts.tools && opts.tools.length > 0) {
    body.tools = opts.tools
    body.tool_choice = opts.toolChoice ?? 'auto'
  }

  let res: Response
  try {
    res = await (opts.network ?? defaultNetworkTransport()).request(chatCompletionsUrl(opts.baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    })
  } catch (err) {
    // 网络层失败：离线、DNS、证书、被代理拦。全部是可重试的，但要让人看懂发生了什么
    const msg = errText(err)
    if (isAbort(err)) throw new ProviderError('CANCELLED', false, '请求已取消')
    throw new ProviderError(
      'PROVIDER_UNAVAILABLE',
      true,
      `无法连接模型端点：${msg}`,
      '检查网络/代理设置，或确认 baseUrl 是否可达',
    )
  }

  if (!res.ok) {
    throw await httpError(res)
  }
  if (!res.body) {
    throw new ProviderError('PROVIDER_UNAVAILABLE', true, '端点返回了空响应体')
  }

  yield* readStream(res.body)
}

async function* readStream(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamChunk> {
  const parser = new SseParser()
  const decoder = new TextDecoder()
  const reader = body.getReader()
  let sawDone = false

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const text = decoder.decode(value, { stream: true })
      for (const ev of parser.push(text)) {
        const chunk = parseEvent(ev.data)
        if (chunk === null) continue
        if (chunk.done) {
          sawDone = true
          yield chunk
          return
        }
        yield chunk
      }
    }
    // 有些端点不发 [DONE] 就断流，补一次 flush 免得丢掉最后一条
    const tail = decoder.decode()
    if (tail) {
      for (const ev of parser.push(tail)) {
        const chunk = parseEvent(ev.data)
        if (chunk && !chunk.done) yield chunk
      }
    }
    for (const ev of parser.flush()) {
      const chunk = parseEvent(ev.data)
      if (chunk && !chunk.done) yield chunk
    }
    void sawDone
  } catch (err) {
    // 取消时 fetch body 会抛 AbortError；必须翻译成 CANCELLED，
    // 否则上层只能看到一个裸 DOMException，不知道该不该重试
    if (isAbort(err)) throw new ProviderError('CANCELLED', false, '请求已取消')
    throw err
  } finally {
    // 提前退出（取消 / 出错）时必须释放底层连接，否则 socket 会挂到进程退出
    void reader.cancel().catch(() => {})
  }
}

function parseEvent(data: string): StreamChunk | null {
  if (data === '[DONE]') return { done: true }
  if (data.trim() === '') return null

  let json: unknown
  try {
    json = JSON.parse(data)
  } catch {
    // 心跳或厂家自定义的非 JSON 事件：忽略而不是崩掉整条流
    return null
  }
  const obj = json as Record<string, unknown>

  const chunk: StreamChunk = {}
  const choices = obj.choices
  if (Array.isArray(choices) && choices.length > 0) {
    const choice = choices[0] as Record<string, unknown>
    const delta = (choice.delta ?? {}) as Record<string, unknown>
    if (typeof delta.content === 'string' && delta.content !== '') chunk.text = delta.content
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
      chunk.reasoning = delta.reasoning_content
    }
    if (typeof choice.finish_reason === 'string') chunk.finishReason = choice.finish_reason
    if (Array.isArray(delta.tool_calls)) {
      const calls: ToolCallDelta[] = []
      for (const raw of delta.tool_calls) {
        const c = raw as Record<string, unknown>
        const fn = (c.function ?? {}) as Record<string, unknown>
        const delta: ToolCallDelta = { index: num(c.index) }
        if (typeof c.id === 'string' && c.id !== '') delta.id = c.id
        if (typeof fn.name === 'string' && fn.name !== '') delta.name = fn.name
        if (typeof fn.arguments === 'string' && fn.arguments !== '') delta.argumentsDelta = fn.arguments
        calls.push(delta)
      }
      if (calls.length > 0) chunk.toolCalls = calls
    }
  }

  const usage = obj.usage as Record<string, unknown> | undefined
  if (usage && typeof usage === 'object') {
    chunk.usage = {
      input: num(usage.prompt_tokens),
      output: num(usage.completion_tokens),
      // DeepSeek 用它报"缓存命中"，OpenAI 用 prompt_tokens_details.cached_tokens
      cacheRead: num(usage.prompt_cache_hit_tokens) ||
        num((usage.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens),
    }
  }

  if (Object.keys(chunk).length === 0) return null
  return chunk
}

async function httpError(res: Response): Promise<ProviderError> {
  const detail = await safeBody(res)
  const code = mapStatus(res.status, detail)
  const withStatus = (err: ProviderError): ProviderError =>
    new ProviderError(err.code, err.retryable, err.message, err.hint, res.status)

  if (code === 'PROVIDER_AUTH') {
    return withStatus(new ProviderError(
      code,
      false,
      `鉴权失败（HTTP ${res.status}）：${detail}`,
      '检查 API Key 是否有效/是否填错端点。密钥只存在内存里，改完重新配置即可',
    ))
  }
  if (code === 'PROVIDER_RATE_LIMIT') {
    const retryAfter = res.headers.get('retry-after')
    return withStatus(new ProviderError(
      code,
      true,
      `被限流（HTTP ${res.status}）：${detail}`,
      retryAfter ? `服务端建议 ${retryAfter}s 后重试` : '稍后重试，或换更小的模型',
    ))
  }
  if (code === 'PROVIDER_QUOTA') {
    // 402 是"钱的问题"，不是"服务挂了"。混进 UNAVAILABLE 会让人误以为是暂时故障、
    // 反复重试——而重试一万次也不会变出余额。
    return withStatus(new ProviderError(
      code,
      false,
      `额度不足（HTTP ${res.status}）：${detail}`,
      '账户余额/配额用尽：到提供方控制台充值，或换一个 key 或端点。重试无用',
    ))
  }
  if (code === 'PROVIDER_CONTEXT_OVERFLOW') {
    return withStatus(new ProviderError(
      code,
      false,
      `上下文超长：${detail}`,
      '缩短上下文（少带文件/少带历史），或换上下文更大的模型',
    ))
  }
  return withStatus(new ProviderError(
    code,
    res.status >= 500,
    `模型端点返回 HTTP ${res.status}：${detail}`,
  ))
}

function mapStatus(status: number, detail: string): ErrorCode {
  if (status === 401 || status === 403) return 'PROVIDER_AUTH'
  if (status === 429) return 'PROVIDER_RATE_LIMIT'
  if (status === 402) return 'PROVIDER_QUOTA'
  if (status === 408 || status === 504 || status >= 500) return 'PROVIDER_UNAVAILABLE'
  if (status === 400 && /context|token|too long|maximum/i.test(detail)) {
    return 'PROVIDER_CONTEXT_OVERFLOW'
  }
  return 'PROVIDER_UNAVAILABLE'
}

async function safeBody(res: Response): Promise<string> {
  try {
    const text = await res.text()
    // 错误体可能很长（带整段请求回显），截断，别把日志塞爆
    return text.length > 600 ? `${text.slice(0, 600)}…` : text
  } catch {
    return '<无法读取响应体>'
  }
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

function errText(err: unknown): string {
  const e = err as { message?: string; cause?: { message?: string; code?: string } }
  const cause = e.cause?.message ?? e.cause?.code
  return cause ? `${e.message ?? 'fetch 失败'}（${cause}）` : (e.message ?? String(err))
}

export function isAbort(err: unknown): boolean {
  const e = err as { name?: string; code?: string }
  return e?.name === 'AbortError' || e?.code === 'ABORT_ERR'
}