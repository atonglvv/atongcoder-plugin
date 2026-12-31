// Prompt 组装与成本估算。
//
// 上下文项的渲染规则值得单独放一处：同一份 selection 在不同壳里可能带不同的
// 行号/eol/dirty 标记，怎么变成模型看得懂的文字，是我们自己的决定，不该散落在
// 两端的 UI 代码里。这里生成的文本会进对话历史，所以风格要稳定——
// 一旦改变，历史消息的语义就跟着变（M1 全量重放，不做裁剪）。

import type { ContextItem } from '@vibecoding/protocol'

import type { ModelInfo } from '@vibecoding/protocol'

interface InitLike {
  clientName: string
  platform: string
  workspaceRoots: string[]
}

export function systemPrompt(init: InitLike): string {
  return [
    '你是嵌入在编辑器里的编码助手。',
    `当前 IDE：${init.clientName}；平台：${init.platform}；工作区：${init.workspaceRoots[0] ?? '(未知)'}`,
    '',
    '行为约定：',
    '- 回答用与用户相同的语言，简洁、直给，不写多余的客套。',
    '- 涉及代码时给出具体路径与改动内容；不确定的地方明确说"不确定"，不要编造 API 或文件内容。',
    '- 你看不到用户未提供的文件内容。需要更多上下文时，直接说明需要哪些文件。',
  ].join('\n')
}

/** 渲染单个上下文项。预算裁剪在 context.ts 里做，这里只负责稳定格式。 */
export function renderContextPart(item: ContextItem): string {
  switch (item.kind) {
    case 'selection':
      return [
        `【选中片段】${item.path}:${item.startLine}-${item.endLine}` +
          `${item.dirty ? '（含未保存改动）' : ''}，行尾 ${item.eol}`,
        '```',
        item.text,
        '```',
      ].join('\n')
    case 'file':
      return [
        `【文件】${item.path}${item.dirty ? '（含未保存改动）' : ''}，行尾 ${item.eol}`,
        '```',
        item.text,
        '```',
      ].join('\n')
    case 'diagnostics':
      return [
        `【诊断】${item.path}`,
        ...item.items.map(
          (d) => `- ${d.severity === 'error' ? '错误' : '警告'} 第${d.line}行：${d.message}`,
        ),
      ].join('\n')
    case 'terminalOutput':
      return [`【终端输出】${item.id}`, '```', item.tail, '```'].join('\n')
    case 'note':
      return `【补充说明】${item.text}`
  }
}

/** 把用户输入与上下文项拼成一条 user 消息（不做预算裁剪；跑分/测试里的便捷入口） */
export function composeUserMessage(text: string, context: ContextItem[]): string {
  if (context.length === 0) return text
  return [text, '', '--- 附加上下文 ---', ...context.map(renderContextPart)].join('\n')
}

/**
 * 成本估算。价格来自内置目录，**可能过期**，所以：
 *   - 没有价格信息时返回 undefined（宁可显示"未知"也不要显示 $0）
 *   - 只在有 usage 时计算
 */
export function estimateCost(
  info: { pricing?: ModelInfo['pricing'] },
  usage: { input: number; output: number; cacheRead: number },
): number | undefined {
  const price = info.pricing
  if (!price) return undefined
  const cacheRead = Math.min(usage.cacheRead, usage.input)
  const uncached = Math.max(usage.input - cacheRead, 0)
  const mTok = 1_000_000
  const cost =
    (uncached / mTok) * price.inputPerMTok +
    (cacheRead / mTok) * (price.cacheReadPerMTok ?? price.inputPerMTok) +
    (usage.output / mTok) * price.outputPerMTok
  // 保留 6 位小数，别把浮点噪声写进事件流
  return Math.round(cost * 1e6) / 1e6
}