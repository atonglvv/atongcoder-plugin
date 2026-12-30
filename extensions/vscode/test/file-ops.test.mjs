// fileOps 的测试：用**真实临时目录**当宿主，测真实递归与真实文本匹配。
// 这些性质靠"打开 VS Code 点一下"是测不出来的：深度上限、条目上限、
// 隐藏文件计数、忽略规则、二进制跳过、零宽正则不死循环。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

// 扩展是 CJS 产物（VS Code 扩展宿主要求），测试用 createRequire 加载
const { globFiles, listDirectory, searchFiles } = createRequire(import.meta.url)('../out/fileOps.cjs')

async function makeTree() {
  const root = await mkdtemp(join(tmpdir(), 'vibecoding-fileops-'))
  await mkdir(join(root, 'src/deep'), { recursive: true })
  await mkdir(join(root, '.git/objects'), { recursive: true })
  await mkdir(join(root, '.hidden'), { recursive: true })
  await writeFile(join(root, 'src/a.ts'), 'const alpha = 1\n// TODO: beta\nconst gamma = 2\n')
  await writeFile(join(root, 'src/deep/b.ts'), 'TODO: deep\n')
  await writeFile(join(root, 'README.md'), '# readme TODO\n')
  await mkdir(join(root, 'tests'), { recursive: true })
  await writeFile(join(root, 'tests/z.ts'), 'export const z = 1\n')
  await writeFile(join(root, '.git/objects/blob'), 'TODO: should never show up\n')
  // .git 里的 .ts 同样不能出现在 glob 枚举里
  await writeFile(join(root, '.git/objects/blob.ts'), 'export const ignored = 1\n')
  await writeFile(join(root, '.hidden/secret.txt'), 'TODO: hidden\n')
  // 二进制：含 NUL，必须被跳过
  await writeFile(join(root, 'src/logo.bin'), Buffer.from([0x00, 0x01, 0x54, 0x4f, 0x44, 0x4f]))
  return root
}

/** 用 node:fs 充当 VS Code 的最小宿主；ignoreHidden 模拟 findFiles 的 .gitignore 行为 */
function hostFor(root, { findFiles } = {}) {
  const abs = (p) => join(root, p === '' || p === '.' ? '' : p)
  return {
    async readDirectory(dir) {
      const { readdir, stat } = await import('node:fs/promises')
      const entries = await readdir(abs(dir), { withFileTypes: true })
      return Promise.all(
        entries.map(async (e) => {
          const full = join(abs(dir), e.name)
          const s = await stat(full)
          return { name: e.name, isDirectory: e.isDirectory(), size: s.size }
        }),
      )
    },
    async readFile(p) {
      const { readFile } = await import('node:fs/promises')
      return await readFile(abs(p), 'utf8')
    },
    async findFiles(options) {
      if (findFiles) return await findFiles(options)
      return ['src/a.ts', 'src/deep/b.ts', 'README.md', 'src/logo.bin']
    },
  }
}

/** 把简单 glob（`**` 与 `*`）转成正则，仅够测试用；真实 glob 语义由 VS Code 的 findFiles 负责 */
function globToRegExp(glob) {
  const segs = glob.split('/')
  let re = ''
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]
    if (seg === '**') {
      re += i === segs.length - 1 ? '.*' : '(?:.*/)?'
      continue
    }
    if (i > 0 && segs[i - 1] !== '**') re += '/'
    re += seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')
  }
  return new RegExp('^' + re + '$')
}

/** 真实遍历临时工作区来当 findFiles：测的是真实的跨层路径与 limit 截断 */
function realFindFiles(root) {
  return async ({ glob = '**/*', limit = 2000 } = {}) => {
    const { readdir } = await import('node:fs/promises')
    const all = []
    const walk = async (dir, prefix) => {
      for (const e of await readdir(absPath(root, dir), { withFileTypes: true })) {
        const rel = prefix === '' ? e.name : `${prefix}/${e.name}`
        if (e.isDirectory()) {
          if (e.name === '.git') continue // 模拟 findFiles 默认排除 .git
          await walk(rel, rel)
        } else {
          all.push(rel)
        }
      }
    }
    await walk('', '')
    const matcher = globToRegExp(glob)
    return all.filter((p) => matcher.test(p)).sort().slice(0, limit)
  }
}

function absPath(root, p) {
  return join(root, p)
}

test('列目录：只展开一层时不含孙辈', async () => {
  const root = await makeTree()
  try {
    const result = await listDirectory(hostFor(root), {
      path: 'src',
      depth: 1,
      limit: 100,
      includeHidden: false,
    })
    const paths = result.entries.map((e) => e.path)
    assert.deepEqual(paths, ['src/deep', 'src/a.ts', 'src/logo.bin'])
    assert.equal(result.truncated, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('列目录：depth=2 展开子目录，目录排在文件前', async () => {
  const root = await makeTree()
  try {
    const result = await listDirectory(hostFor(root), {
      path: 'src',
      depth: 2,
      limit: 100,
      includeHidden: false,
    })
    const paths = result.entries.map((e) => e.path)
    assert.ok(paths.includes('src/deep/b.ts'), `实际: ${paths.join(', ')}`)
    assert.equal(paths[0], 'src/deep') // 目录在前
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('列目录：隐藏项被跳过但要计数，includeHidden 时可见', async () => {
  const root = await makeTree()
  try {
    const hidden = await listDirectory(hostFor(root), {
      path: '',
      depth: 1,
      limit: 100,
      includeHidden: false,
    })
    assert.equal(hidden.hiddenSkipped, 1) // .hidden
    assert.ok(!hidden.entries.some((e) => e.path === '.hidden'))
    // .git 无论是否 includeHidden 都不展开（否则一次列目录就能拖垮上下文）
    assert.ok(!hidden.entries.some((e) => e.path === '.git'))

    const shown = await listDirectory(hostFor(root), {
      path: '',
      depth: 1,
      limit: 100,
      includeHidden: true,
    })
    assert.ok(shown.entries.some((e) => e.path === '.hidden'))
    assert.ok(!shown.entries.some((e) => e.path === '.git'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('列目录：达到 limit 就截断并标记 truncated', async () => {
  const root = await makeTree()
  try {
    const result = await listDirectory(hostFor(root), {
      path: '',
      depth: 3,
      limit: 2,
      includeHidden: false,
    })
    assert.equal(result.entries.length, 2)
    assert.equal(result.truncated, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('列目录：不存在的路径返回空而不是抛异常', async () => {
  const root = await makeTree()
  try {
    const result = await listDirectory(hostFor(root), {
      path: 'nope',
      depth: 1,
      limit: 10,
      includeHidden: false,
    })
    assert.deepEqual(result, { entries: [], truncated: false, hiddenSkipped: 0 })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('检索：字面量、行号与列号、每行多处命中', async () => {
  const root = await makeTree()
  try {
    const result = await searchFiles(hostFor(root), {
      query: 'TODO',
      isRegex: false,
      caseSensitive: false,
      maxResults: 100,
    })
    const hits = result.matches.map((m) => `${m.path}:${m.line}:${m.column}`)
    assert.deepEqual(hits, ['README.md:1:10', 'src/a.ts:2:4', 'src/deep/b.ts:1:1'])
    assert.equal(result.matches[1].preview, '// TODO: beta')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('检索：区分大小写时减少命中', async () => {
  const root = await makeTree()
  try {
    const result = await searchFiles(hostFor(root), {
      query: 'todo',
      isRegex: false,
      caseSensitive: true,
      maxResults: 100,
    })
    assert.equal(result.matches.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('检索：二进制文件被跳过', async () => {
  const root = await makeTree()
  try {
    const result = await searchFiles(hostFor(root), {
      query: 'TODO',
      isRegex: false,
      caseSensitive: false,
      maxResults: 100,
    })
    assert.ok(!result.matches.some((m) => m.path.endsWith('.bin')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('检索：命中数到上限就截断', async () => {
  const root = await makeTree()
  try {
    const result = await searchFiles(hostFor(root), {
      query: 'TODO',
      isRegex: false,
      caseSensitive: false,
      maxResults: 2,
    })
    assert.equal(result.matches.length, 2)
    assert.equal(result.truncated, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('检索：零宽正则不会死循环', async () => {
  const root = await makeTree()
  try {
    const result = await searchFiles(hostFor(root), {
      query: 'x*',
      isRegex: true,
      caseSensitive: false,
      maxResults: 5,
    })
    assert.ok(result.matches.length <= 5)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('检索：正则写错要明确报错，而不是静默返回空', async () => {
  const root = await makeTree()
  try {
    await assert.rejects(
      () =>
        searchFiles(hostFor(root), {
          query: '(',
          isRegex: true,
          caseSensitive: false,
          maxResults: 10,
        }),
      /正则不合法/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('检索：单个文件读失败不影响其它文件', async () => {
  const root = await makeTree()
  try {
    const host = hostFor(root, { findFiles: async () => ['broken.ts', 'src/a.ts'] })
    const result = await searchFiles(host, {
      query: 'alpha',
      isRegex: false,
      caseSensitive: false,
      maxResults: 10,
    })
    assert.equal(result.matches.length, 1)
    assert.equal(result.matches[0].path, 'src/a.ts')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('glob：**/*.ts 跨层命中且按字典序返回', async () => {
  const root = await makeTree()
  try {
    const result = await globFiles({ findFiles: realFindFiles(root) }, '**/*.ts', 100)
    assert.deepEqual(result.files, ['src/a.ts', 'src/deep/b.ts', 'tests/z.ts'])
    assert.equal(result.truncated, false)
    // .git 里的 .ts 不该出现（findFiles 尊重 ignore 规则）
    assert.ok(!result.files.some((f) => f.startsWith('.git/')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('glob：超过 limit 时 truncated 为 true，且只返回 limit 条', async () => {
  const root = await makeTree()
  try {
    const result = await globFiles({ findFiles: realFindFiles(root) }, '**/*.ts', 2)
    assert.equal(result.files.length, 2)
    assert.equal(result.truncated, true)
    // 多取的那条只用于判断截断，不能出现在结果里
    assert.deepEqual(result.files, ['src/a.ts', 'src/deep/b.ts'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('glob：没有命中时返回空列表且不标截断', async () => {
  const root = await makeTree()
  try {
    const result = await globFiles({ findFiles: realFindFiles(root) }, '**/*.kt', 100)
    assert.deepEqual(result, { files: [], truncated: false })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('glob：反斜杠路径归一成 / 且去重', async () => {
  const root = await makeTree()
  try {
    const findFiles = async () => ['tests\\z.ts', 'src/a.ts', 'src/a.ts']
    const result = await globFiles({ findFiles }, '**/*.ts', 10)
    assert.deepEqual(result.files, ['src/a.ts', 'tests/z.ts'])
    assert.equal(result.truncated, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
