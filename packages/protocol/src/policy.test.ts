import { describe, expect, it } from 'vitest'

import {
  Policy,
  effectivePolicyModes,
  effectivePolicyTools,
  isSensitivePath,
  isTerminalCommandSensitive,
  policyAllowsTool,
  summarizePolicy,
} from './index.js'

describe('企业策略 schema', () => {
  it('接受完整策略并保留省略字段的默认语义', () => {
    const parsed = Policy.parse({
      version: 1,
      allowedModes: ['plan', 'act'],
      allowedTools: ['read_file', 'run_terminal'],
      allowTerminal: false,
      sensitivePaths: ['  private-zone  '],
    })
    expect(parsed.sensitivePaths).toEqual(['private-zone'])
    expect(effectivePolicyModes(parsed)).toEqual(['plan', 'act'])
    expect(effectivePolicyTools(parsed)).toEqual(['read_file'])
    expect(policyAllowsTool(parsed, 'run_terminal')).toBe(false)
    expect(effectivePolicyModes(undefined)).toEqual(['plan', 'act', 'yolo'])
    expect(effectivePolicyTools(undefined)).toHaveLength(8)
  })

  it('拒绝缺失版本、未知字段、空数组、未知工具/模式和超长路径', () => {
    expect(Policy.safeParse({}).success).toBe(false)
    expect(Policy.safeParse({ version: 2 }).success).toBe(false)
    expect(Policy.safeParse({ version: 1, extra: true }).success).toBe(false)
    expect(Policy.safeParse({ version: 1, allowedModes: [] }).success).toBe(false)
    expect(Policy.safeParse({ version: 1, allowedTools: [] }).success).toBe(false)
    expect(Policy.safeParse({ version: 1, allowedTools: ['rm_rf'] }).success).toBe(false)
    expect(Policy.safeParse({ version: 1, allowedModes: ['admin'] }).success).toBe(false)
    expect(Policy.safeParse({ version: 1, sensitivePaths: ['   '] }).success).toBe(false)
    expect(Policy.safeParse({ version: 1, sensitivePaths: Array(201).fill('x') }).success).toBe(false)
  })

  it('摘要合并 allowTerminal=false，且 source 如实回传', () => {
    const policy = Policy.parse({ version: 1, allowedTools: ['read_file', 'run_terminal'], allowTerminal: false })
    const summary = summarizePolicy(policy, 'env:VIBECODING_POLICY_FILE')
    expect(summary).toEqual({
      source: 'env:VIBECODING_POLICY_FILE',
      allowedModes: ['plan', 'act', 'yolo'],
      allowedTools: ['read_file'],
      allowTerminal: false,
      sensitivePaths: [],
    })
  })
})

describe('策略追加的敏感路径', () => {
  it('按路径段匹配、大小写与分隔符不敏感，并与内置规则叠加', () => {
    const extra = ['private-zone', 'finance/secrets']
    expect(isSensitivePath('src/Private-Zone/report.txt', extra)).toBe(true)
    expect(isSensitivePath('finance\\secrets\\q1.csv', extra)).toBe(true)
    expect(isSensitivePath('src/my-private-zone/report.txt', extra)).toBe(false)
    expect(isSensitivePath('.env', extra)).toBe(true)
    expect(isSensitivePath('src/index.ts', extra)).toBe(false)
  })

  it('终端命令引用策略路径时同样判定为敏感', () => {
    const extra = ['private-zone']
    expect(isTerminalCommandSensitive('cat private-zone/report.txt', extra)).toBe(true)
    expect(isTerminalCommandSensitive('cat src/index.ts', extra)).toBe(false)
  })
})
