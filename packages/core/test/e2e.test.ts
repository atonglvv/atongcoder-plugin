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

  it('一轮完整往返：壳 → Core → 壳(fs/stat) → Core → 事件流', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, INIT_PARAMS)

    const created = await c.request(Methods.sessionCreate, { mode: 'act' })
    const sessionId = (created['result'] as Json)['sessionId'] as string
    expect(sessionId).toBeTruthy()

    const prompted = await c.request(Methods.sessionPrompt, {
      sessionId,
      text: 'M0 冒烟',
      context: [],
    })
    const turnId = (prompted['result'] as Json)['turnId'] as string
    expect(turnId).toBeTruthy()

    // 关键断言：Core 没有自己去 stat 文件，而是反向请求壳
    const editorReq = await c.expectMessage(
      (m) => m['method'] === Methods.requestEditor,
      'request/editor 反向调用',
    )
    const op = editorReq['params'] as Json
    expect(op['op']).toBe('fs/stat')
    expect(op['path']).toBe(WORKSPACE_ROOT)

    // 壳回复后，Core 应当继续跑完并结束该轮
    c.respond(editorReq['id'], {
      exists: true,
      isFile: false,
      isDirectory: true,
    })

    const end = await c.expectMessage(
      (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
      'turnEnd 事件',
    )
    expect((end['params'] as Json)['stopReason']).toBe('endTurn')
    expect((end['params'] as Json)['turnId']).toBe(turnId)
  })

  it('壳拒绝反向调用时，该轮以 error 事件收场而不是挂死', async () => {
    const c = makeClient()
    await c.request(Methods.initialize, INIT_PARAMS)
    const created = await c.request(Methods.sessionCreate, {})
    const sessionId = (created['result'] as Json)['sessionId'] as string
    await c.request(Methods.sessionPrompt, { sessionId, text: 'x' })

    const editorReq = await c.expectMessage(
      (m) => m['method'] === Methods.requestEditor,
      'request/editor',
    )
    c.respondError(editorReq['id'], -32001, 'fs/stat 不受支持')

    const errEvt = await c.expectMessage(
      (m) => m['params'] != null && (m['params'] as Json)['type'] === 'error',
      'error 事件',
    )
    expect(String((errEvt['params'] as Json)['detail'])).toContain('fs/stat')

    const end = await c.expectMessage(
      (m) => m['params'] != null && (m['params'] as Json)['type'] === 'turnEnd',
      'turnEnd',
    )
    expect((end['params'] as Json)['stopReason']).toBe('error')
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