/**
 * 终端取消的协议契约：取消按 terminalId 关联，结果必须能区分"取消"与"超时/信号"。
 */
import { describe, expect, it } from 'vitest'

import { EditorOp, Methods, TerminalCancelParams, TerminalResult } from './index.js'

describe('终端取消协议', () => {
  it('terminal/run 接受可选的 terminalId（兼容尚未支持取消的旧壳）', () => {
    const withId = EditorOp.parse({
      op: 'terminal/run',
      terminalId: 'term_abc_1',
      command: 'echo hi',
      cwd: '.',
    })
    expect(withId).toMatchObject({ op: 'terminal/run', terminalId: 'term_abc_1' })
    const withoutId = EditorOp.parse({ op: 'terminal/run', command: 'echo hi', cwd: '.' })
    expect(withoutId).not.toHaveProperty('terminalId')
  })

  it('terminal/cancel 通知只携带非空 terminalId', () => {
    expect(Methods.terminalCancel).toBe('terminal/cancel')
    expect(TerminalCancelParams.parse({ terminalId: 'term_1' })).toEqual({ terminalId: 'term_1' })
    expect(TerminalCancelParams.safeParse({ terminalId: '' }).success).toBe(false)
    expect(TerminalCancelParams.safeParse({}).success).toBe(false)
  })

  it('TerminalResult 默认 cancelled=false，显式 false 兼容旧壳', () => {
    const result = TerminalResult.parse({
      exitCode: 0,
      stdout: 'ok',
      stderr: '',
      truncated: false,
      timedOut: false,
    })
    expect(result.cancelled).toBe(false)
    expect(result.redacted).toBe(false)
  })

  it('TerminalResult 保留 cancelled=true 与 null 退出码', () => {
    const result = TerminalResult.parse({
      exitCode: null,
      stdout: '',
      stderr: '',
      truncated: false,
      timedOut: false,
      cancelled: true,
    })
    expect(result.cancelled).toBe(true)
    expect(result.exitCode).toBeNull()
  })
})
