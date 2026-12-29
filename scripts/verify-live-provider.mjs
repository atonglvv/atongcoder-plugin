#!/usr/bin/env node
// 用**真**提供方跑一次真实往返：probe + 一次短对话。
//
// 为什么必须单独有这个脚本：其它测试全部用本地假端点，它们能证明"链路能通"，
// 但证明不了"真端点接受我们的请求格式、真返回我们要的字段"。这两件事的差距
// 是真实存在的（字段名、SSE 分帧习惯、错误体格式、限流策略都不一样）。
//
// 密钥来源（按顺序）：
//   1. 环境变量 DEEPSEEK_API_KEY
//   2. 文件 .cache/deepseek.key（已在 .gitignore 里；文件里只放一行 key）
// 密钥只用于本次进程内存，不落盘、不进日志；输出的所有内容都已脱敏。
//
// 用法: node scripts/verify-live-provider.mjs [二进制路径]
//   缺省用 dist/core/vibecoding-core-<platform>，找不到则用 node dist/main.js

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// 产品版本从根 package.json 读，别在脚本里手抄一份会漂的数字
const PRODUCT_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
const HEADER_SEP = Buffer.from('\r\n\r\n')

function readKey() {
  const env = process.env.DEEPSEEK_API_KEY
  if (env && env.trim()) return { key: env.trim(), from: '环境变量 DEEPSEEK_API_KEY' }
  const file = join(ROOT, '.cache', 'deepseek.key')
  if (existsSync(file)) {
    const key = readFileSync(file, 'utf8').trim()
    if (key) return { key, from: '.cache/deepseek.key' }
  }
  return null
}

const found = readKey()
if (!found) {
  console.error('❌ 没有找到密钥。请二选一：')
  console.error('   export DEEPSEEK_API_KEY=sk-...')
  console.error(`   或把 key 单独写进 ${join(ROOT, '.cache', 'deepseek.key')}（该目录已被 .gitignore 忽略）`)
  process.exit(2)
}

const platform = `${process.platform}-${process.arch}`
const exe = platform.startsWith('win32') ? '.exe' : ''
const candidate = join(ROOT, 'dist', 'core', `vibecoding-core-${platform}${exe}`)
const useBinary = process.argv[2] ?? (existsSync(candidate) ? candidate : null)
const entry = join(ROOT, 'packages', 'core', 'dist', 'main.js')

const child = useBinary
  ? spawn(useBinary, ['--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] })
  : spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] })

/** 任何要打印的东西都过一遍脱敏 */
function scrub(text) {
  return String(text).split(found.key).join('<密钥已隐去>')
}

const stderrChunks = []
child.stderr.on('data', (c) => stderrChunks.push(c.toString()))

function encode(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf8'), body])
}

let buf = Buffer.alloc(0)
const events = []
const pending = new Map()
let nextId = 1

child.stdout.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  for (;;) {
    const sep = buf.indexOf(HEADER_SEP)
    if (sep === -1) break
    const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString('utf8'))?.[1])
    const start = sep + HEADER_SEP.length
    if (buf.length < start + len) break
    const msg = JSON.parse(buf.subarray(start, start + len).toString('utf8'))
    buf = buf.subarray(start + len)
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    } else if (msg.method === 'event') {
      events.push(msg.params)
    }
  }
})

const timer = setTimeout(() => {
  fail('整体超时（90s）：真端点可能很慢，或网络不可达')
}, 90_000)

function request(method, params) {
  const id = nextId++
  child.stdin.write(encode({ jsonrpc: '2.0', id, method, params }))
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${method} 响应超时`)), 60_000)
    pending.set(id, (m) => {
      clearTimeout(t)
      if (m.error) reject(new Error(`${method} 失败：${scrub(JSON.stringify(m.error))}`))
      else resolve(m.result)
    })
  })
}

function fail(message) {
  clearTimeout(timer)
  try {
    child.kill()
  } catch {}
  console.error(`\n❌ 真端点验证失败：${scrub(message)}`)
  const errs = events.filter((e) => e.type === 'error')
  if (errs.length > 0) console.error('事件流里的错误：', JSON.stringify(errs).slice(0, 800))
  if (stderrChunks.length > 0) {
    console.error('\nCore stderr（末尾 10 行）：')
    console.error(scrub(stderrChunks.join('').split('\n').slice(-11).join('\n')))
  }
  process.exit(1)
}

function finish() {
  clearTimeout(timer)
  try {
    child.kill()
  } catch {}
  process.exit(0)
}

try {
  console.log(`密钥来源：${found.from}（长度 ${found.key.length}，不做展示）`)
  console.log(`被测进程：${useBinary ?? `node ${entry}`}`)

  const init = await request('initialize', {
    protocolVersion: '0.1.0',
    client: {
      name: 'vscode',
      ideVersion: 'live-check',
      clientVersion: PRODUCT_VERSION,
      platform,
      workspaceRoots: [ROOT],
    },
    capabilities: { diffPreview: false, terminal: false, diagnostics: false },
  })
  if (!init.compatible) fail(`协议不兼容：${init.message ?? ''}`)
  console.log(`✓ 握手成功（core ${init.coreVersion}）`)

  const configured = await request('provider/configure', {
    provider: 'deepseek',
    apiKey: found.key,
  })
  console.log(
    `✓ 配置已下发：provider=${configured.entry.provider} baseUrl=${configured.entry.baseUrl} ` +
      `hasApiKey=${configured.entry.hasApiKey} 模型数=${configured.entry.models.length}`,
  )
  if (!configured.entry.hasApiKey) fail('配置回来了但 hasApiKey=false，说明 key 没送到 Core')

  const probe = await request('provider/probe', {})
  console.log(`✓ probe 通过：model=${probe.model} 延迟=${probe.latencyMs}ms 回显长度=${probe.reply.length}`)

  const session = await request('session/create', {})
  console.log(`✓ 会话已建：model=${session.model} provider=${session.provider}`)
  await request('session/prompt', {
    sessionId: session.sessionId,
    text: '用一句话说明你是哪个模型，不要用任何工具。',
  })

  // 等 turnEnd
  const deadline = Date.now() + 60_000
  while (!events.some((e) => e.type === 'turnEnd') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100))
  }
  const end = events.find((e) => e.type === 'turnEnd')
  if (!end) fail('等不到 turnEnd')
  const errs = events.filter((e) => e.type === 'error')
  const text = events
    .filter((e) => e.type === 'text')
    .map((e) => e.part)
    .join('')
  const usage = events.find((e) => e.type === 'tokenUsage')

  if (errs.length > 0) fail(`事件流里出现 error：${JSON.stringify(errs).slice(0, 600)}`)
  if (end.stopReason !== 'endTurn') fail(`stopReason=${end.stopReason}`)
  if (!text.trim()) fail('模型返回了空文本')

  console.log(`✓ 流式文本 ${events.filter((e) => e.type === 'text').length} 块，合计 ${text.length} 字：`)
  console.log('  ┌────────────────────────────────────')
  for (const line of text.trim().split('\n').slice(0, 12)) console.log(`  │ ${scrub(line)}`)
  console.log('  └────────────────────────────────────')
  if (usage) {
    console.log(
      `✓ usage：input=${usage.input} output=${usage.output} cacheRead=${usage.cacheRead} ` +
        `costUsd=${usage.costUsd ?? '未提供'}`,
    )
    if (usage.input <= 0 || usage.output <= 0) fail('usage 字段为 0，可能没有真的解析到 token 数')
  } else {
    fail('没有收到 tokenUsage 事件——真端点没回 usage，我们的成本统计是瞎的')
  }

  console.log('\n✅ 真 DeepSeek 端点往返通过')
  finish()
} catch (err) {
  const message = String(err.message ?? err)
  // 402 值得单独说清楚：它不是"没通"，而是"通了但账户没钱"。
  // 这两种结论对后续动作的指向完全不同，混在一起报会误导。
  if (message.includes('PROVIDER_QUOTA') || message.includes('HTTP 402')) {
    console.error('\n⚠️ 判定：密钥有效、请求格式被接受、网络可达——但账户余额/额度不足（HTTP 402）。')
    console.error('   也就是说「鉴权 + 请求构造」这一段已被真端点验证；「正常补全 + usage 解析」还没被验证。')
    console.error('   充值后重跑本脚本即可补齐后半段。')
    clearTimeout(timer)
    try {
      child.kill()
    } catch {}
    process.exit(3) // 3 = 环境/账户问题，不是代码问题
  }
  fail(message)
}
