#!/usr/bin/env node
// 企业网络真机验收用的小型本地实验台：自签 HTTPS OpenAI-compatible 端点 + CONNECT 代理。
// 它只用于验证「IDE 设置 → Core initialize.network → 代理隧道 → 自签 HTTPS」链路，
// 不模拟真实模型质量。按 Ctrl+C 结束。

import { readFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as netConnect } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CERT_PATH = join(HERE, '..', 'packages', 'core', 'test', 'fixtures', 'localhost-cert.pem')
const KEY_PATH = join(HERE, '..', 'packages', 'core', 'test', 'fixtures', 'localhost-key.pem')

const sockets = new Set()
const track = (socket) => {
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
}

const model = createHttpsServer(
  { cert: readFileSync(CERT_PATH), key: readFileSync(KEY_PATH) },
  (req, res) => {
    if (req.method === 'GET' && (req.url === '/models' || req.url === '/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'lab-model' }] }))
      return
    }
    let body = ''
    req.on('data', (chunk) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      if (req.method !== 'POST') {
        res.writeHead(404, { 'content-type': 'text/plain' })
        res.end('not found')
        return
      }
      console.log(`[model] ${req.method} ${req.url} bytes=${Buffer.byteLength(body)}`)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      for (const part of ['企业网络', '链路可用']) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`)
      }
      res.write('data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":4}}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
    })
  },
)
model.on('connection', track)

let connects = 0
const proxy = createHttpServer()
proxy.on('connection', track)
proxy.on('connect', (req, socket, head) => {
  const [host, port] = String(req.url ?? '').split(':')
  if (!host || !port) {
    socket.destroy()
    return
  }
  connects += 1
  console.log(`[proxy] CONNECT ${req.url} (#${connects})`)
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

await new Promise((resolve) => model.listen(0, '127.0.0.1', resolve))
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const modelPort = model.address().port
const proxyPort = proxy.address().port

console.log('企业网络本地实验台已启动（Ctrl+C 停止）')
console.log('  Provider:       openai-compatible')
console.log(`  Base URL:       https://127.0.0.1:${modelPort}`)
console.log('  Model:          lab-model')
console.log('  API Key:        任意非空值（例如 lab-key）')
console.log(`  Proxy:          http://127.0.0.1:${proxyPort}`)
console.log('  NO_PROXY:       （留空）')
console.log(`  Extra CA File:  ${CERT_PATH}`)
console.log('  Strict SSL:     true')
console.log('提示：配置后需重启 Core（VS Code 重载窗口 / JetBrains 重开面板）；')
console.log('      若严格校验仍失败，先确认 Extra CA 文件填的是上面这个绝对路径。')

const shutdown = async () => {
  console.log('\n正在停止…')
  for (const socket of sockets) socket.destroy()
  await new Promise((resolve) => proxy.close(resolve))
  await new Promise((resolve) => model.close(resolve))
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
