// Core 端到端测试：真的起一个子进程，真的走 stdin/stdout 帧。
//
// 为什么不用「在同进程里调 AgentServer」的单元测试代替：
//   M0 要证明的是管道能通——帧切分、半包、管道污染（日志误写 stdout）、
//   孤儿进程。这些只有真子进程才测得出。
//
// 前提：protocol 与 core 已 tsc 编译到 dist/（由根 package.json 的 test 脚本保证）。

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { FrameDecoder, Methods, encodeFrame } from '@vibecoding/protocol'
import { afterEach, describe, expect, it } from 'vitest'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const CORE_ENTRY = join(HERE, '..', 'dist', 'main.js')
const WORKSPACE_ROOT = join(HERE, '..', '..', '..')

type Json = Record<string, unknown>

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

class TestClient {
  readonly child: ChildProcessWithoutNullStreams
  private readonly decoder = new FrameDecoder()
  private nextId = 1
  private readonly pending = new Map<number, (msg: Json) => void>()
  private readonly inbox: Json[] = []
  private waiters: Array<() => void> = []
  readonly stderrChunks: string[] = []

  constructor() {
    this.child = spawn(process.execPath, [CORE_ENTRY], {
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams

    this.child.stdout.on('data', (chunk: Buffer) => {
      for (const msg of this.decoder.push(chunk)) {
        const m = msg as Json
        if ('method' in m && 'id' in m) {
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

function makeClient(): TestClient {
  client = new TestClient()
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
  capabilities: { diffPreview: true, terminal: true, diagnostics: true },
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
    // M0 尚未实现 checkpoint / 索引：必须如实 false，不能谎报 true
    expect(caps['checkpoint']).toBe(false)
    expect(caps['semanticIndex']).toBe(false)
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