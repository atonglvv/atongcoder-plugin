// L2 语义索引测试：embedding HTTP 提供方、向量缓存格式、混合检索与降级。
//
// 不 mock 网络层：embedding 用真实的本地 HTTP server，验证协议、鉴权、校验与失败降级。

import { createServer } from 'node:http'
import { describe, expect, it } from 'vitest'

import { CodeIndex, type IndexSource } from '../src/index/code-index.js'
import { HttpEmbeddingProvider, embeddingsUrl, type EmbeddingProvider } from '../src/index/embedding.js'
import {
  decodeVector,
  encodeVector,
  parseVectorArchive,
  type VectorArchive,
} from '../src/index/vector-cache.js'

function project(): Record<string, string> {
  return {
    'src/billing.ts': [
      'export function settleInvoice(total: number): void {',
      '  // 收款、退款与账单结算',
      '}',
    ].join('\n'),
    'src/user.ts': [
      'export function getUserProfile(id: string): void {',
      '  return',
      '}',
    ].join('\n'),
  }
}

function fakeSource(files: Record<string, string>) {
  const reads: string[] = []
  const source: IndexSource = {
    async glob(pattern: string, limit: number) {
      const brace = /\.\{([^}]+)\}$/.exec(pattern)
      const exts = brace === null ? [] : brace[1]!.split(',')
      const matched = Object.keys(files)
        .filter((p) => exts.some((ext) => p.toLowerCase().endsWith(`.${ext.toLowerCase()}`)))
        .sort()
      return { files: matched.slice(0, limit), truncated: matched.length > limit }
    },
    async read(path: string) {
      reads.push(path)
      const text = files[path]
      if (text === undefined) throw new Error(`文件不存在: ${path}`)
      return { text, version: `v:${text}` }
    },
  }
  return { source, reads }
}

function memoryStore(initial?: string) {
  let content: string | null = initial ?? null
  let saves = 0
  return {
    store: {
      async load() {
        return content
      },
      async save(next: string) {
        saves++
        content = next
      },
    },
    get content() {
      return content
    },
    get saves() {
      return saves
    },
  }
}

/** 语义向量：把“收款/退款”和查询“take money from customer”放到同一维，其余放另一维 */
function semanticVector(text: string): number[] {
  if (text.includes('settleInvoice') || text.includes('take money from customer')) return [1, 0, 0]
  return [0, 1, 0]
}

function fakeEmbedding(model = 'mock-embed'): {
  provider: EmbeddingProvider
  calls: string[][]
} {
  const calls: string[][] = []
  return {
    calls,
    provider: {
      id: 'fake:http',
      model,
      async embed(texts: string[]) {
        calls.push(texts)
        return texts.map(semanticVector)
      },
    },
  }
}

describe('HttpEmbeddingProvider：OpenAI 兼容 /embeddings', () => {
  it('embeddingsUrl 不重复拼 /embeddings', () => {
    expect(embeddingsUrl('http://127.0.0.1:1234/v1')).toBe('http://127.0.0.1:1234/v1/embeddings')
    expect(embeddingsUrl('http://127.0.0.1:1234/v1/embeddings/')).toBe(
      'http://127.0.0.1:1234/v1/embeddings',
    )
  })

  it('发送 model/input/Bearer，并按 index 还原顺序', async () => {
    const requests: Array<{ url: string; auth: string; body: unknown }> = []
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c: Buffer) => (body += c.toString('utf8')))
      req.on('end', () => {
        requests.push({
          url: req.url ?? '',
          auth: String(req.headers['authorization'] ?? ''),
          body: JSON.parse(body),
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            data: [
              { index: 1, embedding: [0, 1, 0] },
              { index: 0, embedding: [1, 0, 0] },
            ],
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const provider = new HttpEmbeddingProvider({
        providerId: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-secret-test',
        model: 'embed-v1',
      })
      const vectors = await provider.embed(['a', 'b'])
      expect(vectors).toEqual([
        [1, 0, 0],
        [0, 1, 0],
      ])
      expect(requests[0]?.url).toBe('/v1/embeddings')
      expect(requests[0]?.auth).toBe('Bearer sk-secret-test')
      expect(requests[0]?.body).toMatchObject({ model: 'embed-v1', input: ['a', 'b'] })

      // 同 provider/model 换端点，缓存身份也必须变（旧向量不可复用）
      const other = new HttpEmbeddingProvider({
        providerId: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${port}/other`,
        apiKey: '',
        model: 'embed-v1',
      })
      expect(other.id).not.toBe(provider.id)
      expect(other.id).not.toContain('sk-secret-test')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('HTTP 错误带状态码但绝不回显 API Key；返回非法维度/数量则拒绝', async () => {
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c: Buffer) => (body += c.toString('utf8')))
      req.on('end', () => {
        const json = JSON.parse(body) as { input: string[] }
        if (json.input[0] === 'wrong-count') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }))
          return
        }
        if (json.input[0] === 'wrong-dim') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: [{ index: 0, embedding: [] }] }))
          return
        }
        if (json.input[0] === 'nan') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, null] }] }))
          return
        }
        res.writeHead(401, { 'content-type': 'text/plain' })
        // 模拟恶意/粗心的上游把 Authorization 回显进错误体
        res.end(`invalid key: ${String(req.headers['authorization'] ?? '')}`)
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    try {
      const provider = new HttpEmbeddingProvider({
        providerId: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: 'sk-should-not-leak',
        model: 'embed-v1',
      })
      try {
        await provider.embed(['x'])
        throw new Error('应当抛 HTTP 错误')
      } catch (err) {
        expect(String(err)).toMatch(/HTTP 401/)
        expect(String(err)).not.toContain('sk-should-not-leak')
      }
      await expect(provider.embed(['wrong-count', 'other'])).rejects.toThrow(/条数不符/)
      await expect(provider.embed(['wrong-dim'])).rejects.toThrow(/缺少向量/)
      await expect(provider.embed(['nan'])).rejects.toThrow(/非有限数值/)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('vector-cache：Float32 编码与严格存档校验', () => {
  it('little-endian Float32 往返保持精度', () => {
    const vector = new Float32Array([0.5, -1.25, 0, 3.5])
    const encoded = encodeVector(vector)
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+=*$/)
    expect(decodeVector(encoded, 4)).toEqual(vector)
    expect(decodeVector(encoded, 3)).toBeNull()
  })

  it('解析合法存档；坏版本/坏长度/重复符号/非有限向量整体拒绝', () => {
    const good: VectorArchive = {
      version: 1,
      builtAt: '2026-01-01T00:00:00.000Z',
      providerId: 'http:openai',
      model: 'embed-v1',
      dimensions: 2,
      files: [
        {
          path: 'src/a.ts',
          version: 'v1',
          vectors: [{ name: 'a', startLine: 1, vector: encodeVector(new Float32Array([1, 0])) }],
        },
      ],
    }
    expect(parseVectorArchive(JSON.stringify(good))).toEqual(good)
    expect(parseVectorArchive('{}')).toBeNull()
    expect(parseVectorArchive(JSON.stringify({ ...good, version: 2 }))).toBeNull()
    expect(parseVectorArchive(JSON.stringify({ ...good, dimensions: 0 }))).toBeNull()
    expect(
      parseVectorArchive(
        JSON.stringify({
          ...good,
          files: [{ ...good.files[0], vectors: [{ name: 'a', startLine: 1, vector: 'AAAA' }] }],
        }),
      ),
    ).toBeNull()
    const dup = {
      ...good,
      files: [
        {
          ...good.files[0],
          vectors: [
            { name: 'a', startLine: 1, vector: good.files[0]!.vectors[0]!.vector },
            { name: 'a', startLine: 1, vector: good.files[0]!.vectors[0]!.vector },
          ],
        },
      ],
    }
    expect(parseVectorArchive(JSON.stringify(dup))).toBeNull()
  })
})

describe('CodeIndex：L2 混合检索、缓存与降级', () => {
  it('未配置 embedding 时只走 L1，不调用任何 embed', async () => {
    const index = new CodeIndex(fakeSource(project()).source)
    await index.build()
    const result = await index.searchSymbols('settleInvoice')
    expect(result.mode).toBe('keyword')
    expect(result.semantic).toMatchObject({ enabled: false, configured: false, embedded: 0, pending: 2 })
    expect(result.hits[0]?.name).toBe('settleInvoice')
  })

  it('配置后构建向量，混合检索能按语义召回零词法命中的符号', async () => {
    const embed = fakeEmbedding()
    const index = new CodeIndex(fakeSource(project()).source, { embedding: embed.provider })
    const stats = await index.build()
    expect(stats.semantic).toMatchObject({
      enabled: true,
      configured: true,
      provider: 'fake:http',
      model: 'mock-embed',
      embedded: stats.symbols,
      pending: 0,
      dimensions: 3,
    })
    expect(stats.symbols).toBe(2)

    const result = await index.searchSymbols('take money from customer')
    expect(result.mode).toBe('hybrid')
    expect(result.hits[0]).toMatchObject({ name: 'settleInvoice', path: 'src/billing.ts' })
    expect(result.hits[0]?.semanticScore).toBeCloseTo(1, 5)
    expect(result.hits[0]?.lexicalScore).toBe(0)
  })

  it('紧邻声明上方的注释会进入词法与向量文本，但不改变符号行号', async () => {
    const files = {
      'src/doc.ts': ['/** 把账单退款并结算 */', 'export function settleInvoice(): void {', '  return', '}'].join('\n'),
    }
    const embed = fakeEmbedding()
    const index = new CodeIndex(fakeSource(files).source, { embedding: embed.provider })
    await index.build()
    expect(embed.calls[0]?.[0]).toContain('把账单退款并结算')
    const result = await index.searchSymbols('把账单退款并结算')
    expect(result.hits[0]).toMatchObject({ name: 'settleInvoice', line: 'export function settleInvoice(): void {' })
    expect(result.hits[0]?.startLine).toBe(2)
  })

  it('L2 存档与 L1 分开：重启后同 provider/model 复用向量，不重算文档 embedding', async () => {
    const files = project()
    const l1Store = memoryStore()
    const vectorStore = memoryStore()
    const firstEmbed = fakeEmbedding()
    const index1 = new CodeIndex(fakeSource(files).source, {
      store: l1Store.store,
      vectorStore: vectorStore.store,
      embedding: firstEmbed.provider,
    })
    await index1.build()
    expect(l1Store.content).toContain('"version":1')
    expect(vectorStore.content).toContain('"providerId":"fake:http"')
    expect(firstEmbed.calls.length).toBeGreaterThan(0)

    const secondEmbed = fakeEmbedding()
    const index2 = new CodeIndex(fakeSource(files).source, {
      store: l1Store.store,
      vectorStore: vectorStore.store,
      embedding: secondEmbed.provider,
    })
    await index2.build()
    expect(secondEmbed.calls).toHaveLength(0)
    expect(index2.snapshot.semantic.embedded).toBe(index2.snapshot.symbols)
    const result = await index2.searchSymbols('take money from customer')
    expect(result.mode).toBe('hybrid')
    expect(secondEmbed.calls).toHaveLength(1)
    expect(result.hits[0]?.name).toBe('settleInvoice')
  })

  it('provider/model 变更时旧向量缓存失效并重建', async () => {
    const files = project()
    const vectorStore = memoryStore()
    await new CodeIndex(fakeSource(files).source, {
      vectorStore: vectorStore.store,
      embedding: fakeEmbedding('embed-v1').provider,
    }).build()

    const changedEmbed = fakeEmbedding('embed-v2')
    const index = new CodeIndex(fakeSource(files).source, {
      vectorStore: vectorStore.store,
      embedding: changedEmbed.provider,
    })
    await index.build()
    expect(changedEmbed.calls.length).toBeGreaterThan(0)
    expect(index.snapshot.semantic.model).toBe('embed-v2')
  })

  it('坏存档不炸构建：丢弃并按需重建向量', async () => {
    const vectorStore = memoryStore('{bad json')
    const embed = fakeEmbedding()
    const index = new CodeIndex(fakeSource(project()).source, {
      vectorStore: vectorStore.store,
      embedding: embed.provider,
    })
    await expect(index.build()).resolves.toMatchObject({ symbols: 2 })
    expect(index.snapshot.semantic.error).toBeUndefined()
    expect(embed.calls.length).toBeGreaterThan(0)
  })

  it('embedding 运行时失败只记 semantic.error，构建与检索降级为 L1', async () => {
    const provider: EmbeddingProvider = {
      id: 'fake:http',
      model: 'mock-embed',
      async embed() {
        throw new Error('embedding endpoint down')
      },
    }
    const index = new CodeIndex(fakeSource(project()).source, { embedding: provider })
    const stats = await index.build()
    expect(stats.symbols).toBe(2)
    expect(index.snapshot.semantic.error).toContain('embedding endpoint down')
    expect(index.snapshot.semantic.enabled).toBe(true)
    expect(index.snapshot.semantic.embedded).toBe(0)

    const result = await index.searchSymbols('settleInvoice')
    expect(result.mode).toBe('keyword')
    expect(result.hits[0]?.name).toBe('settleInvoice')
    expect(result.semantic.error).toContain('embedding endpoint down')
  })

  it('文件刷新后旧向量立即失效，下一次检索只补算变更后的符号', async () => {
    const files = project()
    const vectorStore = memoryStore()
    const embed = fakeEmbedding()
    const index = new CodeIndex(fakeSource(files).source, {
      vectorStore: vectorStore.store,
      embedding: embed.provider,
    })
    await index.build()
    const beforeEmbedded = index.snapshot.semantic.embedded
    files['src/billing.ts'] = 'export function chargeCard(): void {}\n'
    const res = await index.refresh('src/billing.ts')
    expect(res.updated).toBe(true)
    expect(index.snapshot.semantic.embedded).toBeLessThan(beforeEmbedded)
    await index.searchSymbols('chargeCard')
    expect(index.snapshot.semantic.embedded).toBe(index.snapshot.symbols)
    expect(index.snapshot.semantic.embedded).toBeGreaterThan(0)
  })

  it('maxEmbeddingChunks 限制单次同步数量，未算的保留 pending', async () => {
    const provider: EmbeddingProvider = {
      id: 'fake:http',
      model: 'mock-embed',
      async embed(texts: string[]) {
        return texts.map(semanticVector)
      },
    }
    const index = new CodeIndex(fakeSource(project()).source, {
      embedding: provider,
      maxEmbeddingChunks: 1,
      embeddingBatchSize: 1,
    })
    await index.build()
    expect(index.snapshot.semantic.embedded).toBe(1)
    expect(index.snapshot.semantic.pending).toBe(index.snapshot.symbols - 1)
  })

  it('setEmbedding 配置错误/清空时如实报告 enabled/configured，并丢弃旧向量', async () => {
    const index = new CodeIndex(fakeSource(project()).source, { embedding: fakeEmbedding().provider })
    await index.build()
    expect(index.snapshot.semantic.embedded).toBeGreaterThan(0)

    index.setEmbedding(undefined, '缺少 API Key')
    expect(index.snapshot.semantic).toMatchObject({
      enabled: false,
      configured: true,
      embedded: 0,
      error: '缺少 API Key',
    })
    const result = await index.searchSymbols('settleInvoice')
    expect(result.mode).toBe('keyword')

    index.setEmbedding(undefined)
    expect(index.snapshot.semantic).toMatchObject({ enabled: false, configured: false })
    expect(index.snapshot.semantic.error).toBeUndefined()
  })
})
