// embedding.ts — L2 语义索引的 embedding 提供方抽象。
//
// 边界：
//   • Core 只发 HTTP 请求，不碰 fs，也不把密钥放到磁盘/日志里；请求走同一个 NetworkTransport
//   • 默认只支持 OpenAI 兼容的 `/embeddings` 协议；真实端点失败时由
//     CodeIndex 降级回 L1（词法）检索，不能把索引失败升级成对话失败
//   • 返回向量要逐项校验：数量、维度、有限数值。坏响应不进入索引

import { defaultNetworkTransport, type NetworkTransport } from '../network.js'

export interface EmbeddingProvider {
  /** 进缓存时用于识别“同一家提供方/同一模型”，变了就必须重建向量 */
  readonly id: string
  readonly model: string
  embed(texts: string[]): Promise<number[][]>
}

export interface HttpEmbeddingOptions {
  providerId: string
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs?: number
  network?: NetworkTransport
}

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_ERROR_BODY = 300

export function embeddingsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  if (/\/embeddings$/.test(trimmed)) return trimmed
  return `${trimmed}/embeddings`
}

function clip(text: string): string {
  return text.length > MAX_ERROR_BODY ? `${text.slice(0, MAX_ERROR_BODY)}…` : text
}

/** 上游错误体可能回显请求头；进日志/工具结果前必须抹掉密钥 */
function redact(text: string, secret: string): string {
  return secret === '' ? text : text.split(secret).join('***')
}

/** 端点指纹：同 provider/model 但换了 baseUrl 时，旧向量同样不可复用 */
function endpointFingerprint(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function validateVectors(raw: unknown, expectedCount: number): number[][] {
  if (typeof raw !== 'object' || raw === null) throw new Error('embeddings 响应不是 JSON 对象')
  const data = (raw as { data?: unknown }).data
  if (!Array.isArray(data) || data.length !== expectedCount) {
    throw new Error(`embeddings 响应条数不符：需要 ${expectedCount}，收到 ${Array.isArray(data) ? data.length : '未知'}`)
  }
  const out: Array<{ index: number; embedding: number[] }> = []
  const seen = new Set<number>()
  let dimensions = -1
  for (let i = 0; i < data.length; i++) {
    const item = data[i] as { embedding?: unknown; index?: unknown } | null
    const index = typeof item?.index === 'number' && Number.isInteger(item.index) ? item.index : i
    if (index < 0 || index >= expectedCount || seen.has(index)) {
      throw new Error('embeddings 响应 index 不合法或重复')
    }
    seen.add(index)
    const embedding = item?.embedding
    if (!Array.isArray(embedding) || embedding.length === 0) {
      throw new Error('embeddings 响应缺少向量')
    }
    if (embedding.length > 8192) throw new Error('embeddings 维度超过上限 8192')
    if (dimensions === -1) dimensions = embedding.length
    else if (embedding.length !== dimensions) throw new Error('embeddings 响应维度不一致')
    const values: number[] = []
    for (const value of embedding) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error('embeddings 响应包含非有限数值')
      }
      values.push(value)
    }
    out.push({ index, embedding: values })
  }
  out.sort((a, b) => a.index - b.index)
  return out.map((item) => item.embedding)
}

export class HttpEmbeddingProvider implements EmbeddingProvider {
  readonly id: string
  readonly model: string
  private readonly url: string
  private readonly apiKey: string
  private readonly timeoutMs: number
  private readonly network: NetworkTransport

  constructor(options: HttpEmbeddingOptions) {
    this.url = embeddingsUrl(options.baseUrl)
    // id 不带密钥，只带端点指纹；baseUrl 变化会让向量缓存失效
    this.id = `http:${options.providerId}#${endpointFingerprint(this.url)}`
    this.model = options.model
    this.apiKey = options.apiKey
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.network = options.network ?? defaultNetworkTransport()
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return []
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    let res: Response
    try {
      res = await this.network.request(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.apiKey === '' ? {} : { authorization: `Bearer ${this.apiKey}` }),
        },
        body: JSON.stringify({ model: this.model, input: texts }),
        signal: controller.signal,
      })
    } catch (err) {
      if (controller.signal.aborted) throw new Error(`embedding 请求超时（${this.timeoutMs}ms）`)
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(`embedding 请求失败：${redact(message, this.apiKey)}`)
    } finally {
      clearTimeout(timer)
    }

    if (!res.ok) {
      let body = ''
      try {
        // 先擦除密钥再截断：避免超长错误体把密钥截成半截后仍留在文本里
        body = clip(redact(await res.text(), this.apiKey))
      } catch {
        /* 错误响应体读不到时仍要报告 HTTP 状态 */
      }
      throw new Error(`embedding HTTP ${res.status}${body === '' ? '' : `: ${body}`}`)
    }
    let json: unknown
    try {
      json = await res.json()
    } catch {
      throw new Error('embedding 响应不是合法 JSON')
    }
    return validateVectors(json, texts.length)
  }
}