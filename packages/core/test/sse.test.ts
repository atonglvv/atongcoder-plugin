// SSE 解析器的边界测试。
//
// 重点是"同样的字节序列，无论怎么切分成 chunk，结果必须一样"。
// 真实网络里一个事件被切成两段是常态（TCP 分段、代理缓冲），
// 只在整块喂入时通过的解析器上线就会丢字。

import { describe, expect, it } from 'vitest'

import { SseParser } from '../src/provider/sse.js'

function parseAll(chunks: string[]): Array<{ event: string; data: string }> {
  const p = new SseParser()
  const out: Array<{ event: string; data: string }> = []
  for (const c of chunks) out.push(...p.push(c))
  out.push(...p.flush())
  return out
}

const SAMPLE = [
  'data: {"a":1}',
  '',
  ': keep-alive',
  '',
  'event: delta',
  'data: line1',
  'data: line2',
  '',
  'data: [DONE]',
  '',
].join('\n')

describe('SseParser', () => {
  it('解析 basics：注释被忽略、多行 data 用换行连接', () => {
    const events = parseAll([SAMPLE])
    expect(events).toEqual([
      { event: '', data: '{"a":1}' },
      { event: 'delta', data: 'line1\nline2' },
      { event: '', data: '[DONE]' },
    ])
  })

  it('无论怎么切分，解析结果一致（含逐字节喂入）', () => {
    const whole = parseAll([SAMPLE])
    const byteByByte = parseAll([...SAMPLE])
    expect(byteByByte).toEqual(whole)

    // 在每一个位置切一刀，结果都必须相同
    for (let i = 1; i < SAMPLE.length; i++) {
      expect(parseAll([SAMPLE.slice(0, i), SAMPLE.slice(i)])).toEqual(whole)
    }
  })

  it('CRLF 与单个 CR 都当行结束符', () => {
    expect(parseAll(['data: x\r\n\r\n'])).toEqual([{ event: '', data: 'x' }])
    expect(parseAll(['data: y\r\r'])).toEqual([{ event: '', data: 'y' }])
  })

  it('冒号后的一个空格被剥掉，其余空格保留', () => {
    expect(parseAll(['data:  两个空格\n\n'])).toEqual([{ event: '', data: ' 两个空格' }])
    // 没有空格的形式也合法
    expect(parseAll(['data:紧贴\n\n'])).toEqual([{ event: '', data: '紧贴' }])
  })

  it('结尾没有空行时，flush 补发最后一条', () => {
    const p = new SseParser()
    expect(p.push('data: tail')).toEqual([])
    expect(p.flush()).toEqual([{ event: '', data: 'tail' }])
  })

  it('空 data 不算事件，不会吐出空对象', () => {
    expect(parseAll(['\n\n\ndata: \n\n'])).toEqual([])
  })

  it('UTF-8 被切开时由调用方按流解码——这里只验证字符完整时不会丢多字节', () => {
    const text = 'data: 你好，世界\n\n'
    expect(parseAll([...text])).toEqual([{ event: '', data: '你好，世界' }])
  })
})