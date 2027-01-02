// 自建 Webview 面板。
//
// 为什么不用 Chat Participant API：它已被标记为 deprecated，且只对 Copilot 的
// 对话宿主生效，第三方 harness 拿不到控制权。要自主 Agent 就必须自己管 UI 与运行时。

import * as vscode from 'vscode'

import type { PermissionDecision, PermissionRequest, SessionMessage } from '@vibecoding/protocol'

import {
  APPROVAL_UI_TIMEOUT_MS,
  denyDecision,
  toDecision,
  type ApprovalReply,
} from './approval'
import type { CoreClient } from './coreClient'
import { collectPromptContext, type PromptContextHost } from './context'

const VSCODE_SESSION_KEY = 'vibecoding.sessionId'

type WebviewMsg =
  | { type: 'prompt'; text: string }
  | { type: 'ready' }
  | { type: 'clear' }
  | ({ type: 'decision' } & ApprovalReply)

export class ChatPanel implements vscode.Disposable {
  public static current: ChatPanel | undefined
  private static readonly viewType = 'vibecoding.chat'

  private readonly disposables: vscode.Disposable[] = []
  /** requestId → 等答复的 callback。面板关掉时会被一次性拒绝 */
  private readonly approvals = new Map<string, (d: PermissionDecision) => void>()
  private sessionId: string | undefined
  private booting = false

  static createOrShow(
    extensionUri: vscode.Uri,
    client: CoreClient,
    memento: vscode.Memento,
  ): ChatPanel {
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
    ChatPanel.current = new ChatPanel(panel, extensionUri, client, memento)
    return ChatPanel.current
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri,
    private readonly client: CoreClient,
    private readonly memento: vscode.Memento,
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

  /** 把恢复出来的历史交给面板；新会话不调用。 */
  private postHistory(messages: SessionMessage[]): void {
    if (messages.length === 0) return
    void this.panel.webview.postMessage({ kind: 'history', messages })
  }

  /**
   * 在面板里问用户要审批。
   * 面板已被关掉时返回 undefined —— 调用方（CoreClient）会退回原生 modal。
   * 超时一律 deny：没有答复不等于同意。
   */
  askApproval(req: PermissionRequest): Promise<PermissionDecision | undefined> {
    if (!this.panel.visible) {
      // 面板在后台标签时用户看不到卡片，别让请求悬着
      return Promise.resolve(undefined)
    }
    return new Promise<PermissionDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.approvals.delete(req.requestId)
        void this.panel.webview.postMessage({ kind: 'approvalClosed', requestId: req.requestId })
        resolve(denyDecision(req.requestId, '等待审批超时，已按拒绝处理'))
      }, APPROVAL_UI_TIMEOUT_MS)

      this.approvals.set(req.requestId, (decision) => {
        clearTimeout(timer)
        this.approvals.delete(req.requestId)
        resolve(decision)
      })

      void this.panel.webview.postMessage({ kind: 'approval', request: req })
      this.panel.reveal(undefined, false)
    })
  }

  private async onMessage(msg: WebviewMsg): Promise<void> {
    if (msg.type === 'ready') {
      this.postStatus('ready')
      return
    }
    if (msg.type === 'clear') {
      return
    }
    if (msg.type === 'decision') {
      this.resolveDecision(msg)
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
        // 原生 Chat / 工具也可能已经先把 Core 拉起来了：幂等启动，不能报“已在运行”
        await this.client.ensureStarted(roots)
        const saved = this.memento.get<string>(VSCODE_SESSION_KEY)
        if (saved !== undefined && saved !== '') {
          try {
            const loaded = await this.client.loadSession(saved)
            this.sessionId = loaded.sessionId
            this.postHistory(loaded.messages)
          } catch (err) {
            // 只有"确实没有存档"才新建；损坏/读取失败必须让用户看到，不能静默换新会话
            if ((err as Error).message.includes('没有可恢复的会话存档')) {
              await this.memento.update(VSCODE_SESSION_KEY, undefined)
              this.postStatus('info', '上次会话没有持久化存档，已新建会话')
            } else {
              throw err
            }
          }
        }
        if (!this.sessionId) {
          this.sessionId = await this.client.createSession(this.client.defaultSessionMode())
          await this.memento.update(VSCODE_SESSION_KEY, this.sessionId)
        }
      }
      const context = await collectPromptContext(this.promptContextHost())
      await this.client.prompt(this.sessionId, msg.text, context)
    } catch (err) {
      this.postStatus('error', (err as Error).message)
    } finally {
      this.booting = false
    }
  }

  /** 把 VS Code 当前编辑器状态喂给纯逻辑的上下文采集 */
  private promptContextHost(): PromptContextHost {
    const self = this
    return {
      active() {
        const editor = vscode.window.activeTextEditor
        if (editor === undefined || editor.document.uri.scheme !== 'file') return undefined
        const doc = editor.document
        const sel = editor.selection
        const selectedText = doc.getText(sel)
        const startLine = sel.start.line + 1
        // VS Code 的选区结束位置是排他的：落在下一行行首时不算选中那一行
        const endLine =
          sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line : sel.end.line + 1
        return {
          path: vscode.workspace.asRelativePath(doc.uri, false).split('\\').join('/'),
          text: doc.getText(),
          eol: doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n',
          dirty: doc.isDirty,
          version: String(doc.version),
          ...(selectedText.length > 0
            ? { selection: { text: selectedText, startLine, endLine: Math.max(startLine, endLine) } }
            : {}),
        }
      },
      async diagnostics(paths) {
        const res = await self.client.promptDiagnostics(paths)
        return res.items
      },
    }
  }

  /** 面板回来的答复 → PermissionDecision。结构不对就当拒绝，绝不放行 */
  private resolveDecision(msg: Extract<WebviewMsg, { type: 'decision' }>): void {
    const reply = this.approvals.get(msg.requestId)
    if (!reply) return
    reply(toDecision(msg))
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

  .tool {
    font-family: var(--vscode-editor-font-family); font-size: 0.9em;
    opacity: 0.9; margin: 2px 0;
  }
  .tool .name { font-weight: 600; }
  .tool .state { opacity: 0.7; margin-left: 6px; }
  .tool.done .state { color: var(--vscode-testing-iconPassed); }
  .tool.failed .state, .tool.denied .state { color: var(--vscode-testing-iconFailed); }
  .tool.awaitingApproval .state { color: var(--vscode-editorWarning-foreground); }
  .tool .result { display: block; opacity: 0.75; padding-left: 14px; }
  .tool .args { display: block; opacity: 0.55; padding-left: 14px; word-break: break-all; }

  .card {
    border: 1px solid var(--vscode-panel-border); border-left: 3px solid var(--vscode-editorWarning-foreground);
    border-radius: 4px; padding: 10px 12px; margin: 8px 0;
  }
  .card.destructive { border-left-color: var(--vscode-errorForeground); }
  .card .title { font-weight: 600; margin-bottom: 6px; }
  .card .risk { font-size: 0.8em; opacity: 0.8; margin-left: 8px; }
  .card pre {
    margin: 6px 0; padding: 8px; overflow-x: auto;
    background: var(--vscode-textCodeBlock-background); border-radius: 3px;
    font-family: var(--vscode-editor-font-family); font-size: 0.85em; white-space: pre-wrap;
  }
  .card .why { font-size: 0.85em; color: var(--vscode-editorWarning-foreground); }
  .card .row { display: flex; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
  .card .settled { font-size: 0.9em; opacity: 0.8; }
  .card textarea {
    width: 100%; box-sizing: border-box; min-height: 90px; margin-top: 6px; padding: 6px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px;
    font-family: var(--vscode-editor-font-family); font-size: 0.85em;
  }
  .card .bad { color: var(--vscode-errorForeground); font-size: 0.85em; }

  #composer { border-top: 1px solid var(--vscode-panel-border); padding: 10px 12px; display: flex; gap: 8px; }
  textarea#input {
    flex: 1; resize: none; min-height: 56px; padding: 8px;
    background: var(--vscode-input-background); color: var(--vscode-input-foreground);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 4px;
    font-family: inherit; font-size: inherit; outline: none;
  }
  textarea#input:focus { border-color: var(--vscode-focusBorder); }
  button {
    padding: 6px 12px; border: none; border-radius: 4px; cursor: pointer;
    background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    font-family: inherit; font-size: inherit;
  }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
  }
  button:disabled { opacity: 0.5; cursor: default; }
</style>
</head>
<body>
  <div id="log"><div class="status" id="hint">描述你想让 Agent 做的事。</div></div>
  <div id="composer">
    <textarea id="input" placeholder="例如：看一下 src/server.ts 是怎么起服务的"></textarea>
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

  const STATE_LABEL = {
    pending: '准备中',
    awaitingApproval: '等待你批准…',
    approved: '已批准',
    running: '执行中…',
    done: '完成',
    failed: '失败',
    denied: '已拒绝',
  };

  // 一次工具调用会在不同状态下来好几条事件；按 callId 复用一个元素，
  // 否则看板上会看到同一次调用堆成五行
  const toolEls = new Map();

  function toolLine(evt) {
    let el = toolEls.get(evt.callId);
    if (!el) {
      el = document.createElement('div');
      el.className = 'tool';
      el.dataset.callId = evt.callId;

      const name = document.createElement('span');
      name.className = 'name';
      const state = document.createElement('span');
      state.className = 'state';
      const args = document.createElement('span');
      args.className = 'args';
      const result = document.createElement('span');
      result.className = 'result';

      el.append(name, state, args, result);
      log.appendChild(el);
      toolEls.set(evt.callId, el);
    }
    el.className = 'tool ' + evt.status;
    el.querySelector('.name').textContent = evt.tool;
    el.querySelector('.state').textContent =
      (STATE_LABEL[evt.status] || evt.status) +
      (typeof evt.durationMs === 'number' ? '（' + evt.durationMs + 'ms）' : '');
    el.querySelector('.args').textContent = evt.argsPreview ? evt.argsPreview : '';
    el.querySelector('.result').textContent = evt.resultPreview ? '→ ' + evt.resultPreview : '';
    log.scrollTop = log.scrollHeight;
    return el;
  }

  function settle(card, text) {
    card.querySelector('.row')?.remove();
    card.querySelector('textarea')?.remove();
    card.querySelector('.why')?.remove();
    const done = document.createElement('div');
    done.className = 'settled';
    done.textContent = text;
    card.appendChild(done);
  }

  function send(box, decision, extra) {
    vscode.postMessage(Object.assign({ type: 'decision', requestId: box.requestId, decision }, extra || {}));
  }

  function approvalCard(req) {
    const card = document.createElement('div');
    card.className = 'card' + (req.risk === 'destructive' ? ' destructive' : '');

    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = 'Agent 请求执行 ' + req.tool;
    const risk = document.createElement('span');
    risk.className = 'risk';
    risk.textContent = '风险：' + req.risk;
    title.appendChild(risk);
    card.appendChild(title);

    if (req.diff) {
      const d = document.createElement('div');
      d.className = 'status';
      d.textContent = '将修改 ' + req.diff.path + '（+' + req.diff.stats.added + ' −' + req.diff.stats.removed + '），diff 已在编辑器打开';
      card.appendChild(d);
    }

    const pre = document.createElement('pre');
    pre.textContent = JSON.stringify(req.args, null, 2);
    card.appendChild(pre);

    if (req.forceAskReason) {
      const why = document.createElement('div');
      why.className = 'why';
      why.textContent = '必须确认：' + req.forceAskReason;
      card.appendChild(why);
    }
    if (req.ruleHits && req.ruleHits.length) {
      const why = document.createElement('div');
      why.className = 'why';
      why.textContent = '命中规则：' + req.ruleHits.join('、');
      card.appendChild(why);
    }

    const row = document.createElement('div');
    row.className = 'row';
    const once = document.createElement('button');
    once.textContent = '允许一次';
    const turn = document.createElement('button');
    turn.className = 'secondary';
    turn.textContent = '本轮同类都允许';
    // destructive 永远不能批量放行：Core 侧也会自己拦一次，这里不能假装可以
    if (req.risk === 'destructive' || req.forceAskReason) {
      turn.disabled = true;
      turn.title = '不可恢复的操作不能批量放行';
    }
    const editBtn = document.createElement('button');
    editBtn.className = 'secondary';
    editBtn.textContent = '改参数';
    const no = document.createElement('button');
    no.className = 'secondary';
    no.textContent = '拒绝';
    row.append(once, turn, editBtn, no);
    card.appendChild(row);

    once.addEventListener('click', () => {
      settle(card, '已允许');
      send(card, 'approve');
    });
    turn.addEventListener('click', () => {
      settle(card, '本轮同类操作已放行');
      send(card, 'approveTurn');
    });
    no.addEventListener('click', () => {
      settle(card, '已拒绝');
      send(card, 'deny');
    });
    editBtn.addEventListener('click', () => {
      row.remove();
      const editor = document.createElement('textarea');
      editor.value = JSON.stringify(req.args, null, 2);
      const bad = document.createElement('div');
      bad.className = 'bad';
      const row2 = document.createElement('div');
      row2.className = 'row';
      const ok = document.createElement('button');
      ok.textContent = '按改后的参数执行';
      const cancel = document.createElement('button');
      cancel.className = 'secondary';
      cancel.textContent = '取消';
      row2.append(ok, cancel);
      card.append(editor, bad, row2);

      cancel.addEventListener('click', () => {
        editor.remove();
        bad.remove();
        row2.remove();
        card.appendChild(row);
      });
      ok.addEventListener('click', () => {
        let parsed;
        try {
          parsed = JSON.parse(editor.value);
        } catch (e) {
          bad.textContent = 'JSON 解析失败：' + e.message;
          return;
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          bad.textContent = '参数必须是一个 JSON 对象';
          return;
        }
        settle(card, '已按改后的参数放行');
        send(card, 'edit', { args: parsed });
      });
    });

    card.requestId = req.requestId;
    log.appendChild(card);
    log.scrollTop = log.scrollHeight;
  }

  const cards = new Map();

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg.kind === 'history') {
      const hint = document.getElementById('hint');
      if (hint) hint.remove();
      line('— 已恢复上次会话 —', 'status');
      for (const m of msg.messages) {
        if (m.role === 'user' && m.content) {
          line('▸ 你：' + m.content);
        } else if (m.role === 'assistant') {
          if (m.content) line(m.content);
          for (const call of m.toolCalls || []) {
            line('· 调用工具 ' + call.name, 'status');
          }
        } else if (m.role === 'tool' && m.content) {
          const clipped = m.content.length > 300 ? m.content.slice(0, 300) + '…' : m.content;
          line('· 工具结果：' + clipped, 'status');
        }
      }
      return;
    }
    if (msg.kind === 'status') {
      const cls = msg.status === 'error' || msg.status === 'failed' ? 'status error' : 'status';
      line(msg.detail ? msg.status + '：' + msg.detail : msg.status, cls);
      return;
    }
    if (msg.kind === 'approval') {
      cards.set(msg.request.requestId, true);
      approvalCard(msg.request);
      return;
    }
    if (msg.kind === 'approvalClosed') {
      cards.delete(msg.requestId);
      return;
    }
    if (msg.kind !== 'event') return;
    const evt = msg.event;
    if (evt.type === 'text') {
      line(evt.part);
    } else if (evt.type === 'toolCall') {
      toolLine(evt);
    } else if (evt.type === 'error') {
      line('错误 [' + evt.code + '] ' + evt.detail, 'status error');
    } else if (evt.type === 'turnEnd') {
      line('— 本轮结束（' + evt.stopReason + '）—', 'status');
    } else if (evt.type === 'checkpoint') {
      line(
        '↩ 已记下可回滚的版本（' + evt.filesChanged + ' 个文件改动）；要撤回用命令「Vibecoding: 回滚到某个版本」',
        'status',
      );
    } else if (evt.type === 'compaction') {
      line(
        '已压缩更早对话（' +
          evt.beforeChars +
          ' → ' +
          evt.afterChars +
          ' 字符，合并 ' +
          evt.summarizedMessages +
          ' 条消息）',
        'status',
      );
    } else if (evt.type === 'indexStatus' && evt.message) {
      line('索引：' + evt.message, 'status');
    }
  });

  function submit() {
    const text = input.value.trim();
    if (!text) return;
    line('▸ 你：' + text);
    input.value = '';
    vscode.postMessage({ type: 'prompt', text });
  }

  document.getElementById('send').addEventListener('click', submit);
  input.addEventListener('keydown', (e) => {
    // Enter 发送，Shift+Enter 换行
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`
  }

  dispose(): void {
    ChatPanel.current = undefined
    // 面板关了还挂着的审批：一律拒绝。没有答复 ≠ 同意
    for (const [requestId, reply] of this.approvals) {
      reply(denyDecision(requestId, 'VS Code 面板已关闭，审批作废'))
    }
    this.approvals.clear()
    this.panel.dispose()
    for (const d of this.disposables) d.dispose()
    this.disposables.length = 0
  }
}