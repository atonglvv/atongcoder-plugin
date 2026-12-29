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

import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const EXT_ROOT = join(HERE, '..')

const require = createRequire(import.meta.url)
const NodeModule = require('node:module')

// ── 本地假模型端点 ───────────────────────────────────────
// 用真 HTTP + 真 SSE：要验证的正是"壳把 URL 交给 Core 后，Core 真的发出请求并解析流"。
const modelRequests = []
const mockModel = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => {
    body += c.toString('utf8')
  })
  req.on('end', () => {
    modelRequests.push({ headers: req.headers, body })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const part of ['反向调用', '链路', '可用']) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`)
    }
    res.write(
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 3 } })}\n\n`,
    )
    res.write('data: [DONE]\n\n')
    res.end()
  })
})
await new Promise((r) => mockModel.listen(0, '127.0.0.1', r))
const MOCK_URL = `http://127.0.0.1:${mockModel.address().port}`

// ── 记录壳的行为 ─────────────────────────────────────────
const posted = [] // 发给 webview 的消息
const outputs = [] // 输出通道里的日志
const commands = new Map()
let webviewMessageHandler = null

// ── vscode API stub（只覆盖扩展实际用到的表面）────────────
const vscodeStub = {
  version: '1.116.0',
  ViewColumn: { One: 1 },
  FileType: { File: 1, Directory: 2 },
  TextEditorRevealType: { InCenter: 1 },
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
        reveal: () => {},
        onDidDispose: () => ({ dispose() {} }),
        dispose: () => {},
      }
      return panel
    },
    showWarningMessage: async () => '允许',
    showTextDocument: async () => ({
      selection: null,
      revealRange: () => {},
    }),
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: process.cwd() }, name: 'ws', index: 0 }],
    textDocuments: [],
    getConfiguration: () => ({
      get: (key, dflt) => {
        // 模拟用户在设置里填了端点与模型；密钥走 SecretStorage
        if (key === 'provider') return 'openai-compatible'
        if (key === 'baseUrl') return MOCK_URL
        if (key === 'model') return 'smoke-model'
        return dflt
      },
    }),
    fs: {
      stat: async () => ({ type: 2, size: 0 }),
      readFile: async () => new Uint8Array(),
      writeFile: async () => {},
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

const ext = require(join(EXT_ROOT, 'out', 'extension.cjs'))
console.log('✓ 扩展入口加载成功:', Object.keys(ext).join(', '))

const secrets = new Map([['vibecoding.apiKey', 'sk-smoke-test']])
const context = {
  extensionUri: { fsPath: EXT_ROOT },
  subscriptions: [],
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

// 收尸：必须能干净退出，不留孤儿进程
ext.deactivate()
await new Promise((r) => setTimeout(r, 800))
mockModel.close()

const stubMessages = outputs.filter((l) => l.includes('[client]'))
console.log('✓ 客户端日志条数:', stubMessages.length)
for (const l of stubMessages) console.log('   ' + l)

console.log('\n✅ VS Code 壳冒烟测试通过：spawn → 握手 → 下发配置 → prompt → 真流式 SSE → 事件转 webview')
process.exit(0)