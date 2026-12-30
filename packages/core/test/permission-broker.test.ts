// 审批通道的单元测试：这条通道错了，权限系统就等于没有。
// 用假 Peer 而不是真进程——要覆盖的是"壳返回了什么"，不是帧格式（帧在 e2e 里测）。

import { Methods, type PermissionRequest } from '@vibecoding/protocol'
import { describe, expect, it } from 'vitest'

import { APPROVAL_TIMEOUT_MS, PermissionBroker } from '../src/permission-broker.js'
import type { Peer } from '../src/rpc.js'

function request(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    requestId: 'call_1:0',
    turnId: 'turn_1',
    tool: 'write_file',
    args: { path: 'src/a.ts' },
    risk: 'write',
    ruleHits: [],
    ...overrides,
  }
}

function fakePeer(reply: (method: string) => Promise<unknown>): {
  peer: Peer
  calls: Array<{ method: string; params: unknown; timeoutMs: number | undefined }>
} {
  const calls: Array<{ method: string; params: unknown; timeoutMs: number | undefined }> = []
  const peer = {
    call: async (method: string, params: unknown, opts?: { timeoutMs?: number }) => {
      calls.push({ method, params, timeoutMs: opts?.timeoutMs })
      return await reply(method)
    },
  } as unknown as Peer
  return { peer, calls }
}

describe('PermissionBroker', () => {
  it('把壳的 approve 原样带回，并用 request/permission 且给足等人时间', async () => {
    const { peer, calls } = fakePeer(async () => ({ requestId: 'call_1:0', decision: 'approve' }))
    const decision = await new PermissionBroker(peer).approve(request())

    expect(decision).toEqual({ requestId: 'call_1:0', decision: 'approve' })
    expect(calls[0]?.method).toBe(Methods.requestPermission)
    expect((calls[0]?.params as PermissionRequest).tool).toBe('write_file')
    // 等一个真人看代码，不能用默认 60s
    expect(calls[0]?.timeoutMs).toBe(APPROVAL_TIMEOUT_MS)
    expect(APPROVAL_TIMEOUT_MS).toBeGreaterThan(60_000)
  })

  it('approveTurn / edit 也能透传（edit 带改后的参数）', async () => {
    const turn = fakePeer(async () => ({ requestId: 'call_1:0', decision: 'approveTurn' }))
    expect(await new PermissionBroker(turn.peer).approve(request())).toEqual({
      requestId: 'call_1:0',
      decision: 'approveTurn',
    })

    const edit = fakePeer(async () => ({
      requestId: 'call_1:0',
      decision: 'edit',
      args: { path: 'src/b.ts' },
    }))
    expect(await new PermissionBroker(edit.peer).approve(request())).toEqual({
      requestId: 'call_1:0',
      decision: 'edit',
      args: { path: 'src/b.ts' },
    })
  })

  it('审批通道超时/抛错 → 拒绝，不放行', async () => {
    const { peer } = fakePeer(async () => {
      throw new Error('调用 request/permission 超时（300000ms）')
    })
    const decision = await new PermissionBroker(peer).approve(request())
    expect(decision.decision).toBe('deny')
    expect(decision.decision === 'deny' && decision.reason).toContain('审批通道不可用')
  })

  it('壳返回不合法结构 → 拒绝', async () => {
    const { peer } = fakePeer(async () => ({ requestId: 'call_1:0', decision: 'yes-please' }))
    const decision = await new PermissionBroker(peer).approve(request())
    expect(decision.decision).toBe('deny')
    expect(decision.decision === 'deny' && decision.reason).toContain('不合法')
  })

  it('requestId 对不上 → 拒绝（不能把别人的同意当成本次同意）', async () => {
    const { peer } = fakePeer(async () => ({ requestId: 'other:1', decision: 'approve' }))
    const decision = await new PermissionBroker(peer).approve(request())
    expect(decision.decision).toBe('deny')
    expect(decision.decision === 'deny' && decision.reason).toContain('不匹配')
  })

  it('壳明确拒绝时保留用户给的理由', async () => {
    const { peer } = fakePeer(async () => ({
      requestId: 'call_1:0',
      decision: 'deny',
      reason: '这个目录不许动',
    }))
    const decision = await new PermissionBroker(peer).approve(request())
    expect(decision).toEqual({ requestId: 'call_1:0', decision: 'deny', reason: '这个目录不许动' })
  })
})
