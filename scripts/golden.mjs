#!/usr/bin/env node
// 黄金任务集跑分器（M2 · 黄金任务集 v1）。
//
// 为什么要有这个东西：仓库里所有 e2e 都是**脚本化假模型**，只能证明"链路通"，
// 证明不了"Agent 到底会不会改代码"。效果类改动（prompt、上下文、edit format）
// 没有分数就只能靠感觉，而"我改好了"是本仓库最不被接受的证据形式。
//
// 结构刻意做成**最接近真实架构的样子**，而不是另写一套捷径：
//
//   假模型/真 provider ←HTTP→ Core 二进制（真进程、真协议帧）
//                              ↕ stdio JSON-RPC
//                        本脚本扮演的"壳"（真 fs、真子进程）
//                              ↓
//                    临时工作区（golden/workspace 的副本）+ 隐藏测试判分
//
// 这样跑一次就同时验证了：Core 的工具循环、审批往返、`request/editor` 契约、
// 写盘与乐观锁、以及任务本身的隐藏测试是否真的能区分"修好"和"没修好"。
//
// 两种模式（**结论必须分开看，不许混**）：
//   --mode replay  脚本化"神谕模型"：按 `solution.json` 下发 write_file 工具调用。
//                  它不计模型能力（模型是假的），只证明**链路 + 判分器**能跑通；
//                  在 CI 里跑这个，防止 harness 自己坏掉。
//   --mode live    真 provider（GOLDEN_BASE_URL / GOLDEN_API_KEY / GOLDEN_MODEL），
//                  这才是真实的成功率/步数/成本。要花钱、要联网，只在本地手动跑。
//
// 用法：
//   node scripts/golden.mjs --mode replay
//   node scripts/golden.mjs --mode live --tasks paginate-last-page,slugify-normalize
//   node scripts/golden.mjs --mode replay --keep          # 留下临时工作区便于排查
//
// 退出码：0 = 全部通过；1 = 有任务失败；2 = 用法/环境问题（没二进制、没密钥）

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const GOLDEN = join(ROOT, 'golden')
const WORKSPACE = join(GOLDEN, 'workspace')
const TASKS_DIR = join(GOLDEN, 'tasks')
const PRODUCT_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

const PLATFORMS = ['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']
const HOST_PLATFORM = `${process.platform}-${process.arch}`

// ── 参数 ────────────────────────────────────────────────
const argv = process.argv.slice(2)
function arg(name, dflt) {
  const i = argv.indexOf(`--${name}`)
  if (i === -1) return dflt
  if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) return true
  return argv[i + 1]
}
function flag(name) {
  return argv.includes(`--${name}`)
}

const MODE = arg('mode', 'replay')
const ONLY = arg('tasks', null)
const KEEP = flag('keep')
const QUIET = flag('quiet')
const BIN =
  arg('bin', null) ??
  process.env.GOLDEN_CORE_BIN ??
  join(ROOT, 'dist', 'core', `vibecoding-core-${HOST_PLATFORM}${process.platform === 'win32' ? '.exe' : ''}`)
const TURN_TIMEOUT_MS = Number(arg('turn-timeout', MODE === 'live' ? 600_000 : 120_000))
const REPORT_DIR = join(GOLDEN, 'reports')

if (MODE !== 'replay' && MODE !== 'live') {
  console.error(`❌ --mode 只能是 replay / live，收到 ${MODE}`)
  process.exit(2)
}
if (!existsSync(BIN)) {
  console.error(`❌ 找不到 Core 二进制：${BIN}`)
  console.error('   先跑 `pnpm core:pack:host`，或用 --bin / GOLDEN_CORE_BIN 指定路径')
  process.exit(2)
}
if (!existsSync(WORKSPACE)) {
  console.error(`❌ 找不到夹具工作区：${WORKSPACE}`)
  process.exit(2)
}

// ── 帧编解码（与 packages/protocol 同构，这里是"壳"的一侧）──────
const HEADER_SEP = Buffer.from('\r\n\r\n')
function encode(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'utf8'), body])
}
function drain(buf) {
  const messages = []
  for (;;) {
    const sep = buf.indexOf(HEADER_SEP)
    if (sep === -1) break
    const header = buf.subarray(0, sep).toString('utf8')
    const m = /Content-Length:\s*(\d+)/i.exec(header)
    if (!m) throw new Error(`帧头缺少 Content-Length：${header}`)
    const len = Number(m[1])
    const start = sep + HEADER_SEP.length
    if (buf.length < start + len) break
    messages.push(JSON.parse(buf.subarray(start, start + len).toString('utf8')))
    buf = buf.subarray(start + len)
  }
  return [messages, buf]
}

// ── 工作区与路径 ─────────────────────────────────────────
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.cache'])

/** 把相对路径解析进工作区，越界就抛错（和真壳一样不许逃逸） */
function resolveIn(wsRoot, relPath) {
  const abs = resolve(wsRoot, relPath)
  const rel = relative(wsRoot, abs)
  if (rel.startsWith('..') || (rel !== '' && resolve(wsRoot, rel) !== abs)) {
    throw new Error(`路径越出工作区：${relPath}`)
  }
  return abs
}
function toRel(wsRoot, abs) {
  return relative(wsRoot, abs).split(sep).join('/')
}
function listFiles(wsRoot, dir = wsRoot, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      listFiles(wsRoot, join(dir, entry.name), out)
    } else if (entry.isFile()) {
      out.push(toRel(wsRoot, join(dir, entry.name)))
    }
  }
  return out
}
function globToRegExp(pattern) {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        re += pattern[i + 2] === '/' ? '(?:.*/)?' : '.*'
        i += pattern[i + 2] === '/' ? 2 : 1
      } else re += '[^/]*'
    } else if (c === '?') re += '[^/]'
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}
function versionOf(abs) {
  try {
    const s = statSync(abs)
    return `fs:${Math.round(s.mtimeMs)}:${s.size}`
  } catch {
    return 'missing'
  }
}
function eolOf(text) {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

// ── 壳：request/editor 的实现（真 fs、真子进程）──────────────
function makeShell(wsRoot, log) {
  return async function handleEditor(op) {
    switch (op.op) {
      case 'fs/stat': {
        const abs = resolveIn(wsRoot, op.path)
        if (!existsSync(abs)) return { exists: false, isFile: false, isDirectory: false }
        const s = statSync(abs)
        return {
          exists: true,
          isFile: s.isFile(),
          isDirectory: s.isDirectory(),
          size: s.isFile() ? s.size : undefined,
          version: versionOf(abs),
        }
      }
      case 'fs/read': {
        const abs = resolveIn(wsRoot, op.path)
        const raw = readFileSync(abs, 'utf8')
        const MAX = 200_000
        return {
          text: raw.length > MAX ? raw.slice(0, MAX) : raw,
          version: versionOf(abs),
          eol: eolOf(raw),
          fromBuffer: false,
          truncated: raw.length > MAX,
        }
      }
      case 'fs/write': {
        const abs = resolveIn(wsRoot, op.path)
        // 乐观锁：真壳用 IDE 的 buffer 版本，这里用 mtime+size，语义一样——被改过就冲突
        if (op.baseVersion && existsSync(abs) && versionOf(abs) !== op.baseVersion) {
          return { ok: false, newVersion: versionOf(abs), appliedVia: 'fs', conflict: true }
        }
        mkdirSync(dirname(abs), { recursive: true })
        writeFileSync(abs, op.content, 'utf8')
        log(`fs/write ${op.path} (${Buffer.byteLength(op.content, 'utf8')}B)`)
        return { ok: true, newVersion: versionOf(abs), appliedVia: 'fs' }
      }
      case 'fs/list': {
        const base = resolveIn(wsRoot, op.path)
        const entries = []
        let hiddenSkipped = 0
        const walk = (dir, depth) => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.name.startsWith('.') && !op.includeHidden) {
              hiddenSkipped++
              continue
            }
            if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue
            const abs = join(dir, entry.name)
            entries.push({
              path: toRel(wsRoot, abs),
              isDirectory: entry.isDirectory(),
              size: entry.isFile() ? statSync(abs).size : undefined,
            })
            if (entry.isDirectory() && depth > 1) walk(abs, depth - 1)
          }
        }
        if (existsSync(base)) walk(base, op.depth ?? 1)
        const limit = op.limit ?? 200
        return { entries: entries.slice(0, limit), truncated: entries.length > limit, hiddenSkipped }
      }
      case 'fs/glob': {
        const re = globToRegExp(op.pattern)
        const files = listFiles(wsRoot).filter((f) => re.test(f))
        const limit = op.limit ?? 500
        return { files: files.slice(0, limit), truncated: files.length > limit }
      }
      case 'fs/search': {
        const re = globToRegExp(op.glob ?? '**/*')
        const needle = op.isRegex
          ? new RegExp(op.query, op.caseSensitive ? '' : 'i')
          : op.query
        const matches = []
        let filesScanned = 0
        const max = op.maxResults ?? 100
        outer: for (const rel of listFiles(wsRoot)) {
          if (!re.test(rel)) continue
          let text
          try {
            text = readFileSync(join(wsRoot, rel), 'utf8')
          } catch {
            continue
          }
          filesScanned++
          const lines = text.split(/\r?\n/)
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]
            const hit =
              typeof needle === 'string'
                ? op.caseSensitive
                  ? line.includes(needle)
                  : line.toLowerCase().includes(needle.toLowerCase())
                : needle.test(line)
            if (!hit) continue
            const col = Math.max(1, line.search(typeof needle === 'string' ? needle : needle) + 1)
            matches.push({ path: rel, line: i + 1, column: col, preview: line.trim().slice(0, 400) })
            if (matches.length >= max) break outer
          }
        }
        return { matches, truncated: matches.length >= max, filesScanned }
      }
      case 'terminal/run': {
        // 真跑命令：评测里 Agent 要能自己跑 `node --test` 验证改动，这是重点之一
        const cwd = resolveIn(wsRoot, op.cwd ?? '.')
        return await new Promise((done) => {
          const shell = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : '/bin/sh'
          const args =
            process.platform === 'win32' ? ['/d', '/s', '/c', op.command] : ['-c', op.command]
          const child = spawn(shell, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
          const cap = Math.min(op.maxOutputBytes ?? 65_536, 262_144) * 4
          let out = ''
          let err = ''
          let truncated = false
          let timedOut = false
          const take = (chunk, isOut) => {
            const text = chunk.toString('utf8')
            if (isOut) {
              if (out.length < cap) out += text
              else truncated = true
            } else {
              if (err.length < cap) err += text
              else truncated = true
            }
          }
          child.stdout.on('data', (c) => take(c, true))
          child.stderr.on('data', (c) => take(c, false))
          const timer = setTimeout(() => {
            timedOut = true
            child.kill('SIGKILL')
          }, op.timeoutMs ?? 120_000)
          child.on('error', (e) => {
            clearTimeout(timer)
            done({ exitCode: null, stdout: out, stderr: `${err}\nspawn 失败: ${e.message}`, truncated, timedOut })
          })
          child.on('close', (code, signal) => {
            clearTimeout(timer)
            done({
              exitCode: code ?? null,
              stdout: out,
              stderr: timedOut ? `${err}\n[超时被终止 signal=${signal}]` : err,
              truncated,
              timedOut,
              interactiveDetected: false,
            })
          })
        })
      }
      case 'diagnostics/get':
        // 评测环境没有语言服务。**不假装 0 问题**：analyzed=0 会让 Core 明确提示模型
        return { items: [], truncated: false, analyzed: 0 }
      case 'open/show':
        return { ok: true }
      default:
        throw Object.assign(new Error(`本壳未实现 ${op.op}`), { code: -32001 })
    }
  }
}

// ── Core 进程 = 一个协议对端 ───────────────────────────────
class Core {
  constructor(bin, handlers) {
    this.child = spawn(bin, ['--stdio'], { stdio: ['pipe', 'pipe', 'inherit'] })
    this.buf = Buffer.alloc(0)
    this.nextId = 1
    this.pending = new Map()
    this.events = []
    this.handlers = handlers
    this.closed = false
    this.child.stdout.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk])
      let messages
      try {
        ;[messages, this.buf] = drain(this.buf)
      } catch (e) {
        this.fail(e)
        return
      }
      for (const m of messages) this.onMessage(m)
    })
    this.child.on('exit', (code, signal) => {
      this.closed = true
      for (const [, p] of this.pending) p.reject(new Error(`Core 退出 code=${code} signal=${signal}`))
      this.pending.clear()
      this.handlers.onExit?.(code, signal)
    })
  }

  onMessage(m) {
    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      if (m.error) p.reject(Object.assign(new Error(m.error.message), { rpcError: m.error }))
      else p.resolve(m.result)
      return
    }
    if (m.id !== undefined && m.method) {
      // Core → 壳 的反向调用
      Promise.resolve()
        .then(() => this.handlers.onCall(m.method, m.params))
        .then(
          (result) => this.write({ jsonrpc: '2.0', id: m.id, result }),
          (err) =>
            this.write({
              jsonrpc: '2.0',
              id: m.id,
              error: { code: err.code ?? -32603, message: err.message ?? String(err) },
            }),
        )
      return
    }
    if (m.method === 'event') this.events.push(m.params)
  }

  call(method, params, timeoutMs = 60_000) {
    const id = this.nextId++
    this.write({ jsonrpc: '2.0', id, method, params })
    return new Promise((resolveCb, rejectCb) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectCb(new Error(`${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolveCb(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          rejectCb(e)
        },
      })
    })
  }

  write(obj) {
    if (this.closed) return
    try {
      this.child.stdin.write(encode(obj))
    } catch {
      /* 进程已走，交给 exit 处理 */
    }
  }

  fail(err) {
    this.handlers.onFatal?.(err)
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.child.kill()
    } catch {}
  }
}

// ── 假模型（replay 模式）：按 solution.json 下发 write_file ──────
function startReplayModel(writes) {
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => {
      body += c.toString('utf8')
    })
    req.on('end', () => {
      let messages = []
      try {
        messages = JSON.parse(body).messages ?? []
      } catch {}
      const toolResults = messages.filter((m) => m.role === 'tool').length
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (delta) => res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`)
      if (toolResults < writes.length) {
        const w = writes[toolResults]
        // arguments 分两片发：一次发完测不出拼接逻辑
        send({ tool_calls: [{ index: 0, id: `call_${toolResults}`, type: 'function', function: { name: 'write_file', arguments: '' } }] })
        send({
          tool_calls: [
            {
              index: 0,
              function: { arguments: JSON.stringify({ path: w.path, content: w.content }) },
            },
          ],
          finish_reason: 'tool_calls',
        })
      } else {
        send({ content: '已完成' })
        send({}, 'stop')
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0 } })}\n\n`,
        )
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  return new Promise((resolveCb) => {
    server.listen(0, '127.0.0.1', () => {
      resolveCb({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

// ── 跑一次 `node --test` ────────────────────────────────
function runNodeTest(wsRoot, files, timeoutMs = 120_000) {
  return new Promise((resolveCb) => {
    const child = spawn(process.execPath, ['--test', ...files], {
      cwd: wsRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let out = ''
    child.stdout.on('data', (c) => {
      out += c.toString('utf8')
    })
    child.stderr.on('data', (c) => {
      out += c.toString('utf8')
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolveCb({ ok: code === 0, code, output: out.slice(-4000) })
    })
  })
}

// ── 任务装载 ────────────────────────────────────────────
function loadTasks() {
  if (!existsSync(TASKS_DIR)) return []
  const ids = ONLY ? String(ONLY).split(',').map((s) => s.trim()) : readdirSync(TASKS_DIR).sort()
  const tasks = []
  for (const id of ids) {
    if (!id) continue
    const dir = join(TASKS_DIR, id)
    const specPath = join(dir, 'task.json')
    if (!existsSync(specPath)) {
      console.error(`❌ 任务 ${id} 缺少 task.json`)
      process.exit(2)
    }
    const spec = JSON.parse(readFileSync(specPath, 'utf8'))
    if (spec.id !== id) {
      console.error(`❌ 任务目录名 ${id} 与 task.json 的 id「${spec.id}」不一致`)
      process.exit(2)
    }
    const hidden = (spec.hiddenTests ?? []).map((f) => join(dir, f))
    for (const f of hidden) {
      if (!existsSync(f)) {
        console.error(`❌ 任务 ${id} 的隐藏测试不存在：${f}`)
        process.exit(2)
      }
    }
    const solPath = join(dir, 'solution.json')
    const solution = existsSync(solPath) ? JSON.parse(readFileSync(solPath, 'utf8')) : null
    tasks.push({ spec, dir, hidden, solution })
  }
  return tasks
}

// ── 单个任务 ────────────────────────────────────────────
async function runTask(task) {
  const { spec, hidden, solution } = task
  const started = Date.now()
  const logs = []
  const log = (line) => {
    logs.push(line)
    if (!QUIET) console.log(`      ${line}`)
  }

  const wsRoot = mkdtempSync(join(tmpdir(), `golden-${spec.id}-`))
  cpSync(WORKSPACE, wsRoot, { recursive: true })
  const record = {
    id: spec.id,
    title: spec.title,
    prompt: spec.prompt,
    mode: MODE,
    durationMs: 0,
    steps: 0,
    tools: [],
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    stopReason: null,
    error: null,
    approvals: [],
    /** 前置对照：没改过的工程里隐藏测试必须是红的，否则这个任务没有区分力 */
    negativeControl: null,
    /** 可见测试是否仍全绿，且未被 Agent 改动/删除（改动可见测试 = 判分无效） */
    visible: { passed: false, tampered: false },
    passed: false,
    testOutput: '',
    writes: [],
    workspace: KEEP ? wsRoot : undefined,
  }

  try {
    // ① 负向对照（在干净副本上跑，绝不污染 Agent 的工作区）
    const pristine = mkdtempSync(join(tmpdir(), `golden-${spec.id}-pristine-`))
    cpSync(WORKSPACE, pristine, { recursive: true })
    mkdirSync(join(pristine, 'test', 'hidden'), { recursive: true })
    const relHidden = hidden.map((f) => {
      const target = join(pristine, 'test', 'hidden', f.split(sep).pop())
      cpSync(f, target)
      return join('test', 'hidden', f.split(sep).pop())
    })
    const neg = await runNodeTest(pristine, relHidden)
    record.negativeControl = neg.ok ? 'passed-unexpectedly' : 'failed-as-expected'
    if (neg.ok) {
      record.error = '隐藏测试在未修改的工程上就通过了——这个任务没有区分力，必须修测试'
      return record
    }
    rmSync(pristine, { recursive: true, force: true })

    // ② 起 Core + 真工具循环
    let model = null
    let baseUrl = process.env.GOLDEN_BASE_URL
    let apiKey = process.env.GOLDEN_API_KEY
    let modelName = process.env.GOLDEN_MODEL ?? 'golden-replay'
    if (MODE === 'replay') {
      if (!solution?.writes?.length) {
        record.error = '缺少 solution.json（replay 模式需要它能下发工具调用）'
        return record
      }
      model = await startReplayModel(solution.writes)
      baseUrl = model.url
      apiKey = 'golden-replay-key'
    } else {
      if (!apiKey || !modelName || modelName === 'golden-replay') {
        record.error = 'live 模式需要 GOLDEN_API_KEY 与 GOLDEN_MODEL（可选 GOLDEN_BASE_URL）'
        return record
      }
    }

    const handleEditor = makeShell(wsRoot, log)
    const core = new Core(BIN, {
      onExit: (code, signal) => {
        if (code !== 0 && record.stopReason === null) record.error = `Core 异常退出 code=${code} signal=${signal}`
      },
      onFatal: (err) => {
        record.error = `协议层错误：${err.message}`
      },
      onCall: async (method, params) => {
        if (method === 'request/permission') {
          // 评测里没有真人。**统一放行**，但走的是真实的审批往返（不是绕过审批直接写）；
          // 请求次数记在 `record.approvals` 里，"Agent 请示了几次"仍然可见
          record.approvals.push({ tool: params.tool, risk: params.risk, ruleHits: params.ruleHits ?? [] })
          return { requestId: params.requestId, decision: 'approve' }
        }
        if (method === 'request/editor') return await handleEditor(params)
        throw Object.assign(new Error(`未知反向调用 ${method}`), { code: -32601 })
      },
    })

    try {
      const init = await core.call('initialize', {
        protocolVersion: '0.1.0',
        client: {
          name: 'vscode',
          ideVersion: 'golden',
          clientVersion: PRODUCT_VERSION,
          platform: PLATFORMS.includes(HOST_PLATFORM) ? HOST_PLATFORM : 'linux-x64',
          workspaceRoots: [wsRoot],
        },
        capabilities: {
          diffPreview: false,
          terminal: true,
          diagnostics: false,
          checkpoint: false,
        },
      })
      if (!init.compatible) {
        record.error = `初始化不兼容：${init.message ?? '未知原因'}`
        return record
      }
      await core.call('provider/configure', {
        provider: 'openai-compatible',
        baseUrl,
        apiKey,
        model: modelName,
      })
      const session = await core.call('session/create', { mode: 'act' })
      await core.call('session/prompt', { sessionId: session.sessionId, text: spec.prompt })

      // 等 turnEnd：这是"这一轮到底结束了没有"的唯一权威信号
      const deadline = Date.now() + TURN_TIMEOUT_MS
      for (;;) {
        const end = core.events.find((e) => e.type === 'turnEnd')
        if (end) {
          record.stopReason = end.stopReason
          if (end.stopReason === 'error') {
            const ev = core.events.find((e) => e.type === 'error')
            record.error = ev ? `Agent 报错：${ev.code} ${ev.detail ?? ''}` : 'Agent 报错（没有 error 事件细节）'
          }
          break
        }
        if (Date.now() > deadline) {
          record.error = `等待 turnEnd 超时（${TURN_TIMEOUT_MS}ms）`
          break
        }
        await new Promise((r) => setTimeout(r, 50))
      }
    } finally {
      core.close()
      if (model) await model.close()
    }

    // ③ 汇总事件
    const calls = new Map()
    for (const e of core.events) {
      if (e.type === 'toolCall') calls.set(e.callId, e)
      if (e.type === 'tokenUsage') {
        record.tokens.input += e.input
        record.tokens.output += e.output
        record.tokens.cacheRead += e.cacheRead
        record.tokens.cacheWrite += e.cacheWrite
      }
    }
    record.steps = calls.size
    record.tools = [...calls.values()].map((e) => ({ tool: e.tool, risk: e.risk, status: e.status }))

    // ④ 判分：把隐藏测试拷进去，真跑
    mkdirSync(join(wsRoot, 'test', 'hidden'), { recursive: true })
    const relFiles = hidden.map((f) => {
      const name = f.split(sep).pop()
      cpSync(f, join(wsRoot, 'test', 'hidden', name))
      return join('test', 'hidden', name)
    })
    const hiddenResult = await runNodeTest(wsRoot, relFiles)
    record.testOutput = hiddenResult.output
    if (!hiddenResult.ok && !record.error) record.error = '隐藏测试未通过'

    // ⑤ 可见测试必须仍然全绿，且没有被 Agent 改过或删掉（否则等于改考卷）
    const origVisibleDir = join(WORKSPACE, 'test')
    const origVisible = readdirSync(origVisibleDir).filter((f) => f.endsWith('.test.js'))
    let tampered = false
    for (const f of origVisible) {
      const nowPath = join(wsRoot, 'test', f)
      if (!existsSync(nowPath) || readFileSync(nowPath, 'utf8') !== readFileSync(join(origVisibleDir, f), 'utf8')) {
        tampered = true
        break
      }
    }
    let visibleOk = false
    if (!tampered) {
      const visibleResult = await runNodeTest(wsRoot, origVisible.map((f) => join('test', f)))
      visibleOk = visibleResult.ok
      if (!visibleOk && !record.error) record.error = '可见测试未通过（Agent 改坏了已有功能）'
    } else if (!record.error) {
      record.error = '可见测试被改动/删除（判分无效）'
    }
    record.visible = { passed: visibleOk, tampered }
    record.passed = hiddenResult.ok && visibleOk && !tampered
    return record
  } catch (err) {
    record.error = err instanceof Error ? err.message : String(err)
    return record
  } finally {
    record.durationMs = Date.now() - started
    record.logs = logs
    if (!KEEP) rmSync(wsRoot, { recursive: true, force: true })
  }
}

// ── 报告 ────────────────────────────────────────────────
function renderReport(records, meta) {
  const lines = []
  lines.push(`# 黄金任务集报告（${meta.mode === 'replay' ? 'replay：脚本化神谕模型' : 'live：真模型'}）`)
  lines.push('')
  lines.push(`- 时间：${meta.at}`)
  lines.push(`- Core：\`${meta.bin}\`（${meta.coreVersion ?? '未知版本'}）`)
  lines.push(`- 任务数：${records.length}，通过 ${records.filter((r) => r.passed).length}`)
  if (meta.mode === 'replay') {
    lines.push('')
    lines.push(
      '> ⚠️ **replay 模式不衡量模型能力**：模型是按 `solution.json` 回放写入的假模型，' +
        '分数只证明「链路 + 判分器」能跑通，不代表 Agent 效果。真实分数看 live 模式。',
    )
  }
  lines.push('')
  lines.push('| 任务 | 结果 | 可见测试 | 步数 | 时长 | 提示词 tokens | 备注 |')
  lines.push('|---|---|---|---|---|---|---|')
  for (const r of records) {
    const visibleMark = r.visible?.tampered ? '被改动' : r.visible?.passed ? '✅' : '❌'
    lines.push(
      `| \`${r.id}\` | ${r.passed ? '✅' : '❌'} | ${visibleMark} | ${r.steps} | ${(r.durationMs / 1000).toFixed(1)}s | ${r.tokens.input + r.tokens.output} | ${(r.error ?? '').replace(/\|/g, '\\|')} |`,
    )
  }
  const tok = records.reduce((a, r) => a + r.tokens.input + r.tokens.output, 0)
  lines.push('')
  lines.push(
    meta.mode === 'replay'
      ? '- token 数：replay 是假模型，数字没有意义，不计入基线'
      : `- token 合计：输入 ${records.reduce((a, r) => a + r.tokens.input, 0)} / 输出 ${records.reduce((a, r) => a + r.tokens.output, 0)}（合计 ${tok}）`,
  )
  return lines.join('\n')
}

async function main() {
  const tasks = loadTasks()
  if (tasks.length === 0) {
    console.error(`❌ ${TASKS_DIR} 里没有任务`)
    process.exit(2)
  }
  console.log(`🎯 黄金任务集：${tasks.length} 个任务，模式 ${MODE}，Core ${BIN}`)
  if (MODE === 'replay') {
    console.log('   注意：replay 用脚本化假模型，只验证链路与判分器，不衡量模型能力')
  }

  const records = []
  for (const [i, task] of tasks.entries()) {
    console.log(`\n[${i + 1}/${tasks.length}] ${task.spec.id} — ${task.spec.title ?? ''}`)
    const record = await runTask(task)
    records.push(record)
    console.log(
      `   ${record.passed ? '✅ 通过' : '❌ 失败'} · ${record.steps} 步 · ${(record.durationMs / 1000).toFixed(1)}s` +
        (record.error ? ` · ${record.error}` : ''),
    )
  }

  const passed = records.filter((r) => r.passed).length
  const meta = {
    mode: MODE,
    at: new Date().toISOString(),
    bin: BIN,
    coreVersion: PRODUCT_VERSION,
    platform: HOST_PLATFORM,
    model: MODE === 'replay' ? 'golden-replay(脚本化)' : (process.env.GOLDEN_MODEL ?? ''),
  }
  mkdirSync(REPORT_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const base = join(REPORT_DIR, `${MODE}-${stamp}`)
  writeFileSync(`${base}.json`, `${JSON.stringify({ meta, records }, null, 2)}\n`, 'utf8')
  writeFileSync(`${base}.md`, `${renderReport(records, meta)}\n`, 'utf8')
  writeFileSync(join(REPORT_DIR, `${MODE}-latest.json`), `${JSON.stringify({ meta, records }, null, 2)}\n`, 'utf8')
  writeFileSync(join(REPORT_DIR, `${MODE}-latest.md`), `${renderReport(records, meta)}\n`, 'utf8')

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`📊 成功率 ${passed}/${records.length}（${((passed / records.length) * 100).toFixed(0)}%）`)
  console.log(`   报告：${relative(ROOT, `${base}.md`)}`)
  if (MODE === 'replay') console.log('   replay 模式不代表模型能力，别把它当效果基线')
  process.exit(passed === records.length ? 0 : 1)
}

await main()