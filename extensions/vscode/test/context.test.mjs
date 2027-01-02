// 上下文采集（壳侧）单测：用假 host 钉住"选谁当上下文、行号口径、诊断过滤、巨文件不塞"。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { collectPromptContext } = createRequire(import.meta.url)('../out/context.cjs')

const diag = (severity, line, message) => ({ path: 'src/a.ts', line, column: 1, severity, message })

test('无活动编辑器时返回空上下文', async () => {
  const out = await collectPromptContext({ active: () => undefined, diagnostics: async () => [] })
  assert.deepEqual(out, [])
})

test('有选区时依次给 selection、diagnostics、当前文件；诊断只留 error/warning 且最多 20 条', async () => {
  const many = Array.from({ length: 30 }, (_, i) => diag('warning', i + 1, `w${i}`))
  const out = await collectPromptContext({
    active: () => ({
      path: 'src\\a.ts',
      text: 'line1\nline2',
      eol: '\r\n',
      dirty: true,
      version: '7',
      selection: { text: 'line2', startLine: 2, endLine: 2 },
    }),
    diagnostics: async () => [
      diag('error', 1, 'boom'),
      diag('info', 2, 'ignored'),
      diag('hint', 2, 'ignored'),
      ...many,
    ],
  })
  assert.equal(out.length, 3)
  assert.equal(out[0].kind, 'selection')
  assert.equal(out[0].path, 'src/a.ts')
  assert.equal(out[0].eol, '\r\n')
  assert.equal(out[0].startLine, 2)
  assert.equal(out[1].kind, 'diagnostics')
  assert.equal(out[1].items.length, 20)
  assert.equal(out[1].items[0].message, 'boom')
  assert.ok(out[1].items.every((d) => d.severity === 'error' || d.severity === 'warning'))
  assert.equal(out[2].kind, 'file')
  assert.equal(out[2].version, '7')
  assert.equal(out[2].text, 'line1\nline2')
})

test('诊断取不到不拦 prompt：只少了诊断项', async () => {
  const out = await collectPromptContext({
    active: () => ({ path: 'a.ts', text: 'x', eol: '\n', dirty: false, version: '1' }),
    diagnostics: async () => {
      throw new Error('boom')
    },
  })
  assert.deepEqual(out.map((i) => i.kind), ['file'])
})

test('超过 200k 字符的巨文件不整份塞进上下文', async () => {
  const out = await collectPromptContext({
    active: () => ({ path: 'big.ts', text: 'x'.repeat(200_001), eol: '\n', dirty: false, version: '1' }),
    diagnostics: async () => [],
  })
  assert.deepEqual(out, [])
})

test('敏感文件即使当前打开，也不采集选区/正文/诊断', async () => {
  for (const path of ['.env', 'config/.env.local', '.ssh/id_rsa', 'certs/server.pem', 'src\\credentials.json']) {
    let diagnosticsCalled = false
    const out = await collectPromptContext({
      active: () => ({
        path,
        text: 'TOKEN=secret',
        eol: '\n',
        dirty: false,
        version: '1',
        selection: { text: 'TOKEN=secret', startLine: 1, endLine: 1 },
      }),
      diagnostics: async () => {
        diagnosticsCalled = true
        return []
      },
    })
    assert.deepEqual(out, [], `敏感路径不应采集：${path}`)
    assert.equal(diagnosticsCalled, false, `敏感路径不应请求诊断：${path}`)
  }
})
