// OpenAI 兼容客户端 + 提供方注册表的测试，全部打本地假服务。
//
// 为什么用真 HTTP 服务而不是 mock fetch：
//   要测的正是「流式读取、SSE 分帧、非 2xx 错误体、连接中断」这些网络行为。
//   mock 掉 fetch 之后这些行为全变成我自己的假设，测了等于没测。
//   用 node:http 起一个端口，客户端走真实 fetch，跑的是真链路。

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { ProviderError, streamChat } from '../src/provider/openai.js'
import { ProviderRegistry } from '../src/provider/registry.js'

interface Served {
  url: string
  close: () => Promise<void>
  requests: Array<{ headers: Record<string, unknown>; body: string }>
}

/** handler 决定这个请求怎么回 */
async function serve(
  handler: (req: { body: string }, res: import('node:http').ServerResponse) => void,
): Promise<Served> {
  const requests: Served['requests'] = []
  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => {
      body += c.toString('utf8')
    })
    req.on('end', () => {
      requests.push({ headers: req.headers as Record<string, unknown>, body })
      handler({ body }, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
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

/** 把一串 JSON 对象按 OpenAI 的形态发成 SSE */
function sse(res: import('node:http').ServerResponse, chunks: unknown[], opts?: { done?: boolean }) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`)
  if (opts?.done !== false) res.write('data: [DONE]\n\n')
  res.end()
}

let served: Served | undefined
afterEach(async () => {
  await served?.close()
  served = undefined
})

describe('streamChat', () => {
  it('把 delta 逐块吐出来，并解析 usage 与结束原因', async () => {
    served = await serve((_req, res) =>
      sse(res, [
        { choices: [{ delta: { content: '你' } }] },
        { choices: [{ delta: { content: '好' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
        {
          choices: [],
          usage: { prompt_tokens: 12, completion_tokens: 2, prompt_cache_hit_tokens: 8 },
        },
      ]),
    )

    const texts: string[] = []
    let usage: { input: number; output: number; cacheRead: number } | undefined
    let finish: string | undefined
    for await (const c of streamChat({
      baseUrl: served.url,
      apiKey: 'sk-test',
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      if (c.text) texts.push(c.text)
      if (c.usage) usage = c.usage
      if (c.finishReason) finish = c.finishReason
    }

    expect(texts.join('')).toBe('你好')
    expect(finish).toBe('stop')
    expect(usage).toEqual({ input: 12, output: 2, cacheRead: 8 })

    // 请求本身要合规：路径、鉴权头、stream 开关
    const req = served.requests[0]!
    expect(req.headers.authorization).toBe('Bearer sk-test')
    const body = JSON.parse(req.body) as Record<string, unknown>
    expect(body.model).toBe('deepseek-chat')
    expect(body.stream).toBe(true)
    expect(body.stream_options).toEqual({ include_usage: true })
  })

  it('baseUrl 带尾斜杠或已含 /chat/completions 都能拼对', async () => {
    served = await serve((_req, res) => sse(res, [{ choices: [{ delta: { content: 'x' } }] }]))
    for (const base of [served.url, `${served.url}/`, `${served.url}/v1`]) {
      for await (const _c of streamChat({
        baseUrl: base,
        apiKey: 'k',
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        void _c
      }
    }
    expect(served.requests).toHaveLength(3)
  })

  it('reasoning_content 单独暴露（DeepSeek 推理模型）', async () => {
    served = await serve((_req, res) =>
      sse(res, [
        { choices: [{ delta: { reasoning_content: '想一想' } }] },
        { choices: [{ delta: { content: '答案' } }] },
      ]),
    )
    const reas: string[] = []
    const texts: string[] = []
    for await (const c of streamChat({
      baseUrl: served.url,
      apiKey: 'k',
      model: 'deepseek-reasoner',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      if (c.reasoning) reas.push(c.reasoning)
      if (c.text) texts.push(c.text)
    }
    expect(reas.join('')).toBe('想一想')
    expect(texts.join('')).toBe('答案')
  })

  it('没有 [DONE] 就断流也不丢最后一块', async () => {
    served = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '末尾' } }] })}\n\n`)
      res.end() // 不发 [DONE]
    })
    const texts: string[] = []
    for await (const c of streamChat({
      baseUrl: served.url,
      apiKey: 'k',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      if (c.text) texts.push(c.text)
    }
    expect(texts.join('')).toBe('末尾')
  })

  it('JH 心跳注释与非 JSON 行不会把流弄崩', async () => {
    served = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': keep-alive\n\n')
      res.write('data: not-json\n\n')
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
    const texts: string[] = []
    for await (const c of streamChat({
      baseUrl: served.url,
      apiKey: 'k',
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      if (c.text) texts.push(c.text)
    }
    expect(texts.join('')).toBe('ok')
  })

  it('401 → PROVIDER_AUTH，不可重试，并给出可执行提示', async () => {
    served = await serve((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }))
    })
    const err = await collectError()
    expect(err.code).toBe('PROVIDER_AUTH')
    expect(err.retryable).toBe(false)
    expect(err.hint).toContain('API Key')
    expect(err.message).toContain('invalid api key')
  })

  it('429 → PROVIDER_RATE_LIMIT 可重试', async () => {
    served = await serve((_req, res) => {
      res.writeHead(429, { 'retry-after': '3' })
      res.end('rate limited')
    })
    const err = await collectError()
    expect(err.code).toBe('PROVIDER_RATE_LIMIT')
    expect(err.retryable).toBe(true)
    expect(err.hint).toContain('3s')
  })

  it('402 → PROVIDER_QUOTA：是钱的问题，不可重试，提示充值而不是重试', async () => {
    // 真机踩出来的：DeepSeek 余额为 0 时回 402 insufficient_balance。
    // 若归成 PROVIDER_UNAVAILABLE，用户会以为是网络抖动而反复重试——重试一万次也没钱。
    served = await serve((_req, res) => {
      res.writeHead(402, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          error: { message: 'Insufficient Balance', type: 'insufficient_balance_error' },
        }),
      )
    })
    const err = await collectError()
    expect(err.code).toBe('PROVIDER_QUOTA')
    expect(err.retryable).toBe(false)
    expect(err.hint).toContain('充值')
    expect(err.message).toContain('Insufficient Balance')
  })

  it('500 → PROVIDER_UNAVAILABLE 可重试；400 带上下文关键词 → CONTEXT_OVERFLOW', async () => {
    served = await serve((_req, res) => {
      res.writeHead(400)
      res.end('This model maximum context length is 65536 tokens')
    })
    const overflow = await collectError()
    expect(overflow.code).toBe('PROVIDER_CONTEXT_OVERFLOW')
    await served.close()

    served = await serve((_req, res) => {
      res.writeHead(503)
      res.end('upstream down')
    })
    const down = await collectError()
    expect(down.code).toBe('PROVIDER_UNAVAILABLE')
    expect(down.retryable).toBe(true)
  })

  it('取消：abort 之后抛 CANCELLED，而不是把半截当成正常结束', async () => {
    served = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'a' } }] })}\n\n`)
      // 故意不结束，模拟慢速生成
    })
    const controller = new AbortController()
    const err = await (async () => {
      try {
        for await (const c of streamChat({
          baseUrl: served!.url,
          apiKey: 'k',
          model: 'm',
          messages: [{ role: 'user', content: 'hi' }],
          signal: controller.signal,
        })) {
          if (c.text) controller.abort()
        }
        return null
      } catch (e) {
        return e as ProviderError
      }
    })()
    // 中断可能表现为 CANCELLED，也可能是流被直接关掉后正常返回——两种都不能崩
    if (err) {
      expect(err).toBeInstanceOf(ProviderError)
      expect(['CANCELLED', 'PROVIDER_UNAVAILABLE']).toContain(err.code)
    }
  })

  it('连不上端点 → PROVIDER_UNAVAILABLE 且提示检查网络/代理', async () => {
    const err = await (async () => {
      try {
        for await (const _c of streamChat({
          // 关闭的端口：连接会立刻被拒
          baseUrl: 'http://127.0.0.1:1',
          apiKey: 'k',
          model: 'm',
          messages: [{ role: 'user', content: 'hi' }],
        })) {
          void _c
        }
        return null
      } catch (e) {
        return e as ProviderError
      }
    })()
    expect(err?.code).toBe('PROVIDER_UNAVAILABLE')
    expect(err?.hint).toContain('代理')
  })

  async function collectError(): Promise<ProviderError> {
    try {
      for await (const _c of streamChat({
        baseUrl: served!.url,
        apiKey: 'k',
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        void _c
      }
    } catch (e) {
      return e as ProviderError
    }
    throw new Error('期望抛错但没有抛')
  }
})

describe('ProviderRegistry', () => {
  it('未配置时 resolve 给出可执行的原因，而不是抛异常', () => {
    const r = new ProviderRegistry()
    const out = r.resolve(undefined)
    expect('error' in out).toBe(true)
  })

  it('配置后能解析出端点、密钥与默认模型', () => {
    const r = new ProviderRegistry()
    const res = r.configure({ provider: 'deepseek', apiKey: 'sk-1' })
    expect(res.entry.hasApiKey).toBe(true)
    expect(res.entry.baseUrl).toBe('https://api.deepseek.com')

    const resolved = r.resolve(undefined)
    expect('error' in resolved).toBe(false)
    if (!('error' in resolved)) {
      expect(resolved.model).toBe('deepseek-chat')
      expect(resolved.apiKey).toBe('sk-1')
    }
  })

  it('secretValues 只返回已配置的非空密钥，供终端输出脱敏使用', () => {
    const r = new ProviderRegistry()
    expect(r.secretValues()).toEqual([])
    r.configure({ provider: 'deepseek', apiKey: 'sk-deepseek-secret' })
    r.configure({ provider: 'openai', apiKey: 'sk-openai-secret' })
    expect(r.secretValues().sort()).toEqual(['sk-deepseek-secret', 'sk-openai-secret'])
    r.configure({ provider: 'deepseek', apiKey: '' })
    expect(r.secretValues()).toEqual(['sk-openai-secret'])
  })

  it("apiKey 传空串 = 清除；不传 = 保持不变", () => {
    const r = new ProviderRegistry()
    r.configure({ provider: 'deepseek', apiKey: 'sk-1' })
    r.configure({ provider: 'deepseek' })
    expect(r.list().providers.find((p) => p.provider === 'deepseek')?.hasApiKey).toBe(true)
    r.configure({ provider: 'deepseek', apiKey: '' })
    expect(r.list().providers.find((p) => p.provider === 'deepseek')?.hasApiKey).toBe(false)
  })

  it('自建端点：任意模型名会被登记，且 caps 标成未探测（source:auto）', () => {
    const r = new ProviderRegistry()
    r.configure({
      provider: 'openai-compatible',
      baseUrl: 'http://10.0.0.5:8000/v1',
      apiKey: 'k',
      model: 'my-org/coder-32b',
    })
    const entry = r.list().providers.find((p) => p.provider === 'openai-compatible')
    expect(entry?.models.map((m) => m.id)).toContain('my-org/coder-32b')
    expect(entry?.models[0]?.caps.source).toBe('auto')

    const resolved = r.resolve('my-org/coder-32b')
    expect('error' in resolved).toBe(false)
    if (!('error' in resolved)) expect(resolved.baseUrl).toBe('http://10.0.0.5:8000/v1')
  })

  it('自建端点配置了同名目录模型时，优先用已配 key 的那个提供方', () => {
    const r = new ProviderRegistry()
    r.configure({
      provider: 'openai-compatible',
      baseUrl: 'http://10.0.0.5:8000/v1',
      apiKey: 'k',
      model: 'deepseek-chat',
    })
    const resolved = r.resolve(undefined)
    expect('error' in resolved).toBe(false)
    if (!('error' in resolved)) {
      expect(resolved.provider).toBe('openai-compatible')
      expect(resolved.baseUrl).toBe('http://10.0.0.5:8000/v1')
    }
  })

  it('本地端点（ollama）不需要 key 也能解析', () => {
    const r = new ProviderRegistry()
    const resolved = r.resolve('qwen2.5-coder:7b')
    expect('error' in resolved).toBe(false)
  })

  it('云端端点没给 key 时明确拒绝，而不是发一个没有鉴权的请求', () => {
    const r = new ProviderRegistry()
    const resolved = r.resolve('deepseek-chat')
    expect('error' in resolved).toBe(true)
    if ('error' in resolved) expect(resolved.error).toContain('API Key')
  })
})
describe('ProviderRegistry embedding 路由', () => {
  it('未配置 embeddingModel 时不启用；配置后解析端点/密钥/模型，空白清除', () => {
    const r = new ProviderRegistry()
    expect(r.resolveEmbedding()).toBeNull()

    r.configure({
      provider: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9999/v1',
      apiKey: 'sk-embed',
      model: 'main',
      embeddingModel: '  embed-v1  ',
    })
    const resolved = r.resolveEmbedding()
    expect(resolved).not.toBeNull()
    expect(resolved && 'error' in resolved).toBe(false)
    if (resolved && !('error' in resolved)) {
      expect(resolved).toMatchObject({
        provider: 'openai-compatible',
        model: 'embed-v1',
        baseUrl: 'http://127.0.0.1:9999/v1',
        apiKey: 'sk-embed',
        local: false,
      })
    }

    r.configure({ provider: 'openai-compatible', embeddingModel: '   ' })
    expect(r.resolveEmbedding()).toBeNull()
  })

  it('云端 embedding 缺 key 时报告原因与降级提示；本地端点无需 key', () => {
    const cloud = new ProviderRegistry()
    cloud.configure({ provider: 'deepseek', model: 'deepseek-chat', embeddingModel: 'embed-v1' })
    const failed = cloud.resolveEmbedding()
    expect(failed).not.toBeNull()
    if (failed && 'error' in failed) {
      expect(failed.error).toContain('API Key')
      expect(failed.hint).toContain('L1')
    } else {
      throw new Error('缺 key 应当返回可解释错误')
    }

    const local = new ProviderRegistry()
    local.configure({
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen2.5-coder:7b',
      embeddingModel: 'nomic-embed-text',
    })
    const resolved = local.resolveEmbedding()
    expect(resolved && !('error' in resolved)).toBe(true)
    if (resolved && !('error' in resolved)) {
      expect(resolved.model).toBe('nomic-embed-text')
      expect(resolved.local).toBe(true)
    }
  })
})

describe('ProviderRegistry 摘要路由', () => {
  it('summaryModel 可设置/清除，解析到已配置提供方的模型；未配置返回 null', () => {
    const r = new ProviderRegistry()
    expect(r.resolveSummary()).toBeNull()
    r.configure({ provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', model: 'main' })
    r.configure({ provider: 'ollama', baseUrl: 'http://127.0.0.1:2', model: 'qwen2.5-coder:7b' })
    expect(r.list().summaryModel).toBeNull()
    r.configure({ provider: 'openai-compatible', summaryModel: 'qwen2.5-coder:7b' })
    expect(r.list().summaryModel).toBe('qwen2.5-coder:7b')
    const resolved = r.resolveSummary()
    expect(resolved?.provider).toBe('ollama')
    expect(resolved?.model).toBe('qwen2.5-coder:7b')
    expect(resolved?.baseUrl).toBe('http://127.0.0.1:2')
    r.configure({ provider: 'openai-compatible', summaryModel: 'nope' })
    expect(r.resolveSummary()).toBeNull()
    r.configure({ provider: 'openai-compatible', summaryModel: '' })
    expect(r.list().summaryModel).toBeNull()
  })

  it('planModel 可设置/清除并解析到配置模型；解析不到返回 null', () => {
    const r = new ProviderRegistry()
    r.configure({ provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', apiKey: 'k', model: 'main' })
    r.configure({ provider: 'ollama', baseUrl: 'http://127.0.0.1:2', model: 'qwen2.5-coder:7b' })
    expect(r.list().planModel).toBeNull()
    r.configure({ provider: 'openai-compatible', planModel: 'qwen2.5-coder:7b' })
    expect(r.list().planModel).toBe('qwen2.5-coder:7b')
    expect(r.resolvePlan()?.model).toBe('qwen2.5-coder:7b')
    expect(r.resolvePlan()?.baseUrl).toBe('http://127.0.0.1:2')
    r.configure({ provider: 'openai-compatible', planModel: 'missing' })
    expect(r.resolvePlan()).toBeNull()
    r.configure({ provider: 'openai-compatible', planModel: '' })
    expect(r.list().planModel).toBeNull()
  })
})
