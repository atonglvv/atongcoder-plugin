// 多轮历史压缩（compaction）。
//
// 目标：会话变长时不能把整个历史原样塞给模型，否则窗口迟早爆掉。
// 做法刻意保守：
//   - 只压缩「完整轮次」：一条用户消息 + 它之后的助手回复/工具结果算一个单元。
//     绝不拆开 assistant(tool_calls) 与它的 tool 结果，否则下一次请求会被端点判非法。
//   - 最近 keepUnits 个单元永远原样保留（含当前这一轮）。
//   - 更早的单元压成一段确定性的摘要（不额外调模型、不花钱、可测试），
//     摘要本身有上限；旧摘要超限时保留最新部分并写明省略。
//   - 摘要放在会话的 summary 字段里，作为 system 消息随请求发送，不混进 messages。
//
// 这样压缩后的请求仍满足历史语义：system → 旧对话摘要（如有）→ 用户/助手/工具原文。

import type { ChatMessage } from './provider/openai.js'

/** 与 context.ts 一致的估算：1 token ≈ 4 字符 */
const APPROX_CHARS_PER_TOKEN = 4
/** 历史最多占模型窗口的 65%，给系统提示、当前输出留余地 */
const HISTORY_WINDOW_FRACTION = 0.65
/** 小上下文模型（本地 8k/16k 档）：更早压缩，只给小比例的历史预算 */
const SMALL_CONTEXT_TOKENS = 32_768
const SMALL_HISTORY_WINDOW_FRACTION = 0.35
const SMALL_MIN_HISTORY_BUDGET = 4_000
const SMALL_MAX_HISTORY_BUDGET = 16_000
const DEFAULT_MAX_CONTEXT = 32_000
const MIN_HISTORY_BUDGET = 8_000
const MAX_HISTORY_BUDGET = 160_000
/** 小上下文模型保留的最近工具结果上限；避免一条长日志把窗口撑爆 */
export const SMALL_WINDOW_TOOL_RESULT_CHARS = 500
/** 摘要默认上限；再大就失去了压缩的意义 */
export const MAX_SUMMARY_CHARS = 6_000
/** 每个单元摘要里各部分的截断上限 */
const USER_CLIP = 400
const ASSISTANT_CLIP = 320
const ARG_CLIP = 160
const RESULT_CLIP = 200

export interface CompactionOptions {
  /** 允许占用的历史字符预算（含旧摘要和各条消息内容） */
  budgetChars: number
  /** 至少保留多少个最近的完整单元 */
  keepUnits?: number
  /** 摘要上限，默认 MAX_SUMMARY_CHARS */
  maxSummaryChars?: number
}

export interface CompactionResult {
  messages: ChatMessage[]
  summary: string
  changed: boolean
  beforeChars: number
  afterChars: number
  summarizedMessages: number
  summaryChars: number
  /** 被压掉的原始消息（供可选的小模型摘要路由使用） */
  droppedMessages: ChatMessage[]
  /** 被压掉的消息拼成的确定性摘要（未合并旧摘要前的增量） */
  droppedSummary: string
}

/**
 * 历史预算：普通模型取窗口的 65%（夹 8000–160000 字符）；小上下文模型
 * （≤32k token，典型是本地 Ollama/LM Studio）改用 35%（夹 4000–16000 字符）更早压缩。
 * 窗口未知时按 32k token 估算（和上下文构建器同一口径）。
 */
export function isSmallContext(maxContext: number | undefined): boolean {
  return typeof maxContext === 'number' && maxContext > 0 && maxContext <= SMALL_CONTEXT_TOKENS
}

export function historyBudgetForModel(maxContext: number | undefined): number {
  const tokens = typeof maxContext === 'number' && maxContext > 0 ? maxContext : DEFAULT_MAX_CONTEXT
  if (isSmallContext(maxContext)) {
    const raw = Math.floor(tokens * APPROX_CHARS_PER_TOKEN * SMALL_HISTORY_WINDOW_FRACTION)
    return Math.max(SMALL_MIN_HISTORY_BUDGET, Math.min(SMALL_MAX_HISTORY_BUDGET, raw))
  }
  const raw = Math.floor(tokens * APPROX_CHARS_PER_TOKEN * HISTORY_WINDOW_FRACTION)
  return Math.max(MIN_HISTORY_BUDGET, Math.min(MAX_HISTORY_BUDGET, raw))
}

/** 小上下文模型：把历史里的长工具结果截到上限（不拆工具调用/结果配对，只截内容） */
export function clipToolResults(messages: ChatMessage[], maxChars: number): ChatMessage[] {
  let changed = false
  const out = messages.map((m) => {
    if (m.role !== 'tool' || m.content === null || m.content.length <= maxChars) return m
    changed = true
    return {
      ...m,
      content: `${m.content.slice(0, maxChars)}\n…（工具结果已截断，原长 ${m.content.length} 字符）`,
    }
  })
  return changed ? out : messages
}

/** 估算一条消息占多少字符：正文 + 工具调用名/参数，另加固定结构开销 */
export function messageChars(m: ChatMessage): number {
  let chars = (m.content ?? '').length + 24
  if (m.tool_calls !== undefined) {
    for (const call of m.tool_calls) {
      chars += call.id.length + call.function.name.length + call.function.arguments.length + 24
    }
  }
  if (m.tool_call_id !== undefined) chars += m.tool_call_id.length
  return chars
}

function historyChars(summary: string, messages: ChatMessage[]): number {
  let total = summary.length
  for (const m of messages) total += messageChars(m)
  return total
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return text.slice(0, Math.max(0, max - 1)) + '…'
}

/** 一条用户消息开启一个新单元；其后的助手/工具消息都跟着它 */
function splitUnits(messages: ChatMessage[]): ChatMessage[][] {
  const units: ChatMessage[][] = []
  let current: ChatMessage[] | undefined
  for (const m of messages) {
    if (m.role === 'user') {
      current = [m]
      units.push(current)
      continue
    }
    if (current === undefined) {
      current = [m]
      units.push(current)
    } else {
      current.push(m)
    }
  }
  return units
}

function renderUnit(unit: ChatMessage[]): string {
  const lines: string[] = []
  for (const m of unit) {
    if (m.role === 'user') {
      lines.push(`用户：${clip(m.content ?? '', USER_CLIP)}`)
    } else if (m.role === 'assistant') {
      if (m.content !== null && m.content !== '') {
        lines.push(`助手：${clip(m.content, ASSISTANT_CLIP)}`)
      }
      for (const call of m.tool_calls ?? []) {
        lines.push(`调用 ${call.function.name}(${clip(call.function.arguments, ARG_CLIP)})`)
      }
    } else if (m.role === 'tool') {
      lines.push(`结果：${clip(m.content ?? '', RESULT_CLIP)}`)
    } else if (m.role === 'system') {
      lines.push(`系统：${clip(m.content ?? '', ASSISTANT_CLIP)}`)
    }
  }
  return lines.join('\n')
}

/** 旧摘要 + 新摘要，超出上限时保留最新部分并明确说明省略了更早内容 */
export function mergeSummary(previous: string, added: string, maxChars: number): string {
  const joined = [previous.trim(), added.trim()].filter((s) => s !== '').join('\n')
  if (joined.length <= maxChars) return joined
  const marker = '…（更早的摘要已省略）…\n'
  const keep = Math.max(0, maxChars - marker.length)
  return marker + joined.slice(joined.length - keep)
}

/** 给模型看的摘要前缀（只有摘要非空时才插入 system 消息） */
export function summarySystemMessage(summary: string): ChatMessage {
  return {
    role: 'system',
    content:
      '以下是本会话更早对话的压缩摘要，细节可能已丢失；需要准确细节时请重新查看文件或重新执行工具。\n' +
      summary,
  }
}

/**
 * 按预算压缩历史。预算内不动；超预算时从最老的完整单元开始丢，
 * 丢掉的单元形成摘要。无论如何保留最近 keepUnits 个单元。
 */
export function compactHistory(
  messages: ChatMessage[],
  summary: string,
  options: CompactionOptions,
): CompactionResult {
  const keepUnits = Math.max(1, options.keepUnits ?? 2)
  const summaryCap = Math.max(500, options.maxSummaryChars ?? MAX_SUMMARY_CHARS)
  const beforeChars = historyChars(summary, messages)
  const unchanged: CompactionResult = {
    messages,
    summary,
    changed: false,
    beforeChars,
    afterChars: beforeChars,
    summarizedMessages: 0,
    summaryChars: summary.length,
    droppedMessages: [],
    droppedSummary: '',
  }
  if (beforeChars <= options.budgetChars) return unchanged

  const units = splitUnits(messages)
  if (units.length <= keepUnits) return unchanged

  const maxDrop = units.length - keepUnits
  let chosenDrop = maxDrop
  let chosenSummary = summary
  let chosenKept = messages
  let chosenAfter = beforeChars
  let chosenDropped: ChatMessage[] = []
  let chosenAdded = ''

  for (let drop = 1; drop <= maxDrop; drop++) {
    const dropped = units.slice(0, drop)
    const kept = units.slice(drop)
    const added = dropped.map(renderUnit).join('\n')
    const candidateSummary = mergeSummary(summary, added, summaryCap)
    const keptFlat = kept.flat()
    const after = historyChars(candidateSummary, keptFlat)
    chosenDrop = drop
    chosenSummary = candidateSummary
    chosenKept = keptFlat
    chosenAfter = after
    chosenDropped = dropped.flat()
    chosenAdded = added
    if (after <= options.budgetChars) break
  }

  const summarizedMessages = units.slice(0, chosenDrop).reduce((n, u) => n + u.length, 0)
  if (summarizedMessages === 0) return unchanged
  return {
    messages: chosenKept,
    summary: chosenSummary,
    changed: true,
    beforeChars,
    afterChars: chosenAfter,
    summarizedMessages,
    summaryChars: chosenSummary.length,
    droppedMessages: chosenDropped,
    droppedSummary: chosenAdded,
  }
}