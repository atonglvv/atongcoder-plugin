// 用官方 MCP SDK 的 Client + StdioClientTransport 验证真实 stdio 协议链路。
// 单元测试直接调用 McpServer.handle 可能会漏掉帧格式/握手时序问题；这里真正
// fork dist/index.js，按 MCP 客户端的实际行为 initialize / listTools / callTool。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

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


test('官方 MCP SDK Client：敏感文件读取/列目录/检索/写入全部拒绝，普通隐藏文件仍可用', async () => {
  const root = workspace()
  mkdirSync(join(root, '.ssh'))
  mkdirSync(join(root, '.hidden'))
  writeFileSync(join(root, '.env'), 'API_KEY=SECRET_VALUE\n')
  writeFileSync(join(root, '.ssh/id_rsa'), 'SECRET_KEY\n')
  writeFileSync(join(root, '.hidden/note.txt'), 'ordinary hidden SECRET_VALUE\n')
  writeFileSync(join(root, 'src/credentials.json'), '{"token":"SECRET_VALUE"}\n')
  writeFileSync(join(root, 'src/.env.local'), 'SECRET_VALUE\n')
  symlinkSync(join(root, '.env'), join(root, 'src/secret-link.ts'))
  const client = await connect(root, true)
  try {
    for (const path of ['.env', 'src/.env.local', '.ssh/id_rsa', 'src/credentials.json', 'src/secret-link.ts']) {
      const res = await client.callTool({ name: 'read_file', arguments: { path } })
      assert.equal(res.isError, true, `应拒绝读取 ${path}`)
      assert.match(res.content[0].text, /敏感路径|路径越界/)
    }

    const list = await client.callTool({ name: 'list_dir', arguments: { path: '.', includeHidden: true } })
    assert.match(list.content[0].text, /src\//)
    assert.match(list.content[0].text, /\.hidden\//)
    assert.doesNotMatch(list.content[0].text, /\.env/)
    assert.doesNotMatch(list.content[0].text, /\.ssh/)
    const listSensitive = await client.callTool({ name: 'list_dir', arguments: { path: '.ssh' } })
    assert.equal(listSensitive.isError, true)
    assert.match(listSensitive.content[0].text, /敏感路径/)

    const search = await client.callTool({
      name: 'search_files',
      arguments: { query: 'SECRET_VALUE', includeHidden: true, maxResults: 100 },
    })
    assert.match(search.content[0].text, /\.hidden\/note\.txt/)
    assert.doesNotMatch(search.content[0].text, /\.env/)
    assert.doesNotMatch(search.content[0].text, /\.ssh/)
    assert.doesNotMatch(search.content[0].text, /credentials\.json/)
    assert.doesNotMatch(search.content[0].text, /secret-link/)

    const before = readFileSync(join(root, '.env'), 'utf8')
    const write = await client.callTool({
      name: 'write_file',
      arguments: { path: '.env', content: 'PWNED\n', baseVersion: 'sha256:missing' },
    })
    assert.equal(write.isError, true)
    assert.match(write.content[0].text, /敏感路径/)
    assert.equal(readFileSync(join(root, '.env'), 'utf8'), before)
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

test('官方 MCP SDK Client：企业策略文件限制工具、敏感路径并保护策略文件', async () => {
  const root = workspace()
  mkdirSync(join(root, '.vibecoding'))
  mkdirSync(join(root, 'private'))
  writeFileSync(join(root, 'private/secret.txt'), 'PRIVATE_TOP\n')
  writeFileSync(
    join(root, '.vibecoding/policy.json'),
    JSON.stringify({
      version: 1,
      allowedTools: ['read_file', 'write_file'],
      sensitivePaths: ['private'],
    }),
  )
  const client = await connect(root, true)
  try {
    const tools = await client.listTools()
    assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['read_file', 'write_file'])
    const denied = await client.callTool({ name: 'list_dir', arguments: { path: '.' } })
    assert.equal(denied.isError, true)
    assert.match(denied.content[0].text, /企业策略禁止使用工具：list_dir/)
    const sensitive = await client.callTool({ name: 'read_file', arguments: { path: 'private/secret.txt' } })
    assert.equal(sensitive.isError, true)
    assert.match(sensitive.content[0].text, /敏感路径/)
    const policyWrite = await client.callTool({
      name: 'write_file',
      arguments: { path: '.vibecoding/policy.json', content: '{}' },
    })
    assert.equal(policyWrite.isError, true)
    assert.match(policyWrite.content[0].text, /策略文件不允许由 Agent 改写/)
  } finally {
    await client.close()
    rmSync(root, { recursive: true, force: true })
  }
})

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const value = await check()
      if (value) return value
    } catch {
      // 文件写入的瞬间可能读到半截内容，继续等到超时
    }
    if (Date.now() > deadline) throw new Error('等待条件超时')
    await sleep(60)
  }
}

function toolNames(tools) {
  return tools.tools.map((t) => t.name).sort()
}

test('官方 MCP SDK Client：策略文件热更新立即生效，非法更新保留上一份有效策略', async () => {
  const root = workspace()
  const client = await connect(root, true)
  const policyPath = join(root, '.vibecoding/policy.json')
  try {
    mkdirSync(join(root, '.vibecoding'))
    assert.ok(toolNames(await client.listTools()).includes('write_file'))

    writeFileSync(policyPath, JSON.stringify({ version: 1, allowedTools: ['read_file', 'write_file'] }))
    await waitFor(async () => {
      const names = toolNames(await client.listTools())
      return names.length === 2 && names[0] === 'read_file' && names[1] === 'write_file'
    })

    writeFileSync(policyPath, '{not json')
    await sleep(900)
    assert.deepEqual(toolNames(await client.listTools()), ['read_file', 'write_file'])

    writeFileSync(policyPath, JSON.stringify({ version: 1, allowedTools: ['list_dir'] }))
    await waitFor(async () => {
      const names = toolNames(await client.listTools())
      return names.length === 1 && names[0] === 'list_dir'
    })

    rmSync(policyPath)
    await waitFor(async () => toolNames(await client.listTools()).includes('write_file'))
  } finally {
    await client.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('官方 MCP SDK Client：没有有效策略时非法更新落到只读安全兜底', async () => {
  const root = workspace()
  const client = await connect(root, true)
  try {
    mkdirSync(join(root, '.vibecoding'))
    writeFileSync(join(root, '.vibecoding/policy.json'), '{not json')
    await waitFor(async () => {
      const names = toolNames(await client.listTools())
      return names.length === 3 && names.includes('read_file') && !names.includes('write_file')
    })
    const denied = await client.callTool({ name: 'write_file', arguments: { path: 'src/a.ts', content: 'x' } })
    assert.equal(denied.isError, true)
    assert.match(denied.content[0].text, /企业策略禁止使用工具/)
  } finally {
    await client.close()
    rmSync(root, { recursive: true, force: true })
  }
})
