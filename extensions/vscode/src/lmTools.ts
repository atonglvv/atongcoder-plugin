// VS Code 原生 Chat 的自定义工具：把工作区只读能力暴露给模型。
//
// 这里不复制检索/读文件逻辑：每个工具都把调用发给 Core 的 tool/invoke，
// 由 Core 的 ToolLayer 做参数校验、路径围栏和权限判定。只注册只读工具，
// 写文件与跑终端仍由 VS Code 原生 Chat 自己的机制处理，Core 不开第二条写通道。
//
// 注意：工具还必须出现在 package.json 的 contributes.languageModelTools 里，
// 否则 registerTool 不会被原生 Chat 识别。旧版 VS Code 没有 registerTool 时跳过。

import type { ToolName } from '@vibecoding/protocol'
import * as vscode from 'vscode'

import type { CoreClient } from './coreClient'

interface ReadOnlyTool {
  /** manifest 中的工具名（带命名空间，避免和其他扩展撞名） */
  vscodeName: string
  coreName: ToolName
  displayName: string
}

export const READ_ONLY_TOOLS: readonly ReadOnlyTool[] = [
  {
    vscodeName: 'vibecoding_read_file',
    coreName: 'read_file',
    displayName: '读取文件',
  },
  {
    vscodeName: 'vibecoding_list_dir',
    coreName: 'list_dir',
    displayName: '列出目录',
  },
  {
    vscodeName: 'vibecoding_search_files',
    coreName: 'search_files',
    displayName: '搜索文件内容',
  },
  {
    vscodeName: 'vibecoding_find_symbol',
    coreName: 'find_symbol',
    displayName: '查找符号',
  },
  {
    vscodeName: 'vibecoding_file_outline',
    coreName: 'file_outline',
    displayName: '文件大纲',
  },
  {
    vscodeName: 'vibecoding_get_diagnostics',
    coreName: 'get_diagnostics',
    displayName: '读取诊断',
  },
]

function textResult(text: string): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)])
}

/**
 * 注册只读工作区工具。返回的 disposables 交给 context.subscriptions。
 * 旧版 VS Code 没有 lm.registerTool 时返回空数组（不阻断主面板）。
 */
export function registerReadOnlyTools(
  getClient: () => CoreClient | undefined,
): vscode.Disposable[] {
  if (typeof vscode.lm?.registerTool !== 'function') return []

  return READ_ONLY_TOOLS.map(({ vscodeName, coreName, displayName }) =>
    vscode.lm.registerTool(vscodeName, {
      prepareInvocation: (options: vscode.LanguageModelToolInvocationPrepareOptions<object>) => {
        const input = options.input as Record<string, unknown> | undefined
        const target =
          typeof input?.path === 'string'
            ? input.path
            : typeof input?.query === 'string'
              ? input.query
              : ''
        return {
          invocationMessage: target ? `${displayName}：${target}` : displayName,
        }
      },
      invoke: async (
        options: vscode.LanguageModelToolInvocationOptions<object>,
      ): Promise<vscode.LanguageModelToolResult> => {
        const client = getClient()
        if (!client) return textResult('执行失败：Vibecoding Core 未初始化')
        try {
          // 原生 Chat 工具调用也懒启动 Core，不要求用户先打开自建面板
          if (!client.isRunning()) {
            const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)
            await client.ensureStarted(roots)
          }
          const res = await client.invokeTool(coreName, options.input as Record<string, unknown>)
          if (res.status === 'done') return textResult(res.text)
          if (res.status === 'denied') return textResult(`已拒绝：${res.text}`)
          return textResult(`执行失败：${res.text}`)
        } catch (err) {
          return textResult(`执行失败：${err instanceof Error ? err.message : String(err)}`)
        }
      },
    }),
  )
}
