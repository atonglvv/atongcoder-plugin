#!/usr/bin/env node
// 对任意平台的 Core 二进制做一次真实握手探测。
//
// 用途：CI 在多平台 runner 上跑它，证明「编译出来的二进制在该平台真的能启动并应答」。
// 交叉编译成功不等于目标机能运行——这个脚本就是用来把这句话变成可执行事实的。
//
// 用法: node scripts/probe-binary.mjs dist/core/vibecoding-core-linux-x64

import { spawn } from 'node:child_process'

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

const platform = `${process.platform}-${process.arch}`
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
        clientVersion: '0.0.1',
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
  // 响应之前可能先来通知（indexStatus），所以按 id 匹配而不是取第一帧
  const response = messages.find((m) => m.id === 1 && (m.result || m.error))
  if (!response) return
  if (response.error) finish(1, `initialize 返回错误：${JSON.stringify(response.error)}`)
  else if (response.result?.compatible !== true) {
    finish(1, `compatible 不为 true：${JSON.stringify(response.result)}`)
  } else finish(0, `coreVersion=${response.result.coreVersion}`)
})