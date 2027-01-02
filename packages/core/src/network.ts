// network.ts — Core 唯一的 HTTP/HTTPS 出口。
//
// 为什么不用全局 fetch：Bun 自带的 undici ProxyAgent 是空壳，无法做 CONNECT 隧道/自签 CA；
// 企业代理与 strictSSL 不能靠运行时猜。这里用 Node/Bun 都提供的 http/https/tls 原语，
// 把代理、额外 CA、主机名校验收敛到一个可测试的入口。
//
// 边界：
//   • 不 import node:fs / node:child_process / node:net；CA 内容由壳读取后通过协议传入
//   • 不碰密钥、不打印代理凭据；错误只报目标与状态，不把完整代理 URL 带进日志
//   • 返回标准 Response，让 provider/embedding 继续用同一套 SSE/JSON 解析

import * as tls from 'node:tls'
import {
  Agent as HttpAgent,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Duplex } from 'node:stream'

import type { NetworkConfig } from '@vibecoding/protocol'

type TunnelSocket = Duplex

export interface NetworkRequestInit {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}

interface ProxyInfo {
  url: URL
  authorization?: string
}

export interface NetworkSummary {
  proxyConfigured: boolean
  /** 仅 scheme://host:port，绝不包含 userinfo */
  proxyHost?: string
  strictSSL: boolean
  extraCaCount: number
  noProxyCount: number
}

function firstEnv(env: NodeJS.ProcessEnv, names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim()
    if (value) return value
  }
  return undefined
}

function parseProxy(raw: string | undefined): ProxyInfo | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('代理地址不是合法 URL（需要 http:// 或 https://）')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`不支持的代理协议 ${url.protocol}（仅支持 http:// 与 https://）`)
  }
  if (url.hostname === '') throw new Error('代理地址缺少主机名')
  let authorization: string | undefined
  if (url.username !== '' || url.password !== '') {
    const user = decodeURIComponent(url.username)
    const pass = decodeURIComponent(url.password)
    authorization = `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`
  }
  return { url, authorization }
}

function splitNoProxy(raw: string | undefined): string[] {
  if (!raw) return []
  return raw
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

function isIpLiteral(host: string): boolean {
  const plain = host.replace(/^\[/, '').replace(/\]$/, '')
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(plain) || plain.includes(':')
}

function hostMatchesNoProxy(hostname: string, port: string, rule: string): boolean {
  let ruleHost = rule.trim().toLowerCase()
  if (ruleHost === '') return false
  if (ruleHost === '*') return true

  // 规则可能带端口；目标默认端口也要按协议补齐，避免只匹配显式端口时漏掉
  let rulePort: string | undefined
  if (ruleHost.startsWith('[')) {
    const end = ruleHost.indexOf(']')
    if (end !== -1 && ruleHost[end + 1] === ':') {
      rulePort = ruleHost.slice(end + 2)
      ruleHost = ruleHost.slice(0, end + 1)
    }
  } else {
    const colon = ruleHost.lastIndexOf(':')
    if (colon !== -1 && ruleHost.indexOf(':') === colon) {
      rulePort = ruleHost.slice(colon + 1)
      ruleHost = ruleHost.slice(0, colon)
    }
  }
  if (rulePort !== undefined && rulePort !== port) return false

  const host = hostname.toLowerCase()
  ruleHost = ruleHost.replace(/^\[/, '').replace(/\]$/, '')
  if (ruleHost === host) return true
  if (ruleHost.startsWith('*.')) ruleHost = ruleHost.slice(1) // 留下 .example.com
  if (ruleHost.startsWith('.')) {
    // .example.com / *.example.com：子域匹配，不匹配裸域
    return host.endsWith(ruleHost) && host.length > ruleHost.length
  }
  return false
}

function abortError(): Error {
  const err = new Error('This operation was aborted')
  err.name = 'AbortError'
  ;(err as { code?: string }).code = 'ABORT_ERR'
  return err
}

function defaultCaCertificates(): string[] {
  const anyTls = tls as unknown as {
    getCACertificates?: (type: 'default') => string[]
    rootCertificates?: string[]
  }
  if (typeof anyTls.getCACertificates === 'function') {
    return anyTls.getCACertificates('default')
  }
  return [...(anyTls.rootCertificates ?? [])]
}

function responseHeaders(res: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(res.headers)) {
    if (value === undefined) continue
    try {
      headers.set(name, Array.isArray(value) ? value.join(', ') : value)
    } catch {
      // Node 允许的名字/值在 WHATWG Headers 里可能不合法（极少见）；丢弃该头，不影响正文
    }
  }
  return headers
}

function responseFrom(res: IncomingMessage, signal?: AbortSignal): Response {
  const status = res.statusCode ?? 0
  const empty = status === 204 || status === 304
  if (empty) {
    return new Response(null, { status, headers: responseHeaders(res) })
  }
  let cleanup: () => void = () => {}
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let finished = false
      const finish = (fn: () => void): void => {
        if (finished) return
        finished = true
        cleanup()
        fn()
      }
      const onAbort = (): void => {
        finish(() => {
          res.destroy(abortError())
          controller.error(abortError())
        })
      }
      cleanup = () => signal?.removeEventListener('abort', onAbort)
      res.on('data', (chunk: Buffer) => {
        if (finished) return
        controller.enqueue(new Uint8Array(chunk))
      })
      res.on('end', () => finish(() => controller.close()))
      res.on('error', (err) => finish(() => controller.error(err)))
      res.on('aborted', () => finish(() => controller.error(abortError())))
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    },
    cancel() {
      cleanup()
      res.destroy()
    },
  })
  return new Response(body, { status, headers: responseHeaders(res) })
}

function requestOptionsForTransport(
  target: URL,
  init: NetworkRequestInit,
  headers: Record<string, string>,
  extra: Record<string, unknown> = {},
): RequestOptions {
  const path = `${target.pathname}${target.search}`
  return {
    hostname: target.hostname,
    port: target.port === '' ? (target.protocol === 'https:' ? 443 : 80) : Number(target.port),
    path: path === '' ? '/' : path,
    method: init.method ?? 'GET',
    headers,
    ...extra,
  }
}

/** 把一次请求的取消绑定到所有可能还活着的句柄；返回解除函数 */
function bindAbort(signal: AbortSignal | undefined, destroy: (err: Error) => void): () => void {
  if (signal === undefined) return () => {}
  if (signal.aborted) {
    destroy(abortError())
    return () => {}
  }
  const onAbort = (): void => destroy(abortError())
  signal.addEventListener('abort', onAbort, { once: true })
  return () => signal.removeEventListener('abort', onAbort)
}

type NodeRequester = (
  options: RequestOptions,
  callback: (res: IncomingMessage) => void,
) => ClientRequest

/** 发一次单请求；统一处理取消、请求体与错误，避免三个分支各写一遍 */
function sendNodeRequest(
  requestFn: NodeRequester,
  options: RequestOptions,
  init: NetworkRequestInit,
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    let settled = false
    let req: ClientRequest | undefined
    let unbind: () => void = () => {}
    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      unbind()
      fn()
    }
    unbind = bindAbort(init.signal, (err) => {
      req?.destroy(err)
      done(() => reject(err))
    })
    if (settled) return
    try {
      req = requestFn(options, (res) => done(() => resolve(responseFrom(res, init.signal))))
    } catch (err) {
      done(() => reject(err))
      return
    }
    req.on('error', (err) => done(() => reject(err)))
    if (init.body !== undefined) req.write(init.body)
    req.end()
  })
}

export class NetworkTransport {
  private readonly proxy: ProxyInfo | undefined
  private readonly extraCa: string[]
  private readonly caOptions: string[] | undefined
  readonly strictSSL: boolean
  private readonly noProxy: string[]

  constructor(config: NetworkConfig = {}, env: NodeJS.ProcessEnv = process.env) {
    const proxyRaw =
      config.proxyUrl ??
      firstEnv(env, ['VIBECODING_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'])
    this.proxy = parseProxy(proxyRaw)

    const noProxy = config.noProxy ?? splitNoProxy(firstEnv(env, ['VIBECODING_NO_PROXY', 'NO_PROXY', 'no_proxy']))
    this.noProxy = noProxy.map((item) => item.trim()).filter((item) => item !== '')

    const strictRaw = env.VIBECODING_PROXY_STRICT_SSL?.trim().toLowerCase()
    this.strictSSL = config.strictSSL ?? strictRaw !== 'false'

    this.extraCa = [...(config.caCertificates ?? [])]
    for (const cert of this.extraCa) {
      if (!/-----BEGIN (TRUSTED )?CERTIFICATE-----[\s\S]+-----END (TRUSTED )?CERTIFICATE-----/.test(cert)) {
        throw new Error('额外 CA 证书不是合法 PEM（需要完整的 BEGIN CERTIFICATE / END CERTIFICATE）')
      }
      try {
        tls.createSecureContext({ ca: cert })
      } catch {
        throw new Error('额外 CA 证书不是合法 PEM（需要完整的 BEGIN CERTIFICATE / END CERTIFICATE）')
      }
    }
    this.caOptions =
      this.extraCa.length > 0 ? [...defaultCaCertificates(), ...this.extraCa] : undefined
  }

  summary(): NetworkSummary {
    return {
      proxyConfigured: this.proxy !== undefined,
      ...(this.proxy === undefined ? {} : { proxyHost: `${this.proxy.url.protocol}//${this.proxy.url.host}` }),
      strictSSL: this.strictSSL,
      extraCaCount: this.extraCa.length,
      noProxyCount: this.noProxy.length,
    }
  }

  private shouldUseProxy(target: URL): boolean {
    if (this.proxy === undefined) return false
    const port = target.port === '' ? (target.protocol === 'https:' ? '443' : '80') : target.port
    const hostname = target.hostname.replace(/^\[/, '').replace(/\]$/, '')
    return !this.noProxy.some((rule) => hostMatchesNoProxy(hostname, port, rule))
  }

  /** 代理 CONNECT 隧道；只返回已经连到代理的 socket，目标 TLS 由调用方建立 */
  private async connectTunnel(
    target: URL,
    proxy: ProxyInfo,
    signal: AbortSignal | undefined,
  ): Promise<{ socket: TunnelSocket; head: Buffer }> {
    const port = target.port === '' ? '443' : target.port
    const authority = `${target.hostname}:${port}`
    const headers: Record<string, string> = { host: authority }
    if (proxy.authorization !== undefined) headers['proxy-authorization'] = proxy.authorization

    return await new Promise((resolve, reject) => {
      const isHttpsProxy = proxy.url.protocol === 'https:'
      let settled = false
      let req: ClientRequest | undefined
      let unbind: () => void = () => {}
      const done = (fn: () => void): void => {
        if (settled) return
        settled = true
        unbind()
        fn()
      }
      const opts = {
        protocol: proxy.url.protocol,
        hostname: proxy.url.hostname,
        port: proxy.url.port === '' ? (isHttpsProxy ? 443 : 80) : Number(proxy.url.port),
        method: 'CONNECT',
        path: authority,
        headers,
        agent: false,
        ...(isHttpsProxy
          ? {
              servername: isIpLiteral(proxy.url.hostname) ? undefined : proxy.url.hostname,
              ca: this.caOptions,
              rejectUnauthorized: this.strictSSL,
            }
          : {}),
      }
      unbind = bindAbort(signal, (err) => {
        req?.destroy(err)
        done(() => reject(err))
      })
      if (settled) return

      try {
        req = isHttpsProxy ? httpsRequest(opts) : httpRequest(opts)
      } catch (err) {
        done(() => reject(err))
        return
      }
      req.on('connect', (res, socket, head) => {
        if (res.statusCode !== 200) {
          socket.destroy()
          done(() => reject(new Error(`代理 CONNECT 失败（HTTP ${res.statusCode}）`)))
          return
        }
        if (head.length > 0) socket.unshift(head)
        done(() => resolve({ socket: socket as TunnelSocket, head }))
      })
      req.on('error', (err) => done(() => reject(err)))
      req.end()
    })
  }

  private async requestViaTunnel(
    target: URL,
    proxy: ProxyInfo,
    init: NetworkRequestInit,
  ): Promise<Response> {
    const tunnel = await this.connectTunnel(target, proxy, init.signal)
    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const socket = tls.connect({
        socket: tunnel.socket,
        host: target.hostname,
        servername: isIpLiteral(target.hostname) ? undefined : target.hostname,
        ca: this.caOptions,
        rejectUnauthorized: this.strictSSL,
        ALPNProtocols: ['http/1.1'],
      })
      const unbind = bindAbort(init.signal, (err) => socket.destroy(err))
      const onSecure = (): void => {
        unbind()
        resolve(socket)
      }
      const onError = (err: Error): void => {
        unbind()
        socket.destroy()
        reject(err)
      }
      socket.once('secureConnect', onSecure)
      socket.once('error', onError)
    })
    // 隧道建立期间可能已经取消；避免把已销毁的 socket 交给请求
    if (init.signal?.aborted) {
      tlsSocket.destroy()
      throw abortError()
    }

    const headers: Record<string, string> = { ...(init.headers ?? {}), host: target.host }
    const agent = new HttpAgent({ keepAlive: false })
    agent.createConnection = (() => tlsSocket) as typeof agent.createConnection
    const opts = requestOptionsForTransport(target, init, headers, { agent })
    try {
      return await sendNodeRequest(httpRequest, opts, init)
    } catch (err) {
      tlsSocket.destroy()
      throw err
    }
  }

  async request(url: string, init: NetworkRequestInit = {}): Promise<Response> {
    let target: URL
    try {
      target = new URL(url)
    } catch {
      throw new Error('模型端点不是合法 URL')
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new Error(`不支持的端点协议 ${target.protocol}（仅支持 http:// 与 https://）`)
    }
    if (init.signal?.aborted) throw abortError()

    const proxy = this.shouldUseProxy(target) ? this.proxy : undefined
    if (target.protocol === 'https:' && proxy !== undefined) {
      return await this.requestViaTunnel(target, proxy, init)
    }

    const headers: Record<string, string> = { ...(init.headers ?? {}) }
    if (headers.host === undefined) headers.host = target.host

    if (proxy !== undefined) {
      // http 目标走普通代理请求：绝对 URI + Proxy-Authorization；https 代理则先 TLS 到代理
      headers['proxy-authorization'] = proxy.authorization ?? ''
      if (headers['proxy-authorization'] === '') delete headers['proxy-authorization']
      const isHttpsProxy = proxy.url.protocol === 'https:'
      const opts = {
        protocol: proxy.url.protocol,
        hostname: proxy.url.hostname,
        port: proxy.url.port === '' ? (isHttpsProxy ? 443 : 80) : Number(proxy.url.port),
        path: target.href,
        method: init.method ?? 'GET',
        headers,
        agent: false,
        ...(isHttpsProxy
          ? { servername: isIpLiteral(proxy.url.hostname) ? undefined : proxy.url.hostname, ca: this.caOptions, rejectUnauthorized: this.strictSSL }
          : {}),
      }
      const requestFn = isHttpsProxy ? httpsRequest : httpRequest
      return await sendNodeRequest(requestFn as NodeRequester, opts, init)
    }

    const opts = requestOptionsForTransport(target, init, headers, {
      agent: false,
      ...(target.protocol === 'https:'
        ? { servername: isIpLiteral(target.hostname) ? undefined : target.hostname, ca: this.caOptions, rejectUnauthorized: this.strictSSL }
        : {}),
    })
    const requestFn = target.protocol === 'https:' ? httpsRequest : httpRequest
    return await sendNodeRequest(requestFn as NodeRequester, opts, init)
  }
}

let defaultTransport: NetworkTransport | undefined

/** 未显式传入 transport 时（CLI 直跑/单测）使用环境变量兜底；初始化失败时抛错由调用方展示 */
export function defaultNetworkTransport(): NetworkTransport {
  if (defaultTransport === undefined) defaultTransport = new NetworkTransport({})
  return defaultTransport
}
