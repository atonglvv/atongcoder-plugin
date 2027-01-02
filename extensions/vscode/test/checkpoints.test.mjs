// Checkpoint 的影子仓库逻辑测试：真 git、真临时目录、真文件。
//
// 为什么必须这么测：回滚是"会毁用户代码"的功能，mock 出来的 git 只能证明
// "我调用了我以为的参数"。这里每次快照/回滚都落到真实文件系统，改完再读回来比对。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { CheckpointStore } from '../out/checkpoints.cjs'

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'vibe-ckpt-'))
  const workTree = join(root, 'ws')
  const gitDir = join(root, 'shadow', 'git')
  mkdirSync(workTree, { recursive: true })
  mkdirSync(gitDir, { recursive: true })
  return { root, workTree, gitDir }
}

function runGit(cwd, args, envOverride) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...(envOverride ?? {}) },
    })
    return { code: 0, stdout, stderr: '' }
  } catch (err) {
    return { code: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') }
  }
}

function makeStore({ workTree, gitDir }) {
  const host = {
    workTree,
    gitDir,
    ensureGitDir: async () => {
      if (existsSync(join(gitDir, 'HEAD'))) return
      const res = runGit(workTree, ['init', '--bare', '-q', gitDir])
      if (res.code !== 0) throw new Error(`git init 失败：${res.stderr}`)
      // 关掉换行转换：否则内容比对会被 autocrlf 弄脏
      runGit(workTree, ['--git-dir', gitDir, 'config', 'core.autocrlf', 'false'])
    },
    runGit: async (args, options) => {
      const env = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        ...(options?.env ?? {}),
      }
      return runGit(workTree, args, env)
    },
    readWorkingFile: async (path) => {
      try {
        return readFileSync(join(workTree, path), 'utf8')
      } catch {
        return null
      }
    },
    deleteWorkingFile: async (path) => {
      rmSync(join(workTree, path), { force: true })
    },
  }
  return new CheckpointStore(host)
}

function write(workTree, path, text) {
  const abs = join(workTree, path)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text, 'utf8')
}

const read = (workTree, path) => readFileSync(join(workTree, path), 'utf8')

test('Agent 写完之后回滚：文件内容回到动手之前', async () => {
  const box = sandbox()
  try {
    const store = makeStore(box)
    write(box.workTree, 'src/a.ts', 'v1\n')
    const ckpt = await store.create({ turnId: 'turn-1', label: '改之前' })

    // Agent 写
    write(box.workTree, 'src/a.ts', 'v2\n')
    await store.settle(ckpt.id)

    const res = await store.restore(ckpt.id, 'merge')
    assert.deepEqual(res.conflicts, [])
    assert.deepEqual(res.restored, ['src/a.ts'])
    assert.equal(read(box.workTree, 'src/a.ts'), 'v1\n')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('Agent 写完之后用户又手改：merge 不覆盖、报 conflict，保留用户版本', async () => {
  const box = sandbox()
  try {
    const store = makeStore(box)
    write(box.workTree, 'src/a.ts', 'agent-v1\n')
    write(box.workTree, 'src/b.ts', 'b-v1\n')
    const ckpt = await store.create({ turnId: 'turn-1', label: 'Agent 动手前' })

    write(box.workTree, 'src/a.ts', 'agent-v2\n') // Agent 写
    write(box.workTree, 'src/b.ts', 'b-v2\n') // Agent 也写了 b
    await store.settle(ckpt.id)

    write(box.workTree, 'src/a.ts', 'user-edit\n') // 用户随后手改 a

    const res = await store.restore(ckpt.id, 'merge')
    assert.deepEqual(res.restored, ['src/b.ts'], '没人碰过的 b 应该回滚')
    assert.equal(res.conflicts.length, 1)
    assert.equal(res.conflicts[0].path, 'src/a.ts')
    assert.equal(res.conflicts[0].ours, 'user-edit\n')
    assert.equal(res.conflicts[0].theirs, 'agent-v1\n')
    // 钱在用户那边：他的改动一个字都没被动
    assert.equal(read(box.workTree, 'src/a.ts'), 'user-edit\n')
    assert.equal(read(box.workTree, 'src/b.ts'), 'b-v1\n')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('hard 策略才覆盖用户改动（必须是显式要求）', async () => {
  const box = sandbox()
  try {
    const store = makeStore(box)
    write(box.workTree, 'src/a.ts', 'snap\n')
    const ckpt = await store.create({ turnId: 'turn-1', label: '' })
    write(box.workTree, 'src/a.ts', 'agent\n')
    await store.settle(ckpt.id)
    write(box.workTree, 'src/a.ts', 'user-edit\n')

    const res = await store.restore(ckpt.id, 'hard')
    assert.deepEqual(res.restored, ['src/a.ts'])
    assert.deepEqual(res.conflicts, [])
    assert.equal(read(box.workTree, 'src/a.ts'), 'snap\n')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('只回滚这一份快照涉及的文件，别处不越权', async () => {
  const box = sandbox()
  try {
    const store = makeStore(box)
    write(box.workTree, 'a.ts', 'a1\n')
    write(box.workTree, 'b.ts', 'b1\n')

    const ckpt1 = await store.create({ turnId: 'turn-1', label: '第一刀' })
    write(box.workTree, 'a.ts', 'a2\n')
    await store.settle(ckpt1.id)

    const ckpt2 = await store.create({ turnId: 'turn-2', label: '第二刀' })
    write(box.workTree, 'b.ts', 'b2\n')
    await store.settle(ckpt2.id)

    // 回滚第二刀：只该动 b，a 保持 a2
    const res2 = await store.restore(ckpt2.id, 'merge')
    assert.deepEqual(res2.restored, ['b.ts'])
    assert.equal(read(box.workTree, 'a.ts'), 'a2\n')
    assert.equal(read(box.workTree, 'b.ts'), 'b1\n')

    // 再回滚第一刀：只该动 a
    const res1 = await store.restore(ckpt1.id, 'merge')
    assert.deepEqual(res1.restored, ['a.ts'])
    assert.equal(read(box.workTree, 'a.ts'), 'a1\n')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('新建的文件被回滚掉，删除的文件被恢复', async () => {
  const box = sandbox()
  try {
    const store = makeStore(box)
    write(box.workTree, 'keep.ts', 'keep\n')
    write(box.workTree, 'gone.ts', 'gone\n')
    const ckpt = await store.create({ turnId: 'turn-1', label: '' })

    rmSync(join(box.workTree, 'gone.ts')) // Agent 删
    write(box.workTree, 'new.ts', 'brand new\n') // Agent 新建
    await store.settle(ckpt.id)

    const res = await store.restore(ckpt.id, 'merge')
    assert.deepEqual(res.conflicts, [])
    assert.equal(read(box.workTree, 'keep.ts'), 'keep\n')
    assert.equal(read(box.workTree, 'gone.ts'), 'gone\n', '被删的文件要回来')
    assert.equal(existsSync(join(box.workTree, 'new.ts')), false, 'Agent 新建的文件要被回滚掉')
    assert.deepEqual(res.restored.sort(), ['gone.ts', 'new.ts'])
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('list 按时间倒序返回，带 turnId / label / 增删行数与 settled', async () => {
  const box = sandbox()
  try {
    const store = makeStore(box)
    write(box.workTree, 'a.ts', 'one\n')
    const first = await store.create({ turnId: 'turn-1', label: '第一轮' })
    write(box.workTree, 'a.ts', 'one\ntwo\n')
    await store.settle(first.id)

    const second = await store.create({ turnId: 'turn-2', label: '第二轮' })
    // 第二轮不 settle：用来验证"没拍完之后状态"会被如实标出来

    const items = await store.list(10)
    assert.equal(items.length, 2)
    assert.deepEqual(
      items.map((i) => i.id),
      [second.id, first.id],
      '新的在前',
    )
    assert.equal(items[1].label, '第一轮')
    assert.equal(items[1].turnId, 'turn-1')
    assert.equal(items[1].added, 1, '第一轮多了一行')
    assert.equal(items[1].removed, 0)
    assert.equal(items[1].filesChanged, 1)
    assert.equal(items[1].settled, true)
    assert.equal(items[0].settled, false)
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('没 settle 的快照回滚时不敢自作主张：一律按冲突处理', async () => {
  const box = sandbox()
  try {
    const store = makeStore(box)
    write(box.workTree, 'a.ts', 'v1\n')
    const ckpt = await store.create({ turnId: 'turn-1', label: '' })
    write(box.workTree, 'a.ts', 'v2\n') // 没 settle 就回滚

    const res = await store.restore(ckpt.id, 'merge')
    assert.deepEqual(res.restored, [])
    assert.equal(res.conflicts.length, 1)
    assert.equal(read(box.workTree, 'a.ts'), 'v2\n')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('绝不碰用户自己的仓库：不产生提交、不改 HEAD', async () => {
  const box = sandbox()
  try {
    runGit(box.workTree, ['init', '-q'])
    runGit(box.workTree, ['config', 'user.email', 'u@example.com'])
    runGit(box.workTree, ['config', 'user.name', 'user'])
    write(box.workTree, 'a.ts', 'a\n')
    runGit(box.workTree, ['add', '-A'])
    runGit(box.workTree, ['commit', '-q', '-m', 'user commit'])
    const headBefore = runGit(box.workTree, ['rev-parse', 'HEAD']).stdout.trim()
    const logBefore = runGit(box.workTree, ['log', '--oneline']).stdout

    const store = makeStore(box)
    const ckpt = await store.create({ turnId: 'turn-1', label: '快照' })
    write(box.workTree, 'a.ts', 'agent change\n')
    await store.settle(ckpt.id)
    await store.restore(ckpt.id, 'merge')

    assert.equal(runGit(box.workTree, ['rev-parse', 'HEAD']).stdout.trim(), headBefore, 'HEAD 不能变')
    assert.equal(runGit(box.workTree, ['log', '--oneline']).stdout, logBefore, '不能产生提交')
    assert.equal(read(box.workTree, 'a.ts'), 'a\n', '回滚把 agent 的改动退回去了')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('影子仓库落在工作区里时不会把 .vibecoding 吞进快照', async () => {
  const box = sandbox()
  try {
    const inner = { ...box, gitDir: join(box.workTree, '.vibecoding', 'git') }
    mkdirSync(inner.gitDir, { recursive: true })
    const store = makeStore(inner)
    write(box.workTree, 'a.ts', 'a\n')
    write(box.workTree, '.vibecoding/notes.txt', 'junk\n')

    const ckpt = await store.create({ turnId: 'turn-1', label: '' })
    const changed = runGit(box.workTree, [
      '--git-dir',
      inner.gitDir,
      '--work-tree',
      box.workTree,
      'diff',
      '--name-only',
      '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
      ckpt.before,
    ])
    assert.ok(!changed.stdout.includes('.vibecoding'), `不该包含 .vibecoding：${changed.stdout}`)
    assert.ok(changed.stdout.includes('a.ts'))
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})

test('空工作区也能建快照，回滚是空操作', async () => {
  const box = sandbox()
  try {
    const store = makeStore(box)
    const ckpt = await store.create({ turnId: 'turn-1', label: '空' })
    assert.match(ckpt.before, /^[0-9a-f]{40}$/)
    await store.settle(ckpt.id)
    const res = await store.restore(ckpt.id, 'merge')
    assert.deepEqual(res, { ok: true, restored: [], conflicts: [] })
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})
test('影子仓库落在工作区内部时不会把自己吞进快照（globalStorage 配错也能活）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vibe-ckpt-inside-'))
  const workTree = join(root, 'ws')
  const gitDir = join(workTree, '.storage', 'checkpoints')
  mkdirSync(workTree, { recursive: true })
  mkdirSync(gitDir, { recursive: true })
  writeFileSync(join(workTree, 'a.txt'), 'v1\n', 'utf8')
  try {
    const store = makeStore({ workTree, gitDir })
    const ck = await store.create({ turnId: 'turn-in', label: 'inside' })
    writeFileSync(join(workTree, 'a.txt'), 'v2\n', 'utf8')
    await store.settle(ck.id)
    const listed = await store.list(10)
    assert.equal(listed[0]?.filesChanged, 1, `快照只该算上 a.txt，实际 ${JSON.stringify(listed[0])}`)
    const res = await store.restore(ck.id, 'hard')
    assert.deepEqual(res.restored, ['a.txt'])
    assert.equal(readFileSync(join(workTree, 'a.txt'), 'utf8'), 'v1\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('快照排除敏感文件，旧快照回滚也不读写敏感文件', async () => {
  const box = sandbox()
  try {
    const store = makeStore(box)
    write(box.workTree, '.env', 'SECRET=old\n')
    write(box.workTree, '.ssh/id_rsa', 'PRIVATE KEY\n')
    write(box.workTree, 'src/a.ts', 'v1\n')
    const ckpt = await store.create({ turnId: 'turn-secret', label: 'before' })

    const tree = runGit(box.workTree, [
      '--git-dir', box.gitDir, '--work-tree', box.workTree,
      'ls-tree', '-r', '--name-only', ckpt.before,
    ])
    assert.equal(tree.code, 0, tree.stderr)
    const names = tree.stdout.split('\n').filter(Boolean)
    assert.ok(names.includes('src/a.ts'))
    assert.ok(!names.includes('.env'), '.env 不应进入快照')
    assert.ok(!names.includes('.ssh/id_rsa'), '.ssh 不应进入快照')

    // 模拟旧版本留下的含敏感文件的快照
    const oldId = 'legacy-1'
    const base = ['--git-dir', box.gitDir, '--work-tree', box.workTree]
    const add = runGit(box.workTree, [...base, 'add', '-A', '--', '.'])
    assert.equal(add.code, 0, add.stderr)
    const treeId = runGit(box.workTree, [...base, 'write-tree']).stdout.trim()
    const commit = runGit(box.workTree, [...base, 'commit-tree', treeId, '-m', 'old'], {
      GIT_AUTHOR_NAME: 'vibecoding',
      GIT_AUTHOR_EMAIL: 'checkpoint@vibecoding.local',
      GIT_COMMITTER_NAME: 'vibecoding',
      GIT_COMMITTER_EMAIL: 'checkpoint@vibecoding.local',
    })
    assert.equal(commit.code, 0, commit.stderr)
    const sha = commit.stdout.trim()
    assert.equal(runGit(box.workTree, [...base, 'update-ref', `refs/vibecoding/before/${oldId}`, sha]).code, 0)

    // 当前 .env 被改掉；hard 回滚旧快照也不能把它改回去
    write(box.workTree, '.env', 'SECRET=new\n')
    const res = await store.restore(oldId, 'hard')
    assert.deepEqual(res.restored, [])
    assert.deepEqual(res.conflicts, [])
    assert.equal(read(box.workTree, '.env'), 'SECRET=new\n')
  } finally {
    rmSync(box.root, { recursive: true, force: true })
  }
})
