// 帧格式：LSP 风格的 Content-Length 头 + JSON body。
//
// 为什么不用 NDJSON：
//   1. JSON 字符串里可以合法包含 \n（多行补丁、文件内容），NDJSON 会被切碎
//   2. 带 Content-Length 后可以先把字节收齐再解析，避免半包状态机写错
//   3. Windows 上 \r\n 与 \n 混用不会影响（头部分隔固定为 \r\n\r\n）
//
// 线上字节布局：
//   Content-Length: 123\r\n\r\n{"jsonrpc":"2.0",...}
//
// Kotlin 侧必须实现同一套切分逻辑；两侧共用 packages/protocol/fixtures 的用例做契约测试。

export const FRAME_HEADER_NAME = 'Content-Length'
export const FRAME_HEADER_SEPARATOR = '\r\n\r\n'

/** 单帧上限。超过即视为协议错误，避免一个坏长度值把进程内存吃光。 */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024

export class FrameError extends Error {
  constructor(
    message: string,
    readonly kind: 'badHeader' | 'tooLarge' | 'invalidJson',
  ) {
    super(message)
    this.name = 'FrameError'
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: false })

/** 序列化一个消息对象为完整帧字节 */
export function encodeFrame(message: unknown): Uint8Array {
  const body = encoder.encode(JSON.stringify(message))
  const header = encoder.encode(`${FRAME_HEADER_NAME}: ${body.byteLength}${FRAME_HEADER_SEPARATOR}`)
  const out = new Uint8Array(header.byteLength + body.byteLength)
  out.set(header, 0)
  out.set(body, header.byteLength)
  return out
}

/**
 * 增量解码器。Feed 任意切分的字节块，吐出完整消息。
 *
 * 关键点：状态必须跨 chunk 保持。Node 的 stream 不保证一次 data 事件对应一帧。
 */
export class FrameDecoder {
  private buffer: Uint8Array = new Uint8Array(0)

  /** 推入字节，返回本次可完整解出的消息（可能 0 个或多个） */
  push(chunk: Uint8Array): unknown[] {
    this.buffer = concat(this.buffer, chunk)
    const messages: unknown[] = []

    for (;;) {
      const headerEnd = indexOf(this.buffer, FRAME_HEADER_SEPARATOR)
      if (headerEnd === -1) break

      const headerText = decoder.decode(this.buffer.subarray(0, headerEnd))
      const length = parseContentLength(headerText)

      const bodyStart = headerEnd + FRAME_HEADER_SEPARATOR.length
      if (this.buffer.byteLength - bodyStart < length) break // 半包，等下一块

      const body = this.buffer.subarray(bodyStart, bodyStart + length)
      const json = decoder.decode(body)
      this.buffer = this.buffer.subarray(bodyStart + length)

      try {
        messages.push(JSON.parse(json))
      } catch {
        throw new FrameError('帧体不是合法 JSON', 'invalidJson')
      }
    }

    return messages
  }

  /** 供测试断言用：当前残留的未消费字节数 */
  get pending(): number {
    return this.buffer.byteLength
  }
}

function parseContentLength(headerText: string): number {
  for (const line of headerText.split('\r\n')) {
    const idx = line.indexOf(':')
    if (idx === -1) continue
    const name = line.slice(0, idx).trim()
    if (name.toLowerCase() !== FRAME_HEADER_NAME.toLowerCase()) continue
    const raw = line.slice(idx + 1).trim()
    const value = Number(raw)
    if (!Number.isInteger(value) || value < 0) {
      throw new FrameError(`Content-Length 不是合法的非负整数: ${raw}`, 'badHeader')
    }
    if (value > MAX_FRAME_BYTES) {
      throw new FrameError(
        `Content-Length ${value} 超过上限 ${MAX_FRAME_BYTES}`,
        'tooLarge',
      )
    }
    return value
  }
  throw new FrameError(`缺少 ${FRAME_HEADER_NAME} 头: ${headerText}`, 'badHeader')
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b
  const out = new Uint8Array(a.byteLength + b.byteLength)
  out.set(a, 0)
  out.set(b, a.byteLength)
  return out
}

function indexOf(haystack: Uint8Array, needle: string): number {
  const n = encoder.encode(needle)
  const limit = haystack.byteLength - n.byteLength
  outer: for (let i = 0; i <= limit; i++) {
    for (let j = 0; j < n.byteLength; j++) {
      if (haystack[i + j] !== n[j]) continue outer
    }
    return i
  }
  return -1
}