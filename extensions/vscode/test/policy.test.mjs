// 企业策略文件加载器测试：真实临时目录 + 真实文件读取，不用 mock 文件系统。
// 重点是 fail closed：显式指定了坏文件时绝不能悄悄回退到工作区文件或"无策略"。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const { loadPolicyFile, locatePolicyFile, nativeChatAllowed, watchPolicyFile } = createRequire(import.meta.url)('../out/policy.cjs')

function withWorkspace(fn) {
  const root = mkdtempSync(join(tmpdir(), 'vibecoding-policy-'))
  try {
    return fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function writePolicy(root, relative, body) {
  const file = join(root, relative)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body), 'utf8')
  return file
}

test('没有默认策略文件时返回空，不报错', () => {
  withWorkspace((root) => {
    assert.deepEqual(loadPolicyFile([root], {}), {})
  })
})

test('默认读取工作区 .vibecoding/policy.json', () => {
  withWorkspace((root) => {
    writePolicy(root, '.vibecoding/policy.json', { version: 1, allowedTools: ['read_file'] })
    const loaded = loadPolicyFile([root], {})
    assert.equal(loaded.error, undefined)
    assert.equal(loaded.source, 'workspace:.vibecoding/policy.json')
    assert.equal(loaded.path, join(root, '.vibecoding/policy.json'))
    assert.deepEqual(loaded.policy.allowedTools, ['read_file'])
  })
})

test('VIBECODING_POLICY_FILE 相对第一个工作区解析，并覆盖默认文件', () => {
  withWorkspace((root) => {
    writePolicy(root, '.vibecoding/policy.json', { version: 1, allowedTools: ['read_file'] })
    writePolicy(root, 'config/enterprise.json', { version: 1, allowedTools: ['list_dir'] })
    const env = { VIBECODING_POLICY_FILE: 'config/enterprise.json' }
    assert.equal(locatePolicyFile([root], env).path, join(root, 'config/enterprise.json'))
    const loaded = loadPolicyFile([root], env)
    assert.equal(loaded.source, 'env:VIBECODING_POLICY_FILE')
    assert.deepEqual(loaded.policy.allowedTools, ['list_dir'])
  })
})

test('显式策略文件缺失时 fail closed，不回退到工作区文件', () => {
  withWorkspace((root) => {
    writePolicy(root, '.vibecoding/policy.json', { version: 1, allowedTools: ['read_file'] })
    const loaded = loadPolicyFile([root], { VIBECODING_POLICY_FILE: 'missing.json' })
    assert.match(loaded.error, /策略文件不存在/)
    assert.equal(loaded.policy, undefined)
  })
})

test('默认策略文件损坏/非法同样报错，不当作无策略', () => {
  withWorkspace((root) => {
    writePolicy(root, '.vibecoding/policy.json', '{not json')
    assert.match(loadPolicyFile([root], {}).error, /不是合法 JSON/)
    writePolicy(root, '.vibecoding/policy.json', { version: 2 })
    assert.match(loadPolicyFile([root], {}).error, /策略文件不合法/)
    writePolicy(root, '.vibecoding/policy.json', { version: 1, allowedTools: ['rm_rf'] })
    assert.match(loadPolicyFile([root], {}).error, /策略文件不合法/)
    writePolicy(root, '.vibecoding/policy.json', { version: 1, unknown: true })
    assert.match(loadPolicyFile([root], {}).error, /策略文件不合法/)
  })
})

test('策略文件必须不超过 1 MiB', () => {
  withWorkspace((root) => {
    writePolicy(root, 'big.json', ' '.repeat(1024 * 1024 + 1))
    const loaded = loadPolicyFile([root], { VIBECODING_POLICY_FILE: 'big.json' })
    assert.match(loaded.error, /1 MiB/)
  })
})

test('企业策略生效时原生 Chat 通道 fail closed', () => {
  assert.equal(nativeChatAllowed(undefined), true)
  assert.equal(nativeChatAllowed({
    source: 'workspace:.vibecoding/policy.json',
    allowedModes: ['plan', 'act', 'yolo'],
    allowedTools: ['read_file'],
    allowTerminal: true,
    sensitivePaths: [],
  }), false)
})

test('策略文件变化会热通知，删除后通知为空策略', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibecoding-policy-watch-'))
  const seen = []
  let stop = () => {}
  try {
    writePolicy(root, '.vibecoding/policy.json', { version: 1, allowedTools: ['read_file'] })
    stop = watchPolicyFile([root], {}, (loaded) => seen.push(loaded), 40)
    await sleep(80)
    writePolicy(root, '.vibecoding/policy.json', { version: 1, allowedTools: ['list_dir'] })
    for (let i = 0; i < 50; i++) {
      if (seen.some((loaded) => loaded.policy?.allowedTools?.[0] === 'list_dir')) break
      await sleep(40)
    }
    assert.ok(seen.some((loaded) => loaded.policy?.allowedTools?.[0] === 'list_dir'))
    rmSync(join(root, '.vibecoding/policy.json'))
    for (let i = 0; i < 50; i++) {
      if (seen.some((loaded) => loaded.policy === undefined && loaded.error === undefined)) break
      await sleep(40)
    }
    assert.ok(seen.some((loaded) => loaded.policy === undefined && loaded.error === undefined))
  } finally {
    stop()
    rmSync(root, { recursive: true, force: true })
  }
})
