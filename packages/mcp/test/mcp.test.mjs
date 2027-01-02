import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { McpServer } from '../dist/server.js'
import { loadPolicyFile } from '../dist/policy.js'
import { safeFallbackPolicy } from '@vibecoding/protocol'

function tempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'vibecoding-mcp-'))
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src/a.ts'), 'const alpha = 1\n// beta\nconst gamma = 2\n')
  writeFileSync(join(root, 'bin.dat'), Buffer.from([0, 1, 2, 3]))
  return root
}

async function init(server) {
  const res = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  assert.equal(res.error, undefined)
  assert.equal(res.result.protocolVersion, '2025-06-18')
}

async function call(server, id, name, args) {
  const res = await server.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  return res
}

test('initialize + tools/list 默认只读，不暴露 write_file', async () => {
  const root = tempWorkspace()
  try {
    const server = new McpServer({ workspace: root })
    await init(server)
    const res = await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const names = res.result.tools.map((t) => t.name)
    assert.deepEqual(names, ['read_file', 'list_dir', 'search_files'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('未初始化时 tools/list 被拒绝；通知不返回响应', async () => {
  const root = tempWorkspace()
  try {
    const server = new McpServer({ workspace: root })
    const res = await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    assert.equal(res.error.code, -32002)
    assert.equal(await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('read_file 返回版本头；list_dir 目录带斜杠；search_files 忽略二进制', async () => {
  const root = tempWorkspace()
  try {
    const server = new McpServer({ workspace: root })
    await init(server)
    const read = await call(server, 3, 'read_file', { path: 'src/a.ts' })
    assert.match(read.result.content[0].text, /^\[version sha256:[0-9a-f]{64}\]\nconst alpha/)
    const list = await call(server, 4, 'list_dir', { path: '.' })
    assert.match(list.result.content[0].text, /src\//)
    const search = await call(server, 5, 'search_files', { query: 'gamma' })
    assert.match(search.result.content[0].text, /src\/a\.ts:3:/)
    const none = await call(server, 6, 'search_files', { query: 'alpha' })
    assert.doesNotMatch(none.result.content[0].text, /bin\.dat/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('路径越界被拒绝（含符号链接逃逸）', async () => {
  const root = tempWorkspace()
  try {
    const outside = tempWorkspace()
    symlinkSync(outside, join(root, 'escape'))
    const server = new McpServer({ workspace: root })
    await init(server)
    const traversal = await call(server, 7, 'read_file', { path: '../unknown' })
    assert.equal(traversal.result.isError, true)
    assert.match(traversal.result.content[0].text, /路径越界/)
    const link = await call(server, 8, 'read_file', { path: 'escape/src/a.ts' })
    assert.equal(link.result.isError, true)
    assert.match(link.result.content[0].text, /路径越界/)
    rmSync(outside, { recursive: true, force: true })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('write_file 默认未启用；--allow-write 时遵守乐观锁', async () => {
  const root = tempWorkspace()
  try {
    const readonly = new McpServer({ workspace: root })
    await init(readonly)
    const denied = await call(readonly, 9, 'write_file', { path: 'src/a.ts', content: 'x' })
    assert.equal(denied.result.isError, true)
    assert.match(denied.result.content[0].text, /未启用/)

    const server = new McpServer({ workspace: root, allowWrite: true })
    await init(server)
    const list = await server.handle({ jsonrpc: '2.0', id: 10, method: 'tools/list' })
    assert.ok(list.result.tools.some((t) => t.name === 'write_file'))

    const conflict = await call(server, 11, 'write_file', { path: 'src/a.ts', content: 'new' })
    assert.equal(conflict.result.isError, true)
    assert.match(conflict.result.content[0].text, /baseVersion/)

    const read = await call(server, 12, 'read_file', { path: 'src/a.ts' })
    const version = read.result.content[0].text.split('\n')[0].match(/sha256:[0-9a-f]{64}/)[0]
    const wrong = await call(server, 13, 'write_file', { path: 'src/a.ts', content: 'new', baseVersion: 'sha256:bad' })
    assert.equal(wrong.result.isError, true)
    assert.match(wrong.result.content[0].text, /版本冲突/)

    const ok = await call(server, 14, 'write_file', { path: 'src/a.ts', content: 'new', baseVersion: version })
    assert.equal(ok.result.isError, undefined)
    assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'new')
    assert.match(ok.result.content[0].text, /version=sha256:/)

    const created = await call(server, 15, 'write_file', { path: 'src/new/created.ts', content: 'fresh' })
    assert.equal(created.result.isError, undefined)
    assert.equal(readFileSync(join(root, 'src/new/created.ts'), 'utf8'), 'fresh')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('非法正则与未知工具返回工具错误', async () => {
  const root = tempWorkspace()
  try {
    const server = new McpServer({ workspace: root })
    await init(server)
    const bad = await call(server, 16, 'search_files', { query: '[' })
    assert.equal(bad.result.isError, true)
    const unknown = await call(server, 17, 'nope', {})
    assert.equal(unknown.result.isError, true)
    assert.match(unknown.result.content[0].text, /未知工具/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})


test('企业策略：过滤工具、模式限制写入、追加敏感路径并保护策略文件', async () => {
  const root = tempWorkspace()
  try {
    mkdirSync(join(root, 'private'))
    writeFileSync(join(root, 'private/secret.txt'), 'PRIVATE_TOP\n')
    mkdirSync(join(root, '.vibecoding'))
    writeFileSync(join(root, '.vibecoding/policy.json'), JSON.stringify({
      version: 1,
      allowedTools: ['read_file', 'write_file'],
      sensitivePaths: ['private'],
    }), { encoding: 'utf8' })
    const loaded = loadPolicyFile(root, {})
    assert.equal(loaded.error, undefined)
    assert.equal(loaded.source, 'workspace:.vibecoding/policy.json')

    const server = new McpServer({
      workspace: root,
      allowWrite: true,
      policy: loaded.policy,
      policySource: loaded.source,
      policyPath: loaded.path,
    })
    const initRes = await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    assert.equal(initRes.error, undefined)
    assert.match(initRes.result.instructions, /企业策略已生效/)
    const list = await server.handle({ jsonrpc: '2.0', id: 20, method: 'tools/list' })
    assert.deepEqual(list.result.tools.map((t) => t.name), ['read_file', 'write_file'])

    const deniedList = await call(server, 22, 'list_dir', { path: '.' })
    assert.equal(deniedList.result.isError, true)
    assert.match(deniedList.result.content[0].text, /企业策略禁止使用工具：list_dir/)
    const sensitive = await call(server, 23, 'read_file', { path: 'private/secret.txt' })
    assert.equal(sensitive.result.isError, true)
    assert.match(sensitive.result.content[0].text, /敏感路径/)
    const policyWrite = await call(server, 24, 'write_file', { path: '.vibecoding/policy.json', content: 'x' })
    assert.equal(policyWrite.result.isError, true)
    assert.match(policyWrite.result.content[0].text, /策略文件不允许由 Agent 改写/)

    const planPolicy = { version: 1, allowedTools: ['read_file', 'write_file'], allowedModes: ['plan'] }
    const planServer = new McpServer({ workspace: root, allowWrite: true, policy: planPolicy })
    await init(planServer)
    const planList = await planServer.handle({ jsonrpc: '2.0', id: 25, method: 'tools/list' })
    assert.deepEqual(planList.result.tools.map((t) => t.name), ['read_file'])
    const planWrite = await call(planServer, 26, 'write_file', { path: 'src/a.ts', content: 'x' })
    assert.equal(planWrite.result.isError, true)
    assert.match(planWrite.result.content[0].text, /企业策略禁止使用工具：write_file/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('企业策略敏感路径只匹配工作区相对路径，不被宿主机绝对路径误伤', async () => {
  const base = mkdtempSync(join(tmpdir(), 'vibecoding-mcp-'))
  try {
    // 模拟 macOS 的 /private/var 等宿主机绝对路径：目录本身命中策略词，但工作区内路径没有。
    const parent = join(base, 'private')
    mkdirSync(parent)
    const root = join(parent, 'workspace')
    mkdirSync(root)
    writeFileSync(join(root, 'a.txt'), 'alpha\n')
    mkdirSync(join(root, '.vibecoding'))
    writeFileSync(join(root, '.vibecoding/policy.json'), JSON.stringify({
      version: 1,
      allowedTools: ['read_file', 'write_file'],
      sensitivePaths: ['private'],
    }), { encoding: 'utf8' })
    const loaded = loadPolicyFile(root, {})
    const server = new McpServer({
      workspace: root,
      allowWrite: true,
      policy: loaded.policy,
      policySource: loaded.source,
      policyPath: loaded.path,
    })
    await init(server)
    const read = await call(server, 30, 'read_file', { path: 'a.txt' })
    assert.equal(read.result.isError, undefined)
    assert.match(read.result.content[0].text, /alpha/)
    const policyWrite = await call(server, 31, 'write_file', { path: '.vibecoding/policy.json', content: 'x' })
    assert.equal(policyWrite.result.isError, true)
    assert.match(policyWrite.result.content[0].text, /策略文件不允许由 Agent 改写/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('McpServer.setPolicy：热替换后工具列表与调用立即受新策略约束', async () => {
  const root = tempWorkspace()
  try {
    const server = new McpServer({ workspace: root, allowWrite: true })
    await init(server)
    const before = await server.handle({ jsonrpc: '2.0', id: 31, method: 'tools/list' })
    assert.ok(before.result.tools.some((t) => t.name === 'write_file'))

    server.setPolicy({ version: 1, allowedTools: ['read_file'] }, 'env:VIBECODING_POLICY_FILE')
    const after = await server.handle({ jsonrpc: '2.0', id: 32, method: 'tools/list' })
    assert.deepEqual(after.result.tools.map((t) => t.name), ['read_file'])
    const denied = await call(server, 33, 'list_dir', { path: '.' })
    assert.equal(denied.result.isError, true)
    assert.match(denied.result.content[0].text, /企业策略禁止使用工具：list_dir/)

    server.setPolicy(safeFallbackPolicy(), 'fallback:invalid-policy')
    const fallback = await server.handle({ jsonrpc: '2.0', id: 34, method: 'tools/list' })
    assert.deepEqual(fallback.result.tools.map((t) => t.name).sort(), ['list_dir', 'read_file', 'search_files'])
    const deniedWrite = await call(server, 35, 'write_file', { path: 'src/a.ts', content: 'x' })
    assert.equal(deniedWrite.result.isError, true)

    server.setPolicy(undefined)
    const cleared = await server.handle({ jsonrpc: '2.0', id: 36, method: 'tools/list' })
    assert.ok(cleared.result.tools.some((t) => t.name === 'write_file'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('企业策略加载：显式文件缺失与默认文件非法都 fail closed', () => {
  const root = tempWorkspace()
  try {
    const missing = loadPolicyFile(root, { VIBECODING_POLICY_FILE: 'missing.json' })
    assert.match(missing.error, /策略文件不存在/)
    assert.equal(missing.policy, undefined)
    mkdirSync(join(root, '.vibecoding'))
    writeFileSync(join(root, '.vibecoding/policy.json'), '{not json')
    const bad = loadPolicyFile(root, {})
    assert.match(bad.error, /不是合法 JSON/)
    writeFileSync(join(root, '.vibecoding/policy.json'), JSON.stringify({ version: 1, unknown: true }))
    assert.match(loadPolicyFile(root, {}).error, /策略文件不合法/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('stdio 入口：企业策略加载失败时退出且不提供工具', async () => {
  const { spawn } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url))
  const root = tempWorkspace()
  try {
    const child = spawn(process.execPath, [entry, '--workspace', root], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, VIBECODING_POLICY_FILE: 'missing.json' },
    })
    let stderr = ''
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')))
    const code = await new Promise((resolve) => child.on('close', resolve))
    assert.equal(code, 1)
    assert.match(stderr, /企业策略加载失败/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('stdio 入口：换行分隔 JSON-RPC，响应可解析且日志走 stderr', async () => {
  const { spawn } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url))
  const root = tempWorkspace()
  try {
    const child = spawn(process.execPath, [entry, '--workspace', root], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => (stdout += c.toString('utf8')))
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')))
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`,
    )
    const deadline = Date.now() + 5000
    while (!stdout.includes('"tools"') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    child.kill()
    const lines = stdout.trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(lines.length, 2)
    assert.equal(lines[0].id, 1)
    assert.deepEqual(lines[1].result.tools.map((t) => t.name), ['read_file', 'list_dir', 'search_files'])
    assert.match(stderr, /\[mcp\] 启动/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
