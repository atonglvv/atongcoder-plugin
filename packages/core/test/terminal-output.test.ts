import { describe, expect, it } from 'vitest'
import {
  sliceHeadBytes,
  sliceTailBytes,
  truncateOutput,
  truncationMarker,
} from '../src/terminal-output.js'

// 终端输出的展示级截断（纯逻辑）。这里守的是三条：
// ① 超上限时头尾都留（报错在尾、"我在跑什么"在头），中间插标记说清丢了多少字节
// ② 绝不超上限（包括标记自己的字节）
// ③ 多字节字符不许被切成乱码（UTF-8 边界）
describe('终端输出截断', () => {
  it('没超上限时原样返回，不标记截断', () => {
    const out = truncateOutput('hello\nworld', 1024)
    expect(out.text).toBe('hello\nworld')
    expect(out.truncated).toBe(false)
  })

  it('正好等于上限不算截断（别把"刚好装满"误报成丢过内容）', () => {
    const text = 'a'.repeat(100)
    const out = truncateOutput(text, 100)
    expect(out.truncated).toBe(false)
    expect(out.text).toBe(text)
  })

  it('超上限时头尾都留，并插上标明省略字节数的标记', () => {
    const text = `HEAD${'x'.repeat(5000)}TAIL`
    const out = truncateOutput(text, 1024)
    expect(out.truncated).toBe(true)
    expect(out.text.startsWith('HEAD')).toBe(true)
    expect(out.text.endsWith('TAIL')).toBe(true)
    expect(out.text).toContain('中间省略')
    expect(Buffer.byteLength(out.text, 'utf8')).toBeLessThanOrEqual(1024)
  })

  it('头尾预算按 25/75 分：尾部留得比头部多（报错在后）', () => {
    const text = `A${'m'.repeat(3000)}Z`
    const out = truncateOutput(text, 1000)
    const marker = truncationMarker(1)
    const idx = out.text.indexOf('… [输出被截断')
    expect(idx).toBeGreaterThan(0)
    const headBytes = Buffer.byteLength(out.text.slice(0, idx), 'utf8')
    const tailBytes = Buffer.byteLength(out.text.slice(idx + marker.length - 1), 'utf8')
    expect(tailBytes).toBeGreaterThan(headBytes)
    expect(out.text).not.toContain(marker) // 标记里的数字是按实际省略量写的
  })

  it('标记自己也算在预算里：输出永不超上限', () => {
    for (const max of [200, 512, 1024, 4096]) {
      const out = truncateOutput('x'.repeat(20_000), max)
      expect(Buffer.byteLength(out.text, 'utf8')).toBeLessThanOrEqual(max)
      expect(out.truncated).toBe(true)
    }
  })

  it('预算连标记都放不下时退化成只留尾部，仍然不超上限', () => {
    // 标记自己约 51 字节；预算小于它时不可能既插标记又不超上限
    const budget = 40
    expect(Buffer.byteLength(truncationMarker(1), 'utf8')).toBeGreaterThan(budget)
    const out = truncateOutput(`HEAD${'y'.repeat(200)}TAIL`, budget)
    expect(out.truncated).toBe(true)
    expect(Buffer.byteLength(out.text, 'utf8')).toBeLessThanOrEqual(budget)
    expect(out.text.endsWith('TAIL')).toBe(true)
    expect(out.text).not.toContain('中间省略')
  })

  it('中文与 emoji 不被切成半个字符（不出现 U+FFFD）', () => {
    const text = '中文报错信息'.repeat(500) + '😀😀😀'
    for (const max of [300, 1000, 4096]) {
      const out = truncateOutput(text, max)
      expect(out.text).not.toContain('\uFFFD')
      expect(Buffer.byteLength(out.text, 'utf8')).toBeLessThanOrEqual(max)
    }
  })

  it('sliceHeadBytes / sliceTailBytes 按字节切且不留乱码', () => {
    const text = '😀abc中文'
    expect(Buffer.byteLength(sliceHeadBytes(text, 4), 'utf8')).toBe(4) // 一个 emoji 正好 4 字节
    expect(sliceHeadBytes(text, 3)).toBe('') // 3 字节装不下一个 emoji，宁可空也不留半个
    expect(sliceTailBytes(text, 5)).toBe('文')
    expect(sliceTailBytes(text, 0)).toBe('')
    expect(sliceHeadBytes(text, 0)).toBe('')
  })

  it('bytes 字段如实报告原始字节数（不受截断影响）', () => {
    const text = 'z'.repeat(5000)
    const out = truncateOutput(text, 1024)
    expect(out.bytes).toBe(5000)
  })

  it('空文本与零预算：给空串并如实标记', () => {
    expect(truncateOutput('', 1024)).toEqual({ text: '', truncated: false, bytes: 0 })
    expect(truncateOutput('abc', 0)).toEqual({ text: '', truncated: true, bytes: 3 })
  })
})
