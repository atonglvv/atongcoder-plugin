// VS Code 扩展入口。
// 职责刻意很薄：建输出通道、建 Core 客户端、开面板、转发事件。
// 任何业务逻辑都不写在这里——壳要能被替换，Core 才是唯一的大脑。

import * as vscode from 'vscode'

import { ChatPanel } from './chatPanel'
import { CoreClient } from './coreClient'

let client: CoreClient | undefined
let output: vscode.OutputChannel | undefined

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Vibecoding Core')
  context.subscriptions.push(output)

  const panelRef: { current?: ChatPanel } = {}

  const coreClient = new CoreClient({
    extensionPath: context.extensionUri.fsPath,
    output,
    onEvent: (evt) => panelRef.current?.postEvent(evt),
    onStatus: (status, detail) => {
      output?.appendLine(`[status] ${status}${detail ? `: ${detail}` : ''}`)
      panelRef.current?.postStatus(status, detail)
    },
  })
  client = coreClient

  context.subscriptions.push(
    vscode.commands.registerCommand('vibecoding.open', () => {
      const panel = ChatPanel.createOrShow(context.extensionUri, coreClient)
      panelRef.current = panel
    }),
    vscode.commands.registerCommand('vibecoding.showCoreLog', () => output?.show(true)),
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