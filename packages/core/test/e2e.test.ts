// Core 端到端测试：真的起一个子进程，真的走 stdin/stdout 帧。
//
// 为什么不用「在同进程里调 AgentServer」的单元测试代替：
//   M0 要证明的是管道能通——帧切分、半包、管道污染（日志误写 stdout）、
//   孤儿进程。这些只有真子进程才测得出。
//
// 前提：protocol 与 core 已 tsc 编译到 dist/（由根 package.json 的 test 脚本保证）。

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFileSync } from 'node:fs'
import type { Socket } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { FrameDecoder, Methods, RpcErrorCodes, encodeFrame } from '@vibecoding/protocol'
import { afterEach, describe, expect, it } from 'vitest'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const CORE_ENTRY = join(HERE, '..', 'dist', 'main.js')
const WORKSPACE_ROOT = join(HERE, '..', '..', '..')

type Json = Record<string, unknown>

/** 按 Core 现在发出的源码扩展名花括号 glob 匹配假壳里的文件 */
function matchesSourceGlob(pattern: string, path: string): boolean {
  const m = /\.(?:\{([^}]+)\}|([A-Za-z0-9]+))$/.exec(pattern)
  if (m === null) return true
  const exts = (m[1] ?? m[2] ?? '').split(',')
  return exts.some((ext) => path.toLowerCase().endsWith(`.${ext.toLowerCase()}`))
}

/** 本地假模型端点：真实 HTTP + 真实 SSE，用来验证"网络这段真的通了" */
async function startMockModel(opts: {
  chunks: string[]
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_cache_hit_tokens?: number }
  finishReason?: string
  delayMs?: number
  hang?: boolean
}): Promise<{
  url: string
  requests: Array<{ headers: Record<string, unknown>; body: string }>
  close: () => Promise<void>
}> {
  const { createServer } = await import('node:http')
  const requests: Array<{ headers: Record<string, unknown>; body: string }> = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      requests.push({ headers: req.headers as Record<string, unknown>, body })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const delay = opts.delayMs ?? 0
      let i = 0
      const emit = (): void => {
        if (i < opts.chunks.length) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: { content: opts.chunks[i++] } }] })}

`,
          )
          setTimeout(emit, delay)
          return
        }
        if (opts.hang) return // 模拟慢速生成：不发结束，等客户端取消
        if (opts.usage) res.write(`data: ${JSON.stringify({ choices: [], usage: opts.usage })}

`)
        if (opts.finishReason) {
          res.write(
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: opts.finishReason }] })}

`,
          )
        }
        res.write('data: [DONE]\n\n')
        res.end()
      }
      emit()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}


/**
 * 脚本化假模型：第 n 次请求回第 n 组 delta，用来演「先调工具、再根据结果回答」。
 * 真实 SSE 分片——审的就是 Core 有没有把分片拼对。
 */
async function startScriptedModel(turns: Array<Array<Record<string, unknown>>>): Promise<{
  url: string
  requests: Array<{ headers: Record<string, unknown>; body: string }>
  close: () => Promise<void>
}> {
  const { createServer } = await import('node:http')
  const requests: Array<{ headers: Record<string, unknown>; body: string }> = []
  let served = 0
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      requests.push({ headers: req.headers as Record<string, unknown>, body })
      const deltas = turns[Math.min(served, turns.length - 1)] ?? []
      served++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const delta of deltas) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`)
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/** OpenAI 兼容的假 embedding 端点：按文本映射到二维向量 */
async function startEmbeddingEndpoint(): Promise<{
  url: string
  requests: Array<{ url: string; auth: string; body: { model: string; input: string[] } }>
  close: () => Promise<void>
}> {
  const { createServer } = await import('node:http')
  const requests: Array<{ url: string; auth: string; body: { model: string; input: string[] } }> = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      const parsed = JSON.parse(body) as { model: string; input: string[] }
      requests.push({
        url: req.url ?? '',
        auth: String(req.headers['authorization'] ?? ''),
        body: parsed,
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: parsed.input.map((text, index) => ({
            index,
            embedding:
              text.includes('settleInvoice') || text.includes('take money from customer')
                ? [1, 0]
                : [0, 1],
          })),
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

/** 一个工具调用分两片到达：name+前半段 arguments，再补后半段 */
function toolCallDeltas(id: string, name: string, args: string): Array<Record<string, unknown>> {
  const half = Math.ceil(args.length / 2)
  return [
    {
      tool_calls: [
        { index: 0, id, type: 'function', function: { name, arguments: args.slice(0, half) } },
      ],
    },
    { tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] },
  ]
}


/** Anthropic 原生协议的假端点：按请求次序回放 SSE 事件 */
async function startAnthropicModel(
  turns: Array<Array<{ event: string; data: unknown }>>,
): Promise<{
  url: string
  requests: Array<{ headers: Record<string, unknown>; body: string; url: string }>
  close: () => Promise<void>
}> {
  const { createServer } = await import('node:http')
  const requests: Array<{ headers: Record<string, unknown>; body: string; url: string }> = []
  let served = 0
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      requests.push({ headers: req.headers as Record<string, unknown>, body, url: req.url ?? '' })
      const events = turns[Math.min(served, turns.length - 1)] ?? []
      served++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const ev of events) {
        res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`)
      }
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

class TestClient {
  readonly child: ChildProcessWithoutNullStreams
  private readonly decoder = new FrameDecoder()
  private nextId = 1
  private readonly pending = new Map<number, (msg: Json) => void>()
  private readonly inbox: Json[] = []
  private waiters: Array<() => void> = []
  readonly stderrChunks: string[] = []
  /** 假壳的持久化存储；跨 TestClient 实例传入同一个 map 即可模拟 Core 重启 */
  readonly storage: Map<string, string>

  constructor(storage: Map<string, string> = new Map()) {
    this.storage = storage
    this.child = spawn(process.execPath, [CORE_ENTRY], {
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams

    this.child.stdout.on('data', (chunk: Buffer) => {
      for (const msg of this.decoder.push(chunk)) {
        const m = msg as Json
        if ('method' in m && 'id' in m) {
          const params = m['params'] as Json | undefined
          // 会话存档是壳的职责；这里自动应答，避免每个用例都被 storage/write 卡住
          if (m['method'] === Methods.requestEditor && params?.['op'] === 'storage/read') {
            const content = this.storage.get(String(params['key'])) ?? null
            this.respond(m['id'], { content })
            continue
          }
          if (m['method'] === Methods.requestEditor && params?.['op'] === 'storage/write') {
            this.storage.set(String(params['key']), String(params['content']))
            this.respond(m['id'], { ok: true })
            continue
          }
          // Core → 壳 的反向请求
          this.inbox.push(m)
          this.wake()
        } else if ('id' in m && this.pending.has(m['id'] as number)) {
          const resolve = this.pending.get(m['id'] as number)!
          this.pending.delete(m['id'] as number)
          resolve(m)
        } else {
          this.inbox.push(m) // 通知
          this.wake()
        }
      }
    })
    this.child.stderr.on('data', (c: Buffer) => this.stderrChunks.push(c.toString()))
  }

  get stderr(): string {
    return this.stderrChunks.join('')
  }

  /** 已经收到的 event 通知（断言"推出了什么"时直接查账，不用按顺序抓） */
  events(): Json[] {
    return this.inbox
      .filter((m) => m['method'] === Methods.event && m['params'] != null)
      .map((m) => m['params'] as Json)
  }

  private wake(): void {
    const w = this.waiters
    this.waiters = []
    for (const fn of w) fn()
  }

  private write(msg: unknown): void {
    this.child.stdin.write(Buffer.from(encodeFrame(msg)))
  }

  /** 壳 → Core 的无响应通知 */
  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: '2.0', method, params })
  }

  request(method: string, params?: unknown): Promise<Json> {
    const id = this.nextId++
    this.write(params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`等待 ${method} 响应超时。stderr:\n${this.stderr}`))
      }, 10_000)
      this.pending.set(id, (msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
    })
  }

  /** 轮询取消息；done() 为 true 且 inbox 无匹配时返回 null（不留下悬挂的 waiter） */
  async takeMessageWhile(
    predicate: (m: Json) => boolean,
    done: () => boolean,
    label: string,
  ): Promise<Json | null> {
    const deadline = Date.now() + 10_000
    for (;;) {
      const idx = this.inbox.findIndex(predicate)
      if (idx !== -1) return this.inbox.splice(idx, 1)[0]!
      if (done()) return null
      if (Date.now() > deadline) {
        throw new Error(`等待「${label}」超时。已收到: ${JSON.stringify(this.inbox)}\nstderr:\n${this.stderr}`)
      }
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  /** 等一条满足条件的消息（请求或通知），已到达的也会命中 */
  async expectMessage(predicate: (m: Json) => boolean, label: string): Promise<Json> {
    const deadline = Date.now() + 10_000
    for (;;) {
      const idx = this.inbox.findIndex(predicate)
      if (idx !== -1) return this.inbox.splice(idx, 1)[0]!
      if (Date.now() > deadline) {
        throw new Error(`等待「${label}」超时。已收到: ${JSON.stringify(this.inbox)}\nstderr:\n${this.stderr}`)
      }
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve)
        setTimeout(resolve, 50)
      })
    }
  }

  respond(id: unknown, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result })
  }

  respondError(id: unknown, code: number, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code, message } })
  }

  async closed(): Promise<number | null> {
    if (this.child.exitCode !== null) return this.child.exitCode
    return new Promise((resolve) => this.child.once('exit', (code) => resolve(code)))
  }

  kill(): void {
    if (this.child.exitCode === null) this.child.kill('SIGKILL')
  }
}

let client: TestClient | undefined

function makeClient(storage?: Map<string, string>): TestClient {
  client = new TestClient(storage)
  return client
}

afterEach(() => {
  client?.kill()
  client = undefined
})

const INIT_PARAMS = {
  protocolVersion: '0.1.0',
  client: {
    name: 'vscode',
    ideVersion: '1.116.0',
    clientVersion: '0.0.1',
    platform: 'darwin-arm64',
    workspaceRoots: [WORKSPACE_ROOT],
  },
  capabilities: { diffPreview: true, terminal: true, diagnostics: true, storage: true },
}

describe('Core 端到端', () => {
  it('--version 可执行且只输出一行版本（壳用它探测二进制）', async () => {
    const { execFileSync } = await import('node:child_process')
    const out = execFileSync(process.execPath, [CORE_ENTRY, '--version'], { encoding: 'utf8' })
    expect(out.trim()).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('握手成功并声明真实能力（未实现的能力必须如实为 false）', async () => {
    const c = makeClient()
    const res = await c.request(Methods.initialize, INIT_PARAMS)
    const result = res['result'] as Json

    expect(res['error']).toBeUndefined()
    expect(result['compatible']).toBe(true)
    expect(result['protocolVersion']).toBe('0.1.0')
    expect(result['coreVersion']).toBeTruthy()

    const caps = result['capabilities'] as Json
    expect(caps['streaming']).toBe(true)
    // 壳没声明 checkpoint ⇒ Core 必须如实说没有，不能谎报 true
    expect(caps['checkpoint']).toBe(false)
    // L2 语义索引能力已实现（semanticIndex=能力支持，不等于默认开启）：
    // 只有配置 embeddingModel 才会走向量，未配置时仍是 L1 词法检索
    expect(caps['semanticIndex']).toBe(true)
    expect(caps['inlineEdit']).toBe(true)
  })

  it('initialize.network 经本地代理访问自签 HTTPS 端点并完成 probe', async () => {
    const { createServer: createHttpsServer } = await import('node:https')
    const { createServer: createHttpServer } = await import('node:http')
    const { connect: netConnect } = await import('node:net')
    const cert = readFileSync(join(HERE, 'fixtures', 'localhost-cert.pem'), 'utf8')
    const key = readFileSync(join(HERE, 'fixtures', 'localhost-key.pem'), 'utf8')
    const sockets = new Set<Socket>()
    const track = (socket: Socket): void => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    }
    const requests: string[] = []
    const httpsServer = createHttpsServer({ key, cert }, (req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8')
      })
      req.on('end', () => {
        requests.push(`${req.method ?? ''} ${req.url ?? ''} ${body.length > 0 ? 'body' : 'empty'}`)
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '隧道通了' } }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    httpsServer.on('connection', track)
    await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', resolve))
    const targetPort = (httpsServer.address() as { port: number }).port

    let connects = 0
    const proxy = createHttpServer()
    proxy.on('connection', track)
    proxy.on('connect', (req, socket, head) => {
      connects++
      const [host, port] = (req.url ?? '').split(':')
      if (!host || !port) {
        socket.destroy()
        return
      }
      const upstream = netConnect(Number(port), host, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        upstream.pipe(socket)
        socket.pipe(upstream)
      })
      track(upstream)
      upstream.on('error', () => socket.destroy())
      socket.on('error', () => upstream.destroy())
    })
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
    const proxyPort = (proxy.address() as { port: number }).port

    const c = makeClient()
    try {
      const initialized = await c.request(Methods.initialize, {
        ...INIT_PARAMS,
        network: {
          proxyUrl: `http://127.0.0.1:${proxyPort}`,
          caCertificates: [cert],
          strictSSL: true,
        },
      })
      expect(initialized['error']).toBeUndefined()
      expect((initialized['result'] as Json)['compatible']).toBe(true)

      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: `https://localhost:${targetPort}`,
        apiKey: 'sk-network-test',
        model: 'tunnel-model',
      })
      const probed = await c.request(Methods.providerProbe, {})
      expect((probed['error'] as Json | undefined)?.message).toBeUndefined()
      expect((probed['result'] as Json)['ok']).toBe(true)
      expect(String((probed['result'] as Json)['reply'])).toContain('隧道通了')
      expect(connects).toBe(1)
      expect(requests[0]).toContain('POST /chat/completions')
    } finally {
      c.kill()
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
      await new Promise<void>((resolve) => httpsServer.close(() => resolve()))
    }
  })

  it('initialize.network 非法代理协议返回 invalidParams，而不是静默直连', async () => {
    const c = makeClient()
    const res = await c.request(Methods.initialize, {
      ...INIT_PARAMS,
      network: { proxyUrl: 'socks5://127.0.0.1:1080' },
    })
    expect((res['error'] as Json)['code']).toBe(RpcErrorCodes.invalidParams)
    expect(String((res['error'] as Json)['message'])).toContain('网络配置不合法')
  })

  it('企业策略握手回显摘要，并禁止未授权执行模式', async () => {
    const c = makeClient()
    const res = await c.request(Methods.initialize, {
      ...INIT_PARAMS,
      policy: {
        version: 1,
        allowedModes: ['plan'],
        allowedTools: ['read_file', 'run_terminal'],
        allowTerminal: false,
        sensitivePaths: ['private-zone'],
      },
      policySource: 'workspace:.vibecoding/policy.json',
    })
    const result = res['result'] as Json
    expect(result['compatible']).toBe(true)
    expect(result['policy']).toEqual({
      source: 'workspace:.vibecoding/policy.json',
      allowedModes: ['plan'],
      allowedTools: ['read_file'],
      allowTerminal: false,
      sensitivePaths: ['private-zone'],
    })

    const denied = await c.request(Methods.sessionCreate, { mode: 'act' })
    expect((denied['error'] as Json)['code']).toBe(RpcErrorCodes.invalidParams)
    expect(String((denied['error'] as Json)['message'])).toContain('企业策略禁止执行模式')

    const allowed = await c.request(Methods.sessionCreate, { mode: 'plan' })
    expect((allowed['error'] as unknown)).toBeUndefined()
  })

  it('企业策略可热更新：收紧限制立即生效，移除后恢复默认规则', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, {
      ...INIT_PARAMS,
      policy: { version: 1 },
      policySource: 'workspace:.vibecoding/policy.json',
    })
    const updated = await c.request(Methods.policyUpdate, {
      policy: {
        version: 1,
        allowedModes: ['plan', 'act'],
        allowedTools: ['read_file'],
        allowTerminal: false,
        sensitivePaths: ['private-zone'],
      },
      policySource: 'workspace:.vibecoding/policy.json',
    })
    expect((updated['result'] as Json)['policy']).toEqual({
      source: 'workspace:.vibecoding/policy.json',
      allowedModes: ['plan', 'act'],
      allowedTools: ['read_file'],
      allowTerminal: false,
      sensitivePaths: ['private-zone'],
    })

    const allowed = await c.request(Methods.sessionCreate, { mode: 'act' })
    expect((allowed['error'] as unknown)).toBeUndefined()
    const deniedPath = await c.request(Methods.toolInvoke, {
      name: 'read_file',
      args: { path: 'src/private-zone/report.txt' },
    })
    expect(String((deniedPath['result'] as Json)['text'])).toContain('策略敏感路径')

    const toolRemoved = await c.request(Methods.policyUpdate, {
      policy: { version: 1, allowedModes: ['plan', 'act'], allowedTools: ['list_dir'] },
      policySource: 'env:VIBECODING_POLICY_FILE',
    })
    expect((toolRemoved['error'] as unknown)).toBeUndefined()
    const deniedTool = await c.request(Methods.toolInvoke, {
      name: 'read_file',
      args: { path: 'README.md' },
    })
    expect((deniedTool['result'] as Json)['status']).toBe('denied')
    expect(String((deniedTool['result'] as Json)['text'])).toContain('企业策略禁止使用工具：read_file')

    await c.request(Methods.policyUpdate, {
      policy: { version: 1, allowedModes: ['plan'] },
      policySource: 'env:VIBECODING_POLICY_FILE',
    })
    const deniedMode = await c.request(Methods.sessionCreate, { mode: 'act' })
    expect(String((deniedMode['error'] as Json)['message'])).toContain('企业策略禁止执行模式')

    const removed = await c.request(Methods.policyUpdate, {})
    expect((removed['result'] as Json)['policy']).toBeUndefined()
    const allowedAgain = await c.request(Methods.sessionCreate, { mode: 'act' })
    expect((allowedAgain['error'] as unknown)).toBeUndefined()
  })

  it('企业策略文件的实际路径不允许被 Agent 写入', async () => {
    const model = await startScriptedModel([
      toolCallDeltas(
        'call_policy_write',
        'write_file',
        JSON.stringify({ path: 'config/enterprise-policy.json', content: '{"version":1}' }),
      ),
      [{ content: '无法改写策略' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, {
        ...INIT_PARAMS,
        policy: { version: 1 },
        policySource: 'env:VIBECODING_POLICY_FILE',
        policyPath: `${WORKSPACE_ROOT}/config/enterprise-policy.json`,
      })
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, { mode: 'act' })
      const sessionId = (created['result'] as Json)['sessionId'] as string
      await c.request(Methods.sessionPrompt, { sessionId, text: '改一下策略文件' })
      await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      const editorOps = (c as unknown as { inbox: Json[] }).inbox
        .filter((m) => m['method'] === Methods.requestEditor)
        .map((m) => String((m['params'] as Json)['op']))
      expect(editorOps).not.toContain('fs/write')
      expect(editorOps).not.toContain('fs/stat')
      const toolMsg = (JSON.parse(model.requests.at(-1)!.body) as {
        messages: Array<Record<string, unknown>>
      }).messages.find((m) => m['role'] === 'tool')
      expect(String(toolMsg?.['content'])).toContain('企业策略文件不允许由 Agent 改写')
      const denied = c.events().find((e) => e['type'] === 'toolCall' && e['status'] === 'denied')
      expect(denied?.['tool']).toBe('write_file')
    } finally {
      await model.close()
    }
  })

  it('企业策略敏感路径在 tool/invoke 中直接拒绝', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, {
      ...INIT_PARAMS,
      policy: { version: 1, sensitivePaths: ['private-zone'] },
      policySource: 'workspace:.vibecoding/policy.json',
    })
    const res = await c.request(Methods.toolInvoke, {
      name: 'read_file',
      args: { path: 'src/private-zone/report.txt' },
    })
    const result = res['result'] as Json
    expect(result['status']).toBe('denied')
    expect(String(result['text'])).toContain('策略敏感路径')
  })

  it('企业策略过滤发给模型的工具定义，allowTerminal=false 移除终端工具', async () => {
    const model = await startMockModel({ chunks: ['好的'], finishReason: 'stop' })
    try {
      const c = makeClient()
      await c.request(Methods.initialize, {
        ...INIT_PARAMS,
        policy: {
          version: 1,
          allowedModes: ['act'],
          allowedTools: ['read_file', 'run_terminal'],
          allowTerminal: false,
        },
        policySource: 'env:VIBECODING_POLICY_FILE',
      })
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, { mode: 'act' })
      const sessionId = (created['result'] as Json)['sessionId'] as string
      await c.request(Methods.sessionPrompt, { sessionId, text: '你好' })
      await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      const body = JSON.parse(model.requests.at(-1)!.body) as {
        tools?: Array<{ function?: { name?: string } }>
      }
      expect(body.tools?.map((t) => t.function?.name)).toEqual(['read_file'])
    } finally {
      await model.close()
    }
  })

  it('握手后 Core 主动推通知（证明 Core → 壳 通道可用）', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, INIT_PARAMS)
    const note = await c.expectMessage(
      (m) => m['method'] === Methods.event && (m['params'] as Json)?.['type'] === 'indexStatus',
      'indexStatus 通知',
    )
    expect((note['params'] as Json)['phase']).toBe('idle')
  })

  it('协议版本不匹配时返回 compatible=false 且给出人话，不静默降级', async () => {
    const c = makeClient()
    const res = await c.request(Methods.initialize, {
      ...INIT_PARAMS,
      protocolVersion: '9.9.9',
    })
    const result = res['result'] as Json
    expect(result['compatible']).toBe(false)
    expect(typeof result['message']).toBe('string')
    expect(String(result['message'])).toContain('9.9.9')
  })

  it('未 initialize 就调 session/create 被拒绝', async () => {
    const c = makeClient()
    const res = await c.request(Methods.sessionCreate, { mode: 'act' })
    expect((res['error'] as Json)['code']).toBe(-32600)
  })

  it('未知方法返回 methodNotFound，而不是假装成功', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, INIT_PARAMS)
    const res = await c.request('does/not/exist', {})
    expect((res['error'] as Json)['code']).toBe(-32601)
  })

  it('非法参数返回 invalidParams', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, INIT_PARAMS)
    const res = await c.request(Methods.sessionPrompt, { sessionId: 'sess_1' }) // 缺 text
    expect((res['error'] as Json)['code']).toBe(-32602)
  })

  it('tool/invoke 只读工具：read_file 经壳 fs/read 返回结构化结果', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, INIT_PARAMS)
    const pending = c.request(Methods.toolInvoke, {
      name: 'read_file',
      args: { path: 'packages/core/src/tools.ts' },
    })
    const req = await c.expectMessage(
      (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)?.['op'] === 'fs/read',
      'fs/read 反向调用',
    )
    expect((req['params'] as Json)['path']).toBe('packages/core/src/tools.ts')
    c.respond(req['id'], {
      text: 'export const answer = 42\n',
      version: 'v1',
      eol: '\n',
      fromBuffer: false,
      truncated: false,
    })
    const res = await pending
    expect(res['error']).toBeUndefined()
    const result = res['result'] as Json
    expect(result['status']).toBe('done')
    const text = String(result['text'])
    expect(text).toContain('export const answer = 42')
    expect(text).toContain('"path": "packages/core/src/tools.ts"')
  })

  it('tool/invoke 拒绝非只读工具，不开放第二条写/终端通道', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, INIT_PARAMS)
    for (const name of ['write_file', 'run_terminal']) {
      const res = await c.request(Methods.toolInvoke, {
        name,
        args: { path: 'a.ts', content: 'x', command: 'echo hi' },
      })
      expect((res['error'] as Json)['code']).toBe(RpcErrorCodes.unsupportedOp)
      expect(String((res['error'] as Json)['message'])).toContain('只读')
    }
  })

  it('tool/invoke 未 initialize 被拒绝', async () => {
    const c = makeClient()
    const res = await c.request(Methods.toolInvoke, { name: 'list_dir', args: {} })
    expect((res['error'] as Json)['code']).toBe(-32600)
  })

  it('没配模型时给出可执行的错误，而不是静默失败', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, INIT_PARAMS)
    const created = await c.request(Methods.sessionCreate, {})
    // 如实汇报"没有模型"，不能假装已经选好
    expect((created['result'] as Json)['model']).toBe('none')

    const sessionId = (created['result'] as Json)['sessionId'] as string
    await c.request(Methods.sessionPrompt, { sessionId, text: '你好' })

    const errEvt = await c.expectMessage(
      (m) => m['params'] != null && (m['params'] as Json)['type'] === 'error',
      'error 事件',
    )
    const p = errEvt['params'] as Json
    expect(p['code']).toBe('PROVIDER_AUTH')
    expect(String(p['hint'])).toContain('API Key')

    const end = await c.expectMessage(
      (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
      'turnEnd',
    )
    expect((end['params'] as Json)['stopReason']).toBe('error')
  })

  it('配好端点后真流式：configure → probe → prompt → 分块文本 → usage → turnEnd', async () => {
    const model = await startMockModel({
      chunks: ['你', '好', '，世界'],
      usage: { prompt_tokens: 30, completion_tokens: 3, prompt_cache_hit_tokens: 10 },
      finishReason: 'stop',
    })
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)

      const configured = await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      expect((configured['result'] as Json)['ok']).toBe(true)

      const probed = await c.request(Methods.providerProbe, {})
      expect((probed['result'] as Json)['ok']).toBe(true)
      // 探针只要 1 个 token，但端点是否听话不由我们决定：断言"拿回了文本"，
      // 而不是断言某个具体长度（假模型不遵守 max_tokens）
      expect(String((probed['result'] as Json)['reply']).length).toBeGreaterThan(0)
      const probeBody = JSON.parse(model.requests.at(-1)!.body) as Json
      expect(probeBody['max_tokens']).toBe(1)

      const created = await c.request(Methods.sessionCreate, {})
      expect((created['result'] as Json)['model']).toBe('mock-coder')
      const sessionId = (created['result'] as Json)['sessionId'] as string

      await c.request(Methods.sessionPrompt, { sessionId, text: '打个招呼' })
      const end = await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      expect((end['params'] as Json)['stopReason']).toBe('endTurn')

      // 正文是一块块推出来的，不是最后一次性给——这是"流式"的字面含义
      const texts = c
        .events()
        .filter((e) => e['type'] === 'text')
        .map((e) => String(e['part']))
      expect(texts.join('')).toBe('你好，世界')
      expect(texts.length).toBeGreaterThan(1)

      const usage = c.events().find((e) => e['type'] === 'tokenUsage')
      expect(usage?.['input']).toBe(30)
      expect(usage?.['output']).toBe(3)
      expect(usage?.['cacheRead']).toBe(10)
      // 自建模型没有价格表：宁可给 undefined（显示"未知"），也不要编一个 0
      expect(usage?.['costUsd']).toBeUndefined()

      // 发出去的请求本身也要对：鉴权头 + 系统提示 + 用户消息
      const sent = model.requests.at(-1)
      expect(sent?.headers['authorization']).toBe('Bearer sk-e2e-test')
      const body = JSON.parse(sent!.body) as { model: string; messages: Array<{ role: string; content: string }> }
      expect(body.model).toBe('mock-coder')
      expect(body.messages[0]?.role).toBe('system')
      expect(body.messages.at(-1)?.content).toBe('打个招呼')
    } finally {
      await model.close()
    }
  })


  it('Agent 自己读代码：模型要工具 → Core 经壳执行 → 结果回灌 → 最终回答', async () => {
    const model = await startScriptedModel([
      toolCallDeltas('call_1', 'list_dir', '{"path":"packages/core","depth":1}'),
      [{ content: '目录里有 src 和 test' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string

      // 这一轮会卡在反向调用上，先不 await
      const promptPromise = c.request(Methods.sessionPrompt, { sessionId, text: '看看 core 目录' })

      const editorReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor,
        'fs/list 反向调用',
      )
      const op = (editorReq['params'] as Json)['op'] as string
      // 只读工具在 act 模式下不需要问人：先证明"没多问一句"，再看内容对不对
      expect(op).toBe('fs/list')
      const listParams = (editorReq['params'] as Json)['path']
      expect(String(listParams)).toContain('packages/core')

      c.respond(editorReq['id'], {
        entries: [
          { path: 'packages/core/src', isDirectory: true },
          { path: 'packages/core/test', isDirectory: true },
        ],
        truncated: false,
      })

      await promptPromise
      const end = await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      expect((end['params'] as Json)['stopReason']).toBe('endTurn')

      // toolCall 事件要能驱动 UI：pending/running/done 三态都得出现
      const statuses = c
        .events()
        .filter((e) => e['type'] === 'toolCall')
        .map((e) => String(e['status']))
      expect(statuses).toContain('pending')
      expect(statuses).toContain('running')
      expect(statuses).toContain('done')

      const texts = c
        .events()
        .filter((e) => e['type'] === 'text')
        .map((e) => String(e['part']))
      expect(texts.join('')).toBe('目录里有 src 和 test')

      // 第二次请求必须带上工具定义，以及 assistant.tool_calls + role:tool 的完整往返
      const second = JSON.parse(model.requests.at(-1)!.body) as {
        tools?: Array<{ function: { name: string } }>
        messages: Array<Record<string, unknown>>
      }
      expect(second.tools?.map((t) => t.function.name)).toEqual([
        'read_file',
        'list_dir',
        'write_file',
        'search_files',
        'find_symbol',
        'file_outline',
        'get_diagnostics',
        'run_terminal',
      ])
      const assistantMsg = second.messages.find((m) => Array.isArray(m['tool_calls']))
      expect(assistantMsg?.['role']).toBe('assistant')
      const toolMsg = second.messages.find((m) => m['role'] === 'tool')
      expect(toolMsg?.['tool_call_id']).toBe('call_1')
      expect(String(toolMsg?.['content'])).toContain('packages/core/src')
    } finally {
      await model.close()
    }
  })

  it('按符号检索：find_symbol 先建索引（fs/glob + fs/read），命中带文件与行号', async () => {
    const model = await startScriptedModel([
      toolCallDeltas('call_s', 'find_symbol', JSON.stringify({ query: 'getUserProfile' })),
      [{ content: '在 src/user.ts 第 5 行' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string

      const promptPromise = c.request(Methods.sessionPrompt, { sessionId, text: 'getUserProfile 在哪' })

      const fileText = [
        'export interface User {',
        '  id: string',
        '}',
        '',
        'export function getUserProfile(id: string): User {',
        '  return { id }',
        '}',
      ].join('\n')

      let globCalls = 0
      let readCalls = 0
      let sawTurnEnd = false
      for (;;) {
        const msg = await c.expectMessage(
          (m) =>
            m['method'] === Methods.requestEditor ||
            (m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd'),
          '索引的 fs 反向调用或 turnEnd',
        )
        if (msg['method'] !== Methods.requestEditor) {
          sawTurnEnd = true
          break
        }
        const params = msg['params'] as Json
        const op = params['op']
        if (op === 'fs/glob') {
          globCalls++
          // Core 一次请求全部源码扩展名；假壳只放行 .ts，验证聚合后确实拿到源码
          const hit = matchesSourceGlob(String(params['pattern']), 'src/user.ts')
          c.respond(msg['id'], { files: hit ? ['src/user.ts'] : [], truncated: false })
        } else if (op === 'fs/read') {
          readCalls++
          c.respond(msg['id'], {
            text: fileText,
            version: 'v1',
            eol: '\n',
            fromBuffer: true,
            truncated: false,
          })
        } else {
          c.respondError(msg['id'], -32001, `没料到索引会发 ${String(op)}`)
          break
        }
      }

      await promptPromise
      expect(sawTurnEnd).toBe(true)
      expect(globCalls).toBe(1)
      expect(readCalls).toBeGreaterThanOrEqual(1)

      // 索引进度必须被推到壳上（用户看得见"在建索引"，而不是以为卡住了）
      const phases = c
        .events()
        .filter((e) => e['type'] === 'indexStatus')
        .map((e) => String(e['phase']))
      expect(phases).toContain('scanning')
      expect(phases).toContain('ready')

      // 回灌给模型的工具结果里要有文件与行号，否则它拿不到可用位置
      const body = JSON.parse(model.requests.at(-1)!.body) as Json
      const toolMsg = (body['messages'] as Array<Json>).find((m) => m['role'] === 'tool')
      expect(String(toolMsg?.['content'])).toContain('src/user.ts')
      expect(String(toolMsg?.['content'])).toContain('getUserProfile')

      const statuses = c
        .events()
        .filter((e) => e['type'] === 'toolCall')
        .map((e) => String(e['status']))
      expect(statuses).toContain('done')
    } finally {
      await model.close()
    }
  })

  it('L1 索引落盘跨重启复用、编辑通知刷新并回写缓存', async () => {
    type FileState = { text: string; version: string }
    const files: Record<string, FileState> = {
      'src/user.ts': {
        text: 'export function getUserProfile(): void {}\n',
        version: 'v1',
      },
    }
    const storage = new Map<string, string>()
    const serveIndex = async (
      c: TestClient,
      toolName: string,
      args: Record<string, unknown>,
    ): Promise<{ result: Json; ops: string[] }> => {
      let done = false
      const pending = c.request(Methods.toolInvoke, { name: toolName, args })
      void pending.then(() => {
        done = true
      })
      const ops: string[] = []
      for (;;) {
        const msg = await c.takeMessageWhile(
          (m) => m['method'] === Methods.requestEditor,
          () => done,
          '索引 fs 反向调用',
        )
        if (msg === null) break
        const params = msg['params'] as Json
        const op = String(params['op'])
        ops.push(op)
        const path = String(params['path'] ?? '')
        if (op === 'fs/glob') {
          const matched = Object.keys(files)
            .filter((p) => matchesSourceGlob(String(params['pattern']), p))
            .sort()
          c.respond(msg['id'], { files: matched, truncated: false })
        } else if (op === 'fs/read') {
          const file = files[path]
          if (file === undefined) c.respondError(msg['id'], -32000, `文件不存在: ${path}`)
          else
            c.respond(msg['id'], {
              text: file.text,
              version: file.version,
              eol: '\n',
              fromBuffer: true,
              truncated: false,
            })
        } else if (op === 'fs/stat') {
          const file = files[path]
          c.respond(msg['id'], file === undefined ? { exists: false } : { exists: true, version: file.version })
        } else {
          c.respondError(msg['id'], -32001, `没料到索引会发 ${op}`)
        }
      }
      const res = await pending
      if (res['error'] !== undefined) throw new Error(JSON.stringify(res['error']))
      return { result: res['result'] as Json, ops }
    }
    const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
      const deadline = Date.now() + 5_000
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`等待超时: ${label}`)
        await new Promise((r) => setTimeout(r, 20))
      }
    }

    const first = makeClient(storage)
    await first.request(Methods.initialize, INIT_PARAMS)
    const built = await serveIndex(first, 'find_symbol', { query: 'getUserProfile' })
    expect(String(built.result['text'])).toContain('getUserProfile')
    expect(built.ops).toContain('fs/glob')
    expect(built.ops).toContain('fs/read')
    expect(storage.get('index_l1_v1')).toContain('getUserProfile')

    // 用户手改（未保存 buffer）：壳发通知 → Core 重读该文件、刷新符号并回写缓存
    files['src/user.ts'] = {
      text: 'export function editedSymbol(): void {}\n',
      version: 'v2',
    }
    first.notify(Methods.editorChanged, { path: 'src/user.ts' })
    const changed = await first.expectMessage(
      (m) =>
        m['method'] === Methods.requestEditor &&
        (m['params'] as Json)['op'] === 'fs/read' &&
        (m['params'] as Json)['path'] === 'src/user.ts',
      '通知后的 fs/read',
    )
    first.respond(changed['id'], {
      text: files['src/user.ts']!.text,
      version: 'v2',
      eol: '\n',
      fromBuffer: true,
      truncated: false,
    })
    await waitFor(() => storage.get('index_l1_v1')?.includes('editedSymbol') === true, '刷新后缓存写入')
    const afterEdit = await first.request(Methods.toolInvoke, {
      name: 'find_symbol',
      args: { query: 'editedSymbol' },
    })
    expect(String((afterEdit['result'] as Json)['text'])).toContain('editedSymbol')
    first.kill()

    // 重启后：同版本缓存直接复用，不重读正文
    const second = makeClient(storage)
    await second.request(Methods.initialize, INIT_PARAMS)
    const reused = await serveIndex(second, 'find_symbol', { query: 'editedSymbol' })
    expect(reused.ops).not.toContain('fs/read')
    expect(reused.ops).toContain('fs/stat')
    expect(String(reused.result['text'])).toContain('editedSymbol')
    second.kill()

    // 再重启：磁盘/缓冲区版本变了 → 只重读变更文件并更新缓存
    files['src/user.ts'] = {
      text: 'export function symbolsAfterRestart(): void {}\n',
      version: 'v3',
    }
    const third = makeClient(storage)
    await third.request(Methods.initialize, INIT_PARAMS)
    const reconciled = await serveIndex(third, 'find_symbol', { query: 'symbolsAfterRestart' })
    expect(reconciled.ops.filter((op) => op === 'fs/read')).toEqual(['fs/read'])
    expect(String(reconciled.result['text'])).toContain('symbolsAfterRestart')
    expect(storage.get('index_l1_v1')).toContain('symbolsAfterRestart')
    third.kill()
  })

  it('L2 语义索引：配置 embeddingModel 后 find_symbol 走混合检索并报告 embedding 阶段', async () => {
    const embedding = await startEmbeddingEndpoint()
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: embedding.url,
        apiKey: 'sk-e2e-embed',
        model: 'mock-coder',
        embeddingModel: 'embed-v1',
      })

      const billing = [
        'export function settleInvoice(total: number): void {',
        '  // 收款、退款与账单结算',
        '}',
      ].join('\n')
      const other = ['export function unrelatedHelper(): void {}'].join('\n')

      let done = false
      const pending = c
        .request(Methods.toolInvoke, {
          name: 'find_symbol',
          args: { query: 'take money from customer' },
        })
        .then((res) => {
          done = true
          return res
        })

      for (;;) {
        const msg = await c.takeMessageWhile(
          (m) => m['method'] === Methods.requestEditor,
          () => done,
          'L2 索引的 fs 反向调用',
        )
        if (msg === null) break
        const params = msg['params'] as Json
        const op = params['op']
        if (op === 'fs/glob') {
          c.respond(msg['id'], { files: ['src/billing.ts', 'src/other.ts'], truncated: false })
        } else if (op === 'fs/read') {
          const path = String(params['path'])
          c.respond(msg['id'], {
            text: path === 'src/billing.ts' ? billing : other,
            version: 'v1',
            eol: '\n',
            fromBuffer: true,
            truncated: false,
          })
        } else {
          c.respondError(msg['id'], -32001, `没料到 L2 索引会发 ${String(op)}`)
          break
        }
      }

      const res = await pending
      expect(res['error']).toBeUndefined()
      const result = res['result'] as Json
      expect(result['status']).toBe('done')
      const text = String(result['text'])
      expect(text).toContain('settleInvoice')
      expect(text).toContain('"mode": "hybrid"')
      expect(text).toContain('"embedded": 2')

      // 文档一批 + 查询一条：证明真的调用了 embedding，而不是只把配置记下来
      expect(embedding.requests.length).toBeGreaterThanOrEqual(2)
      expect(embedding.requests.every((r) => r.auth === 'Bearer sk-e2e-embed')).toBe(true)
      expect(embedding.requests.every((r) => r.url === '/v1/embeddings')).toBe(true)
      expect(embedding.requests.some((r) => r.body.input.includes('take money from customer'))).toBe(true)

      const phases = c
        .events()
        .filter((e) => e['type'] === 'indexStatus')
        .map((e) => String(e['phase']))
      expect(phases).toContain('embedding')
      expect(phases).toContain('ready')
    } finally {
      await embedding.close()
    }
  })

  it('诊断回灌：get_diagnostics 把 IDE 的编译错误带回模型，且不会把"没分析"当没错误', async () => {
    const model = await startScriptedModel([
      toolCallDeltas(
        'call_d',
        'get_diagnostics',
        JSON.stringify({ paths: ['src/user.ts'], minSeverity: 'warning' }),
      ),
      [{ content: '第 7 行类型不匹配' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string

      const promptPromise = c.request(Methods.sessionPrompt, { sessionId, text: '我改的这个文件有错吗' })

      const diagReq = await c.expectMessage(
        (m) =>
          m['method'] === Methods.requestEditor &&
          (m['params'] as Json)['op'] === 'diagnostics/get',
        'diagnostics/get',
      )
      expect((diagReq['params'] as Json)['paths']).toEqual(['src/user.ts'])
      c.respond(diagReq['id'], {
        items: [
          {
            path: 'src/user.ts',
            line: 7,
            column: 3,
            severity: 'error',
            message: '类型 "string" 不能赋给 "number"',
            source: 'ts',
            code: 'TS2322',
          },
          { path: 'src/user.ts', line: 9, column: 1, severity: 'hint', message: '可以简化' },
        ],
        truncated: false,
        analyzed: 1,
      })

      // 等到本轮真的结束：只看 events 不够，模型可能还在等第二次补全
      await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      await promptPromise
      const body = JSON.parse(model.requests.at(-1)!.body) as Json
      const toolMsg = (body['messages'] as Array<Json>).find((m) => m['role'] === 'tool')
      const content = String(toolMsg?.['content'])
      // minSeverity=warning 时 error 必须在；hint 应被过滤掉
      expect(content).toContain('TS2322')
      expect(content).toContain('类型')
      expect(content).not.toContain('可以简化')
      expect(content).toContain('analyzed')
    } finally {
      await model.close()
    }
  })

  it('跑命令：run_terminal 经壳执行，退出码与输出回灌给模型（审批先问人）', async () => {
    const model = await startScriptedModel([
      toolCallDeltas(
        'call_t',
        'run_terminal',
        JSON.stringify({ command: 'pnpm test -- --run', timeoutMs: 30_000 }),
      ),
      [{ content: '测试挂了，我来看下报错' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string

      const promptPromise = c.request(Methods.sessionPrompt, { sessionId, text: '跑一下测试看看' })

      // act 模式下 execute 风险要问人：先答应审批，命令才会真的发出去
      const askReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestPermission,
        'request/permission',
      )
      expect((askReq['params'] as Json)['tool']).toBe('run_terminal')
      expect((askReq['params'] as Json)['risk']).toBe('execute')
      c.respond(askReq['id'], { requestId: (askReq['params'] as Json)['requestId'], decision: 'approve' })

      const runReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'terminal/run',
        'terminal/run',
      )
      expect((runReq['params'] as Json)['command']).toBe('pnpm test -- --run')
      c.respond(runReq['id'], {
        exitCode: 1,
        stdout: 'FAIL src/user.test.ts > 用户校验\n',
        stderr: 'AssertionError: expected 2 to be 3\n',
        truncated: false,
        timedOut: false,
      })

      await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      await promptPromise
      const body = JSON.parse(model.requests.at(-1)!.body) as Json
      const toolMsg = (body['messages'] as Array<Json>).find((m) => m['role'] === 'tool')
      const content = String(toolMsg?.['content'])
      expect(content).toContain('AssertionError')
      expect(content).toContain('FAIL src/user.test.ts')
      expect(content).toContain('"exitCode":1')
    } finally {
      await model.close()
    }
  })

  it('终端执行中取消回合：发 terminal/cancel，结果如实标 cancelled 并以 cancelled 收场', async () => {
    const model = await startScriptedModel([
      toolCallDeltas(
        'call_cancel_t',
        'run_terminal',
        JSON.stringify({ command: 'pnpm test -- --watch', timeoutMs: 60_000 }),
      ),
      [{ content: '不应继续' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string

      const prompted = await c.request(Methods.sessionPrompt, { sessionId, text: '跑个长命令' })
      const turnId = (prompted['result'] as Json)['turnId'] as string

      const askReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestPermission,
        'request/permission',
      )
      c.respond(askReq['id'], { requestId: (askReq['params'] as Json)['requestId'], decision: 'approve' })

      const runReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'terminal/run',
        'terminal/run',
      )
      const terminalId = String((runReq['params'] as Json)['terminalId'])
      expect(terminalId).not.toBe('')

      const cancelled = await c.request(Methods.sessionCancel, { sessionId, turnId })
      expect((cancelled['result'] as Json)['cancelled']).toBe(true)

      await c.expectMessage(
        (m) =>
          m['method'] === Methods.terminalCancel &&
          (m['params'] as Json)['terminalId'] === terminalId,
        'terminal/cancel',
      )
      c.respond(runReq['id'], {
        exitCode: null,
        stdout: 'partial output\n',
        stderr: '',
        truncated: false,
        timedOut: false,
        cancelled: true,
      })

      const end = await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      expect((end['params'] as Json)['stopReason']).toBe('cancelled')
    } finally {
      await model.close()
    }
  })

  it('写文件要过审批：diff 先到人眼前，批准后才落盘（乐观锁带着读到的版本）', async () => {
    const model = await startScriptedModel([
      toolCallDeltas(
        'call_w',
        'write_file',
        JSON.stringify({ path: 'packages/core/e2e-tmp.ts', content: 'export const x = 1\n' }),
      ),
      [{ content: '已经改好了' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string

      const promptPromise = c.request(Methods.sessionPrompt, { sessionId, text: '把这个文件改一下' })

      // ① 先问壳文件是否存在（写之前必须知道是新建还是修改）
      const statReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'fs/stat',
        'fs/stat',
      )
      expect(String((statReq['params'] as Json)['path'])).toContain('e2e-tmp.ts')
      c.respond(statReq['id'], {
        exists: true,
        isFile: true,
        isDirectory: false,
        version: 'v1',
      })

      // ② 再读现状（算 diff 用）
      const readReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'fs/read',
        'fs/read',
      )
      c.respond(readReq['id'], {
        text: 'export const x = 0\n',
        version: 'v1',
        eol: '\n',
        fromBuffer: true,
        truncated: false,
      })

      // ③ 然后是审批：请求里必须带着 diff，否则用户等于盲签
      const permReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestPermission,
        '审批请求',
      )
      const perm = permReq['params'] as Json
      expect(perm['tool']).toBe('write_file')
      expect(perm['risk']).toBe('write')
      const diff = perm['diff'] as Json
      expect(diff['before']).toBe('export const x = 0\n')
      expect(diff['after']).toBe('export const x = 1\n')
      expect(diff['baseVersion']).toBe('v1')
      expect(diff['stats']).toEqual({ added: 1, removed: 1 })

      // 用户还没点之前，UI 该看到"等你批准"
      const statuses = c.events().filter((e) => e['type'] === 'toolCall').map((e) => String(e['status']))
      expect(statuses).toContain('awaitingApproval')

      c.respond(permReq['id'], { requestId: perm['requestId'], decision: 'approve' })

      // ④ 落盘：版本号必须是刚读到的那个，换行风格也要带上
      const writeReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'fs/write',
        'fs/write',
      )
      const writeParams = writeReq['params'] as Json
      expect(writeParams['baseVersion']).toBe('v1')
      expect(writeParams['content']).toBe('export const x = 1\n')
      expect(writeParams['eol']).toBe('\n')
      c.respond(writeReq['id'], { ok: true, newVersion: 'v2', appliedVia: 'workspaceEdit' })

      // ⑤ 壳声明了 diagnostics，写完之后 Core 会顺手把诊断回灌给模型（只查刚写的这个文件）
      const diagReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'diagnostics/get',
        'diagnostics/get',
      )
      expect((diagReq['params'] as Json)['paths']).toEqual(['packages/core/e2e-tmp.ts'])
      c.respond(diagReq['id'], {
        items: [
          {
            path: 'packages/core/e2e-tmp.ts',
            line: 1,
            column: 14,
            severity: 'error',
            message: '未使用的变量 x',
          },
        ],
        truncated: false,
        analyzed: 1,
      })

      await promptPromise
      const end = await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      expect((end['params'] as Json)['stopReason']).toBe('endTurn')
      expect(
        c
          .events()
          .filter((e) => e['type'] === 'toolCall')
          .map((e) => String(e['status'])),
      ).toContain('done')

      // 模型也该知道"写成功了"以及新版本号
      const lastBody = JSON.parse(model.requests.at(-1)!.body) as {
        tools?: Array<{ function: { name: string } }>
        messages: Array<Record<string, unknown>>
      }
      expect(lastBody.tools?.map((t) => t.function.name)).toContain('write_file')
      const toolMsg = lastBody.messages.find((m) => m['role'] === 'tool')
      expect(String(toolMsg?.['content'])).toContain('"newVersion":"v2"')
      expect(String(toolMsg?.['content'])).toContain('workspaceEdit')
    } finally {
      await model.close()
    }
  })

  it('用户拒绝写文件：不落盘，模型收到的是"被拒绝"而不是"写成功"', async () => {
    const model = await startScriptedModel([
      toolCallDeltas(
        'call_d',
        'write_file',
        JSON.stringify({ path: 'packages/core/e2e-tmp.ts', content: 'boom\n' }),
      ),
      [{ content: '那我不改了' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string

      const promptPromise = c.request(Methods.sessionPrompt, { sessionId, text: '改吧' })

      const statReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'fs/stat',
        'fs/stat',
      )
      c.respond(statReq['id'], { exists: true, isFile: true, isDirectory: false, version: 'v1' })
      const readReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'fs/read',
        'fs/read',
      )
      c.respond(readReq['id'], {
        text: 'old\n',
        version: 'v1',
        eol: '\n',
        fromBuffer: true,
        truncated: false,
      })
      const permReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestPermission,
        '审批请求',
      )
      const perm = permReq['params'] as Json
      c.respond(permReq['id'], {
        requestId: perm['requestId'],
        decision: 'deny',
        reason: '用户按了拒绝',
      })

      await promptPromise
      const end = await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      expect((end['params'] as Json)['stopReason']).toBe('endTurn')

      // 全程没有一次 fs/write：拒绝不是"写完了再说没写"
      const editorOps = (c as unknown as { inbox: Json[] }).inbox
        .filter((m) => m['method'] === Methods.requestEditor)
        .map((m) => String((m['params'] as Json)['op']))
      expect(editorOps).not.toContain('fs/write')

      const toolMsg = (JSON.parse(model.requests.at(-1)!.body) as {
        messages: Array<Record<string, unknown>>
      }).messages.find((m) => m['role'] === 'tool')
      expect(String(toolMsg?.['content'])).toContain('拒绝')

      const denied = c.events().find((e) => e['type'] === 'toolCall' && e['status'] === 'denied')
      expect(denied?.['tool']).toBe('write_file')
    } finally {
      await model.close()
    }
  })

  it('壳声明 checkpoint 后：写之前先建快照、写完补拍、并推出 checkpoint 事件', async () => {
    const model = await startScriptedModel([
      toolCallDeltas(
        'call_ck',
        'write_file',
        JSON.stringify({ path: 'packages/core/e2e-ck.ts', content: 'export const y = 2\n' }),
      ),
      [{ content: '改好了，可以回滚' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, {
        ...INIT_PARAMS,
        capabilities: { ...INIT_PARAMS.capabilities, checkpoint: true },
      })
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string
      const promptPromise = c.request(Methods.sessionPrompt, { sessionId, text: '改一下这个文件' })

      // ① 第一件事必须是建回滚点——先写后建就等于没法回滚
      const ckReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'checkpoint/create',
        'checkpoint/create',
      )
      const ckParams = ckReq['params'] as Json
      expect(String(ckParams['turnId'])).not.toBe('')
      c.respond(ckReq['id'], {
        id: 'ck-1',
        turnId: ckParams['turnId'],
        createdAt: '2026-12-30T00:00:00.000Z',
        label: ckParams['label'],
        filesChanged: 0,
        added: 0,
        removed: 0,
        settled: false,
      })

      const statReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'fs/stat',
        'fs/stat',
      )
      c.respond(statReq['id'], { exists: true, isFile: true, isDirectory: false, version: 'v1' })
      const readReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'fs/read',
        'fs/read',
      )
      c.respond(readReq['id'], {
        text: 'export const y = 1\n',
        version: 'v1',
        eol: '\n',
        fromBuffer: true,
        truncated: false,
      })
      const permReq = await c.expectMessage((m) => m['method'] === Methods.requestPermission, '审批请求')
      c.respond(permReq['id'], { requestId: (permReq['params'] as Json)['requestId'], decision: 'approve' })
      const writeReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'fs/write',
        'fs/write',
      )
      c.respond(writeReq['id'], { ok: true, newVersion: 'v2', appliedVia: 'workspaceEdit' })

      // 写完先回灌诊断（壳声明了 diagnostics），再补拍回滚点
      const diagReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'diagnostics/get',
        'diagnostics/get',
      )
      c.respond(diagReq['id'], { items: [], truncated: false, analyzed: 1 })

      // ② 本轮结束前必须补拍"写完之后"，否则回滚时分不清谁改的
      const settleReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'checkpoint/settle',
        'checkpoint/settle',
      )
      expect((settleReq['params'] as Json)['checkpointId']).toBe('ck-1')
      c.respond(settleReq['id'], { ok: true })

      await promptPromise
      const end = await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      expect((end['params'] as Json)['stopReason']).toBe('endTurn')
      // ③ UI 要能看见"这一轮留了回滚点"
      expect(c.events().filter((e) => e['type'] === 'checkpoint')).toHaveLength(1)
    } finally {
      await model.close()
    }
  })

  it('建不出回滚点就不写：checkpoint 失败时一个 fs/write 都不许发', async () => {
    const model = await startScriptedModel([
      toolCallDeltas(
        'call_ck_fail',
        'write_file',
        JSON.stringify({ path: 'packages/core/e2e-ck2.ts', content: 'export const z = 3\n' }),
      ),
      [{ content: '没能写入' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, {
        ...INIT_PARAMS,
        capabilities: { ...INIT_PARAMS.capabilities, checkpoint: true },
      })
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string
      const promptPromise = c.request(Methods.sessionPrompt, { sessionId, text: '改一下' })

      const ckReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'checkpoint/create',
        'checkpoint/create',
      )
      c.respondError(ckReq['id'], -32000, 'git 不在 PATH 上')

      await promptPromise
      await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )

      // 关键：壳一次都没被要求写文件，也没走审批
      const ops = c
        .inbox
        .filter((m) => m['method'] === Methods.requestEditor)
        .map((m) => String((m['params'] as Json)['op']))
      expect(ops).not.toContain('fs/write')
      expect(
        c
          .events()
          .filter((e) => e['type'] === 'toolCall')
          .map((e) => String(e['status'])),
      ).toContain('failed')

      // 模型必须知道"没写成"，而不是以为写成功了
      const lastBody = JSON.parse(model.requests.at(-1)!.body) as {
        messages: Array<Record<string, unknown>>
      }
      const toolMsg = lastBody.messages.find((m) => m['role'] === 'tool')
      expect(String(toolMsg?.['content'])).toContain('已阻止本轮写入')
    } finally {
      await model.close()
    }
  })

  it('模型点不存在的工具：不执行、不回壳，把错误如实回灌给它', async () => {
    const model = await startScriptedModel([
      toolCallDeltas('call_x', 'rm_rf', '{"path":"/"}'),
      [{ content: '好，我不该那么做' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string
      await c.request(Methods.sessionPrompt, { sessionId, text: '删点东西' })
      await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )

      const failed = c.events().find((e) => e['type'] === 'toolCall' && e['status'] === 'failed')
      expect(failed?.['tool']).toBe('rm_rf')
      // 没有真去问壳 = 危险工具连 IPC 都发不出去
      expect(c.events().filter((e) => e['type'] === 'toolCall').map((e) => e['status'])).not.toContain(
        'running',
      )

      const second = JSON.parse(model.requests.at(-1)!.body) as {
        messages: Array<Record<string, unknown>>
      }
      const toolMsg = second.messages.find((m) => m['role'] === 'tool')
      expect(String(toolMsg?.['content'])).toContain('未知工具')
    } finally {
      await model.close()
    }
  })

  it('原地打转会停下（loopDetected），不会无限烧 token', async () => {
    const same = toolCallDeltas('call_loop', 'list_dir', '{"path":"."}')
    const model = await startScriptedModel([same, same, same, same, same])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string
      const promptPromise = c.request(Methods.sessionPrompt, { sessionId, text: '一直列目录' })

      // 前 3 次（= 重复上限）真的执行，第 4 次判定原地打转、直接停
      for (let i = 0; i < 3; i++) {
        const editorReq = await c.expectMessage(
          (m) => m['method'] === Methods.requestEditor,
          `fs/list 第 ${i + 1} 次`,
        )
        c.respond(editorReq['id'], { entries: [], truncated: false })
      }

      await promptPromise
      const end = await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      expect((end['params'] as Json)['stopReason']).toBe('loopDetected')
      const err = c.events().find((e) => e['type'] === 'error')
      expect(err?.['code']).toBe('LOOP_DETECTED')
    } finally {
      await model.close()
    }
  })


  it('端点拒收 tools 参数时降级为纯对话，而不是整轮失败', async () => {
    // 真实世界里不少"OpenAI 兼容"端点收到 tools 直接 400。这里演那一种
    const { createServer } = await import('node:http')
    const bodies: string[] = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c: Buffer) => {
        body += c.toString('utf8')
      })
      req.on('end', () => {
        bodies.push(body)
        if (body.includes('"tools"')) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'tools is not supported' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '我只能纯聊天' } }] })}

`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: 'sk-e2e-test',
        model: 'no-tools',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string
      await c.request(Methods.sessionPrompt, { sessionId, text: '帮我改代码' })

      const end = await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      expect((end['params'] as Json)['stopReason']).toBe('endTurn')

      // 降级这件事必须说出来，不能悄悄变成"模型不会用工具"
      const err = c.events().find((e) => e['type'] === 'error')
      expect(String(err?.['detail'])).toContain('降级为纯对话')
      expect(
        c
          .events()
          .filter((e) => e['type'] === 'text')
          .map((e) => String(e['part']))
          .join(''),
      ).toBe('我只能纯聊天')

      expect(bodies.length).toBe(2)
      expect(bodies[0]).toContain('"tools"')
      expect(bodies[1]).not.toContain('"tools"')
    } finally {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('取消真能中断进行中的流，并以 cancelled 收场', async () => {
    const model = await startMockModel({ chunks: ['第一块', '第二块'], delayMs: 400, hang: true })
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'k',
        model: 'slow-model',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string
      const prompted = await c.request(Methods.sessionPrompt, { sessionId, text: '慢一点' })
      const turnId = (prompted['result'] as Json)['turnId'] as string

      // 等到第一块文本真的到了，再取消——否则测的是"取消一个还没开始的请求"
      await c.expectMessage(
        (m) =>
          m['params'] != null &&
          (m['params'] as Json)['type'] === 'text' &&
          String((m['params'] as Json)['part']).includes('第一块'),
        '第一块文本',
      )

      const cancelled = await c.request(Methods.sessionCancel, { sessionId, turnId })
      expect((cancelled['result'] as Json)['cancelled']).toBe(true)

      const end = await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      expect((end['params'] as Json)['stopReason']).toBe('cancelled')
    } finally {
      await model.close()
    }
  })


  it('Anthropic 原生协议：走 /v1/messages，工具调用/结果翻译正确并完成工具循环', async () => {
    const model = await startAnthropicModel([
      [
        {
          event: 'message_start',
          data: {
            type: 'message_start',
            message: { id: 'm1', usage: { input_tokens: 5, output_tokens: 1 } },
          },
        },
        {
          event: 'content_block_start',
          data: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'tool_use', id: 'toolu_e2e', name: 'read_file', input: {} },
          },
        },
        {
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: '{"path":"src/demo.ts"}' },
          },
        },
        {
          event: 'message_delta',
          data: {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use' },
            usage: { output_tokens: 4 },
          },
        },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ],
      [
        {
          event: 'message_start',
          data: {
            type: 'message_start',
            message: { id: 'm2', usage: { input_tokens: 9, output_tokens: 1 } },
          },
        },
        {
          event: 'content_block_start',
          data: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          },
        },
        {
          event: 'content_block_delta',
          data: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: '读完了' },
          },
        },
        {
          event: 'message_delta',
          data: {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn' },
            usage: { output_tokens: 3 },
          },
        },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'anthropic',
        baseUrl: model.url,
        apiKey: 'sk-ant-e2e',
        model: 'claude-sonnet-4-5',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string

      const promptPromise = c.request(Methods.sessionPrompt, { sessionId, text: '读 src/demo.ts' })
      const readReq = await c.expectMessage(
        (m) =>
          m['method'] === Methods.requestEditor &&
          (m['params'] as Json)['op'] === 'fs/read',
        'fs/read',
      )
      expect((readReq['params'] as Json)['path']).toBe('src/demo.ts')
      c.respond(readReq['id'], {
        text: 'export const x = 1\n',
        version: 'v1',
        eol: '\n',
        fromBuffer: true,
        truncated: false,
      })

      await promptPromise
      const end = await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      expect((end['params'] as Json)['stopReason']).toBe('endTurn')

      expect(model.requests).toHaveLength(2)
      const first = model.requests[0]!
      expect(first.url).toBe('/v1/messages')
      expect(first.headers['x-api-key']).toBe('sk-ant-e2e')
      expect(first.headers['anthropic-version']).toBe('2023-06-01')
      const firstBody = JSON.parse(first.body) as {
        system?: string
        messages: Array<{ role: string; content: Array<Record<string, unknown>> }>
        tools?: Array<{ name: string }>
      }
      expect(firstBody.system).toContain('当前 IDE：')
      expect(firstBody.messages.some((m) => m.role === 'system')).toBe(false)
      expect(firstBody.tools?.map((t) => t.name)).toContain('read_file')

      const secondBody = JSON.parse(model.requests[1]!.body) as {
        messages: Array<{ role: string; content: Array<Record<string, unknown>> }>
      }
      expect(secondBody.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
      expect(secondBody.messages[1]?.content[0]).toMatchObject({
        type: 'tool_use',
        id: 'toolu_e2e',
        name: 'read_file',
        input: { path: 'src/demo.ts' },
      })
      expect(secondBody.messages[2]?.content[0]).toMatchObject({
        type: 'tool_result',
        tool_use_id: 'toolu_e2e',
      })
      expect(String(secondBody.messages[2]?.content[0]?.['content'])).toContain('export const x = 1')

      const texts = c
        .events()
        .filter((e) => e['type'] === 'text')
        .map((e) => String(e['part']))
      expect(texts.join('')).toBe('读完了')
    } finally {
      await model.close()
    }
  })

  it('历史压缩：超预算时把最老轮次压成 system 摘要，并推送 compaction 事件', async () => {
    const model = await startMockModel({ chunks: ['收到'], finishReason: 'stop' })
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string
      const big = 'x'.repeat(30_000)

      for (let i = 1; i <= 6; i++) {
        await c.request(Methods.sessionPrompt, { sessionId, text: `第${i}轮 ${big}` })
        await c.expectMessage(
          (m) =>
            m['params'] != null &&
            (m['params'] as Json)['type'] === 'turnEnd' &&
            (m['params'] as Json)['turnId'] === `turn_${i}`,
          `第 ${i} 轮 turnEnd`,
        )
      }

      const compaction = c.events().find((e) => e['type'] === 'compaction')
      expect(compaction).toBeDefined()
      expect(Number(compaction?.['summarizedMessages'])).toBeGreaterThan(0)
      expect(Number(compaction?.['beforeChars'])).toBeGreaterThan(Number(compaction?.['afterChars']))
      expect(Number(compaction?.['summaryChars'])).toBeGreaterThan(0)

      const body = JSON.parse(model.requests.at(-1)!.body) as {
        messages: Array<{ role: string; content: string | null }>
      }
      expect(body.messages.filter((m) => m.role === 'system').length).toBeGreaterThanOrEqual(2)
      expect(body.messages[1]?.content).toContain('压缩摘要')
      // 摘要保留了最早一轮的线索，但原始 30k 正文不再被发送
      expect(body.messages[1]?.content).toContain('第1轮')
      expect((body.messages[1]?.content ?? '').length).toBeLessThan(2_000)
      expect(body.messages.at(-1)?.content).toContain('第6轮')
    } finally {
      await model.close()
    }
  })

  it('小上下文模型降级：系统提示要求小步走，历史工具结果被截短并标注', async () => {
    const model = await startScriptedModel([
      toolCallDeltas('call_big', 'read_file', '{"path":"src/big.ts"}'),
      [{ content: '看完了' }],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'ollama',
        baseUrl: model.url,
        model: 'qwen2.5-coder:7b',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string

      const promptPromise = c.request(Methods.sessionPrompt, { sessionId, text: '读 src/big.ts' })
      const readReq = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)['op'] === 'fs/read',
        'fs/read',
      )
      c.respond(readReq['id'], {
        text: 'A'.repeat(2_000),
        version: 'v1',
        eol: '\n',
        fromBuffer: true,
        truncated: false,
      })
      await promptPromise
      await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )

      const second = JSON.parse(model.requests.at(-1)!.body) as {
        messages: Array<{ role: string; content: string | null }>
      }
      expect(String(second.messages[0]?.content)).toContain('上下文窗口较小')
      const toolMsg = second.messages.find((m) => m.role === 'tool')
      expect(String(toolMsg?.content)).toContain('工具结果已截断，原长')
      expect(String(toolMsg?.content).length).toBeLessThan(650)
    } finally {
      await model.close()
    }
  })

  it('摘要路由：配置 summaryModel 后压缩摘要交给小模型生成，主请求带上模型摘要', async () => {
    const main = await startMockModel({ chunks: ['收到'], finishReason: 'stop' })
    const summary = await startMockModel({ chunks: ['模型摘要：早期轮次已合并'], finishReason: 'stop' })
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: main.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      await c.request(Methods.providerConfigure, {
        provider: 'ollama',
        baseUrl: summary.url,
        model: 'qwen2.5-coder:7b',
      })
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        summaryModel: 'qwen2.5-coder:7b',
      })
      const listed = await c.request(Methods.providerList)
      expect((listed['result'] as Json)['summaryModel']).toBe('qwen2.5-coder:7b')

      const created = await c.request(Methods.sessionCreate, { model: 'mock-coder' })
      const sessionId = (created['result'] as Json)['sessionId'] as string
      const big = 'x'.repeat(30_000)
      for (let i = 1; i <= 6; i++) {
        await c.request(Methods.sessionPrompt, { sessionId, text: `第${i}轮 ${big}` })
        await c.expectMessage(
          (m) =>
            m['params'] != null &&
            (m['params'] as Json)['type'] === 'turnEnd' &&
            (m['params'] as Json)['turnId'] === `turn_${i}`,
          `第 ${i} 轮 turnEnd`,
        )
      }

      expect(summary.requests.length).toBeGreaterThanOrEqual(1)
      const summaryBody = JSON.parse(summary.requests[0]!.body) as {
        model: string
        messages: Array<{ role: string; content: string }>
        tools?: unknown
      }
      expect(summaryBody.model).toBe('qwen2.5-coder:7b')
      expect(summaryBody.tools).toBeUndefined()
      expect(summaryBody.messages[0]?.role).toBe('system')
      expect(summaryBody.messages[1]?.content).toContain('第1轮')

      const mainBody = JSON.parse(main.requests.at(-1)!.body) as {
        messages: Array<{ role: string; content: string | null }>
      }
      expect(String(mainBody.messages[1]?.content)).toContain('模型摘要：早期轮次已合并')
    } finally {
      await main.close()
      await summary.close()
    }
  })

  it('plan 模式路由：配置 planModel 后 plan 会话走规划模型，act 会话仍走默认模型', async () => {
    const main = await startMockModel({ chunks: ['默认模型回答'], finishReason: 'stop' })
    const plan = await startMockModel({ chunks: ['规划模型回答'], finishReason: 'stop' })
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: main.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      await c.request(Methods.providerConfigure, {
        provider: 'ollama',
        baseUrl: plan.url,
        model: 'qwen2.5-coder:7b',
      })
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        model: 'mock-coder',
        planModel: 'qwen2.5-coder:7b',
      })

      const planned = await c.request(Methods.sessionCreate, { mode: 'plan' })
      const planSession = (planned['result'] as Json)['sessionId'] as string
      expect((planned['result'] as Json)['model']).toBe('qwen2.5-coder:7b')
      expect((planned['result'] as Json)['provider']).toBe('ollama')
      await c.request(Methods.sessionPrompt, { sessionId: planSession, text: '先规划一下' })
      await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'plan turnEnd',
      )
      expect(plan.requests.length).toBe(1)
      expect(main.requests.length).toBe(0)

      const acted = await c.request(Methods.sessionCreate, { mode: 'act' })
      const actSession = (acted['result'] as Json)['sessionId'] as string
      expect((acted['result'] as Json)['model']).toBe('mock-coder')
      await c.request(Methods.sessionPrompt, { sessionId: actSession, text: '直接改' })
      await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'act turnEnd',
      )
      expect(main.requests.length).toBe(1)
      expect(plan.requests.length).toBe(1)
    } finally {
      await main.close()
      await plan.close()
    }
  })

  it('上下文：@文件 经壳的 fs/read 展开进提示词，并推送 context 统计事件', async () => {
    const model = await startMockModel({ chunks: ['好的'], finishReason: 'stop' })
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-e2e-test',
        model: 'mock-coder',
      })
      const created = await c.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string

      await c.request(Methods.sessionPrompt, {
        sessionId,
        text: '看看 @packages/core/package.json',
        context: [
          {
            kind: 'selection',
            path: 'src/demo.ts',
            text: 'const x = 1',
            startLine: 3,
            endLine: 3,
            eol: '\n',
            dirty: false,
          },
        ],
      })
      // 壳应答 @文件 的 fs/read（真实 Core 二进制发出的反向调用）
      const req = await c.expectMessage(
        (m) => m['method'] === Methods.requestEditor && (m['params'] as Json)?.['op'] === 'fs/read',
        'fs/read 反向调用',
      )
      expect((req['params'] as Json)['path']).toBe('packages/core/package.json')
      c.respond(req['id'], {
        text: '{"name":"@vibecoding/core"}',
        version: 'v1',
        eol: '\n',
        fromBuffer: true,
        truncated: false,
      })

      const end = await c.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        'turnEnd',
      )
      expect((end['params'] as Json)['stopReason']).toBe('endTurn')

      const contextEvent = c.events().find((e) => e['type'] === 'context')
      expect(contextEvent).toBeDefined()
      expect(contextEvent?.['usedChars']).toBeGreaterThan(0)
      expect(contextEvent?.['references']).toEqual(['packages/core/package.json'])
      const kinds = (contextEvent?.['items'] as Json[]).map((i) => i['kind'])
      expect(kinds).toContain('selection')
      expect(kinds).toContain('at-file')

      const body = JSON.parse(model.requests.at(-1)!.body) as {
        messages: Array<{ role: string; content: string }>
      }
      const user = body.messages.at(-1)!.content
      expect(user).toContain('【选中片段】src/demo.ts:3-3')
      expect(user).toContain('【文件】packages/core/package.json')
      expect(user).toContain('@vibecoding/core')
    } finally {
      await model.close()
    }
  })

  it('会话跨进程恢复：存档在壳存储里，Core 重启后 session/load 恢复历史并继续对话', async () => {
    const storage = new Map<string, string>()
    const model = await startMockModel({ chunks: ['第一轮回答'], finishReason: 'stop' })
    try {
      const first = makeClient(storage)
      await first.request(Methods.initialize, INIT_PARAMS)
      await first.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-restore-test',
        model: 'mock-coder',
      })
      const created = await first.request(Methods.sessionCreate, {})
      const sessionId = (created['result'] as Json)['sessionId'] as string
      expect(sessionId).toBe('sess_1')
      await first.request(Methods.sessionPrompt, { sessionId, text: '第一轮问题' })
      await first.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        '第一轮 turnEnd',
      )

      const key = `session_${sessionId}`
      const raw = storage.get(key)
      expect(raw).toBeDefined()
      const archive = JSON.parse(raw!) as Json
      expect(archive['version']).toBe(1)
      expect(archive['sessionId']).toBe(sessionId)
      const messages = archive['messages'] as Json[]
      expect(messages.some((m) => m['role'] === 'user' && String(m['content']).includes('第一轮问题'))).toBe(true)
      expect(messages.some((m) => m['role'] === 'assistant' && m['content'] === '第一轮回答')).toBe(true)

      // 真杀进程，再用同一个壳存储起新 Core；内存里的 sessions 已经没了
      first.kill()

      const second = makeClient(storage)
      await second.request(Methods.initialize, INIT_PARAMS)
      await second.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'sk-restore-test',
        model: 'mock-coder',
      })
      const loaded = await second.request(Methods.sessionLoad, { sessionId })
      expect(loaded['error']).toBeUndefined()
      const result = loaded['result'] as Json
      expect(result['sessionId']).toBe(sessionId)
      expect(result['version']).toBeUndefined()
      const restored = result['messages'] as Json[]
      expect(restored.some((m) => m['role'] === 'user' && String(m['content']).includes('第一轮问题'))).toBe(true)
      expect(restored.some((m) => m['role'] === 'assistant' && m['content'] === '第一轮回答')).toBe(true)

      await second.request(Methods.sessionPrompt, { sessionId, text: '第二轮问题' })
      await second.expectMessage(
        (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
        '第二轮 turnEnd',
      )
      const body = JSON.parse(model.requests.at(-1)!.body) as {
        messages: Array<{ role: string; content: string }>
      }
      const contents = body.messages.map((m) => m.content)
      expect(contents.some((c) => c.includes('第一轮问题'))).toBe(true)
      expect(contents).toContain('第一轮回答')
      expect(contents.some((c) => c.includes('第二轮问题'))).toBe(true)
    } finally {
      await model.close()
    }
  })

  it('session/load 对缺失/损坏存档明确报错，不偷偷新建空会话', async () => {
    const storage = new Map<string, string>()
    const c = makeClient(storage)
    await c.request(Methods.initialize, INIT_PARAMS)

    const missing = await c.request(Methods.sessionLoad, { sessionId: 'sess_1' })
    expect((missing['error'] as Json)['code']).toBe(RpcErrorCodes.invalidParams)
    expect(String((missing['error'] as Json)['message'])).toContain('没有可恢复的会话存档')

    storage.set('session_sess_1', '{not-json')
    const broken = await c.request(Methods.sessionLoad, { sessionId: 'sess_1' })
    expect((broken['error'] as Json)['code']).toBe(RpcErrorCodes.invalidParams)
    expect(String((broken['error'] as Json)['message'])).toContain('不是合法 JSON')

    storage.set('session_sess_1', JSON.stringify({ version: 99, sessionId: 'sess_1' }))
    const incompatible = await c.request(Methods.sessionLoad, { sessionId: 'sess_1' })
    expect((incompatible['error'] as Json)['code']).toBe(RpcErrorCodes.invalidParams)
    expect(String((incompatible['error'] as Json)['message'])).toContain('损坏或版本不兼容')

    // 恢复失败后序号仍保持合法，新建会话不会复用被占用/损坏的 sess_1
    const created = await c.request(Methods.sessionCreate, {})
    expect((created['result'] as Json)['sessionId']).toBe('sess_2')
  })

  it('未声明 storage 能力的壳：不发存档请求，session/load 明确报 unsupportedOp', async () => {
    const storage = new Map<string, string>()
    const c = makeClient(storage)
    const legacyCapabilities = { diffPreview: true, terminal: true, diagnostics: true }
    await c.request(Methods.initialize, { ...INIT_PARAMS, capabilities: legacyCapabilities })

    const created = await c.request(Methods.sessionCreate, {})
    expect(created['result']).toBeDefined()
    expect(storage.size).toBe(0)

    const loaded = await c.request(Methods.sessionLoad, { sessionId: 'sess_2' })
    expect((loaded['error'] as Json)['code']).toBe(RpcErrorCodes.unsupportedOp)
    expect(String((loaded['error'] as Json)['message'])).toContain('未声明 storage 能力')
  })

  it('model/complete 流式补全：modelDelta 事件、文本结果与 usage', async () => {
    const model = await startMockModel({
      chunks: ['你', '好'],
      usage: { prompt_tokens: 12, completion_tokens: 2, prompt_cache_hit_tokens: 4 },
      finishReason: 'stop',
    })
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'k',
        model: 'mock-lm',
      })
      const res = await c.request(Methods.modelComplete, {
        completionId: 'cmp-1',
        messages: [{ role: 'user', content: '打个招呼' }],
        tools: [
          {
            name: 'read_file',
            description: '读文件',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
        toolChoice: 'auto',
      })
      const result = res['result'] as Json
      expect(result['text']).toBe('你好')
      expect(result['model']).toBe('mock-lm')
      expect(result['finishReason']).toBe('stop')
      expect(result['usage']).toEqual({ input: 12, output: 2, cacheRead: 4 })
      expect(result['toolCalls']).toEqual([])
      const deltas = c
        .events()
        .filter((e) => e['type'] === 'modelDelta')
        .map((e) => e['text'])
      expect(deltas).toEqual(['你', '好'])
      const body = JSON.parse(model.requests[0]!.body) as Json
      expect(body['tools']).toEqual([
        {
          type: 'function',
          function: {
            name: 'read_file',
            description: '读文件',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        },
      ])
      expect(body['tool_choice']).toBe('auto')
    } finally {
      await model.close()
    }
  })

  it('inline/edit 只返回选区替换文本：清洗围栏、不建会话、不请求工具', async () => {
    const model = await startMockModel({
      chunks: ['```ts\n  return a - b\n```'],
      usage: { prompt_tokens: 40, completion_tokens: 8 },
      finishReason: 'stop',
    })
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'k',
        model: 'mock-inline',
      })
      const doc = 'export function add(a: number, b: number) {\n  return a + b\n}\n'
      const res = await c.request(Methods.inlineEdit, {
        path: 'src/math.ts',
        instruction: '把加法改成减法',
        documentText: doc,
        selectionStart: doc.indexOf('  return a + b'),
        selectionEnd: doc.indexOf('  return a + b') + '  return a + b'.length,
        languageId: 'typescript',
        requestId: 'inline-1',
      })
      const result = res['result'] as Json
      expect(result['path']).toBe('src/math.ts')
      expect(result['replacement']).toBe('  return a - b')
      expect(result['model']).toBe('mock-inline')
      expect(result['usage']).toEqual({ input: 40, output: 8, cacheRead: 0 })

      const body = JSON.parse(model.requests[0]!.body) as Json
      expect(body['tools']).toBeUndefined()
      expect(body['tool_choice']).toBeUndefined()
      const messages = body['messages'] as Json[]
      expect(messages[0]!['role']).toBe('system')
      expect(String(messages[1]!['content'])).toContain('把加法改成减法')
      expect(String(messages[1]!['content'])).toContain('  return a + b')
      // 不建会话，也不发模型增量事件（壳用进度提示即可）
      expect(c.events().some((e) => e['type'] === 'modelDelta')).toBe(false)
    } finally {
      await model.close()
    }
  })

  it('inline/edit 拒绝越界/空选区，模型截断或空输出时不返回可应用文本', async () => {
    const truncated = await startMockModel({
      chunks: ['  return a - b'],
      finishReason: 'length',
    })
    const empty = await startMockModel({ chunks: ['   '], finishReason: 'stop' })
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: truncated.url,
        apiKey: 'k',
        model: 'mock-inline',
      })
      const baseReq = {
        path: 'a.ts',
        instruction: '改',
        documentText: 'const a = 1\n',
      }
      const outOfRange = await c.request(Methods.inlineEdit, {
        ...baseReq,
        selectionStart: 0,
        selectionEnd: 100,
      })
      expect((outOfRange['error'] as Json)['code']).toBe(RpcErrorCodes.invalidParams)

      const emptySelection = await c.request(Methods.inlineEdit, {
        ...baseReq,
        selectionStart: 1,
        selectionEnd: 1,
      })
      expect((emptySelection['error'] as Json)['code']).toBe(RpcErrorCodes.invalidParams)

      const cut = await c.request(Methods.inlineEdit, {
        ...baseReq,
        selectionStart: 0,
        selectionEnd: 5,
      })
      expect(String((cut['error'] as Json)['message'])).toContain('截断')

      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: empty.url,
        apiKey: 'k',
        model: 'mock-inline',
      })
      const blank = await c.request(Methods.inlineEdit, {
        ...baseReq,
        selectionStart: 0,
        selectionEnd: 5,
      })
      expect(String((blank['error'] as Json)['message'])).toContain('没有返回可用')
    } finally {
      await truncated.close()
      await empty.close()
    }
  })

  it('model/complete 拼接多片工具调用并透传 tool/assistant 历史', async () => {
    const model = await startScriptedModel([
      [...toolCallDeltas('call_lm', 'read_file', '{"path":"README.md"}')],
    ])
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'k',
        model: 'mock-lm',
      })
      const res = await c.request(Methods.modelComplete, {
        completionId: 'cmp-tool',
        messages: [
          { role: 'user', content: '看看 README' },
          { role: 'assistant', content: null, toolCalls: [{ id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' }] },
          { role: 'tool', content: 'file body', toolCallId: 'call_1' },
        ],
        tools: [
          { name: 'read_file', description: '读文件', inputSchema: { type: 'object', properties: {} } },
        ],
        toolChoice: 'required',
      })
      const result = res['result'] as Json
      expect(result['toolCalls']).toEqual([
        { id: 'call_lm', name: 'read_file', arguments: '{"path":"README.md"}' },
      ])
      const body = JSON.parse(model.requests[0]!.body) as Json
      expect(body['tool_choice']).toBe('required')
      const messages = body['messages'] as Json[]
      expect(messages.some((m) => m['role'] === 'assistant' && Array.isArray(m['tool_calls']))).toBe(true)
      expect(messages.some((m) => m['role'] === 'tool' && m['tool_call_id'] === 'call_1')).toBe(true)
    } finally {
      await model.close()
    }
  })

  it('model/cancel 中止进行中的补全请求', async () => {
    const model = await startMockModel({ chunks: ['第一块'], delayMs: 40, hang: true })
    try {
      const c = makeClient()
      await c.request(Methods.initialize, INIT_PARAMS)
      await c.request(Methods.providerConfigure, {
        provider: 'openai-compatible',
        baseUrl: model.url,
        apiKey: 'k',
        model: 'slow-lm',
      })
      const pending = c.request(Methods.modelComplete, {
        completionId: 'cmp-cancel',
        messages: [{ role: 'user', content: '慢一点' }],
      })
      await c.expectMessage(
        (m) =>
          m['params'] != null &&
          (m['params'] as Json)['type'] === 'modelDelta' &&
          String((m['params'] as Json)['text']).includes('第一块'),
        '首块 modelDelta',
      )
      const cancelled = await c.request(Methods.modelCancel, { completionId: 'cmp-cancel' })
      expect(cancelled['result']).toBe(true)
      const res = await pending
      expect((res['error'] as Json)['code']).toBeDefined()
      expect(String((res['error'] as Json)['message'])).toContain('取消')
    } finally {
      await model.close()
    }
  })

  it('stdout 只承载协议帧，日志必须全在 stderr', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, INIT_PARAMS)
    // 解码器能持续工作就说明 stdout 没被日志污染（污染会立刻抛 FrameError）
    const res = await c.request(Methods.sessionCreate, {})
    expect((res['result'] as Json)['sessionId']).toBeTruthy()
    expect(c.stderr).toContain('[core]')
  })

  it('shutdown 后进程正常退出（不留孤儿进程）', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, INIT_PARAMS)
    await c.request(Methods.shutdown)
    const code = await c.closed()
    expect(code).toBe(0)
  })

  it('壳断开 stdin 时 Core 自行退出（关 IDE 不留后台进程）', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, INIT_PARAMS)
    c.child.stdin.end()
    const code = await c.closed()
    expect(code).toBe(0)
  })
})