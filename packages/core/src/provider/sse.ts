// SSE（text/event-stream）增量解析器。
//
// 单独成文件、不依赖 fetch，是因为这段逻辑必须能脱离网络单测：
// 真实事故几乎都出在边界上——一个事件被切开在 TCP 段之间、`data:` 后面有无空格、
// CRLF 与 LF 混用、厂家每 15 秒发一个 `: keep-alive` 注释、最后一条没有空行收尾。
// 这些用"对着真接口跑一次看着对"是测不出来的。

export interface SseEvent {
  /** `event:` 字段，未指定时为空 */
  event: string
  /** 多行 `data:` 已按规范用 \n 连接 */
  data: string
}

/**
 * 增量解析：喂进任意切分的文本块，吐出已经完整的事件。
 * 半截的字段留在内部缓冲里，等下一个块补齐。
 */
export class SseParser {
  private buffer = ''
  private dataLines: string[] = []
  private eventField = ''

  push(chunk: string): SseEvent[] {
    this.buffer += chunk
    const out: SseEvent[] = []

    while (true) {
      const sep = findLineEnd(this.buffer)
      if (sep === null) break
      const line = this.buffer.slice(0, sep.index)
      this.buffer = this.buffer.slice(sep.index + sep.length)

      // 空行 = 事件边界（这正是 SSE 的分帧规则）
      if (line === '') {
        const ev = this.flushEvent()
        if (ev) out.push(ev)
        continue
      }
      // 以冒号开头的是注释（心跳），规范要求忽略
      if (line.startsWith(':')) continue

      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      // 冒号后有一个可选空格要去掉，其余空格是要保留的
      let value = colon === -1 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)

      if (field === 'data') this.dataLines.push(value)
      else if (field === 'event') this.eventField = value
      // id / retry 与我们的用途无关，忽略
    }

    return out
  }

  /** 流结束时调用：补发最后一条没有空行收尾的事件 */
  flush(): SseEvent[] {
    if (this.buffer.length > 0) {
      // 尾行没有换行符，按一行处理
      const line = this.buffer
      this.buffer = ''
      if (line.startsWith('data:')) {
        let value = line.slice(5)
        if (value.startsWith(' ')) value = value.slice(1)
        this.dataLines.push(value)
      }
    }
    const ev = this.flushEvent()
    return ev ? [ev] : []
  }

  private flushEvent(): SseEvent | null {
    if (this.dataLines.length === 0) {
      this.eventField = ''
      return null
    }
    const data = this.dataLines.join('\n')
    // 只有 `data:` 而内容为空的事件（心跳的另一种写法）没有信息量，直接吞掉，
    // 免得把空串当成一条消息塞给上层
    if (data === '') {
      this.dataLines = []
      this.eventField = ''
      return null
    }
    const ev = { event: this.eventField, data }
    this.dataLines = []
    this.eventField = ''
    return ev
  }
}

function findLineEnd(s: string): { index: number; length: number } | null {
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\n') return { index: i, length: 1 }
    if (c === '\r') {
      // \r\n 当作一个结束符；单个 \r 也接受（老式 Mac 换行）
      return { index: i, length: s[i + 1] === '\n' ? 2 : 1 }
    }
  }
  return null
}