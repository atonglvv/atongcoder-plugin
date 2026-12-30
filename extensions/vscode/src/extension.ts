// VS Code 扩展入口。
// 职责刻意很薄：建输出通道、建 Core 客户端、开面板、转发事件。
// 任何业务逻辑都不写在这里——壳要能被替换，Core 才是唯一的大脑。

import * as vscode from 'vscode'

import { ChatPanel } from './chatPanel'
import { CoreClient } from './coreClient'
import { API_KEY_SECRET, applyProviderSettings } from './providerSettings'

let client: CoreClient | undefined
let output: vscode.OutputChannel | undefined

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Vibecoding Core')
  context.subscriptions.push(output)

  const coreClient = new CoreClient({
    extensionPath: context.extensionUri.fsPath,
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
    },
  })
  client = coreClient

  context.subscriptions.push(
    vscode.commands.registerCommand('vibecoding.open', () => {
      ChatPanel.createOrShow(context.extensionUri, coreClient)
    }),
    vscode.commands.registerCommand('vibecoding.showCoreLog', () => output?.show(true)),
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
      }
    }),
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