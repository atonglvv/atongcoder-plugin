// VS Code 扩展入口。
// 职责刻意很薄：建输出通道、建 Core 客户端、开面板、转发事件。
// 任何业务逻辑都不写在这里——壳要能被替换，Core 才是唯一的大脑。

import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'
import * as vscode from 'vscode'

import type { InlineEditParams, InlineEditResult } from '@vibecoding/protocol'

import { ChatPanel } from './chatPanel'
import { CoreClient } from './coreClient'
import { LM_VENDOR, VibecodingLanguageModelProvider } from './lmChatProvider'
import { registerReadOnlyTools } from './lmTools'
import { API_KEY_SECRET, applyProviderSettings } from './providerSettings'
import {
  buildInlineEditRequest,
  canApplyInlineEdit,
  normalizeInlineInstruction,
  normalizeReplacementForDocument,
  replaceSelection,
} from './inlineEdit'

let client: CoreClient | undefined
let output: vscode.OutputChannel | undefined
let lmProvider: VibecodingLanguageModelProvider | undefined

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Vibecoding Core')
  context.subscriptions.push(output)

  const coreClient = new CoreClient({
    extensionPath: context.extensionUri.fsPath,
    globalStoragePath: context.globalStorageUri.fsPath,
    output,
    // 一律通过 ChatPanel.current 取面板：命令里缓存一份引用，面板关掉后就成了野指针
    onEvent: (evt) => ChatPanel.current?.postEvent(evt),
    onStatus: (status, detail) => {
      output?.appendLine(`[status] ${status}${detail ? `: ${detail}` : ''}`)
      ChatPanel.current?.postStatus(status, detail)
    },
    // 面板没开（或不在前台）时返回 undefined，CoreClient 会退回原生 modal
    askPermission: async (req) => ChatPanel.current?.askApproval(req),
    onReady: async (): Promise<void> => {
      await applyProviderSettings(coreClient, context, (line) => output?.appendLine(line))
      lmProvider?.refresh()
    },
  })
  client = coreClient

  // 次路径：把已配置模型暴露给 VS Code 原生 Chat（主路径仍是自建面板）
  // API 在较旧的 VS Code 上不存在时静默跳过，不能因此让面板起不来。
  lmProvider = new VibecodingLanguageModelProvider(() => client)
  if (typeof vscode.lm?.registerLanguageModelChatProvider === 'function') {
    context.subscriptions.push(
      vscode.lm.registerLanguageModelChatProvider(LM_VENDOR, lmProvider),
    )
  } else {
    output.appendLine('[lm] 当前 VS Code 不支持 LanguageModelChatProvider，跳过注册')
  }
  // 原生 Chat 的自定义工具：调 Core 的只读工作区工具（不是复制读写逻辑）
  const lmTools = registerReadOnlyTools(() => client)
  context.subscriptions.push(...lmTools)
  if (lmTools.length === 0) {
    output.appendLine('[lm] 当前 VS Code 不支持 LanguageModelTool 注册，跳过只读工具')
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('vibecoding.open', () => {
      ChatPanel.createOrShow(context.extensionUri, coreClient, context.workspaceState)
    }),
    vscode.commands.registerCommand('vibecoding.showCoreLog', () => output?.show(true)),
    // 回滚入口：清单来自壳侧影子仓库（真 git），回滚本身也在壳里做
    vscode.commands.registerCommand('vibecoding.restoreCheckpoint', async () => {
      if (!client?.isRunning()) {
        void vscode.window.showWarningMessage('Vibecoding 尚未连接 Core，请先打开面板')
        return
      }
      let items
      try {
        items = await client.listCheckpoints(50)
      } catch (err) {
        void vscode.window.showErrorMessage(`读取回滚点失败：${(err as Error).message}`)
        return
      }
      if (items.length === 0) {
        void vscode.window.showInformationMessage('还没有可回滚的版本（Agent 每次改文件前才会记一个）')
        return
      }
      const picked = await vscode.window.showQuickPick(
        items.map((it) => ({
          label: `${it.label}`,
          description: new Date(it.createdAt).toLocaleString(),
          detail:
            `${it.filesChanged} 个文件 +${it.added} −${it.removed}` +
            (it.settled ? '' : '（没有记录"写完后"的状态，回滚只报冲突不覆盖）'),
          id: it.id,
        })),
        { title: '回滚到哪个版本？（只回滚 Agent 动过的文件）', ignoreFocusOut: true },
      )
      if (!picked) return
      try {
        const res = await client.restoreCheckpoint(picked.id, 'merge')
        const parts = [`已恢复 ${res.restored.length} 个文件`]
        if (res.conflicts.length > 0) {
          parts.push(`${res.conflicts.length} 个文件你之后改过、没有覆盖：${res.conflicts.map((c) => c.path).join('、')}`)
        }
        void vscode.window.showInformationMessage(parts.join('；'))
      } catch (err) {
        void vscode.window.showErrorMessage(`回滚失败：${(err as Error).message}`)
      }
    }),
    // 内联指令 Cmd/Ctrl+I：选中代码 → 输入指令 → 生成改写 → diff 预览 → 确认后应用
    vscode.commands.registerCommand('vibecoding.inlineEdit', async () => {
      const editor = vscode.window.activeTextEditor
      if (!editor || editor.document.uri.scheme !== 'file') {
        void vscode.window.showWarningMessage('请先打开一个文件，并选中要改写的代码')
        return
      }
      const doc = editor.document
      if (editor.selection.isEmpty) {
        void vscode.window.showWarningMessage('请先选中要改写的代码，再使用内联改写')
        return
      }
      if (!coreClient.isRunning()) {
        void vscode.window.showWarningMessage('Vibecoding 尚未连接 Core，请先打开面板')
        return
      }
      const folder = vscode.workspace.workspaceFolders?.[0]
      if (!folder) {
        void vscode.window.showWarningMessage('内联改写需要先打开工作区文件夹')
        return
      }
      const rel = relative(folder.uri.fsPath, doc.uri.fsPath)
      if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        void vscode.window.showWarningMessage('当前文件不在工作区内，内联改写不会处理它')
        return
      }
      const path = rel.split(sep).join('/')
      const snapshot = {
        path,
        documentText: doc.getText(),
        selectionStart: doc.offsetAt(editor.selection.start),
        selectionEnd: doc.offsetAt(editor.selection.end),
        eol: doc.eol === vscode.EndOfLine.CRLF ? ('\r\n' as const) : ('\n' as const),
        version: String(doc.version),
        languageId: doc.languageId,
      }
      const rawInstruction = await vscode.window.showInputBox({
        title: 'Vibecoding: 内联改写',
        prompt: `描述要如何修改所选代码（${path}）`,
        placeHolder: '例如：加上空值检查，保持现有风格',
        ignoreFocusOut: true,
        validateInput: (value) => {
          try {
            normalizeInlineInstruction(value)
            return undefined
          } catch (err) {
            return (err as Error).message
          }
        },
      })
      if (rawInstruction === undefined) return
      const requestId = `inline-${randomUUID()}`
      let params: InlineEditParams
      try {
        params = buildInlineEditRequest(snapshot, rawInstruction, requestId)
      } catch (err) {
        void vscode.window.showErrorMessage(`内联改写无法开始：${(err as Error).message}`)
        return
      }
      let result: InlineEditResult
      try {
        result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: 'Vibecoding: 正在生成内联改写…',
            cancellable: true,
          },
          async (_progress, token) => {
            token.onCancellationRequested(() => {
              void coreClient.cancelModel(requestId)
            })
            return coreClient.inlineEdit(params)
          },
        )
      } catch (err) {
        const message = (err as Error).message
        if (message.includes('取消')) {
          void vscode.window.showInformationMessage('已取消内联改写')
        } else {
          void vscode.window.showErrorMessage(`内联改写失败：${message}`)
        }
        return
      }
      if (!canApplyInlineEdit(snapshot.version, String(doc.version), doc.isClosed)) {
        void vscode.window.showWarningMessage('生成期间代码已变化，已放弃应用；请重新选择后再试')
        return
      }
      let proposedText: string
      let replacementText: string
      try {
        replacementText = normalizeReplacementForDocument(result.replacement, snapshot.eol)
        proposedText = replaceSelection(
          snapshot.documentText,
          snapshot.selectionStart,
          snapshot.selectionEnd,
          replacementText,
          snapshot.eol,
        )
      } catch (err) {
        void vscode.window.showErrorMessage(`内联改写无法预览：${(err as Error).message}`)
        return
      }
      // 用 VS Code 原生 diff 视图先看再确认；不把模型输出直接写回文档
      try {
        const before = await vscode.workspace.openTextDocument({
          content: snapshot.documentText,
          language: doc.languageId,
        })
        const after = await vscode.workspace.openTextDocument({
          content: proposedText,
          language: doc.languageId,
        })
        await vscode.commands.executeCommand(
          'vscode.diff',
          before.uri,
          after.uri,
          `Vibecoding: ${path}（内联改写预览）`,
        )
      } catch (err) {
        void vscode.window.showErrorMessage(`打开 diff 预览失败：${(err as Error).message}`)
        return
      }
      const choice = await vscode.window.showInformationMessage(
        `将内联改写应用到 ${path}？`,
        { modal: true, detail: '只替换所选范围，应用后可用撤销（Ctrl/Cmd+Z）恢复。' },
        '应用',
        '取消',
      )
      if (choice !== '应用') return
      if (!canApplyInlineEdit(snapshot.version, String(doc.version), doc.isClosed)) {
        void vscode.window.showWarningMessage('预览期间代码已变化，已放弃应用；请重新选择后再试')
        return
      }
      try {
        const edit = new vscode.WorkspaceEdit()
        edit.replace(
          doc.uri,
          new vscode.Range(doc.positionAt(snapshot.selectionStart), doc.positionAt(snapshot.selectionEnd)),
          replacementText,
        )
        const applied = await vscode.workspace.applyEdit(edit)
        if (!applied) {
          void vscode.window.showErrorMessage('内联改写应用失败：编辑器拒绝了这次修改')
          return
        }
        void vscode.window.showInformationMessage(`已应用内联改写：${path}（可撤销）`)
      } catch (err) {
        void vscode.window.showErrorMessage(`内联改写应用失败：${(err as Error).message}`)
      }
    }),
    // 密钥只进钥匙串，不进设置文件（设置会被同步/截图）
    vscode.commands.registerCommand('vibecoding.setApiKey', async () => {
      const value = await vscode.window.showInputBox({
        title: 'Vibecoding: 设置 API Key',
        prompt: '密钥保存在操作系统钥匙串（SecretStorage），不会写入设置文件',
        password: true,
        ignoreFocusOut: true,
      })
      if (value === undefined) return // 用户取消
      const key = value.trim()
      if (key === '') {
        await context.secrets.delete(API_KEY_SECRET)
        output?.appendLine('[provider] 已清除 API Key（Core 需重启后生效）')
        return
      }
      await context.secrets.store(API_KEY_SECRET, key)
      output?.appendLine('[provider] API Key 已保存到钥匙串')
      if (client?.isRunning()) {
        await applyProviderSettings(client, context, (l) => output?.appendLine(l))
        lmProvider?.refresh()
      }
    }),
  )

  // 用户编辑（含未保存 buffer）→ 延迟通知 Core 刷新 L1 索引；按路径防抖
  const pendingIndexRefresh = new Map<string, ReturnType<typeof setTimeout>>()
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((evt) => {
      if (evt.contentChanges.length === 0 || evt.document.uri.scheme !== 'file') return
      const folder = vscode.workspace.workspaceFolders?.[0]
      if (!folder) return
      const rel = relative(folder.uri.fsPath, evt.document.uri.fsPath)
      if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return
      const path = rel.split(sep).join('/')
      const previous = pendingIndexRefresh.get(path)
      if (previous !== undefined) clearTimeout(previous)
      pendingIndexRefresh.set(
        path,
        setTimeout(() => {
          pendingIndexRefresh.delete(path)
          coreClient.notifyEditorChanged(path)
        }, 300),
      )
    }),
    {
      dispose: () => {
        for (const timer of pendingIndexRefresh.values()) clearTimeout(timer)
        pendingIndexRefresh.clear()
      },
    },
  )

  // 退出时一定要收尸，否则用户关 IDE 后 Core 会变成孤儿进程
  context.subscriptions.push({
    dispose: () => {
      void client?.stop()
      client = undefined
    },
  })
}

export function deactivate(): void {
  void client?.stop()
  client = undefined
}