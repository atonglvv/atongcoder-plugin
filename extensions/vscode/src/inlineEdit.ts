// 内联改写的壳侧纯逻辑：采集快照、构造请求、按 EOL 替换选区。
// VS Code API 的交互留在 extension.ts；这里只做可单测的字符串与版本检查。

import type { InlineEditParams } from '@vibecoding/protocol'

/** 与 Core 的选区上限保持一致；超限时在发请求前就给出明确原因 */
export const MAX_INLINE_SELECTION_CHARS = 60_000

export interface InlineEditSnapshot {
  path: string
  documentText: string
  selectionStart: number
  selectionEnd: number
  eol: '\n' | '\r\n'
  /** 壳采集的文档版本（VS Code 用 String(doc.version)），只用于应用前比对 */
  version: string
  languageId?: string
}

export function normalizeInlineInstruction(raw: string): string {
  const instruction = raw.trim()
  if (instruction === '') throw new Error('请输入改写指令')
  if (instruction.length > 2_000) throw new Error('改写指令过长（最多 2000 字）')
  return instruction
}

export function buildInlineEditRequest(
  snapshot: InlineEditSnapshot,
  instruction: string,
  requestId: string,
): InlineEditParams {
  const normalized = normalizeInlineInstruction(instruction)
  if (snapshot.selectionStart < 0 || snapshot.selectionEnd <= snapshot.selectionStart) {
    throw new Error('请先选中一段非空代码')
  }
  if (snapshot.selectionEnd > snapshot.documentText.length) {
    throw new Error('选区超出当前文档范围，请重新选择')
  }
  const selectedChars = snapshot.selectionEnd - snapshot.selectionStart
  if (selectedChars > MAX_INLINE_SELECTION_CHARS) {
    throw new Error(`选区过大（${selectedChars} 字符），单次最多 ${MAX_INLINE_SELECTION_CHARS} 字符`)
  }
  if (snapshot.documentText.length > 1_000_000) {
    throw new Error('当前文档超过 100 万字符，内联改写暂不支持')
  }
  return {
    path: snapshot.path.split('\\').join('/'),
    instruction: normalized,
    documentText: snapshot.documentText,
    selectionStart: snapshot.selectionStart,
    selectionEnd: snapshot.selectionEnd,
    ...(snapshot.languageId ? { languageId: snapshot.languageId } : {}),
    requestId,
  }
}

export function normalizeReplacementForDocument(replacement: string, eol: '\n' | '\r\n'): string {
  const lf = replacement.replace(/\r\n?/g, '\n')
  return eol === '\n' ? lf : lf.replace(/\n/g, '\r\n')
}

export function replaceSelection(
  documentText: string,
  selectionStart: number,
  selectionEnd: number,
  replacement: string,
  eol: '\n' | '\r\n',
): string {
  if (selectionStart < 0 || selectionEnd <= selectionStart || selectionEnd > documentText.length) {
    throw new Error('选区已失效，请重新选择要改写的代码')
  }
  return (
    documentText.slice(0, selectionStart) +
    normalizeReplacementForDocument(replacement, eol) +
    documentText.slice(selectionEnd)
  )
}

/** 生成期间/预览期间文档只要变过版本，就不覆盖用户的改动 */
export function canApplyInlineEdit(
  snapshotVersion: string,
  currentVersion: string,
  documentClosed: boolean,
): boolean {
  return !documentClosed && snapshotVersion === currentVersion
}
