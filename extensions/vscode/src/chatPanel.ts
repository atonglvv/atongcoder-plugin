// 自建 Webview 面板。
//
// 为什么不用 Chat Participant API：它已被标记为 deprecated，且只对 Copilot 的
// 对话宿主生效，第三方 harness 拿不到控制权。要自主 Agent 就必须自己管 UI 与运行时。

import * as vscode from 'vscode'

import type { CoreClient } from './coreClient'

type WebviewMsg =
  | { type: 'prompt'; text: string }
  | { type: 'ready' }
  | { type: 'clear' }

export class ChatPanel implements vscode.Disposable {
  public static current: ChatPanel | undefined
  private static readonly viewType = 'vibecoding.chat'

  private readonly disposables: vscode.Disposable[] = []
  private sessionId: string | undefined
  private booting = false

  static createOrShow(extensionUri: vscode.Uri, client: CoreClient): ChatPanel {
    const column = vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One
    if (ChatPanel.current) {
      ChatPanel.current.panel.reveal(column)
      return ChatPanel.current
    }
    const panel = vscode.window.createWebviewPanel(
      ChatPanel.viewType,
      'Vibecoding',
      column,
      { enableScripts: true, retainContextWhenHidden: true },
    )
    ChatPanel.current = new ChatPanel(panel, extensionUri, client)
    return ChatPanel.current
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly client: CoreClient,
  ) {
    this.panel.webview.html = this.html()
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables)
    this.panel.webview.onDidReceiveMessage(
      (msg: WebviewMsg) => void this.onMessage(msg),
      null,
      this.disposables,
    )
  }

  /** Core 事件 → 面板 */
  postEvent(evt: unknown): void {
    void this.panel.webview.postMessage({ kind: 'event', event: evt })
  }

  postStatus(status: string, detail?: string): void {
    void this.panel.webview.postMessage({ kind: 'status', status, detail })
  }

  private async onMessage(msg: WebviewMsg): Promise<void> {
    if (msg.type === 'ready') {
      this.postStatus('ready')
      return
    }
    if (msg.type === 'clear') {
      return
    }
    if (msg.type !== 'prompt') return

    try {
      if (!this.sessionId) {
        if (this.booting) {
          this.postStatus('error', 'Core 正在握手，请稍候')
          return
        }
        this.booting = true
        const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)
        if (roots.length === 0) {
          this.postStatus('error', '请先打开一个工作区文件夹')
          return
        }
        const init = await this.client.start(roots)
        if (!init.compatible) {
          // 协议不兼容必须原样展示 Core 的原话，不做美化、不静默降级
          this.postStatus('error', init.message ?? '协议不兼容')
          return
        }
        this.sessionId = await this.client.createSession('act')
      }
      await this.client.prompt(this.sessionId, msg.text)
    } catch (err) {
      this.postStatus('error', (err as Error).message)
    } finally {
      this.booting = false
    }
  }

  private html(): string {
    const nonce = Array.from({ length: 32 }, () =>
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'.charAt(
        Math.floor(Math.random() * 62),
      ),
    ).join('')
    const csp = [
      "default-src 'none'",
      `style-src 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ')

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<style>
  :root { color-scheme: light dark; }
  body {
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size);
    color: var(--vscode-foreground);
    padding: 0; margin: 0; height: 100vh;
    display: flex; flex-direction: column;
  }
  #log { flex: 1; overflow-y: auto; padding: 12px 14px; white-space: pre-wrap; line-height: 1.55; }
  .status { font-size: 0.85em; opacity: 0.75; }
  .status.error { color: var(--vscode-errorForeground); }
  .tool { font-family: var(--vscode-editor-font-family); font-size: 0.9em; opacity: 0.9; }
  .tool.done::before { content: "✓ "; color: var(--vscode-testing-iconPassed); }
  .tool.failed::before { content: "✕ "; color: var(--vscode-testing-iconFailed); }
  #composer { border-top: 1px solid var(--vscode-panel-border); padding: 10px 12px; display: flex; gap: 8px; }
  textarea {
    flex: 1; resize: none; min-height: 56px; padding: 8px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px;
    font-family: inherit; font-size: inherit; outline: none;
  }
  textarea:focus { border-color: var(--vscode-focusBorder); }
  button {
    padding: 8px 14px; border: none; border-radius: 4px; cursor: pointer;
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    font-family: inherit; font-size: inherit;
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
</style>
</head>
<body>
  <div id="log"><div class="status">M0 骨架：协议已通，模型尚未接入。</div></div>
  <div id="composer">
    <textarea id="input" placeholder="描述你想让 Agent 做的事（M0 只验证链路）"></textarea>
    <button id="send">发送</button>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const log = document.getElementById('log');
  const input = document.getElementById('input');

  function line(text, cls) {
    const div = document.createElement('div');
    if (cls) div.className = cls;
    div.textContent = text;
    log.appendChild(div);
    log.scrollTop = log.scrollHeight;
    return div;
  }

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg.kind === 'status') {
      const cls = msg.status === 'error' || msg.status === 'failed' ? 'status error' : 'status';
      line(msg.detail ? msg.status + '：' + msg.detail : msg.status, cls);
      return;
    }
    if (msg.kind !== 'event') return;
    const evt = msg.event;
    if (evt.type === 'text') {
      line(evt.part);
    } else if (evt.type === 'toolCall') {
      const div = line(evt.tool + '(' + evt.argsPreview + ') ' + evt.status, 'tool ' + evt.status);
      div.dataset.callId = evt.callId;
      if (evt.resultPreview) div.textContent += ' → ' + evt.resultPreview;
    } else if (evt.type === 'error') {
      line('错误 [' + evt.code + '] ' + evt.detail, 'status error');
    } else if (evt.type === 'turnEnd') {
      line('— 本轮结束（' + evt.stopReason + '）—', 'status');
    } else if (evt.type === 'indexStatus' && evt.message) {
      line('索引：' + evt.message, 'status');
    }
  });

  function send() {
    const text = input.value.trim();
    if (!text) return;
    line('▸ 你：' + text);
    input.value = '';
    vscode.postMessage({ type: 'prompt', text });
  }

  document.getElementById('send').addEventListener('click', send);
  input.addEventListener('keydown', (e) => {
    // Enter 发送，Shift+Enter 换行
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`
  }

  dispose(): void {
    ChatPanel.current = undefined
    this.panel.dispose()
    for (const d of this.disposables) d.dispose()
    this.disposables.length = 0
  }
}