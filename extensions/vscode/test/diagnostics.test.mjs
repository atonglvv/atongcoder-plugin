// 诊断聚合（diagnostics/get）的测试：用假 host，测的是我们自己那套判定逻辑——
// 严重级映射、1-based 换算、路径归一、code 三种形态、排序截断、打不开就跳过。
//
// 为什么不用真 VS Code：诊断是语言服务异步产出的，在单测里"等它出来"就是碰运气；
// 这里要钉住的是"拿不到时我们怎么诚实交代"，那必须是确定性的。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

// 扩展是 CJS 产物（VS Code 扩展宿主要求），测试用 createRequire 加载
const { getDiagnostics, mapSeverity } = createRequire(import.meta.url)('../out/diagnostics.cjs')

/** 假 host：把诊断按路径登记好，open 只认登记过的路径（模拟"文件不存在会抛"） */
function fakeHost(table, { readyAfter = 0 } = {}) {
  const calls = []
  const readsPerPath = new Map()
  // 诊断实际挂在"归一化后的路径"上：模拟宿主返回的路径与请求路径写法不同
  const byPath = new Map(Object.entries(table).map(([k, v]) => [k.split('\\').join('/'), v]))
  return {
    calls,
    async open(path) {
      calls.push(path)
      if (!(path in table)) throw new Error(`打不开: ${path}`)
      // 模拟 Windows 给反斜杠、也模拟"上报路径与请求路径不同"的情况
      return path.split('\\').join('/')
    },
    async read(path) {
      const n = (readsPerPath.get(path) ?? 0) + 1
      readsPerPath.set(path, n)
      // readyAfter 模拟"前几次读还是空的"：语言服务还没分析完
      if (n <= readyAfter) return []
      return byPath.get(path) ?? []
    },
    async sleep() {
      // 真定时器在单测里只会拖时间，这里直接放行（语义：窗口照走，但不真等）
    },
  }
}

const diag = (line, column, severity, message, extra = {}) => ({
  line,
  column,
  severity,
  message,
  ...extra,
})

test('严重级映射：数值与服务端名字都认，认不出兜底 info', () => {
  assert.equal(mapSeverity(0), 'error')
  assert.equal(mapSeverity(1), 'warning')
  assert.equal(mapSeverity(2), 'info')
  assert.equal(mapSeverity(3), 'hint')
  // VS Code 的叫法是 Information，协议里叫 info，两种写法都要认
  assert.equal(mapSeverity('Information'), 'info')
  assert.equal(mapSeverity('Error'), 'error')
  assert.equal(mapSeverity('hint'), 'hint')
  assert.equal(mapSeverity(99), 'info')
})

test('行列换算成 1-based，路径用 `/` 分隔', async () => {
  const host = fakeHost({
    'src\\a.ts': [diag(0, 0, 0, '第一行第一列'), diag(11, 4, 1, '第十二行第五列')],
  })
  const result = await getDiagnostics(host, ['src\\a.ts'])
  assert.deepEqual(
    result.items.map((i) => `${i.path}:${i.line}:${i.column}`),
    ['src/a.ts:1:1', 'src/a.ts:12:5'],
  )
  assert.equal(result.analyzed, 1)
})

test('code 是对象/数字/字符串三种形态都归一成 string', async () => {
  const host = fakeHost({
    'a.ts': [
      diag(0, 0, 0, '对象', { code: { value: 'TS2322', target: 'file:///x' } }),
      diag(1, 0, 0, '数字', { code: 2345 }),
      diag(2, 0, 0, '字符串', { code: 'no-unused-vars' }),
      diag(3, 0, 0, '对象里是数字', { code: { value: 1005 } }),
    ],
  })
  const codes = (await getDiagnostics(host, ['a.ts'])).items.map((i) => i.code)
  assert.deepEqual(codes, ['TS2322', '2345', 'no-unused-vars', '1005'])
})

test('source / code 缺失时不塞空串（Core 侧要能区分"没有"）', async () => {
  const host = fakeHost({ 'a.ts': [diag(0, 0, 0, '裸诊断')] })
  const [item] = (await getDiagnostics(host, ['a.ts'])).items
  assert.equal('source' in item, false)
  assert.equal('code' in item, false)
})

test('按严重级排序：error → warning → info → hint', async () => {
  const host = fakeHost({
    'a.ts': [
      diag(0, 0, 3, 'hint'),
      diag(1, 0, 2, 'info'),
      diag(2, 0, 0, 'error'),
      diag(3, 0, 1, 'warning'),
    ],
  })
  const items = (await getDiagnostics(host, ['a.ts'])).items
  assert.deepEqual(
    items.map((i) => i.severity),
    ['error', 'warning', 'info', 'hint'],
  )
  assert.deepEqual(
    items.map((i) => i.message),
    ['error', 'warning', 'info', 'hint'],
  )
})

test('超过上限时按严重级截断并标记 truncated', async () => {
  const errors = Array.from({ length: 3 }, (_, i) => diag(i, 0, 0, `err${i}`))
  const hints = Array.from({ length: 5 }, (_, i) => diag(i, 0, 3, `hint${i}`))
  const host = fakeHost({ 'a.ts': hints, 'b.ts': errors })
  const result = await getDiagnostics(host, ['a.ts', 'b.ts'], { maxItems: 4 })
  assert.equal(result.truncated, true)
  assert.equal(result.items.length, 4)
  // 截断先砍 hint：留下的应该是全部 error + 一条 hint
  assert.deepEqual(
    result.items.map((i) => i.severity),
    ['error', 'error', 'error', 'hint'],
  )
  assert.equal(result.analyzed, 2)
})

test('正好等于上限时不算截断（截断标记不能谎报）', async () => {
  const host = fakeHost({ 'a.ts': [diag(0, 0, 0, 'e'), diag(1, 0, 1, 'w')] })
  const result = await getDiagnostics(host, ['a.ts'], { maxItems: 2 })
  assert.equal(result.items.length, 2)
  assert.equal(result.truncated, false)
})

test('某个文件打不开就跳过，且不计入 analyzed', async () => {
  const host = fakeHost({ 'ok.ts': [diag(0, 0, 0, '真错误')] })
  const result = await getDiagnostics(host, ['missing.ts', 'ok.ts', 'logo.bin'])
  assert.deepEqual(
    result.items.map((i) => i.path),
    ['ok.ts'],
  )
  // missing.ts / logo.bin 没被分析过，analyzed 只能是 1：不能假装它们是 0 问题
  assert.equal(result.analyzed, 1)
  assert.equal(result.truncated, false)
})

test('全部打不开时返回空结果而不是抛错', async () => {
  const host = fakeHost({})
  const result = await getDiagnostics(host, ['a.ts', 'b.ts'])
  assert.deepEqual(result, { items: [], truncated: false, analyzed: 0 })
})

test('打开成功但没有诊断：analyzed 计入，items 为空', async () => {
  const host = fakeHost({ 'a.ts': [], 'b.ts': [diag(0, 0, 1, 'w')] })
  const result = await getDiagnostics(host, ['a.ts', 'b.ts'])
  assert.equal(result.analyzed, 2)
  assert.equal(result.items.length, 1)
  assert.equal(result.truncated, false)
})

test('诊断晚到：有限窗口内重试拿到结果', async () => {
  const host = fakeHost({ 'a.ts': [diag(0, 0, 0, '迟到的错误')] }, { readyAfter: 2 })
  const result = await getDiagnostics(host, ['a.ts'], { waitRounds: 3, waitMs: 1 })
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].message, '迟到的错误')
  assert.equal(result.analyzed, 1)
})

test('窗口用尽仍是空：如实返回 0 条，不编造', async () => {
  const host = fakeHost({ 'a.ts': [diag(0, 0, 0, '永远不会出现')] }, { readyAfter: 99 })
  const result = await getDiagnostics(host, ['a.ts'], { waitRounds: 2, waitMs: 1 })
  assert.deepEqual(result, { items: [], truncated: false, analyzed: 1 })
})