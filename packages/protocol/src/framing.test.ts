import { describe, expect, it } from 'vitest'

import { FrameDecoder, FrameError, encodeFrame, MAX_FRAME_BYTES } from './framing.js'

describe('帧编解码', () => {
  it('单帧往返', () => {
    const msg = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { a: 1 } }
    const d = new FrameDecoder()
    const out = d.push(encodeFrame(msg))
    expect(out).toEqual([msg])
    expect(d.pending).toBe(0)
  })

  it('按字节逐字节喂入也能还原（半包状态机）', () => {
    const msg = { jsonrpc: '2.0', method: 'event', params: { text: '你好' } }
    const bytes = encodeFrame(msg)
    const d = new FrameDecoder()
    const got: unknown[] = []
    for (const b of bytes) got.push(...d.push(new Uint8Array([b])))
    expect(got).toEqual([msg])
  })

  it('一次喂入多帧全部解出', () => {
    const a = { id: 1 }
    const b = { id: 2 }
    const merged = new Uint8Array([...encodeFrame(a), ...encodeFrame(b)])
    const d = new FrameDecoder()
    expect(d.push(merged)).toEqual([a, b])
  })

  it('body 内含换行与多字节字符不破坏切分', () => {
    const msg = { patch: 'line1\nline2\r\nline3', emoji: '🎉🧪' }
    const d = new FrameDecoder()
    expect(d.push(encodeFrame(msg))).toEqual([msg])
  })

  it('缺少 Content-Length 头报 badHeader', () => {
    const d = new FrameDecoder()
    const bad = new TextEncoder().encode('X-Foo: 1\r\n\r\n{}')
    expect(() => d.push(bad)).toThrow(FrameError)
  })

  it('超长 Content-Length 报 tooLarge 且不分配内存', () => {
    const d = new FrameDecoder()
    const bad = new TextEncoder().encode(`Content-Length: ${MAX_FRAME_BYTES + 1}\r\n\r\n`)
    try {
      d.push(bad)
      expect.unreachable('应当抛错')
    } catch (e) {
      expect(e).toBeInstanceOf(FrameError)
      expect((e as FrameError).kind).toBe('tooLarge')
    }
  })

  it('半包时不吐消息且保留残留字节', () => {
    const bytes = encodeFrame({ id: 7 })
    const d = new FrameDecoder()
    expect(d.push(bytes.subarray(0, 5))).toEqual([])
    expect(d.pending).toBe(5)
    expect(d.push(bytes.subarray(5))).toEqual([{ id: 7 }])
    expect(d.pending).toBe(0)
  })
})