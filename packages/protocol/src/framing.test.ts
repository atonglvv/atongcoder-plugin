import { describe, expect, it } from 'vitest'

import { FrameDecoder, FrameError, encodeFrame, MAX_FRAME_BYTES } from './framing.js'
import { EditorOp, ReadFileArgs, SearchFilesArgs, ToolSpec } from './index.js'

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
describe('新增只读编辑器 op（M1 · 工具层）', () => {
  it('fs/list 的深度与数量有默认值，且不会接受越界深度', () => {
    const ok = EditorOp.parse({ op: 'fs/list', path: 'src' })
    expect(ok).toMatchObject({ op: 'fs/list', path: 'src', depth: 1, limit: 200, includeHidden: false })
    expect(EditorOp.safeParse({ op: 'fs/list', path: 'src', depth: 9 }).success).toBe(false)
  })

  it('fs/search 默认按字面量、不区分大小写', () => {
    const parsed = EditorOp.parse({ op: 'fs/search', query: 'TODO' })
    expect(parsed).toMatchObject({ isRegex: false, caseSensitive: false, maxResults: 100 })
    expect(EditorOp.safeParse({ op: 'fs/search', query: '' }).success).toBe(false)
  })

  it('工具目录里的 risk 只能是协议定义的等级', () => {
    const specs = [
      { name: 'read_file', description: '读文件', risk: 'read', params: { type: 'object' } },
      { name: 'list_dir', description: '列目录', risk: 'read', params: { type: 'object' } },
      { name: 'search_files', description: '检索', risk: 'read', params: { type: 'object' } },
    ] as const
    for (const spec of specs) {
      expect(ToolSpec.safeParse(spec).success).toBe(true)
    }
    expect(
      ToolSpec.safeParse({ name: 'read_file', description: 'x', risk: 'harmless', params: {} }).success,
    ).toBe(false)
  })
})
