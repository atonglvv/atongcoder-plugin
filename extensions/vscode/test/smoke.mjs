#!/usr/bin/env node
// VS Code 壳的无头冒烟测试。
//
// 为什么值得写：扩展里最容易出错的部分不是算法，而是「壳 ↔ Core」的粘合——
// spawn 路径解析、握手、反向调用 fs/stat 的实现、事件转发到 webview。
// 这些逻辑与 vscode API 的耦合面很窄（约 10 个方法），用 stub 替掉就能在
// CI / 无 GUI 环境里跑通整条链路。真机验证留给开发者按 README 的步骤做。
//
// 运行前置：pnpm --filter vibecoding-vscode build && pnpm core:pack darwin-arm64

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const EXT_ROOT = join(HERE, '..')

const require = createRequire(import.meta.url)
const NodeModule = require('node:module')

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
    getConfiguration: () => ({ get: (_key, dflt) => dflt }),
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

const context = {
  extensionUri: { fsPath: EXT_ROOT },
  subscriptions: [],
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

const toolCall = await waitFor(isEvent('toolCall'), 'toolCall 事件')
if (toolCall.event.tool !== 'editor.fsStat') {
  fail(`期望工具编辑器调用 editor.fsStat，实际 ${toolCall.event.tool}`)
}
console.log('✓ 收到 toolCall:', toolCall.event.tool, toolCall.event.status)

const turnEnd = await waitFor(isEvent('turnEnd'), 'turnEnd 事件')
if (turnEnd.event.stopReason !== 'endTurn') {
  fail(`期望 endTurn，实际 ${turnEnd.event.stopReason}`)
}
console.log('✓ 本轮正常结束')

const text = posted
  .filter(isEvent('text'))
  .map((m) => m.event.part)
  .join('')
if (!text.includes('反向调用链路可用')) {
  fail(`文本事件里没有预期内容，实际收到: ${JSON.stringify(text)}`)
}
console.log('✓ Core 确认反向调用链路可用')
console.log('   Core 原文:', text.trim().split('\n').pop())

// 收尸：必须能干净退出，不留孤儿进程
ext.deactivate()
await new Promise((r) => setTimeout(r, 800))

const stubMessages = outputs.filter((l) => l.includes('[client]'))
console.log('✓ 客户端日志条数:', stubMessages.length)
for (const l of stubMessages) console.log('   ' + l)

console.log('\n✅ VS Code 壳冒烟测试通过：spawn → 握手 → prompt → 反向 fs/stat → 事件流')
process.exit(0)