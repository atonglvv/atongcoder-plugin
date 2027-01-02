// 企业代理 / 自签 CA / strictSSL 的真实链路测试。
//
// 不 mock fetch：起真实 HTTPS 端点（自签证书）和真实 HTTP CONNECT 代理，
// 让 NetworkTransport 走与生产相同的 http/https/tls 原语。这样代理隧道、证书链、
// 主机名校验出问题时测试会真的失败。证书只用于本地测试。

import { readFileSync } from 'node:fs'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as netConnect, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { HttpEmbeddingProvider } from '../src/index/embedding.js'
import { NetworkTransport } from '../src/network.js'
import { streamChat } from '../src/provider/openai.js'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const CERT = readFileSync(`${HERE}fixtures/localhost-cert.pem`, 'utf8')
const KEY = readFileSync(`${HERE}fixtures/localhost-key.pem`, 'utf8')
const SELF_SIGNED_HINT = /certificate|self-signed|自签|cert/i

interface HttpsEndpoint {
  url: string
  requests: Array<{ path: string; headers: Record<string, unknown>; body: string }>
  close: () => Promise<void>
}

async function startHttps(
  handler: (req: { path: string; body: string }, res: import('node:http').ServerResponse) => void,
): Promise<HttpsEndpoint> {
  const requests: HttpsEndpoint['requests'] = []
  const server = createHttpsServer({ key: KEY, cert: CERT }, (req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      requests.push({ path: req.url ?? '', headers: req.headers as Record<string, unknown>, body })
      handler({ path: req.url ?? '', body }, res)
    })
  })
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    url: `https://localhost:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        sockets.clear()
        server.close(() => resolve())
      }),
  }
}

interface ProxyEndpoint {
  url: string
  connects: number
  close: () => Promise<void>
}

async function startProxy(opts: { user?: string; pass?: string } = {}): Promise<ProxyEndpoint> {
  const proxy = createHttpServer()
  const sockets = new Set<Socket>()
  proxy.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  const state: ProxyEndpoint = {
    url: '',
    connects: 0,
    close: async () => {},
  }
  proxy.on('connect', (req, socket, head) => {
    state.connects++
    if (opts.user !== undefined) {
      const expected = `Basic ${Buffer.from(`${opts.user}:${opts.pass ?? ''}`).toString('base64')}`
      if (req.headers['proxy-authorization'] !== expected) {
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
        socket.destroy()
        return
      }
    }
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
    sockets.add(upstream)
    upstream.on('close', () => sockets.delete(upstream))
    upstream.on('error', () => socket.destroy())
    socket.on('error', () => upstream.destroy())
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const port = (proxy.address() as { port: number }).port
  state.url = `http://127.0.0.1:${port}`
  state.close = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      proxy.close(() => resolve())
    })
  return state
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    if (cleanup) await cleanup()
  }
})

function track<T extends { close: () => Promise<void> }>(value: T): T {
  cleanups.push(value.close)
  return value
}

describe('NetworkTransport 直接 TLS', () => {
  it('自签证书必须显式信任；strictSSL=false 才允许跳过校验', async () => {
    const server = track(
      await startHttps((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end('ok-direct')
      }),
    )

    await expect(new NetworkTransport({}).request(server.url)).rejects.toThrow(SELF_SIGNED_HINT)

    const withCa = new NetworkTransport({ caCertificates: [CERT] })
    const res = await withCa.request(server.url)
    expect(await res.text()).toBe('ok-direct')

    const insecure = new NetworkTransport({ strictSSL: false })
    expect(await (await insecure.request(server.url)).text()).toBe('ok-direct')
  })
})

describe('NetworkTransport 代理', () => {
  it('HTTPS 请求经 CONNECT 隧道并校验自签 CA', async () => {
    const server = track(
      await startHttps((_req, res) => {
        res.end('via-proxy')
      }),
    )
    const proxy = track(await startProxy())
    const transport = new NetworkTransport({
      proxyUrl: proxy.url,
      caCertificates: [CERT],
    })

    const res = await transport.request(server.url)
    expect(await res.text()).toBe('via-proxy')
    expect(proxy.connects).toBe(1)
    expect(server.requests).toHaveLength(1)
  })

  it('NO_PROXY 命中时绕过代理直连', async () => {
    const server = track(
      await startHttps((_req, res) => {
        res.end('direct-bypass')
      }),
    )
    const proxy = track(await startProxy())
    const transport = new NetworkTransport({
      proxyUrl: proxy.url,
      noProxy: ['localhost'],
      caCertificates: [CERT],
    })

    expect(await (await transport.request(server.url)).text()).toBe('direct-bypass')
    expect(proxy.connects).toBe(0)
  })

  it('代理凭据通过 Proxy-Authorization 发送，且不进摘要/错误', async () => {
    const server = track(
      await startHttps((_req, res) => {
        res.end('authed')
      }),
    )
    const proxy = track(await startProxy({ user: 'alice', pass: 's3cret-proxy-pass' }))
    const authProxyUrl = proxy.url.replace('http://', 'http://alice:s3cret-proxy-pass@')
    const transport = new NetworkTransport({ proxyUrl: authProxyUrl, caCertificates: [CERT] })

    expect(await (await transport.request(server.url)).text()).toBe('authed')
    const summary = JSON.stringify(transport.summary())
    expect(summary).not.toContain('s3cret-proxy-pass')
    expect(summary).not.toContain('alice')
    expect(transport.summary().proxyHost).toBe(proxy.url)

    const wrong = new NetworkTransport({
      proxyUrl: proxy.url.replace('http://', 'http://alice:wrong-password@'),
      caCertificates: [CERT],
    })
    await expect(wrong.request(server.url)).rejects.toThrow(/CONNECT 失败（HTTP 407）/)
    try {
      await wrong.request(server.url)
    } catch (err) {
      expect((err as Error).message).not.toContain('wrong-password')
    }
  })
})

describe('NetworkTransport 与模型/embedding 请求', () => {
  it('streamChat 经代理 + 自签 CA 正常读取 SSE', async () => {
    const server = track(
      await startHttps((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '你' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好' } }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      }),
    )
    const proxy = track(await startProxy())
    const network = new NetworkTransport({ proxyUrl: proxy.url, caCertificates: [CERT] })

    const texts: string[] = []
    for await (const chunk of streamChat({
      baseUrl: server.url,
      apiKey: 'sk-test',
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'hi' }],
      network,
    })) {
      if (chunk.text) texts.push(chunk.text)
    }

    expect(texts.join('')).toBe('你好')
    expect(proxy.connects).toBe(1)
    expect(server.requests[0]?.path).toBe('/chat/completions')
    expect(server.requests[0]?.headers.authorization).toBe('Bearer sk-test')
  })

  it('HttpEmbeddingProvider 复用同一个代理与 CA 配置', async () => {
    const server = track(
      await startHttps((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ index: 0, embedding: [0.25, 0.5, 0.75] }] }))
      }),
    )
    const proxy = track(await startProxy())
    const network = new NetworkTransport({ proxyUrl: proxy.url, caCertificates: [CERT] })
    const provider = new HttpEmbeddingProvider({
      providerId: 'deepseek',
      baseUrl: server.url,
      apiKey: 'sk-test',
      model: 'embedding-test',
      network,
    })

    expect(await provider.embed(['hello'])).toEqual([[0.25, 0.5, 0.75]])
    expect(proxy.connects).toBe(1)
    expect(server.requests[0]?.path).toBe('/embeddings')
  })
})

describe('NetworkTransport 配置兜底与校验', () => {
  it('环境变量可作为未显式配置时的兜底', async () => {
    const server = track(
      await startHttps((_req, res) => {
        res.end('from-env')
      }),
    )
    const proxy = track(await startProxy())
    const network = new NetworkTransport(
      {},
      {
        VIBECODING_PROXY: proxy.url,
        VIBECODING_PROXY_STRICT_SSL: 'false',
        VIBECODING_NO_PROXY: 'example.com',
      },
    )
    expect(network.summary()).toMatchObject({
      proxyConfigured: true,
      strictSSL: false,
      noProxyCount: 1,
    })
    expect(await (await network.request(server.url)).text()).toBe('from-env')
    expect(proxy.connects).toBe(1)
  })

  it('拒绝 socks 代理与非法 CA PEM', () => {
    expect(() => new NetworkTransport({ proxyUrl: 'socks5://127.0.0.1:1080' })).toThrow(
      /不支持的代理协议/,
    )
    expect(() => new NetworkTransport({ caCertificates: ['not a certificate'] })).toThrow(
      /额外 CA 证书/,
    )
  })
})
