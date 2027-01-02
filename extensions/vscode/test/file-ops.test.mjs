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

/** 用 node:fs 充当 VS Code 的最小宿主 */
function hostFor(root) {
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
  }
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
    assert.deepEqual(hits, [
      '.hidden/secret.txt:1:1',
      'README.md:1:10',
      'src/a.ts:2:4',
      'src/deep/b.ts:1:1',
    ])
    assert.equal(result.matches.find((m) => m.path === 'src/a.ts').preview, '// TODO: beta')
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
    const base = hostFor(root)
    const host = {
      ...base,
      async readFile(path) {
        if (path === 'src/deep/b.ts') throw new Error('boom')
        return await base.readFile(path)
      },
    }
    const result = await searchFiles(host, {
      query: 'TODO',
      isRegex: false,
      caseSensitive: false,
      maxResults: 10,
    })
    assert.ok(!result.matches.some((m) => m.path === 'src/deep/b.ts'))
    assert.ok(result.matches.some((m) => m.path === 'src/a.ts'))
    assert.ok(result.matches.some((m) => m.path === '.hidden/secret.txt'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('glob：**/*.ts 跨层命中且按字典序返回', async () => {
  const root = await makeTree()
  try {
    const result = await globFiles(hostFor(root), '**/*.ts', 100)
    assert.deepEqual(result.files, ['src/a.ts', 'src/deep/b.ts', 'tests/z.ts'])
    assert.equal(result.truncated, false)
    // .git / .hidden 里的 .ts 不该出现（遍历时跳过 VCS 与隐藏目录）
    assert.ok(!result.files.some((f) => f.startsWith('.git/')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('glob：超过 limit 时 truncated 为 true，且只返回 limit 条', async () => {
  const root = await makeTree()
  try {
    const result = await globFiles(hostFor(root), '**/*.ts', 2)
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
    const result = await globFiles(hostFor(root), '**/*.kt', 100)
    assert.deepEqual(result, { files: [], truncated: false })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('glob/search：.gitignore 根/嵌套规则、取反、花括号与内置跳过目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vibecoding-ignore-'))
  try {
    await mkdir(join(root, 'src/nested'), { recursive: true })
    await mkdir(join(root, 'src/local'), { recursive: true })
    await mkdir(join(root, 'ignored'), { recursive: true })
    await mkdir(join(root, 'node_modules/pkg'), { recursive: true })
    await writeFile(join(root, '.gitignore'), '# comment\nignored/\n*.log\n!keep.log\n/root-only.ts\n')
    await writeFile(join(root, 'src/.gitignore'), 'local/\n*.tmp\n!keep.tmp\n')
    await writeFile(join(root, 'src/keep.ts'), 'needle keep\n')
    await writeFile(join(root, 'src/keep.kt'), 'needle keep\n')
    await writeFile(join(root, 'src/nested/ok.ts'), 'needle ok\n')
    await writeFile(join(root, 'src/nested/root-only.ts'), 'needle rooted\n')
    await writeFile(join(root, 'src/x.tmp'), 'needle dropped\n')
    await writeFile(join(root, 'src/keep.tmp'), 'needle keep\n')
    await writeFile(join(root, 'src/drop.log'), 'needle dropped\n')
    await writeFile(join(root, 'keep.log'), 'needle keep\n')
    await writeFile(join(root, 'root-only.ts'), 'needle dropped\n')
    await writeFile(join(root, 'ignored/z.ts'), 'needle dropped\n')
    await writeFile(join(root, 'src/local/x.ts'), 'needle dropped\n')
    await writeFile(join(root, 'node_modules/pkg/index.ts'), 'needle dropped\n')

    const result = await globFiles(hostFor(root), '**/*.{ts,kt,log,tmp}', 100)
    assert.deepEqual(result.files, [
      'keep.log',
      'src/keep.kt',
      'src/keep.tmp',
      'src/keep.ts',
      'src/nested/ok.ts',
      'src/nested/root-only.ts',
    ])
    assert.equal(result.truncated, false)

    const brace = await globFiles(hostFor(root), '**/*.{ts,kt}', 100)
    assert.deepEqual(brace.files, [
      'src/keep.kt',
      'src/keep.ts',
      'src/nested/ok.ts',
      'src/nested/root-only.ts',
    ])

    // 检索与 glob 使用同一套 .gitignore / 内置跳过规则
    const search = await searchFiles(hostFor(root), {
      query: 'needle',
      isRegex: false,
      caseSensitive: false,
      maxResults: 100,
    })
    assert.deepEqual(search.matches.map((m) => m.path), [
      'keep.log',
      'src/keep.kt',
      'src/keep.tmp',
      'src/keep.ts',
      'src/nested/ok.ts',
      'src/nested/root-only.ts',
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('敏感路径：列目录/检索/glob 全部排除，普通隐藏文件仍可用', async () => {
  const root = await makeTree()
  try {
    await mkdir(join(root, '.ssh'), { recursive: true })
    await mkdir(join(root, '.config/gcloud'), { recursive: true })
    await writeFile(join(root, '.env'), 'API_KEY=SECRET\nTODO secret\n')
    await writeFile(join(root, '.env.local'), 'TODO secret\n')
    await writeFile(join(root, '.ssh/id_rsa'), 'TODO secret\n')
    await writeFile(join(root, '.config/gcloud/credentials.json'), 'TODO secret\n')
    await writeFile(join(root, 'src/credentials.json'), 'TODO secret\n')
    await writeFile(join(root, 'certs.pem'), 'TODO secret\n')
    await writeFile(join(root, 'src/.env.development'), 'TODO secret\n')
    await writeFile(join(root, 'src/.env.development.ts'), 'export const SECRET = "TODO"\n')

    const listed = await listDirectory(hostFor(root), {
      path: '',
      depth: 3,
      limit: 200,
      includeHidden: true,
    })
    const listPaths = listed.entries.map((e) => e.path)
    assert.ok(listPaths.includes('.hidden'), '普通隐藏目录仍应出现')
    for (const path of ['.env', '.env.local', '.ssh', 'src/credentials.json', 'certs.pem', 'src/.env.development']) {
      assert.ok(!listPaths.includes(path), `敏感项不应列出：${path}`)
    }
    assert.ok(!listPaths.includes('.config/gcloud'), '敏感目录不应展开')

    const hits = await searchFiles(hostFor(root), {
      query: 'TODO',
      includeHidden: true,
      maxResults: 200,
    })
    const hitPaths = hits.matches.map((m) => m.path)
    assert.ok(hitPaths.includes('.hidden/secret.txt'), '普通隐藏文件仍应被检索')
    for (const path of ['.env', '.env.local', '.ssh/id_rsa', '.config/gcloud/credentials.json', 'src/credentials.json', 'certs.pem', 'src/.env.development', 'src/.env.development.ts']) {
      assert.ok(!hitPaths.includes(path), `敏感文件不应命中：${path}`)
    }

    const globbed = await globFiles(hostFor(root), '**/*.ts', 500)
    for (const path of ['.env', '.env.local', '.ssh/id_rsa', 'src/credentials.json', 'certs.pem', 'src/.env.development', 'src/.env.development.ts']) {
      assert.ok(!globbed.files.includes(path), `敏感文件不应进 glob：${path}`)
    }
    assert.ok(globbed.files.includes('src/a.ts'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
