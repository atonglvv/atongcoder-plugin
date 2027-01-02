// 采集当前编辑器上下文：选区、当前文件、当前文件的诊断。
//
// 与 Core 的分工：这里只负责"用户此刻真正在看什么"，不读 @引用（那是 Core 的事，
// 靠 fs 网关展开），也不做预算截断（Core 按模型窗口统一做）。
// 逻辑做成纯函数 + 注入 host，Node 单测能用假 host 覆盖；VS Code API 只在 chatPanel 里接。

import { sensitivePathReason, type ContextItem, type DiagnosticItem } from '@vibecoding/protocol'

/** 当前活动编辑器快照（行号已经是 1-based，与协议一致） */
export interface ActiveEditorSnapshot {
  path: string
  text: string
  eol: '\n' | '\r\n'
  dirty: boolean
  version: string
  selection?: { text: string; startLine: number; endLine: number }
}

export interface PromptContextHost {
  active(): Promise<ActiveEditorSnapshot | undefined> | ActiveEditorSnapshot | undefined
  diagnostics(paths: string[]): Promise<DiagnosticItem[]>
}

/** 单文件超过这个大小就不放进上下文：走 @引用 也会被 Core 截断，这里避免把巨文件塞过 stdio */
const MAX_FILE_CHARS = 200_000
/** 诊断最多带 20 条，避免刷屏 */
const MAX_DIAGNOSTICS = 20

export async function collectPromptContext(host: PromptContextHost): Promise<ContextItem[]> {
  const editor = await host.active()
  if (editor === undefined) return []

  const out: ContextItem[] = []
  const path = editor.path.split('\\').join('/')
  // .env / 私钥等敏感文件即使正开着，也不自动作为选区、正文或诊断发给模型
  if (sensitivePathReason(path) !== undefined) return []

  if (editor.selection !== undefined && editor.selection.text.length > 0) {
    out.push({
      kind: 'selection',
      path,
      text: editor.selection.text,
      startLine: editor.selection.startLine,
      endLine: editor.selection.endLine,
      eol: editor.eol,
      dirty: editor.dirty,
    })
  }

  // 诊断只带 error/warning（协议里上下文诊断只收这两档）
  try {
    const items = await host.diagnostics([path])
    const relevant = items
      .filter((d) => d.severity === 'error' || d.severity === 'warning')
      .slice(0, MAX_DIAGNOSTICS)
      .map((d) => ({
        severity: d.severity as 'error' | 'warning',
        line: d.line,
        message: d.message,
        ...(d.source === undefined ? {} : { source: d.source }),
      }))
    if (relevant.length > 0) {
      out.push({ kind: 'diagnostics', path, items: relevant })
    }
  } catch {
    // 诊断取不到不该拦住发送 prompt：只是这次不带诊断
  }

  if (editor.text.length <= MAX_FILE_CHARS) {
    out.push({
      kind: 'file',
      path,
      text: editor.text,
      eol: editor.eol,
      version: editor.version,
      dirty: editor.dirty,
    })
  }

  return out
}
