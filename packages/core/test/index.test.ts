// L1 索引测试：词法切分 → BM25 → 符号块 → 索引整体。
//
// 这里刻意不 mock 语法解析：chunker 的输入就是真实源码字符串，
// 断言的是"能不能把声明找出来并给出正确行号"，而不是某种内部实现。

import { describe, expect, it } from 'vitest'

import { Bm25Index } from '../src/index/bm25.js'
import { langOf, outline } from '../src/index/chunker.js'
import { CodeIndex, type IndexSource } from '../src/index/code-index.js'
import { queryTokens, splitIdentifier, tokenize } from '../src/index/tokenize.js'

describe('tokenize：标识符切分', () => {
  it('camelCase 按词切，缩写也切开', () => {
    expect(splitIdentifier('getUserProfileByID')).toEqual(['get', 'user', 'profile', 'by', 'id'])
    expect(splitIdentifier('HTTPServer')).toEqual(['http', 'server'])
    expect(splitIdentifier('parse2Json')).toEqual(['parse2', 'json'])
  })

  it('snake_case / 点号 / 路径都能切', () => {
    expect(splitIdentifier('read_file')).toEqual(['read', 'file'])
    expect(splitIdentifier('src/user-service.ts')).toEqual(['src', 'user', 'service', 'ts'])
  })

  it('单字符噪声被丢掉，纯数字保留', () => {
    expect(splitIdentifier('a+b')).toEqual([])
    expect(splitIdentifier('v2')).toEqual(['v2'])
  })

  it('停用词不进索引，中文整段保留', () => {
    const tokens = tokenize('the value of buffer 读取文件')
    expect(tokens).not.toContain('the')
    expect(tokens).not.toContain('of')
    expect(tokens).toContain('buffer')
    expect(tokens.some((t) => t.startsWith('读取文件'))).toBe(true)
  })

  it('queryTokens 按字面去重但保持顺序', () => {
    expect(queryTokens('user User user profile')).toEqual(['user', 'profile'])
  })
})

describe('bm25：排序与增量', () => {
  const docs = [
    { id: 'a#1', tokens: ['user', 'profile', 'user'] },
    { id: 'b#1', tokens: ['user', 'order'] },
    { id: 'c#1', tokens: ['payment', 'gateway'] },
  ]

  it('词频高的排前面，不相关的查不到', () => {
    const idx = new Bm25Index()
    for (const d of docs) idx.add(d)
    const hits = idx.search(['user'], 10)
    expect(hits.map((h) => h.id)).toEqual(['a#1', 'b#1'])
    expect(idx.search(['nonexistent'])).toEqual([])
  })

  it('同一 id 重复 add 是替换而不是累加', () => {
    const idx = new Bm25Index()
    idx.add({ id: 'a#1', tokens: ['user', 'user', 'user'] })
    idx.add({ id: 'a#1', tokens: ['user'] })
    expect(idx.size).toBe(1)
    // 词频被重置：`user` 只算 1 次，分数不该比新加的 2 次文档还高
    idx.add({ id: 'b#1', tokens: ['user', 'user'] })
    expect(idx.search(['user'])[0]?.id).toBe('b#1')
  })

  it('remove / removeByPrefix 之后词表与 df 都收敛（不会留下幽灵命中）', () => {
    const idx = new Bm25Index()
    for (const d of docs) idx.add(d)
    idx.remove('c#1')
    expect(idx.size).toBe(2)
    expect(idx.search(['payment'])).toEqual([])

    idx.removeByPrefix('a#')
    expect(idx.size).toBe(1)
    expect(idx.search(['user']).map((h) => h.id)).toEqual(['b#1'])
    expect(idx.has('a#1')).toBe(false)
  })
})

describe('chunker：符号块切分', () => {
  it('TypeScript：函数 / 类 / 接口 / 箭头函数都认，行号对得上', () => {
    const src = [
      'import { x } from "y"', // 1
      '', // 2
      'export function getUserProfile(id: string): User {', // 3
      '  return { id }', // 4
      '}', // 5
      '', // 6
      'export class UserService {', // 7
      '  run() {', // 8
      '    return 1', // 9
      '  }', // 10
      '}', // 11
      '', // 12
      'export interface User {', // 13
      '  id: string', // 14
      '}', // 15
      '', // 16
      'export const parseUser = (raw: string) => {', // 17
      '  return raw', // 18
      '}', // 19
    ].join('\n')
    const chunks = outline('src/user.ts', src)
    const byName = new Map(chunks.map((c) => [c.name, c]))
    expect(byName.get('getUserProfile')).toMatchObject({ kind: 'function', startLine: 3, endLine: 5 })
    expect(byName.get('UserService')).toMatchObject({ kind: 'class', startLine: 7, endLine: 11 })
    expect(byName.get('User')).toMatchObject({ kind: 'interface', startLine: 13, endLine: 15 })
    expect(byName.get('parseUser')).toMatchObject({ kind: 'function', startLine: 17, endLine: 19 })
  })

  it('符号块记录紧邻声明上方的注释，空行会截断，文件头不算到符号上', () => {
    const src = [
      '/** 文件头说明 */', // 1
      '', // 2
      '/**', // 3
      ' * 按预算压缩历史并保留最近消息', // 4
      ' */', // 5
      'export function compactHistory() {', // 6
      '  return 1', // 7
      '}', // 8
      '', // 9
      'export function noDoc() {}', // 10
    ].join('\n')
    const chunks = outline('src/compaction.ts', src)
    const compact = chunks.find((c) => c.name === 'compactHistory')
    expect(compact).toMatchObject({ startLine: 6 })
    expect(compact?.doc).toContain('按预算压缩历史并保留最近消息')
    expect(compact?.doc).not.toContain('文件头说明')
    expect(chunks.find((c) => c.name === 'noDoc')?.doc).toBeUndefined()
  })

  it('花括号里嵌套的对象不会提前截断块', () => {
    const src = ['function a() {', '  const o = { x: { y: 1 } }', '  return o', '}'].join('\n')
    expect(outline('a.ts', src)[0]).toMatchObject({ name: 'a', startLine: 1, endLine: 4 })
  })

  it('Kotlin：class / fun / object 都认', () => {
    const src = [
      'package dev.x', // 1
      '', // 2
      'class EditorGateway(private val p: Int) {', // 3
      '  fun write(path: String): Boolean {', // 4
      '    return true', // 5
      '  }', // 6
      '}', // 7
      '', // 8
      'object WritePlan {', // 9
      '  fun decide(): Int = 1', // 10
      '}', // 11
    ].join('\n')
    const chunks = outline('EditorGateway.kt', src)
    const names = chunks.map((c) => c.name)
    expect(names).toContain('EditorGateway')
    // 父块延伸到自己的右花括号，子成员单独再出一份
    expect(chunks.find((c) => c.name === 'EditorGateway')).toMatchObject({ startLine: 3, endLine: 7 })
    expect(chunks.find((c) => c.name === 'write')).toMatchObject({ startLine: 4, endLine: 6 })
    expect(chunks.find((c) => c.name === 'WritePlan')?.kind).toBe('module')
  })

  it('Python：靠缩进判断块结尾', () => {
    const src = [
      'def a():', // 1
      '    x = 1', // 2
      '    return x', // 3
      '', // 4
      'def b():', // 5
      '    return 2', // 6
    ].join('\n')
    const chunks = outline('m.py', src)
    expect(chunks[0]).toMatchObject({ name: 'a', startLine: 1, endLine: 3 })
    expect(chunks[1]).toMatchObject({ name: 'b', startLine: 5, endLine: 6 })
  })

  it('没有声明的文件返回空数组；不认识的语言也不猜', () => {
    expect(outline('a.ts', 'const x = 1\n')).toEqual([])
    expect(outline('README.md', '# hi')).toEqual([])
    expect(langOf('a.unknown')).toBeUndefined()
    expect(langOf('a.kt')).toBe('kotlin')
  })
})

/** 假壳：文件内容驻留内存，读一次记一次数 */
function fakeSource(files: Record<string, string>) {
  const reads: string[] = []
  const stats: string[] = []
  const versionOf = (path: string) => `v:${files[path] ?? ''}`
  const source: IndexSource = {
    async glob(pattern: string, limit: number) {
      // Core 现在把扩展名合成一个 `**/*.{ts,tsx,...}`；测试也要按真实协议解析
      const brace = /\.\{([^}]+)\}$/.exec(pattern)
      const exts = brace === null ? [] : brace[1]!.split(',')
      const matched = Object.keys(files)
        .filter((p) => exts.some((ext) => p.toLowerCase().endsWith(`.${ext.toLowerCase()}`)))
        .sort()
      return { files: matched.slice(0, limit), truncated: matched.length > limit }
    },
    async read(path: string) {
      reads.push(path)
      const text = files[path]
      if (text === undefined) throw new Error(`文件不存在: ${path}`)
      return { text, version: versionOf(path) }
    },
    async stat(path: string) {
      stats.push(path)
      const text = files[path]
      return text === undefined
        ? { exists: false }
        : { exists: true, version: versionOf(path) }
    },
  }
  return { source, reads, stats }
}

const project = (): Record<string, string> => ({
  'src/user.ts': [
    'export interface User {', // 1
    '  id: string', // 2
    '}', // 3
    '', // 4
    'export function getUserProfile(id: string): User {', // 5
    '  return { id }', // 6
    '}', // 7
    '', // 8
    'export function deleteUser(id: string): void {', // 9
    '  // 这里只是提到 profile 这个词，不该排在真声明前面', // 10
    '}', // 11
  ].join('\n'),
  'src/payment.ts': [
    'export class PaymentGateway {', // 1
    '  charge(amount: number): void {', // 2
    '    // profile 与 user 只是正文里出现', // 3
    '  }', // 4
    '}', // 5
  ].join('\n'),
  'src/util.py': ['def helper():', '    return 1'].join('\n'),
})

describe('CodeIndex：构建、检索、增量', () => {
  it('构建后能按符号名定位到文件与行号', async () => {
    const { source } = fakeSource(project())
    const index = new CodeIndex(source)
    const stats = await index.build()
    expect(stats.files).toBe(3)
    expect(stats.symbols).toBeGreaterThanOrEqual(4)
    expect(stats.truncatedGlob).toBe(false)

    const hits = index.findSymbols('getUserProfile')
    expect(hits[0]).toMatchObject({ path: 'src/user.ts', name: 'getUserProfile', startLine: 5 })
    expect(hits[0]?.line).toContain('getUserProfile')
  })

  it('名称命中优先于正文里提到同一批词', async () => {
    const { source } = fakeSource(project())
    const index = new CodeIndex(source)
    await index.build()
    const hits = index.findSymbols('user profile')
    expect(hits[0]?.name).toBe('getUserProfile')
    // PaymentGateway 正文里也有 user/profile，但只能排在真声明之后
    const gateway = hits.findIndex((h) => h.name === 'PaymentGateway')
    expect(gateway === -1 || gateway > 0).toBe(true)
  })

  it('kind / path 过滤生效', async () => {
    const { source } = fakeSource(project())
    const index = new CodeIndex(source)
    await index.build()
    expect(index.findSymbols('payment', { kind: 'function' })).toEqual([])
    expect(index.findSymbols('payment', { kind: 'class' })[0]?.name).toBe('PaymentGateway')
    // pathPrefix 只是限定范围，正文命中仍算命中；换成该文件里完全没有的词才该为空
    expect(index.findSymbols('helper', { pathPrefix: 'src/payment.ts' })).toEqual([])
    expect(index.findSymbols('helper', { pathPrefix: 'src/util.py' })[0]?.name).toBe('helper')
  })

  it('ensureBuilt 只真的构建一次（第二次不再读文件）', async () => {
    const { source, reads } = fakeSource(project())
    const index = new CodeIndex(source)
    await index.ensureBuilt()
    const first = reads.length
    await index.ensureBuilt()
    expect(reads.length).toBe(first)
    expect(index.built).toBe(true)
  })

  it('单文件增量刷新：旧符号消失，新符号能被搜到', async () => {
    // 用可变对象喂假壳：refresh 之后读到的必须是新内容
    const files = project()
    const { source } = fakeSource(files)
    const index = new CodeIndex(source)
    await index.build()
    expect(index.findSymbols('getUserProfile')[0]?.name).toBe('getUserProfile')

    // 模拟 write_file 之后：文件内容换了
    files['src/user.ts'] = 'export function createUser(): void {}\n'
    await index.refresh('src/user.ts')
    // 别的文件的正文里仍可能提到 user/profile，所以按"名字"断言：真声明必须消失
    expect(index.findSymbols('getUserProfile').some((h) => h.name === 'getUserProfile')).toBe(false)
    expect(index.findSymbols('createUser')[0]?.name).toBe('createUser')
    // 别的文件不受影响
    expect(index.findSymbols('PaymentGateway')[0]?.path).toBe('src/payment.ts')

  })

  it('文件被删：refresh 只摘掉它，不抛错', async () => {
    const files = project()
    const { source } = fakeSource(files)
    const index = new CodeIndex(source)
    await index.build()
    const before = index.snapshot.symbols
    delete files['src/util.py']
    await expect(index.refresh('src/util.py')).resolves.toEqual({ updated: true })
    expect(index.snapshot.symbols).toBeLessThan(before)
  })

  it('超过 maxFiles 时如实标记 truncated，并且只读前 N 个', async () => {
    const { source, reads } = fakeSource(project())
    const index = new CodeIndex(source, { maxFiles: 2 })
    const stats = await index.build()
    expect(stats.files).toBe(2)
    expect(stats.truncatedGlob).toBe(true)
    expect(reads.length).toBe(2)
  })

  it('进度回调覆盖 scanning 与 ready 两个阶段', async () => {
    const { source } = fakeSource(project())
    const phases: string[] = []
    const index = new CodeIndex(source, { onProgress: (p) => phases.push(p.phase) })
    await index.build()
    expect(phases[0]).toBe('scanning')
    expect(phases.at(-1)).toBe('ready')
  })

  it('outlineOf 对未索引文件现读一次也能给出符号', async () => {
    const { source } = fakeSource(project())
    const index = new CodeIndex(source)
    const out = await index.outlineOf('src/payment.ts')
    expect(out.indexed).toBe(false)
    expect(out.symbols.map((s) => s.name)).toContain('PaymentGateway')
  })

  it('读失败的文件被跳过，不影响整次构建', async () => {
    const source: IndexSource = {
      async glob() {
        return { files: ['src/ok.ts', 'src/broken.ts'], truncated: false }
      },
      async read(path: string) {
        if (path === 'src/broken.ts') throw new Error('permission denied')
        return { text: 'export function ok(): void {}', version: 'v1' }
      },
    }
    const index = new CodeIndex(source)
    const stats = await index.build()
    expect(stats.files).toBe(1)
    expect(index.findSymbols('ok')[0]?.path).toBe('src/ok.ts')
  })
})
describe('CodeIndex：磁盘缓存与编辑校准', () => {
  function memoryStore(initial: string | null = null) {
    let content = initial
    let saves = 0
    return {
      store: {
        async load() {
          return content
        },
        async save(next: string) {
          saves++
          content = next
        },
      },
      get content() {
        return content
      },
      get saves() {
        return saves
      },
    }
  }

  it('构建后写入存档；新进程加载缓存且文件版本未变时不重读正文', async () => {
    const files = project()
    const first = fakeSource(files)
    const store = memoryStore()
    const index1 = new CodeIndex(first.source, { store: store.store })
    await index1.build()
    expect(store.content).not.toBeNull()
    expect(store.saves).toBeGreaterThan(0)

    const second = fakeSource(files)
    const index2 = new CodeIndex(second.source, { store: store.store })
    const stats = await index2.ensureBuilt()
    expect(second.reads).toEqual([])
    expect(second.stats.length).toBe(3)
    expect(stats.files).toBe(index1.snapshot.files)
    expect(stats.symbols).toBe(index1.snapshot.symbols)
    expect(index2.findSymbols('getUserProfile')[0]?.name).toBe('getUserProfile')
  })

  it('加载缓存后校准：变更/新增文件重读，删除文件移除，未变文件不重读', async () => {
    const files = project()
    const store = memoryStore()
    await new CodeIndex(fakeSource(files).source, { store: store.store }).build()

    files['src/user.ts'] = 'export function createUser(): void {}\n'
    files['src/new.ts'] = 'export function addedLater(): void {}\n'
    delete files['src/util.py']
    const second = fakeSource(files)
    const index = new CodeIndex(second.source, { store: store.store })
    await index.ensureBuilt()

    expect(second.reads.sort()).toEqual(['src/new.ts', 'src/user.ts'])
    expect(index.findSymbols('getUserProfile').some((h) => h.name === 'getUserProfile')).toBe(false)
    expect(index.findSymbols('createUser')[0]?.name).toBe('createUser')
    expect(index.findSymbols('addedLater')[0]?.name).toBe('addedLater')
    expect(index.findSymbols('helper').some((h) => h.name === 'helper')).toBe(false)
    expect(index.snapshot.files).toBe(3)
  })

  it('refresh 延后写回缓存，flush 后下一次加载能看到编辑后的符号', async () => {
    const files = project()
    const store = memoryStore()
    const index1 = new CodeIndex(fakeSource(files).source, {
      store: store.store,
      saveDelayMs: 60_000,
    })
    await index1.build()
    const savesAfterBuild = store.saves
    files['src/user.ts'] = 'export function editedSymbol(): void {}\n'
    await index1.refresh('src/user.ts')
    // 一次编辑不立刻写盘；真实壳里连续输入会被合并
    expect(store.saves).toBe(savesAfterBuild)
    await index1.flushPersistence()
    expect(store.saves).toBe(savesAfterBuild + 1)
    expect(store.content).toContain('editedSymbol')

    const index2 = new CodeIndex(fakeSource(files).source, { store: store.store })
    await index2.ensureBuilt()
    expect(index2.findSymbols('editedSymbol')[0]?.name).toBe('editedSymbol')
    expect(index2.findSymbols('getUserProfile').some((h) => h.name === 'getUserProfile')).toBe(false)
  })

  it('连续编辑合并成一次缓存写入', async () => {
    const files = project()
    const store = memoryStore()
    const index = new CodeIndex(fakeSource(files).source, {
      store: store.store,
      saveDelayMs: 60_000,
    })
    await index.build()
    const savesAfterBuild = store.saves
    for (const name of ['firstEdit', 'secondEdit', 'thirdEdit']) {
      files['src/user.ts'] = `export function ${name}(): void {}\n`
      await index.refresh('src/user.ts')
    }
    expect(store.saves).toBe(savesAfterBuild)
    await index.flushPersistence()
    expect(store.saves).toBe(savesAfterBuild + 1)
    expect(index.findSymbols('thirdEdit')[0]?.name).toBe('thirdEdit')
  })

  it('多窗口共用存档：旧窗口覆盖后，新窗口仍按文件版本校准回最新内容', async () => {
    const files = project()
    const shared = memoryStore()
    const windowA = new CodeIndex(fakeSource(files).source, { store: shared.store })
    await windowA.build()

    // B 在 A 编辑前加载并一直持有旧内存视图
    const windowB = new CodeIndex(fakeSource(files).source, { store: shared.store })
    await windowB.ensureBuilt()

    files['src/user.ts'] = 'export function fromWindowA(): void {}\n'
    await windowA.refresh('src/user.ts')
    await windowA.flushPersistence()
    expect(shared.content).toContain('fromWindowA')

    // B 只编辑了另一个文件，却把整份旧视图写回去（多窗口没有跨进程锁）
    files['src/util.py'] = 'def fromWindowB():\n    return 2\n'
    await windowB.refresh('src/util.py')
    await windowB.flushPersistence()
    expect(shared.content).not.toContain('fromWindowA')

    // C 启动时拿到的是 B 的旧存档；版本校准会重新读取 user.ts，最终收敛
    const windowC = new CodeIndex(fakeSource(files).source, { store: shared.store })
    await windowC.ensureBuilt()
    expect(windowC.findSymbols('fromWindowA')[0]?.name).toBe('fromWindowA')
    expect(windowC.findSymbols('fromWindowB')[0]?.name).toBe('fromWindowB')
  })


  it('敏感文件不枚举/不读取，编辑事件与旧缓存残留会被清理', async () => {
    const files = {
      ...project(),
      '.env.ts': 'export function obsidianSecret(): void {}\n',
      'src/.env.local.ts': 'export function anotherSecret(): void {}\n',
    }
    const src = fakeSource(files)
    const index = new CodeIndex(src.source)
    const stats = await index.build()
    expect(stats.files).toBe(3)
    expect(src.reads).not.toContain('.env.ts')
    expect(src.reads).not.toContain('src/.env.local.ts')
    expect(index.findSymbols('obsidianSecret')).toEqual([])
    expect(index.findSymbols('anotherSecret')).toEqual([])

    const readsBefore = src.reads.length
    await expect(index.refresh('.env.ts')).resolves.toEqual({ updated: false })
    expect(src.reads.length).toBe(readsBefore)

    // 模拟旧版本留下的恶意缓存条目：恢复时必须丢弃
    const store = memoryStore()
    await new CodeIndex(fakeSource(project()).source, { store: store.store }).build()
    const archive = JSON.parse(store.content!) as { files: Array<Record<string, unknown>> }
    archive.files.push({
      path: '.env.ts',
      version: 'v:old',
      symbols: [
        { name: 'leakedSecret', kind: 'function', startLine: 1, endLine: 1, text: 'EMBEDDED_SECRET' },
      ],
      truncated: false,
      skippedLarge: false,
    })
    const restored = new CodeIndex(fakeSource(files).source, { store: memoryStore(JSON.stringify(archive)).store })
    await restored.ensureBuilt()
    expect(restored.findSymbols('leakedSecret')).toEqual([])
    expect(restored.stats.files).toBe(3)
  })

  it('缓存损坏或版本过旧时整体拒绝并回退重建', async () => {
    for (const bad of ['{not json', JSON.stringify({ version: 999, files: [] })]) {
      const files = project()
      const src = fakeSource(files)
      const index = new CodeIndex(src.source, { store: memoryStore(bad).store })
      const stats = await index.ensureBuilt()
      expect(src.reads.length).toBe(3)
      expect(stats.files).toBe(3)
    }
  })

  it('存档里单个坏符号会让整份缓存失效，不留下半截检索结果', async () => {
    const files = project()
    const store = memoryStore()
    await new CodeIndex(fakeSource(files).source, { store: store.store }).build()
    const archive = JSON.parse(store.content!) as { files: Array<{ symbols: unknown[] }> }
    archive.files[0]!.symbols.push({ name: 42 })
    const src = fakeSource(files)
    const index = new CodeIndex(src.source, { store: memoryStore(JSON.stringify(archive)).store })
    await index.ensureBuilt()
    expect(src.reads.sort()).toEqual(['src/payment.ts', 'src/user.ts', 'src/util.py'])
    expect(index.findSymbols('getUserProfile')[0]?.name).toBe('getUserProfile')
  })

  it('缓存读/写失败只报告错误，不阻断构建、编辑刷新和检索', async () => {
    const files = project()
    const errors: unknown[] = []
    let failSave = true
    const store = {
      async load(): Promise<string | null> {
        throw new Error('storage/read failed')
      },
      async save(): Promise<void> {
        if (failSave) throw new Error('storage/write failed')
      },
    }
    const index = new CodeIndex(fakeSource(files).source, {
      store,
      onPersistError: (err) => errors.push(err),
    })
    await expect(index.build()).resolves.toMatchObject({ files: 3 })
    expect(errors.length).toBeGreaterThanOrEqual(1)

    files['src/user.ts'] = 'export function survivesFailure(): void {}\n'
    await expect(index.refresh('src/user.ts')).resolves.toEqual({ updated: true })
    expect(index.findSymbols('survivesFailure')[0]?.name).toBe('survivesFailure')
    await index.flushPersistence()
    expect(errors.length).toBeGreaterThanOrEqual(2)
    failSave = false
  })

  it('截断与超大文件计数在替换/删除后准确回退，并随缓存恢复', async () => {
    const files: Record<string, string> = {
      'src/trunc.ts': 'export function truncOld(): void {}\n',
      'src/large.ts': 'export function largeOld(): void {}\n',
    }
    const source: IndexSource = {
      async glob() {
        return { files: Object.keys(files), truncated: false }
      },
      async read(path: string) {
        const text = files[path]
        if (text === undefined) throw new Error('not found')
        return {
          text,
          version: `v:${text}`,
          truncated: path === 'src/trunc.ts' && text.includes('truncOld'),
        }
      },
    }
    const store = memoryStore()
    const index = new CodeIndex(source, { store: store.store, maxFileBytes: 20 })
    const built = await index.build()
    expect(built.truncatedFiles).toBe(1)
    expect(built.skippedLarge).toBe(2)

    files['src/trunc.ts'] = 'function a(){}\n'
    await index.refresh('src/trunc.ts')
    expect(index.snapshot.truncatedFiles).toBe(0)
    expect(index.snapshot.skippedLarge).toBe(1)

    delete files['src/large.ts']
    await index.refresh('src/large.ts')
    expect(index.snapshot.skippedLarge).toBe(0)
    await index.flushPersistence()

    const restored = new CodeIndex(source, { store: store.store, maxFileBytes: 20 })
    await restored.ensureBuilt()
    expect(restored.snapshot.truncatedFiles).toBe(0)
    expect(restored.snapshot.skippedLarge).toBe(0)
  })
})

describe('CodeIndex：策略敏感路径', () => {
  it('构建索引时跳过策略追加的敏感目录', async () => {
    const files = {
      ...project(),
      'src/private-zone/hidden.ts': 'export function leakSecret() { return 1 }',
    }
    const { source, reads } = fakeSource(files)
    const index = new CodeIndex(source, { extraSensitivePaths: () => ['private-zone'] })
    const stats = await index.build()
    expect(stats.files).toBe(3)
    expect(reads.some((p) => p.includes('private-zone'))).toBe(false)
    expect(index.findSymbols('leakSecret')).toEqual([])
  })
})
