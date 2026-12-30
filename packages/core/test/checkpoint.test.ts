// 回滚点编排的单测：这里验的是"时序与取舍"，不是 git（git 在壳侧，由
// extensions/vscode/test/checkpoints.test.mjs 用真仓库测）。
//
// 三条必须守住的：一轮只建一份 / 建不出来就不许写 / 结束要补拍"写完之后"。

import { describe, expect, it, vi } from 'vitest'

import { CheckpointError, TurnCheckpoint, type CheckpointBackend } from '../src/checkpoint.js'

function info(id: string, turnId = 'turn-1') {
  return {
    id,
    turnId,
    createdAt: '2026-12-30T00:00:00.000Z',
    label: `turn ${turnId}`,
    filesChanged: 0,
    added: 0,
    removed: 0,
    settled: false,
  }
}

function backend(overrides: Partial<CheckpointBackend> = {}) {
  const created: string[] = []
  const settled: string[] = []
  const impl: CheckpointBackend = {
    checkpointCreate: async ({ turnId }) => {
      created.push(turnId)
      return info(`${turnId}-1`, turnId)
    },
    checkpointSettle: async (id) => {
      settled.push(id)
    },
    ...overrides,
  }
  return { impl, created, settled }
}

describe('TurnCheckpoint', () => {
  it('第一次写入前建快照，同轮后续写入复用同一份', async () => {
    const { impl, created } = backend()
    const onCreated = vi.fn()
    const ckpt = new TurnCheckpoint(impl, 'turn-1', true, onCreated)

    const a = await ckpt.beforeWrite()
    const b = await ckpt.beforeWrite()
    expect(a?.id).toBe('turn-1-1')
    expect(b?.id).toBe('turn-1-1')
    expect(created).toEqual(['turn-1']) // 只建一次
    expect(onCreated).toHaveBeenCalledTimes(1)
  })

  it('并发写入不会各建一份快照', async () => {
    let calls = 0
    const { impl } = backend({
      checkpointCreate: async ({ turnId }) => {
        calls += 1
        await new Promise((r) => setTimeout(r, 10))
        return info(`${turnId}-1`)
      },
    })
    const ckpt = new TurnCheckpoint(impl, 'turn-1', true, () => {})
    const [a, b, c] = await Promise.all([ckpt.beforeWrite(), ckpt.beforeWrite(), ckpt.beforeWrite()])
    expect(calls).toBe(1)
    expect(new Set([a?.id, b?.id, c?.id]).size).toBe(1)
  })

  it('建不出来就抛 CheckpointError：调用方必须因此放弃写入', async () => {
    const { impl } = backend({
      checkpointCreate: async () => {
        throw new Error('git 不在 PATH')
      },
    })
    const ckpt = new TurnCheckpoint(impl, 'turn-1', true, () => {})
    await expect(ckpt.beforeWrite()).rejects.toThrow(CheckpointError)
    await expect(ckpt.beforeWrite()).rejects.toThrow(/已阻止本轮写入/)
    expect(ckpt.created).toBeUndefined()
  })

  it('失败之后允许重试（一次性故障不会让整轮永远写不了）', async () => {
    let attempt = 0
    const { impl } = backend({
      checkpointCreate: async ({ turnId }) => {
        attempt += 1
        if (attempt === 1) throw new Error('临时故障')
        return info(`${turnId}-1`)
      },
    })
    const ckpt = new TurnCheckpoint(impl, 'turn-1', true, () => {})
    await expect(ckpt.beforeWrite()).rejects.toThrow(CheckpointError)
    await expect(ckpt.beforeWrite()).resolves.toMatchObject({ id: 'turn-1-1' })
  })

  it('壳没有 checkpoint 能力时什么都不做（不假装有回滚点）', async () => {
    const { impl, created } = backend()
    const ckpt = new TurnCheckpoint(impl, 'turn-1', false, () => {})
    await expect(ckpt.beforeWrite()).resolves.toBeUndefined()
    expect(created).toEqual([])
    await expect(ckpt.settle()).resolves.toBeUndefined()
  })

  it('没建过快照的一轮结束时不去 settle', async () => {
    const { impl, settled } = backend()
    const ckpt = new TurnCheckpoint(impl, 'turn-1', true, () => {})
    await expect(ckpt.settle()).resolves.toBeUndefined()
    expect(settled).toEqual([])
  })

  it('settle 用建快照返回的 id，失败只回报原因、不抛', async () => {
    const { impl, settled } = backend({
      checkpointSettle: async () => {
        throw new Error('磁盘满了')
      },
    })
    const ckpt = new TurnCheckpoint(impl, 'turn-1', true, () => {})
    await ckpt.beforeWrite()
    await expect(ckpt.settle()).resolves.toBe('磁盘满了')
    expect(settled).toEqual([])
  })

  it('正常 settle 返回 undefined', async () => {
    const { impl, settled } = backend()
    const ckpt = new TurnCheckpoint(impl, 'turn-1', true, () => {})
    await ckpt.beforeWrite()
    await expect(ckpt.settle()).resolves.toBeUndefined()
    expect(settled).toEqual(['turn-1-1'])
  })
})