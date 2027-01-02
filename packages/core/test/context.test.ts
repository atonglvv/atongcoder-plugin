import { describe, expect, it } from 'vitest'

import type { ContextItem } from '@vibecoding/protocol'

import {
  budgetForModel,
  buildContext,
  extractAtRefs,
  type ContextGateway,
} from '../src/context.js'

function gateway(files: Record<string, string>, globs: Record<string, string[]> = {}): ContextGateway {
  return {
    readFile: async (path) => {
      const text = files[path]
      if (text === undefined) throw new Error('ENOENT')
      return { text, eol: '\n', version: 'v1', dirty: false }
    },
    glob: async (pattern) => {
      const files = globs[pattern]
      if (files === undefined) return { files: [], truncated: false }
      return { files, truncated: false }
    },
  }
}

const selection = (path: string, text: string): ContextItem => ({
  kind: 'selection',
  path,
  text,
  startLine: 1,
  endLine: text.split('\n').length,
  eol: '\n',
  dirty: false,
})

describe('extractAtRefs', () => {
  it('识别普通 @文件、@文件夹、带引号路径，去重并去掉尾部标点', () => {
    expect(extractAtRefs('看看 @src/a.ts，还有 @src/lib/ 和 @"docs/my file.md". 再看 @src/a.ts')).toEqual([
      'src/a.ts',
      'src/lib/',
      'docs/my file.md',
    ])
  })

  it('代码块里的 @ 和邮箱不算引用', () => {
    expect(extractAtRefs('mail foo@bar.com\n```\n@decorator\n@src/a.ts\n```\n真正引用 @src/b.ts')).toEqual([
      'src/b.ts',
    ])
  })
})

describe('budgetForModel', () => {
  it('按窗口 25% 计算并夹在 [4000, 48000]', () => {
    expect(budgetForModel(4_000)).toBe(4_000)
    expect(budgetForModel(32_000)).toBe(32_000)
    expect(budgetForModel(128_000)).toBe(48_000)
    expect(budgetForModel(undefined)).toBe(32_000)
  })
})

describe('buildContext', () => {
  it('优先级：选区先于诊断与文件；总长度不超预算，且会显式标注截断', async () => {
    const big = 'x'.repeat(5_000)
    const res = await buildContext({
      text: '修一下 bug，顺便看 @src/extra.ts',
      items: [
        { kind: 'file', path: 'src/main.ts', text: big, eol: '\n', version: 'v1', dirty: false },
        selection('src/main.ts', 'line1\nline2'),
        {
          kind: 'diagnostics',
          path: 'src/main.ts',
          items: [{ severity: 'error', line: 3, message: '类型不匹配' }],
        },
      ],
      gateway: gateway({ 'src/extra.ts': 'export const x = 1' }),
      budgetChars: 1_200,
    })
    expect(res.message).toContain('修一下 bug')
    expect(res.message).toContain('【选中片段】src/main.ts:1-2')
    expect(res.message).toContain('【诊断】src/main.ts')
    expect(res.message).toContain('【文件】src/extra.ts')
    // 当前文件与选区同路径 → 后出现的当前文件记重复，不再重复注入
    expect(res.stats.skipped.some((s) => s.reason === '重复路径')).toBe(true)
    expect(res.stats.usedChars).toBeLessThanOrEqual(1_200)
    expect(res.stats.references).toEqual(['src/extra.ts'])
  })

  it('超出预算的大文件保留头尾并写明省略了多少字符', async () => {
    const text = 'A'.repeat(10_000) + 'TAIL'
    const res = await buildContext({
      text: '看 @big.txt',
      items: [],
      gateway: gateway({ 'big.txt': text }),
      budgetChars: 2_000,
    })
    const fileStat = res.stats.items.find((s) => s.path === 'big.txt')
    expect(fileStat?.truncated).toBe(true)
    expect(res.message).toContain('内容过长，已省略中间')
    expect(res.message).toContain('TAIL')
    expect(res.stats.usedChars).toBeLessThanOrEqual(2_000)
  })

  it('@文件夹 展开为多个文件；读不到的文件记入 skipped 而不是静默忽略', async () => {
    const res = await buildContext({
      text: '看 @src/lib/ 和 @missing.ts',
      items: [],
      gateway: gateway(
        { 'src/lib/a.ts': 'export const a = 1', 'src/lib/b.ts': 'export const b = 2' },
        { 'src/lib/**/*': ['src/lib/a.ts', 'src/lib/b.ts', 'src/lib/missing.ts'] },
      ),
      budgetChars: 5_000,
    })
    expect(res.message).toContain('【文件】src/lib/a.ts')
    expect(res.message).toContain('【文件】src/lib/b.ts')
    expect(res.stats.skipped).toContainEqual({
      kind: 'at-file',
      path: 'src/lib/missing.ts',
      reason: '无法读取：ENOENT',
    })
    expect(res.stats.skipped).toContainEqual({
      kind: 'at-file',
      path: 'missing.ts',
      reason: '无法读取：ENOENT',
    })
  })

  it('预算耗尽时后续项记「预算不足」，不悄悄丢', async () => {
    const res = await buildContext({
      text: 'hi @later.ts',
      items: [selection('a.ts', 'S'.repeat(2_000))],
      gateway: gateway({ 'later.ts': 'export const z = 1' }),
      budgetChars: 1_000,
    })
    expect(res.stats.items.length).toBe(1)
    expect(res.stats.skipped.some((s) => s.path === 'later.ts' && s.reason === '预算不足')).toBe(true)
    expect(res.stats.usedChars).toBeLessThanOrEqual(1_000)
  })


  it('敏感路径不进入上下文：选区/当前文件/@引用/@文件夹全部排除', async () => {
    let reads = 0
    const g: ContextGateway = {
      readFile: async (path) => {
        reads += 1
        return {
          text: path === 'src/lib/a.ts' ? 'normal-content' : `SECRET:${path}`,
          eol: '\n',
          version: 'v1',
          dirty: false,
        }
      },
      glob: async () => ({
        files: ['src/lib/a.ts', 'src/lib/.env.local', 'src/lib/credentials.json'],
        truncated: false,
      }),
    }
    const res = await buildContext({
      text: '检查 @.env @.ssh/id_rsa @src/lib/',
      items: [
        selection('.env', 'TOKEN=top-secret'),
        { kind: 'file', path: 'config/.env.local', text: 'ANOTHER_SECRET', eol: '\n', version: 'v1', dirty: false },
        {
          kind: 'diagnostics',
          path: '.ssh/id_rsa',
          items: [{ severity: 'error', line: 1, message: '敏感诊断' }],
        },
      ],
      gateway: g,
      budgetChars: 5_000,
    })
    expect(res.message).not.toContain('top-secret')
    expect(res.message).not.toContain('ANOTHER_SECRET')
    expect(res.message).not.toContain('SECRET:')
    expect(res.message).toContain('normal-content')
    expect(res.message).not.toContain('【选区】.env')
    expect(res.message).not.toContain('【文件】config/.env.local')
    expect(res.message).not.toContain('【诊断】.ssh')
    expect(res.message).not.toContain('【文件】src/lib/.env.local')
    expect(res.message).not.toContain('【文件】src/lib/credentials.json')
    expect(res.message).toContain('【文件】src/lib/a.ts')
    expect(res.stats.references).toContain('src/lib/')
    expect(res.stats.skipped.some((s) => s.reason.startsWith('敏感路径已排除'))).toBe(true)
    // 只允许读通过过滤后的普通文件
    expect(reads).toBe(1)
  })

  it('没有任何上下文时消息就是原文', async () => {
    const res = await buildContext({
      text: '只是聊天',
      items: [],
      gateway: gateway({}),
      budgetChars: 4_000,
    })
    expect(res.message).toBe('只是聊天')
    expect(res.stats.items).toEqual([])
  })
})

describe('buildContext：策略敏感路径', () => {
  it('选区/当前文件/@文件/@文件夹展开都排除策略追加的敏感目录', async () => {
    const res = await buildContext({
      text: '看 @private-zone/a.ts 和 @src/',
      items: [
        { kind: 'file', path: 'private-zone/current.ts', text: 'SECRET_CURRENT', eol: '\n', version: 'v1', dirty: false },
        selection('src/private-zone/selection.ts', 'SECRET_SELECTION'),
      ],
      gateway: gateway(
        {
          'private-zone/a.ts': 'SECRET_AT_FILE',
          'src/lib/ok.ts': 'export const ok = 1',
          'src/private-zone/hidden.ts': 'SECRET_FOLDER',
        },
        { 'src/**/*': ['src/lib/ok.ts', 'src/private-zone/hidden.ts'] },
      ),
      budgetChars: 20_000,
      sensitivePaths: ['private-zone'],
    })
    expect(res.message).not.toContain('SECRET_')
    expect(res.message).toContain('export const ok = 1')
    expect(res.items.some((item) => 'path' in item && String(item.path).includes('private-zone'))).toBe(false)
    expect(res.stats.skipped.filter((s) => s.reason.includes('敏感路径')).length).toBeGreaterThanOrEqual(3)
  })
})
