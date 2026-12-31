// 用官方 MCP SDK 的 Client + StdioClientTransport 验证真实 stdio 协议链路。
// 单元测试直接调用 McpServer.handle 可能会漏掉帧格式/握手时序问题；这里真正
// fork dist/index.js，按 MCP 客户端的实际行为 initialize / listTools / callTool。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const entry = join(import.meta.dirname, '..', 'dist', 'index.js')

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'vibecoding-mcp-client-'))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/a.ts'), 'const alpha = 1\n// beta\nconst gamma = 2\n')
  writeFileSync(join(root, 'bin.dat'), Buffer.from([0, 1, 2, 3]))
  return root
}

async function connect(root, allowWrite = false) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, '--workspace', root, ...(allowWrite ? ['--allow-write'] : [])],
    stderr: 'pipe',
  })
  const client = new Client({ name: 'vibecoding-mcp-client-test', version: '1.0.0' })
  await client.connect(transport)
  return client
}

test('官方 MCP SDK Client：initialize → tools/list → 只读 tools/call', async () => {
  const root = workspace()
  const client = await connect(root)
  try {
    assert.ok(client.getServerVersion(), '服务端应返回 initialize 版本')
    const tools = await client.listTools()
    assert.deepEqual(
      tools.tools.map((t) => t.name),
      ['read_file', 'list_dir', 'search_files'],
    )
    const read = await client.callTool({ name: 'read_file', arguments: { path: 'src/a.ts' } })
    assert.equal(read.isError, undefined)
    assert.match(read.content[0].text, /^\[version sha256:[0-9a-f]{64}\]\nconst alpha/)
    const list = await client.callTool({ name: 'list_dir', arguments: { path: '.' } })
    assert.match(list.content[0].text, /src\//)
    const search = await client.callTool({ name: 'search_files', arguments: { query: 'gamma' } })
    assert.match(search.content[0].text, /src\/a\.ts:3:/)

    const denied = await client.callTool({ name: 'write_file', arguments: { path: 'src/a.ts', content: 'x' } })
    assert.equal(denied.isError, true)
    assert.match(denied.content[0].text, /未启用/)
  } finally {
    await client.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('官方 MCP SDK Client：--allow-write 乐观锁与符号链接越界', async () => {
  const root = workspace()
  const outside = workspace()
  symlinkSync(outside, join(root, 'escape'))
  const client = await connect(root, true)
  try {
    const tools = await client.listTools()
    assert.ok(tools.tools.some((t) => t.name === 'write_file'))

    const missing = await client.callTool({
      name: 'write_file',
      arguments: { path: 'src/a.ts', content: 'new' },
    })
    assert.equal(missing.isError, true)
    assert.match(missing.content[0].text, /baseVersion/)

    const read = await client.callTool({ name: 'read_file', arguments: { path: 'src/a.ts' } })
    const version = read.content[0].text.split('\n')[0].match(/sha256:[0-9a-f]{64}/)[0]
    const wrong = await client.callTool({
      name: 'write_file',
      arguments: { path: 'src/a.ts', content: 'new', baseVersion: 'sha256:bad' },
    })
    assert.equal(wrong.isError, true)
    assert.match(wrong.content[0].text, /版本冲突/)

    const ok = await client.callTool({
      name: 'write_file',
      arguments: { path: 'src/a.ts', content: 'new', baseVersion: version },
    })
    assert.equal(ok.isError, undefined)
    assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'new')
    assert.match(ok.content[0].text, /version=sha256:/)

    const escape = await client.callTool({ name: 'read_file', arguments: { path: 'escape/src/a.ts' } })
    assert.equal(escape.isError, true)
    assert.match(escape.content[0].text, /路径越界/)
  } finally {
    await client.close()
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
