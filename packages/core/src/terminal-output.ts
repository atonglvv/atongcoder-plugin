/**
 * 终端输出的展示级截断（纯逻辑、零原生依赖）。
 *
 * 为什么在 Core 做而不是在壳里做：两个壳（VS Code / JetBrains）各自实现一遍截断，
 * 迟早会出现"同一份日志在两边被截成不同内容"。壳只负责**有界累积**（丢掉超量部分并置
 * `truncated`），怎么摆给模型看由 Core 统一决定——这里就是那个决定。
 *
 * 截断策略：**头 25% + 尾 75%**。
 * 只留头会丢掉报错（编译/测试的错都在最后）；只留尾会丢掉"我在跑什么、从哪开始错"。
 * 所以两头都留，中间插一行明确的截断标记，让模型知道中间少了东西。
 */

/** 插在头尾之间的标记；换成字节数，模型才知道丢了多少 */
export function truncationMarker(droppedBytes: number): string {
  return `\n… [输出被截断，中间省略 ${droppedBytes} 字节] …\n`
}

/** 按 UTF-8 字节数截取字符串的**前缀**，不切半个多字节字符 */
export function sliceHeadBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/u, '')
}

/** 按 UTF-8 字节数截取字符串的**后缀**，不切半个多字节字符 */
export function sliceTailBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  return buf.subarray(buf.length - maxBytes).toString('utf8').replace(/^\uFFFD+/u, '')
}

export interface TruncatedText {
  text: string
  truncated: boolean
  /** 原始字节数（给结果里的诊断字段用，不是给模型看的正文） */
  bytes: number
}

/**
 * 把一段文本压到 `maxBytes` 字节以内（含截断标记）。
 *
 * 边界：正好等于上限时**不算截断**（否则"刚好装满"会被误报成丢过内容）。
 * 上限太小时退化成只保留尾部——标记本身就放不下，硬塞进去只会得到一段更糟的文本。
 */
export function truncateOutput(text: string, maxBytes: number): TruncatedText {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= maxBytes) return { text, truncated: false, bytes }
  if (maxBytes <= 0) return { text: '', truncated: true, bytes }

  const headBudget = Math.floor(maxBytes * 0.25)
  const tailBudget = maxBytes - headBudget
  // 标记自己也要占字节：先按最坏情况（标记自称丢了多少）预留，再修正一次
  let head = sliceHeadBytes(text, Math.max(0, headBudget - 8))
  let tail = sliceTailBytes(text, Math.max(0, tailBudget - 8))
  const dropped = bytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8')
  const marker = truncationMarker(dropped)
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  if (markerBytes >= maxBytes) {
    // 预算连标记都放不下：只给尾部，不再插标记（宁可难看，也要保证不超上限）
    return { text: sliceTailBytes(text, maxBytes), truncated: true, bytes }
  }
  // 把差额还给两头（按 25/75 比例），保证总字节数不超过上限
  const remaining = maxBytes - markerBytes
  head = sliceHeadBytes(text, Math.floor(remaining * 0.25))
  tail = sliceTailBytes(text, remaining - Buffer.byteLength(head, 'utf8'))
  const finalDropped = bytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8')
  return { text: head + truncationMarker(finalDropped) + tail, truncated: true, bytes }
}
