#!/usr/bin/env node
// VS Code 壳的无头冒烟测试。
//
// 为什么值得写：扩展里最容易出错的部分不是算法，而是「壳 ↔ Core」的粘合——
// spawn 路径解析、握手、事件转发到 webview、以及「没配模型时能不能把原因说清楚」。
// 这些逻辑与 vscode API 的耦合面很窄（约 10 个方法），用 stub 替掉就能在
// CI / 无 GUI 环境里跑通整条链路。真机验证留给开发者按 README 的步骤做。
//
// 注意：M1 起 session/prompt 真的去调模型了。冒烟环境不能碰真模型（要花钱、要联网、
// 结果不确定），所以这里起一个**本地假 SSE 端点**，把壳的设置读取、密钥注入、
// provider/configure 下发、流式解析、事件转发到 webview 整条链路跑通。
// 假端点只验证"链路通不通"，不验证模型质量——那是另一类测试。
//
// 运行前置：pnpm --filter vibecoding-vscode build && pnpm core:pack darwin-arm64

import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as netConnect } from 'node:net'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative, sep } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const EXT_ROOT = join(HERE, '..')

const require = createRequire(import.meta.url)
const NodeModule = require('node:module')

// ── 真工作区 ─────────────────────────────────────────────
// 用真临时目录 + 真文件，而不是全 stub：checkpoint 要跑真 git、真读写磁盘，
// 内存里的假文件会让"回滚"变成一句空话。用完删掉。
const WS_ROOT = mkdtempSync(join(tmpdir(), 'vibe-smoke-'))
const SMOKE_FILE = join(WS_ROOT, 'src', 'server.ts')
mkdirSync(join(WS_ROOT, 'src'), { recursive: true })
// globalStorage 在真 VS Code 里位于工作区之外，这里也放外面，别让影子仓库落进快照
const STORAGE_DIR = mkdtempSync(join(tmpdir(), 'vibe-smoke-storage-'))

// ── 本地假模型端点 ───────────────────────────────────────
// 用真 HTTP + 真 SSE：要验证的正是"壳把 URL 交给 Core 后，Core 真的发出请求并解析流"。
const modelRequests = []

/** 每轮说不同的话，脚本化出三条路径：纯对话 / 读 / 写 */
function replyPlan(body) {
  // 依据"最后一条消息"判断阶段：tool 结果回来了就该收尾，否则按用户这轮的话决定要不要用工具
  const parsed = JSON.parse(body)
  const last = parsed.messages[parsed.messages.length - 1] ?? {}
  const userMessages = parsed.messages.filter((m) => m.role === 'user')
  // 只看本轮用户输入：恢复出来的历史里也有“改一下”，不能让旧消息决定本轮脚本
  const userText = String(userMessages[userMessages.length - 1]?.content ?? '')
  const wantWrite = userText.includes('改一下')
  if (last.role === 'tool') return { text: [wantWrite ? '改好了' : '读完了'], toolCall: false }
  if (wantWrite) {
    return {
      text: [],
      toolCall: true,
      name: 'write_file',
      args: JSON.stringify({ path: 'src/server.ts', content: SMOKE_NEW_TEXT }),
    }
  }
  if (userText.includes('读一下')) {
    return {
      text: [],
      toolCall: true,
      name: 'read_file',
      args: JSON.stringify({ path: 'src/server.ts' }),
    }
  }
  return { text: ['反向调用', '链路', '可用'], toolCall: false }
}

const CERT_DIR = join(HERE, '..', '..', '..', 'packages', 'core', 'test', 'fixtures')
const TLS_CERT_PATH = join(CERT_DIR, 'localhost-cert.pem')
const TLS_KEY_PATH = join(CERT_DIR, 'localhost-key.pem')
const mockSockets = new Set()
const trackSocket = (socket) => {
  mockSockets.add(socket)
  socket.on('close', () => mockSockets.delete(socket))
}

const mockModel = createHttpsServer({
  cert: readFileSync(TLS_CERT_PATH, 'utf8'),
  key: readFileSync(TLS_KEY_PATH, 'utf8'),
}, (req, res) => {
  let body = ''
  req.on('data', (c) => {
    body += c.toString('utf8')
  })
  req.on('end', () => {
    modelRequests.push({ headers: req.headers, body })
    const plan = replyPlan(body)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const part of plan.text) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`)
    }
    if (plan.toolCall) {
      const call = { index: 0, id: 'call_smoke', type: 'function' }
      // 分两片发：arguments 是分片拼起来的，一次发完测不出拼接逻辑
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ ...call, function: { name: plan.name, arguments: '' } }] } }],
        })}\n\n`,
      )
      res.write(
        `data: ${JSON.stringify({
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { arguments: plan.args } }] }, finish_reason: 'tool_calls' },
          ],
        })}\n\n`,
      )
    }
    res.write(
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 3 } })}\n\n`,
    )
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
mockModel.on('connection', trackSocket)
await new Promise((r) => mockModel.listen(0, '127.0.0.1', r))
const MOCK_URL = `https://127.0.0.1:${mockModel.address().port}`

// 真实 CONNECT 代理：把「壳设置 → Core initialize.network → 代理隧道 → 自签 HTTPS 模型」
// 整条链路纳入同一个无头冒烟，而不是只在 Core 单测里验证 transport。
let proxyConnects = 0
const proxySockets = new Set()
const trackProxySocket = (socket) => {
  proxySockets.add(socket)
  socket.on('close', () => proxySockets.delete(socket))
}
const mockProxy = createHttpServer()
mockProxy.on('connection', trackProxySocket)
mockProxy.on('connect', (req, socket, head) => {
  const [host, port] = String(req.url ?? '').split(':')
  if (!host || !port) {
    socket.destroy()
    return
  }
  proxyConnects += 1
  const upstream = netConnect(Number(port), host, () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  trackProxySocket(upstream)
  upstream.on('error', () => socket.destroy())
  socket.on('error', () => upstream.destroy())
})
await new Promise((r) => mockProxy.listen(0, '127.0.0.1', r))
const MOCK_PROXY_URL = `http://127.0.0.1:${mockProxy.address().port}`

const SMOKE_FILE_TEXT = 'export const answer = 42\n// smoke: 反向读取\n'
const SMOKE_NEW_TEXT = 'export const answer = 43\n// smoke: 反向读取\n'
writeFileSync(SMOKE_FILE, SMOKE_FILE_TEXT, 'utf8')
/** 壳真正落盘的内容（fs/write 或 WorkspaceEdit 的最终结果都记这里） */
const written = []

// ── 记录壳的行为 ─────────────────────────────────────────
const posted = [] // 发给 webview 的消息
const outputs = [] // 输出通道里的日志
const commands = new Map()
const lmProviders = new Map()
const lmTools = new Map()
let webviewMessageHandler = null
let lastPanel = null
let documentChangeHandler = null

// ── vscode API stub（只覆盖扩展实际用到的表面）────────────
const vscodeStub = {
  version: '1.116.0',
  ViewColumn: { One: 1 },
  LanguageModelTextPart: class {
    constructor(value) {
      this.value = value
    }
  },
  LanguageModelToolCallPart: class {
    constructor(callId, name, input) {
      this.callId = callId
      this.name = name
      this.input = input
    }
  },
  LanguageModelToolResultPart: class {
    constructor(callId, content) {
      this.callId = callId
      this.content = Array.isArray(content) ? content : [content]
    }
  },
  LanguageModelToolResult: class {
    constructor(content) {
      this.content = Array.isArray(content) ? content : [content]
    }
  },
  LanguageModelChatMessageRole: { User: 1, Assistant: 2 },
  LanguageModelChatToolMode: { Auto: 1, Required: 2 },
  lm: {
    registerLanguageModelChatProvider: (vendor, provider) => {
      lmProviders.set(vendor, provider)
      return { dispose() {} }
    },
    registerTool: (name, tool) => {
      lmTools.set(name, tool)
      return { dispose() {} }
    },
  },
  FileType: { File: 1, Directory: 2 },
  TextEditorRevealType: { InCenter: 1 },
  RelativePattern: class {
    constructor(base, pattern) {
      this.base = base
      this.pattern = pattern
    }
  },
  Uri: {
    file: (p) => ({ fsPath: p, scheme: 'file', toString: () => `file://${p}` }),
    parse: (s) => ({ fsPath: s.replace(/^file:\/\//, ''), scheme: 'file', toString: () => s }),
  },
  Position: class {
    constructor(line, character) {
      this.line = line
      this.character = character
    }
  },
  Selection: class {},
  Range: class {
    constructor(sl, sc, el, ec) {
      this.start = { line: sl, character: sc }
      this.end = { line: el, character: ec }
    }
  },
  WorkspaceEdit: class {
    replace() {}
  },
  window: {
    activeTextEditor: undefined,
    createOutputChannel: (name) => ({
      name,
      append: () => {},
      appendLine: (line) => outputs.push(line),
      show: () => {},
      dispose: () => {},
    }),
    createWebviewPanel: () => {
      let disposeHandler = null
      const panel = {
        webview: {
          html: '',
          onDidReceiveMessage: (fn) => {
            webviewMessageHandler = fn
            return { dispose() {} }
          },
          postMessage: (msg) => {
            posted.push(msg)
            return Promise.resolve(true)
          },
        },
        // 面板可见时审批才走面板卡片（否则回落到 modal，见 coreClient）
        visible: true,
        reveal: () => {},
        onDidDispose: (fn) => {
          disposeHandler = fn
          return { dispose() {} }
        },
        // 模拟用户关掉面板：触发 onDidDispose，让 ChatPanel 清理 current
        _fireDispose: () => disposeHandler?.(),
        dispose: () => {},
      }
      lastPanel = panel
      return panel
    },
    showWarningMessage: async () => '允许',
    showInformationMessage: async (msg) => {
      outputs.push(`[info] ${msg}`)
      return undefined
    },
    showErrorMessage: async (msg) => {
      outputs.push(`[error] ${msg}`)
      return undefined
    },
    // 回滚命令用：直接选第一条（最新的那份）
    showQuickPick: async (items) => items[0],
    showTextDocument: async () => ({
      selection: null,
      revealRange: () => {},
    }),
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: WS_ROOT }, name: 'ws', index: 0 }],
    textDocuments: [],
    asRelativePath: (uri) => relative(WS_ROOT, uri.fsPath).split(sep).join('/'),
    onDidChangeTextDocument: (fn) => {
      documentChangeHandler = fn
      return { dispose() {} }
    },
    // 索引/检索现在由壳遍历 readDirectory + readFile，并自行应用 .gitignore
    getConfiguration: () => ({
      get: (key, dflt) => {
        // 模拟用户在设置里填了端点与模型；密钥走 SecretStorage
        if (key === 'provider') return 'openai-compatible'
        if (key === 'baseUrl') return MOCK_URL
        if (key === 'model') return 'smoke-model'
        if (key === 'proxy') return MOCK_PROXY_URL
        if (key === 'noProxy') return ['not-this-host.invalid']
        if (key === 'extraCaFile') return TLS_CERT_PATH
        if (key === 'strictSSL') return true
        return dflt
      },
      // 真实 VS Code 有 inspect；壳用它区分「用户显式关了校验」与默认值
      inspect: (key) => (key === 'strictSSL' ? { workspaceValue: true } : undefined),
    }),
    // 真读写磁盘（FileType.File = 1）：checkpoint 的影子仓库要用真内容
    fs: {
      stat: async (uri) => {
        const s = statSync(uri.fsPath)
        return { type: s.isDirectory() ? 2 : 1, size: s.size }
      },
      readDirectory: async (uri) =>
        readdirSync(uri.fsPath, { withFileTypes: true }).map((entry) => [
          entry.name,
          entry.isDirectory() ? 2 : 1,
        ]),
      readFile: async (uri) => Buffer.from(readFileSync(uri.fsPath)),
      writeFile: async (uri, bytes) => {
        const text = Buffer.from(bytes).toString('utf8')
        writeFileSync(uri.fsPath, text, 'utf8')
        written.push({ path: uri.fsPath, text })
      },
      delete: async (uri) => {
        rmSync(uri.fsPath, { force: true })
      },
      createDirectory: async () => {},
    },
    openTextDocument: async () => ({
      uri: { fsPath: '', toString: () => '' },
      getText: () => '',
      version: 1,
      lineCount: 1,
    }),
  },
  commands: {
    registerCommand: (id, fn) => {
      commands.set(id, fn)
      return { dispose() {} }
    },
    executeCommand: async () => {},
  },
}

// 拦截 require('vscode')
const originalLoad = NodeModule._load
NodeModule._load = function (request, parent, isMain) {
  if (request === 'vscode') return vscodeStub
  return originalLoad.call(this, request, parent, isMain)
}

// ── 驱动扩展 ─────────────────────────────────────────────
function fail(msg) {
  console.error(`\n❌ 冒烟测试失败：${msg}`)
  console.error('\n最近日志：')
  for (const l of outputs.slice(-25)) console.error('  ' + l)
  console.error('\nwebview 收到的最后几条：', JSON.stringify(posted.slice(-6), null, 2))
  process.exit(1)
}

function waitFor(predicate, label, timeoutMs = 30_000) {
  return new Promise((resolve) => {
    const started = Date.now()
    const tick = () => {
      const hit = posted.find(predicate)
      if (hit) return resolve(hit)
      if (Date.now() - started > timeoutMs) fail(`等待「${label}」超时`)
      setTimeout(tick, 50)
    }
    tick()
  })
}

// 回滚链路要真 git：先如实报版本，缺了别让后面报一个看不懂的错
try {
  const { execFileSync } = await import('node:child_process')
  console.log('✓ git 可用:', execFileSync('git', ['--version'], { encoding: 'utf8' }).trim())
} catch (err) {
  fail(`环境里没有可用的 git（回滚点必需）: ${err.message}`)
}

const ext = require(join(EXT_ROOT, 'out', 'extension.cjs'))
console.log('✓ 扩展入口加载成功:', Object.keys(ext).join(', '))

const secrets = new Map([['vibecoding.apiKey', 'sk-smoke-test']])
const workspaceState = new Map()
const context = {
  extensionUri: { fsPath: EXT_ROOT },
  globalStorageUri: { fsPath: STORAGE_DIR },
  subscriptions: [],
  workspaceState: {
    get: (key) => workspaceState.get(key),
    update: async (key, value) => {
      if (value === undefined) workspaceState.delete(key)
      else workspaceState.set(key, value)
    },
  },
  secrets: {
    get: async (k) => secrets.get(k),
    store: async (k, v) => {
      secrets.set(k, v)
    },
    delete: async (k) => {
      secrets.delete(k)
    },
  },
}

ext.activate(context)
console.log('✓ activate() 执行完成，注册命令:', [...commands.keys()].join(', '))

if (!commands.has('vibecoding.open')) fail('未注册 vibecoding.open 命令')

commands.get('vibecoding.open')()
console.log('✓ 面板已创建')

if (!webviewMessageHandler) fail('webview 未注册消息处理器')

// 模拟用户在面板里发一条消息
webviewMessageHandler({ type: 'ready' })
webviewMessageHandler({ type: 'prompt', text: 'M0 冒烟' })

const isEvent = (type) => (m) => m.kind === 'event' && m.event?.type === type

const turnEnd = await waitFor(isEvent('turnEnd'), 'turnEnd 事件')
if (turnEnd.event.stopReason !== 'endTurn') {
  const errEvt = posted.find(isEvent('error'))
  fail(`期望 endTurn，实际 ${turnEnd.event.stopReason}；error=${JSON.stringify(errEvt?.event)}`)
}
console.log('✓ 本轮正常结束（stopReason=endTurn）')

const text = posted
  .filter(isEvent('text'))
  .map((m) => m.event.part)
  .join('')
if (text !== '反向调用链路可用') {
  fail(`流式文本不对，实际收到: ${JSON.stringify(text)}`)
}
const parts = posted.filter(isEvent('text'))
if (parts.length < 2) fail(`文本不是分块到达的（只有 ${parts.length} 块），流式解析可能退化成了整包`)
console.log(`✓ 流式文本分 ${parts.length} 块到达并拼成「${text}」`)

const usage = posted.find(isEvent('tokenUsage'))
if (usage?.event?.input !== 9) fail(`usage 没解析对: ${JSON.stringify(usage?.event)}`)
console.log('✓ usage 已转发到 webview:', `input=${usage.event.input} output=${usage.event.output}`)

// 关键：请求真的发出了，而且带上了壳保管的密钥
if (modelRequests.length !== 1) fail(`期望 1 次模型请求，实际 ${modelRequests.length} 次`)
if (modelRequests[0].headers.authorization !== 'Bearer sk-smoke-test') {
  fail(`鉴权头不对: ${modelRequests[0].headers.authorization}`)
}
const sentBody = JSON.parse(modelRequests[0].body)
if (sentBody.model !== 'smoke-model') fail(`模型 id 不对: ${sentBody.model}`)
if (!sentBody.messages.some((m) => m.content.includes('M0 冒烟'))) {
  fail('用户消息没有出现在请求里')
}
console.log('✓ 密钥由壳注入、模型请求带着鉴权头与用户消息')

// ── 第二轮：模型要工具 → 壳执行 read_file → 结果回灌 → 最终答复 ────────
// 这条链路是"Agent 自己读代码"在壳这一侧的完整证据：Core 发请求、壳真读文件、
// toolCall 事件转发到 webview。
const beforeToolTurn = posted.length
webviewMessageHandler({ type: 'prompt', text: '读一下 src/server.ts' })

const toolTurnEnd = await waitFor(
  (m) => m.kind === 'event' && m.event?.type === 'turnEnd' && posted.indexOf(m) >= beforeToolTurn,
  '工具轮的 turnEnd',
)
if (toolTurnEnd.event.stopReason !== 'endTurn') {
  fail(`工具轮期望 endTurn，实际 ${toolTurnEnd.event.stopReason}`)
}
console.log('✓ 工具轮正常结束（stopReason=endTurn）')

const toolEvents = posted.filter(
  (m) => m.kind === 'event' && m.event?.type === 'toolCall' && posted.indexOf(m) >= beforeToolTurn,
)
const statuses = toolEvents.map((m) => m.event.status)
for (const want of ['pending', 'running', 'done']) {
  if (!statuses.includes(want)) fail(`toolCall 事件缺少 ${want}，实际：${statuses.join(' → ')}`)
}
const doneEvt = toolEvents.find((m) => m.event.status === 'done').event
if (doneEvt.tool !== 'read_file') fail(`工具名不对: ${doneEvt.tool}`)
if (!String(doneEvt.resultPreview || '').includes('src/server.ts')) {
  fail(`结果预览里没有文件路径: ${doneEvt.resultPreview}`)
}
console.log(`✓ toolCall 事件转发到 webview：${statuses.join(' → ')}，结果预览=${doneEvt.resultPreview}`)

const toolTurnRequests = modelRequests.slice(1)
const toolReqBody = JSON.parse(toolTurnRequests[0].body)
if (!toolReqBody.tools?.some((t) => t.function.name === 'read_file')) {
  fail('请求里没有下发 tools，模型不可能知道能读文件')
}
const afterBody = JSON.parse(toolTurnRequests[1].body)
const toolMsg = afterBody.messages.find((m) => m.role === 'tool')
if (!toolMsg) fail('回灌给模型的请求里没有 role=tool 的消息')
if (!toolMsg.content.includes('answer = 42')) {
  fail(`回灌的工具结果不是真实内容: ${toolMsg.content.slice(0, 200)}`)
}
const finalText = posted
  .slice(beforeToolTurn)
  .filter((m) => m.kind === 'event' && m.event?.type === 'text')
  .map((m) => m.event.part)
  .join('')
if (finalText !== '读完了') fail(`工具轮最终答复不对: ${JSON.stringify(finalText)}`)
console.log('✓ 工具结果真实回灌给模型，最终答复正常')

// ── 第三轮：写文件 → 面板审批卡片 → 用户点"允许一次" → 真落盘 ──────────
// 这是审批 UI 唯一的端到端证据：Core 要写 → 壳发 approval → 面板回 decision → 壳落盘。
const beforeWriteTurn = posted.length
webviewMessageHandler({ type: 'prompt', text: '改一下 src/server.ts' })

const approvalMsg = await waitFor(
  (m) => m.kind === 'approval' && posted.indexOf(m) >= beforeWriteTurn,
  '面板审批卡片',
)
const req = approvalMsg.request
if (req.tool !== 'write_file') fail(`审批请求的工具不对: ${req.tool}`)
if (req.risk !== 'write') fail(`审批请求的风险等级不对: ${req.risk}`)
if (!req.diff) fail('审批请求里没有 diff，用户只能盲签')
if (req.diff.before !== SMOKE_FILE_TEXT) fail(`diff.before 不是真实旧内容: ${req.diff.before}`)
if (req.diff.after !== SMOKE_NEW_TEXT) fail(`diff.after 不是新内容: ${req.diff.after}`)
if (req.diff.stats.added !== 1 || req.diff.stats.removed !== 1) {
  fail(`diff 行数统计不对: ${JSON.stringify(req.diff.stats)}`)
}
console.log(
  `✓ 面板收到审批卡片：${req.tool}(${req.risk}) diff +${req.diff.stats.added} −${req.diff.stats.removed}`,
)

// 用户点「允许一次」
webviewMessageHandler({ type: 'decision', requestId: req.requestId, decision: 'approve' })

const writeEnd = await waitFor(
  (m) => m.kind === 'event' && m.event?.type === 'turnEnd' && posted.indexOf(m) >= beforeWriteTurn,
  '写入轮的 turnEnd',
)
if (writeEnd.event.stopReason !== 'endTurn') {
  fail(`写入轮期望 endTurn，实际 ${writeEnd.event.stopReason}`)
}
if (written.length !== 1) fail(`期望落盘 1 次，实际 ${written.length} 次`)
if (written[0].text !== SMOKE_NEW_TEXT) fail(`落盘内容不对: ${JSON.stringify(written[0].text)}`)
// Windows 上分隔符是反斜杠：断言前统一成 '/'
const norm = (p) => String(p).replace(/\\/g, '/')
if (!norm(written[0].path).endsWith('src/server.ts')) fail(`落盘路径不对: ${written[0].path}`)
console.log('✓ 审批通过后真的落盘了，内容来自模型但经过用户确认')

const writeStatuses = posted
  .slice(beforeWriteTurn)
  .filter((m) => m.kind === 'event' && m.event?.type === 'toolCall')
  .map((m) => m.event.status)
for (const want of ['awaitingApproval', 'approved', 'running', 'done']) {
  if (!writeStatuses.includes(want)) fail(`写入轮 toolCall 缺少 ${want}，实际：${writeStatuses.join(' → ')}`)
}
console.log(`✓ 写入轮审批状态机完整：${writeStatuses.join(' → ')}`)

// 写入之前必须先有回滚点：壳侧影子仓库真的建了，且 webview 收到了 checkpoint 事件
if (!outputs.some((l) => l.includes('[checkpoint] 已建快照'))) {
  fail('壳没有在写之前建回滚点（日志里找不到 checkpoint）')
}
const ckptEvt = posted
  .slice(beforeWriteTurn)
  .find((m) => m.kind === 'event' && m.event?.type === 'checkpoint')
if (!ckptEvt) fail('webview 没收到 checkpoint 事件，用户不知道这一轮可以回滚')
console.log('✓ 写之前已建回滚点，checkpoint 事件已转发到 webview')

// ── 第四轮：回滚命令 → 文件回到 Agent 动手前（真 git、真文件）───────────
// 这是回滚唯一的端到端证据：命令 → Core → 壳 → 影子仓库 → 真磁盘。
if (!commands.has('vibecoding.restoreCheckpoint')) fail('未注册回滚命令')
await commands.get('vibecoding.restoreCheckpoint')()
const rolledBack = readFileSync(SMOKE_FILE, 'utf8')
if (rolledBack !== SMOKE_FILE_TEXT) {
  fail(`回滚后文件内容不对，期望「${SMOKE_FILE_TEXT}」，实际「${rolledBack}」`)
}
if (!outputs.some((l) => l.includes('[info]') && l.includes('已恢复'))) {
  fail(`回滚结果没有告诉用户：${outputs.filter((l) => l.includes('[info]')).join(' | ')}`)
}
console.log('✓ 回滚命令把文件恢复成 Agent 动手前的内容（真 git 影子仓库）')

// ── 第五轮：同一条流水线，但用户点「拒绝」→ 一次都不落盘 ────────────────
written.length = 0
const beforeDenyTurn = posted.length
webviewMessageHandler({ type: 'prompt', text: '别改一下 src/server.ts' })

const denyCard = await waitFor(
  (m) => m.kind === 'approval' && posted.indexOf(m) >= beforeDenyTurn,
  '第二次审批卡片',
)
webviewMessageHandler({
  type: 'decision',
  requestId: denyCard.request.requestId,
  decision: 'deny',
})

const denyEnd = await waitFor(
  (m) => m.kind === 'event' && m.event?.type === 'turnEnd' && posted.indexOf(m) >= beforeDenyTurn,
  '拒绝轮的 turnEnd',
)
if (denyEnd.event.stopReason !== 'endTurn') fail(`拒绝轮期望 endTurn，实际 ${denyEnd.event.stopReason}`)
if (written.length !== 0) fail(`用户拒绝了却还是落盘了 ${written.length} 次`)
const denyStatuses = posted
  .slice(beforeDenyTurn)
  .filter((m) => m.kind === 'event' && m.event?.type === 'toolCall')
  .map((m) => m.event.status)
if (!denyStatuses.includes('denied')) fail(`拒绝轮没有 denied 状态：${denyStatuses.join(' → ')}`)
if (denyStatuses.includes('running')) fail('拒绝之后还在执行，权限闸门形同虚设')
console.log(`✓ 用户拒绝后零落盘，状态机：${denyStatuses.join(' → ')}`)

// ── 第六轮：VS Code LanguageModelChatProvider 接入（真 Core、真假 SSE）──────────
const lm = lmProviders.get('vibecoding')
if (!lm) fail('未注册 vibecoding 的 LanguageModelChatProvider')
const lmToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose() {} }),
}
const lmModels = await lm.provideLanguageModelChatInformation({ silent: true }, lmToken)
if (!Array.isArray(lmModels) || lmModels.length === 0) fail('LM Provider 没列出已配置模型')
const lmModel = lmModels.find((m) => m.id.includes('smoke-model'))
if (!lmModel) fail(`LM Provider 模型列表缺少 smoke-model：${lmModels.map((m) => m.id).join(', ')}`)
const lmParts = []
await lm.provideLanguageModelChatResponse(
  lmModel,
  [
    {
      role: vscodeStub.LanguageModelChatMessageRole.User,
      content: [new vscodeStub.LanguageModelTextPart('M0 冒烟')],
    },
  ],
  {},
  { report: (part) => lmParts.push(part) },
  lmToken,
)
const lmText = lmParts
  .filter((p) => p instanceof vscodeStub.LanguageModelTextPart)
  .map((p) => p.value)
  .join('')
if (lmText !== '反向调用链路可用') fail(`LM Provider 文本不对：${JSON.stringify(lmText)}`)
if (await lm.provideTokenCount(lmModel, 'abcdefgh') !== 2) fail('LM Provider token 估算不对')
console.log('✓ VS Code LM Provider：列模型 → 经 Core 流式补全 → progress 文本增量')

// ── 第七轮：原生 Chat 的只读 LanguageModelTool（真 Core、真工作区文件）──────────
if (lmTools.size !== 6) fail(`只读工具数量不对：${lmTools.size}（${[...lmTools.keys()].join(', ')}）`)
if (lmTools.has('vibecoding_write_file') || lmTools.has('vibecoding_run_terminal')) {
  fail('写/终端工具不该出现在原生 Chat 只读工具里')
}
const readTool = lmTools.get('vibecoding_read_file')
if (!readTool) fail('未注册 vibecoding_read_file')
const prepared = await readTool.prepareInvocation({ input: { path: 'src/server.ts' } }, lmToken)
if (!String(prepared.invocationMessage).includes('src/server.ts')) {
  fail(`prepareInvocation 没带出路径：${JSON.stringify(prepared)}`)
}
const toolResult = await readTool.invoke({ input: { path: 'src/server.ts' } }, lmToken)
const toolText = toolResult.content
  .filter((p) => p instanceof vscodeStub.LanguageModelTextPart)
  .map((p) => p.value)
  .join('')
if (!toolText.includes('smoke: 反向读取')) fail(`LanguageModelTool 没读到工作区文件：${toolText.slice(0, 200)}`)
// 路径越界由 Core 的路径围栏拦下，不是在扩展里做字符串判断
const escaped = await readTool.invoke({ input: { path: '../outside.txt' } }, lmToken)
const escapedText = escaped.content.map((p) => p.value).join('')
if (!/执行失败|越界|工作区/.test(escapedText)) fail(`越界路径没有被拒绝：${escapedText}`)
console.log('✓ VS Code LanguageModelTool：6 个只读工具 → 经 Core tool/invoke 读真文件 → 越界被拒')

// ── 第八轮：索引落盘缓存 + 未保存 buffer 编辑通知刷新 ───────────────────
if (typeof documentChangeHandler !== 'function') fail('扩展没有注册 onDidChangeTextDocument 监听器')
const findSymbolTool = lmTools.get('vibecoding_find_symbol')
if (!findSymbolTool) fail('未注册 vibecoding_find_symbol')
const readToolText = (result) =>
  result.content
    .filter((p) => p instanceof vscodeStub.LanguageModelTextPart)
    .map((p) => p.value)
    .join('')
const diskOutline = await findSymbolTool.invoke({ input: { query: 'answer' } }, lmToken)
if (!readToolText(diskOutline).includes('src/server.ts')) {
  fail(`首次 find_symbol 没命中磁盘索引：${readToolText(diskOutline).slice(0, 200)}`)
}
const bufferDoc = {
  uri: vscodeStub.Uri.file(SMOKE_FILE),
  getText: () => 'export function smokeBufferSymbol(): void {}\n',
  version: 7,
  lineCount: 1,
}
vscodeStub.workspace.textDocuments = [bufferDoc]
documentChangeHandler({ document: bufferDoc, contentChanges: [{}] })
await new Promise((r) => setTimeout(r, 450))
const bufferOutline = await findSymbolTool.invoke({ input: { query: 'smokeBufferSymbol' } }, lmToken)
if (!readToolText(bufferOutline).includes('smokeBufferSymbol')) {
  fail(`编辑通知后索引没刷新到未保存 buffer：${readToolText(bufferOutline).slice(0, 200)}`)
}
vscodeStub.workspace.textDocuments = []
const findCache = () => {
  const stack = [STORAGE_DIR]
  while (stack.length > 0) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name === 'index_l1_v1.json') return full
    }
  }
  return null
}
// 编辑后的缓存写合并为 1 秒延后落盘；这里轮询到内容更新，不能只看旧文件是否已存在
let wroteCache = findCache()
let cacheText = ''
for (let i = 0; i < 100; i += 1) {
  wroteCache = findCache()
  if (wroteCache !== null) {
    cacheText = readFileSync(wroteCache, 'utf8')
    if (cacheText.includes('smokeBufferSymbol')) break
  }
  await new Promise((r) => setTimeout(r, 50))
}
if (wroteCache === null) fail('索引缓存文件 index_l1_v1.json 没有经壳 storage 落盘')
if (!cacheText.includes('smokeBufferSymbol')) fail('索引缓存没有包含编辑后的新符号')
console.log('✓ VS Code 索引链路：未保存 buffer 编辑通知 → 300ms 防抖 → 刷新符号 → 1 秒合并写落盘')

// ── 第八轮：关面板 + 重启 Core + 重新打开 → 恢复同一会话与历史 ─────────────
// 这是壳侧跨进程恢复的端到端证据：会话存档在壳的 globalStorage，Core 重启后经
// session/load 读回；历史渲染给 webview，新请求带旧对话继续。
if (!lastPanel) fail('找不到当前面板，无法模拟关闭')
const oldSessionId = workspaceState.get('vibecoding.sessionId')
if (!oldSessionId) fail('首轮会话 id 没有存进 workspaceState')
const exitsBefore = outputs.filter((l) => l.includes('Core 退出')).length
lastPanel._fireDispose()
ext.deactivate()
const exitDeadline = Date.now() + 30_000
while (outputs.filter((l) => l.includes('Core 退出')).length === exitsBefore) {
  if (Date.now() > exitDeadline) fail('旧 Core 没有在关闭面板后退出')
  await new Promise((r) => setTimeout(r, 100))
}
ext.activate(context)
commands.get('vibecoding.open')()
if (!webviewMessageHandler) fail('重开面板后 webview 未注册消息处理器')
const beforeRestore = posted.length
webviewMessageHandler({ type: 'prompt', text: '恢复后再聊一句' })
const historyMsg = await waitFor(
  (m) => m.kind === 'history' && posted.indexOf(m) >= beforeRestore,
  '恢复的历史消息',
)
const restoredUsers = historyMsg.messages
  .filter((m) => m.role === 'user')
  .map((m) => String(m.content))
if (!restoredUsers.includes('M0 冒烟')) {
  fail(`恢复历史缺少第一轮用户消息：${JSON.stringify(restoredUsers)}`)
}
if (!historyMsg.messages.some((m) => m.role === 'assistant')) {
  fail('恢复历史里没有助手消息')
}
const restoreEnd = await waitFor(
  (m) => m.kind === 'event' && m.event?.type === 'turnEnd' && posted.indexOf(m) >= beforeRestore,
  '恢复轮的 turnEnd',
)
if (restoreEnd.event.stopReason !== 'endTurn') {
  fail(`恢复轮期望 endTurn，实际 ${restoreEnd.event.stopReason}`)
}
const restoredReq = JSON.parse(modelRequests[modelRequests.length - 1].body)
const reqUsers = restoredReq.messages.filter((m) => m.role === 'user').map((m) => m.content)
if (!reqUsers.some((t) => String(t).includes('M0 冒烟'))) {
  fail('恢复后的模型请求没有带旧对话历史')
}
if (!reqUsers.some((t) => String(t).includes('恢复后再聊一句'))) {
  fail('恢复后的模型请求没有带本轮用户消息')
}
if (workspaceState.get('vibecoding.sessionId') !== oldSessionId) {
  fail('恢复后会话 id 被换掉了')
}
console.log('✓ 关面板重启 Core 后恢复同一会话：历史回显且模型请求延续旧对话')

// 网络配置确实由壳下发、经真实代理访问自签 HTTPS 端点，而不是 Core 偷偷直连
if (proxyConnects === 0) fail('模型请求没有经过壳配置的 CONNECT 代理')
if (!outputs.some((l) => l.includes('[network] proxy=') && l.includes('extraCA=1 strictSSL=true'))) {
  fail(`壳下发的网络配置未在 Core 日志体现：${outputs.filter((l) => l.includes('[network]')).join(' | ')}`)
}
console.log(`✓ 企业网络链路：壳设置 → initialize.network → CONNECT 代理（${proxyConnects} 次）→ 自签 HTTPS 模型`)

// 收尸：必须能干净退出，不留孤儿进程，临时工作区也不留在磁盘上
for (const dir of [WS_ROOT, STORAGE_DIR]) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch (err) {
    // Windows 上偶尔还占着句柄：清理失败不该让整条冒烟判红
    console.log(`⚠ 临时目录没删干净（${dir}）: ${err.message}`)
  }
}
ext.deactivate()
await new Promise((r) => setTimeout(r, 800))
for (const socket of mockSockets) socket.destroy()
for (const socket of proxySockets) socket.destroy()
mockSockets.clear()
proxySockets.clear()
await new Promise((r) => mockProxy.close(() => r()))
await new Promise((r) => mockModel.close(() => r()))

const stubMessages = outputs.filter((l) => l.includes('[client]'))
console.log('✓ 客户端日志条数:', stubMessages.length)
for (const l of stubMessages) console.log('   ' + l)

console.log(
  '\n✅ VS Code 壳冒烟测试通过：spawn → 握手 → 下发配置 → prompt → 真流式 SSE → 事件转 webview → 写前建快照 → 回滚',
)
process.exit(0)