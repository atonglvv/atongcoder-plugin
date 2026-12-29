#!/usr/bin/env node
// 对任意平台的 Core 二进制做一次真实握手探测。
//
// 用途：CI 在多平台 runner 上跑它，证明「编译出来的二进制在该平台真的能启动并应答」。
// 交叉编译成功不等于目标机能运行——这个脚本就是用来把这句话变成可执行事实的。
//
// 探测分两段：
//   1) 握手——二进制能启动、协议能对话
//   2) 真模型往返——起一个本地假 SSE 端点，让二进制真的发起 HTTP 流式请求、
//      真的把 SSE 分帧解析出来。这一段是刻意的：Bun 运行时的 fetch/SSE 与 Linux
//      代理环境是我们已知的风险点（见 known-pitfalls），只跑 Node 版本的测试
//      不能代表编译后的二进制也这么表现。
//
// 用法: node scripts/probe-binary.mjs dist/core/vibecoding-core-linux-x64

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// 产品版本只从根 package.json 读一次：手抄字面量是上一轮版本漂移的成因之一
const PRODUCT_VERSION = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
).version

const file = process.argv[2]
if (!file) {
  console.error('用法: node scripts/probe-binary.mjs <二进制路径>')
  process.exit(2)
}

const HEADER_SEP = Buffer.from('\r\n\r\n')

function encode(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf8'), body])
}

/** 从累积缓冲里尽力解出所有完整帧，返回 [messages, 剩余buffer] */
function drain(buf) {
  const messages = []
  for (;;) {
    const sep = buf.indexOf(HEADER_SEP)
    if (sep === -1) break
    const headerText = buf.subarray(0, sep).toString('utf8')
    const match = /Content-Length:\s*(\d+)/i.exec(headerText)
    if (!match) throw new Error(`帧头缺少 Content-Length: ${headerText}`)
    const len = Number(match[1])
    const bodyStart = sep + HEADER_SEP.length
    if (buf.length < bodyStart + len) break
    messages.push(JSON.parse(buf.subarray(bodyStart, bodyStart + len).toString('utf8')))
    buf = buf.subarray(bodyStart + len)
  }
  return [messages, buf]
}

// 用文件名标出被探测的目标（交叉编译产物可能不是宿主机架构）。
//
// 这里曾经写成「取文件 basename」——于是 client.platform 收到的是
// `vibecoding-core-darwin-arm64`，被协议枚举当场拒绝（-32602）。
// 平台名必须是协议枚举里的值，只能按已知后缀匹配，不能拿文件名凑。
const PLATFORMS = ['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']
const platform = PLATFORMS.find((p) => file.includes(p)) ?? `${process.platform}-${process.arch}`
const child = spawn(file, ['--stdio'], { stdio: ['pipe', 'pipe', 'inherit'] })

let buf = Buffer.alloc(0)
let done = false

const timer = setTimeout(() => finish(1, '握手超时（20s 内未收到 initialize 响应）'), 20_000)

function finish(code, message) {
  if (done) return
  done = true
  clearTimeout(timer)
  try {
    child.kill()
  } catch {}
  if (code === 0) console.log(`✅ ${file} 在 ${platform} 上握手成功${message ? `：${message}` : ''}`)
  else console.error(`❌ ${file} 探测失败：${message}`)
  process.exit(code)
}

child.on('error', (e) => finish(1, `无法启动进程：${e.message}`))
child.on('exit', (code, signal) => {
  if (!done) finish(1, `进程提前退出（code=${code} signal=${signal}）`)
})

child.stdin.write(
  encode({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '0.1.0',
      client: {
        name: 'vscode', // 协议枚举只允许 vscode|jetbrains；探测时借用 vscode 身份
        ideVersion: 'ci',
        clientVersion: PRODUCT_VERSION,
        platform,
        workspaceRoots: [process.cwd()],
      },
      capabilities: { diffPreview: false, terminal: false, diagnostics: false, psiAwareEdit: false },
    },
  }),
)

child.stdout.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  let messages
  try {
    ;[messages, buf] = drain(buf)
  } catch (e) {
    finish(1, e.message)
    return
  }
  for (const m of messages) onMessage(m)
  // 响应之前可能先来通知（indexStatus），所以按 id 匹配而不是取第一帧
  const response = messages.find((m) => m.id === 1 && (m.result || m.error))
  if (!response) return
  if (response.error) finish(1, `initialize 返回错误：${JSON.stringify(response.error)}`)
  else if (response.result?.compatible !== true) {
    finish(1, `compatible 不为 true：${JSON.stringify(response.result)}`)
  } else {
    handshakeVersion = String(response.result.coreVersion)
    providerRoundTrip().catch((e) => finish(1, `模型往返异常：${e.message}`))
  }
})

// ── 第二段：真模型往返 ───────────────────────────────────────────
let handshakeVersion = 'unknown'

async function providerRoundTrip() {
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => {
      body += c.toString('utf8')
    })
    req.on('end', () => {
      requests.push({ headers: req.headers, body })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const part of ['探', '针', '通过']) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`)
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 7, completion_tokens: 3 },
        })}\n\n`,
      )
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  const closeServer = () => new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })

  try {
    const configure = await request(2, 'provider/configure', {
      provider: 'openai-compatible',
      baseUrl: url,
      apiKey: 'sk-probe-not-a-real-key',
      model: 'probe-model',
    })
    if (configure.error) throw new Error(`provider/configure 失败：${JSON.stringify(configure.error)}`)

    const created = await request(3, 'session/create', {})
    if (created.error) throw new Error(`session/create 失败：${JSON.stringify(created.error)}`)
    const sessionId = created.result.sessionId

    const prompted = await request(4, 'session/prompt', { sessionId, text: 'ping' })
    if (prompted.error) throw new Error(`session/prompt 失败：${JSON.stringify(prompted.error)}`)

    // 等事件流跑完（turnEnd 或 error）
    const events = await waitForTurn(15_000)
    const text = events
      .filter((e) => e.params?.type === 'text')
      .map((e) => e.params.part)
      .join('')
    const turnEnd = events.find((e) => e.params?.type === 'turnEnd')
    const errEvt = events.find((e) => e.params?.type === 'error')

    if (errEvt) throw new Error(`事件流里有 error：${JSON.stringify(errEvt.params)}`)
    if (text !== '探针通过') throw new Error(`流式文本不对：期望「探针通过」，实际「${text}」`)
    if (turnEnd?.params?.stopReason !== 'endTurn') {
      throw new Error(`stopReason 不是 endTurn：${JSON.stringify(turnEnd?.params)}`)
    }
    const usage = events.find((e) => e.params?.type === 'tokenUsage')
    if (usage?.params?.input !== 7) throw new Error(`usage 解析不对：${JSON.stringify(usage?.params)}`)
    if (requests.length !== 1) throw new Error(`期望 1 次模型请求，实际 ${requests.length} 次`)
    if (requests[0].headers.authorization !== 'Bearer sk-probe-not-a-real-key') {
      throw new Error('鉴权头没带上')
    }

    finish(
      0,
      `coreVersion=${handshakeVersion}，模型往返 OK（SSE 3 块 → 「${text}」，usage input=${usage.params.input}）`,
    )
  } finally {
    await closeServer()
  }
}

let pendingSeq = 0
const pendingResponses = new Map()
const eventQueue = []
const eventWaiters = []

function onMessage(m) {
  if (m.id != null && pendingResponses.has(m.id)) {
    pendingResponses.get(m.id)(m)
    pendingResponses.delete(m.id)
    return
  }
  if (m.method === 'event') {
    eventQueue.push(m)
    for (const w of eventWaiters.splice(0)) w()
  }
}

function request(id, method, params) {
  child.stdin.write(encode({ jsonrpc: '2.0', id, method, params }))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingResponses.delete(id)
      reject(new Error(`等待 ${method} 响应超时`))
    }, 15_000)
    pendingResponses.set(id, (m) => {
      clearTimeout(timer)
      resolve(m)
    })
  })
}

async function waitForTurn(timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const end = eventQueue.findIndex(
      (e) => e.params?.type === 'turnEnd' || e.params?.type === 'error',
    )
    if (end !== -1) return eventQueue.slice()
    if (Date.now() > deadline) throw new Error('等待 turnEnd 超时')
    await new Promise((resolve) => {
      eventWaiters.push(resolve)
      setTimeout(resolve, 100)
    })
  }
}

void pendingSeq