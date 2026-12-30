// 审批决策的测试。
//
// 这一层的判错代价最高：把"用户拒绝"读成"用户同意"，或者允许 destructive 批量放行，
// 就等于没有审批。所以这里对每一种畸形输入都断言"落到 deny"。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const { batchAllowed, denyDecision, toDecision, APPROVAL_UI_TIMEOUT_MS } =
  createRequire(import.meta.url)('../out/approval.cjs')

const req = (over = {}) => ({
  requestId: 'req-1',
  turnId: 'turn-1',
  tool: 'write_file',
  args: { path: 'src/a.ts' },
  risk: 'write',
  ruleHits: [],
  ...over,
})

test('approve / approveTurn / deny 原样透传，requestId 不改写', () => {
  assert.deepEqual(toDecision({ requestId: 'req-1', decision: 'approve' }), {
    requestId: 'req-1',
    decision: 'approve',
  })
  assert.deepEqual(toDecision({ requestId: 'req-1', decision: 'approveTurn' }), {
    requestId: 'req-1',
    decision: 'approveTurn',
  })
  const denied = toDecision({ requestId: 'req-1', decision: 'deny' })
  assert.equal(denied.decision, 'deny')
  assert.equal(denied.requestId, 'req-1')
  assert.ok(denied.reason && denied.reason.length > 0, '拒绝必须带原因，否则 Core 只能猜')
})

test('改参数：合法对象放行，并且参数就是用户改后的那份', () => {
  const d = toDecision({
    requestId: 'req-1',
    decision: 'edit',
    args: { path: 'src/b.ts', content: 'hello' },
  })
  assert.equal(d.decision, 'edit')
  assert.deepEqual(d.args, { path: 'src/b.ts', content: 'hello' })
})

test('改参数的畸形输入全部落到 deny（数组 / null / 字符串 / 缺字段）', () => {
  for (const args of [[], null, 'path=src/a.ts', 42, undefined]) {
    const d = toDecision({ requestId: 'req-1', decision: 'edit', args })
    assert.equal(d.decision, 'deny', `args=${JSON.stringify(args)} 必须被拒绝`)
  }
})

test('无法识别的决策类型不会被当作同意', () => {
  const d = toDecision({ requestId: 'req-1', decision: 'allowEverything' })
  assert.equal(d.decision, 'deny')
})

test('destructive 与强制询问只能逐次确认，不能批量放行', () => {
  assert.equal(batchAllowed(req({ risk: 'write' })), true)
  assert.equal(batchAllowed(req({ risk: 'destructive' })), false)
  assert.equal(batchAllowed(req({ risk: 'write', forceAskReason: '工作区外的路径' })), false)
})

test('拒绝决策里的原因会原样带到 Core（便于日志与告知模型）', () => {
  const d = denyDecision('req-9', '等待审批超时')
  assert.deepEqual(d, { requestId: 'req-9', decision: 'deny', reason: '等待审批超时' })
})

test('面板超时必须早于 Core 的 5 分钟 broker 超时', () => {
  assert.ok(APPROVAL_UI_TIMEOUT_MS < 5 * 60_000)
  assert.ok(APPROVAL_UI_TIMEOUT_MS > 60_000, '太短会把人正常思考的时间也砍掉')
})