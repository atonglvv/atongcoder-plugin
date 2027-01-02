// Anthropic 原生 Messages API 的流式客户端。
//
// 为什么单独写：Anthropic 不是 OpenAI 兼容协议——端点路径 `/v1/messages`、
// 鉴权头 `x-api-key` + `anthropic-version`、system 是顶层字段、工具结果是
// user 消息里的 `tool_result` 块、工具定义用 `input_schema`、流事件是
// `message_start` / `content_block_*` / `message_delta` / `message_stop`。
//
// 输出形状仍与 openai.ts 一致（StreamChunk），上层（server.ts、工具循环、
// 压缩、计费）完全不需要知道底下是哪家协议。

import type { ErrorCode } from '@vibecoding/protocol'

import { defaultNetworkTransport } from '../network.js'
import { ProviderError, isAbort, type StreamChunk, type StreamOptions, type ToolCallDelta } from './openai.js'
import { SseParser } from './sse.js'

const ANTHROPIC_VERSION = '2023-06-01'

/** 拼接 Messages API 地址。baseUrl 可以是纯域名、带 /v1、或已经是 /v1/messages */
export function messagesUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  if (/\/v1\/messages$/.test(trimmed)) return trimmed
  if (/\/v1$/.test(trimmed)) return `${trimmed}/messages`
  return `${trimmed}/v1/messages`
}

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string }

interface AnthropicMessage {
  role: 'user' | 'assistant'
  content: AnthropicBlock[]
}

function parseInput(raw: string): Record<string, unknown> {
  if (raw.trim() === '') return {}
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // 历史里可能有非法参数；不能因此让整段请求失败，交给 tool_result 说明错误
  }
  return {}
}

/** 把内部 ChatMessage[] 翻译成 Anthropic 请求体（导出以便单测） */
export function toAnthropicRequest(opts: StreamOptions): Record<string, unknown> {
  const systemParts: string[] = []
  const messages: AnthropicMessage[] = []

  const append = (role: AnthropicMessage['role'], blocks: AnthropicBlock[]): void => {
    if (blocks.length === 0) return
    const last = messages[messages.length - 1]
    if (last && last.role === role) {
      last.content.push(...blocks)
    } else {
      messages.push({ role, content: blocks })
    }
  }

  for (const m of opts.messages) {
    if (m.role === 'system') {
      if (m.content !== null && m.content !== '') systemParts.push(m.content)
      continue
    }
    if (m.role === 'tool') {
      append('user', [
        { type: 'tool_result', tool_use_id: m.tool_call_id ?? '', content: m.content ?? '' },
      ])
      continue
    }
    if (m.role === 'user') {
      append('user', [{ type: 'text', text: m.content ?? '' }])
      continue
    }
    const blocks: AnthropicBlock[] = []
    if (m.content !== null && m.content !== '') blocks.push({ type: 'text', text: m.content })
    for (const call of m.tool_calls ?? []) {
      blocks.push({
        type: 'tool_use',
        id: call.id,
        name: call.function.name,
        input: parseInput(call.function.arguments),
      })
    }
    append('assistant', blocks)
  }

  const body: Record<string, unknown> = {
    model: opts.model,
    max_tokens: opts.maxTokens ?? 4_096,
    messages,
    stream: true,
  }
  if (systemParts.length > 0) body.system = systemParts.join('\n\n')
  if (opts.temperature !== undefined) body.temperature = opts.temperature
  if (opts.tools && opts.tools.length > 0) {
    body.tools = opts.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters,
    }))
    body.tool_choice =
      opts.toolChoice === 'none'
        ? { type: 'none' }
        : opts.toolChoice === 'required'
          ? { type: 'any' }
          : { type: 'auto' }
  }
  return body
}

/** 发起一次 Anthropic 流式对话，逐个产出与 OpenAI 适配层同形的增量块 */
export async function* streamAnthropicChat(opts: StreamOptions): AsyncGenerator<StreamChunk> {
  const body = toAnthropicRequest(opts)

  let res: Response
  try {
    res = await (opts.network ?? defaultNetworkTransport()).request(messagesUrl(opts.baseUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'anthropic-version': ANTHROPIC_VERSION,
        ...(opts.apiKey ? { 'x-api-key': opts.apiKey } : {}),
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    })
  } catch (err) {
    if (isAbort(err)) throw new ProviderError('CANCELLED', false, '请求已取消')
    throw new ProviderError(
      'PROVIDER_UNAVAILABLE',
      true,
      `无法连接模型端点：${errText(err)}`,
      '检查网络/代理设置，或确认 baseUrl 是否可达',
    )
  }

  if (!res.ok) throw await httpError(res)
  if (!res.body) {
    throw new ProviderError('PROVIDER_UNAVAILABLE', true, '端点返回了空响应体')
  }

  yield* readStream(res.body)
}

async function* readStream(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamChunk> {
  const parser = new SseParser()
  const decoder = new TextDecoder()
  const reader = body.getReader()
  let inputTokens = 0
  let cacheRead = 0
  let usageEmitted = false

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const text = decoder.decode(value, { stream: true })
      for (const ev of parser.push(text)) {
        for (const chunk of translateEvent(ev.event, ev.data, (u) => {
          inputTokens = u.input
          cacheRead = u.cacheRead
        }, (out) => {
          usageEmitted = true
          return { input: inputTokens, output: out, cacheRead }
        })) {
          if (chunk.done) {
            // 有些代理会丢掉 message_stop；收到 message_delta 后也补一份 usage
            yield chunk
            return
          }
          yield chunk
        }
      }
    }
    for (const ev of parser.flush()) {
      for (const chunk of translateEvent(ev.event, ev.data, (u) => {
        inputTokens = u.input
        cacheRead = u.cacheRead
      }, (out) => {
        usageEmitted = true
        return { input: inputTokens, output: out, cacheRead }
      })) {
        yield chunk
      }
    }
    if (!usageEmitted && inputTokens > 0) {
      yield { usage: { input: inputTokens, output: 0, cacheRead } }
    }
  } catch (err) {
    if (isAbort(err)) throw new ProviderError('CANCELLED', false, '请求已取消')
    throw err
  } finally {
    void reader.cancel().catch(() => {})
  }
}

function translateEvent(
  event: string,
  data: string,
  onStartUsage: (usage: { input: number; cacheRead: number }) => void,
  onDeltaUsage: (output: number) => { input: number; output: number; cacheRead: number },
): StreamChunk[] {
  if (data.trim() === '') return []
  let json: unknown
  try {
    json = JSON.parse(data)
  } catch {
    return []
  }
  const obj = json as Record<string, unknown>
  const type = typeof obj.type === 'string' ? obj.type : event

  if (type === 'message_start') {
    const message = (obj.message ?? {}) as Record<string, unknown>
    const usage = (message.usage ?? {}) as Record<string, unknown>
    onStartUsage({
      input: num(usage.input_tokens),
      cacheRead: num(usage.cache_read_input_tokens),
    })
    return []
  }
  if (type === 'content_block_start') {
    const block = (obj.content_block ?? {}) as Record<string, unknown>
    if (block.type === 'tool_use') {
      const delta: ToolCallDelta = {
        index: num(obj.index),
        argumentsDelta: '',
      }
      if (typeof block.id === 'string') delta.id = block.id
      if (typeof block.name === 'string') delta.name = block.name
      return [{ toolCalls: [delta] }]
    }
    return []
  }
  if (type === 'content_block_delta') {
    const delta = (obj.delta ?? {}) as Record<string, unknown>
    if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text !== '') {
      return [{ text: delta.text }]
    }
    if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking !== '') {
      return [{ reasoning: delta.thinking }]
    }
    if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string' && delta.partial_json !== '') {
      return [{ toolCalls: [{ index: num(obj.index), argumentsDelta: delta.partial_json }] }]
    }
    return []
  }
  if (type === 'message_delta') {
    const delta = (obj.delta ?? {}) as Record<string, unknown>
    const usage = (obj.usage ?? {}) as Record<string, unknown>
    const out: StreamChunk = {}
    if (typeof delta.stop_reason === 'string') {
      out.finishReason = delta.stop_reason === 'max_tokens' ? 'length' : 'stop'
    }
    if (usage.output_tokens !== undefined) {
      out.usage = onDeltaUsage(num(usage.output_tokens))
    }
    return Object.keys(out).length > 0 ? [out] : []
  }
  if (type === 'message_stop') {
    return [{ done: true }]
  }
  if (type === 'error') {
    const err = (obj.error ?? {}) as Record<string, unknown>
    const errType = typeof err.type === 'string' ? err.type : ''
    const message = typeof err.message === 'string' ? err.message : 'Anthropic 流返回错误'
    throw mapStreamError(errType, message)
  }
  return []
}

function mapStreamError(type: string, message: string): ProviderError {
  if (type === 'authentication_error' || type === 'permission_error') {
    return new ProviderError('PROVIDER_AUTH', false, `鉴权失败：${message}`)
  }
  if (type === 'rate_limit_error') {
    return new ProviderError('PROVIDER_RATE_LIMIT', true, `被限流：${message}`, '稍后重试')
  }
  if (type === 'overloaded_error') {
    return new ProviderError('PROVIDER_UNAVAILABLE', true, `服务过载：${message}`, '稍后重试')
  }
  if (type === 'invalid_request_error' && /context|token|too long|maximum/i.test(message)) {
    return new ProviderError('PROVIDER_CONTEXT_OVERFLOW', false, `上下文超长：${message}`)
  }
  return new ProviderError('PROVIDER_UNAVAILABLE', type === 'api_error', `模型端点报错：${message}`)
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
    return withStatus(new ProviderError(
      code,
      false,
      `额度不足（HTTP ${res.status}）：${detail}`,
      '账户余额/配额用尽：到提供方控制台充值，或换一个 key。重试无用',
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