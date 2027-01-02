// Checkpoint（影子 git 仓库）的壳侧实现：给 Agent 的每一次改动留一个"能回去的地方"。
//
// 为什么在壳里、而不是 Core 里：
//   Core 不允许碰 fs / child_process（`plain:check` 会拦住），而做快照必须既读文件又跑 git。
//   所以快照由壳负责，Core 只发 `checkpoint/*` 反向调用并记录 checkpoint 事件。
//
// 为什么用影子仓库（独立 GIT_DIR）而不是工作区自己的 .git：
//   ① 绝不能碰用户仓库：不产生提交、不动 index、不改 HEAD；
//   ② 用户仓库可能根本不存在、可能是 submodule、可能脏得没法提交；
//   ③ 影子仓库放在 IDE 的 globalStorage 下，工作区一个文件都不多。
//
// 为什么一份快照要两次提交（before / after）：
//   只看"写之前"那一次，回滚时就无法区分"这是 Agent 写的"和"这是用户又改的"——
//   两者相对于 before 都是"不一样"。所以：
//     before = Agent 动手前的状态（回滚目标）
//     after  = Agent 写完后的状态（判断"用户有没有在之后手动接手"的基准）
//   回滚时：当前内容 == after ⇒ 没人碰过，安全回滚；否则进 conflicts，交回用户。

import {
  SENSITIVE_CHECKPOINT_GLOBS,
  sensitivePathReason,
  type CheckpointInfo,
  type CheckpointRestoreResult,
} from '@vibecoding/protocol'

/** 壳提供的最小能力面（VS Code 实现见 coreClient.ts） */
export interface CheckpointHost {
  /** 影子仓库目录（绝对路径） */
  gitDir: string
  /** 工作区根（绝对路径）；runGit 的 cwd 必须是它，pathspec 才是相对工作区根 */
  workTree: string
  /** 跑一条 git 命令 */
  runGit(
    args: string[],
    options?: { env?: Record<string, string> },
  ): Promise<{ code: number; stdout: string; stderr: string }>
  /** 建好影子仓库（幂等） */
  ensureGitDir(): Promise<void>
  /** 读工作区现况（冲突时要把它交给用户看，必须是真的当前内容；文件不存在返回 null） */
  readWorkingFile(path: string): Promise<string | null>
  /** 删掉工作区里的文件（回滚"Agent 新建的文件"时用） */
  deleteWorkingFile(path: string): Promise<void>
}

export interface CreateCheckpointInput {
  turnId: string
  label: string
}

/** git 的空树对象：没有父提交时拿它当"从无到有"的对照物 */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** 影子仓库里永远排除的路径（工具缓存目录不配进快照；敏感文件绝不复制到 globalStorage） */
const EXCLUDES = [
  ':(exclude).vibecoding',
  ...SENSITIVE_CHECKPOINT_GLOBS.map((glob) => `:(exclude,glob)${glob}`),
]

const IDENTITY = {
  GIT_AUTHOR_NAME: 'vibecoding',
  GIT_AUTHOR_EMAIL: 'checkpoint@vibecoding.local',
  GIT_COMMITTER_NAME: 'vibecoding',
  GIT_COMMITTER_EMAIL: 'checkpoint@vibecoding.local',
}

const BEFORE_PREFIX = 'refs/vibecoding/before/'
const AFTER_PREFIX = 'refs/vibecoding/after/'

export class CheckpointStore {
  constructor(private readonly host: CheckpointHost) {}

  private baseArgs(): string[] {
    // --work-tree 必须显式给：GIT_DIR 不在工作区里，否则 git 会把 cwd 当工作区
    return ['--git-dir', this.host.gitDir, '--work-tree', this.host.workTree]
  }

  private async git(args: string[], env?: Record<string, string>): Promise<string> {
    const res = await this.host.runGit([...this.baseArgs(), ...args], env ? { env } : undefined)
    if (res.code !== 0) {
      throw new Error(`git ${args[0]} 失败（code ${res.code}）：${(res.stderr || res.stdout).trim()}`)
    }
    return res.stdout
  }

  /** 把当前工作区状态做成一个提交，并挂到 refs/... 下（否则会被 gc 当悬空对象清掉） */
  /** 影子仓库自己若落在工作区内（globalStorage 被配到工作区里时就会这样），
   *  必须显式排除，否则 git add 会把 GIT_DIR 自己吞进去，write-tree 直接报
   *  "invalid object ...hooks/applypatch-msg.sample"。 */
  private excludes(): string[] {
    const gitDir = this.host.gitDir.replace(/\\/g, '/').replace(/\/+$/, '')
    const workTree = this.host.workTree.replace(/\\/g, '/').replace(/\/+$/, '')
    const out = [...EXCLUDES]
    if (gitDir === workTree) return out
    if (gitDir.startsWith(workTree + '/')) {
      out.push(`:(exclude)${gitDir.slice(workTree.length + 1)}`)
    }
    return out
  }

  private async snapshot(refName: string, message: string): Promise<string> {
    await this.git(['add', '-A', '--', ...this.excludes()])
    const tree = (await this.git(['write-tree'])).trim()
    // 用 commit-tree 而不是 commit：不依赖用户身份配置，也不碰任何分支
    const sha = (await this.git(['commit-tree', tree, '-m', message], IDENTITY)).trim()
    await this.git(['update-ref', refName, sha])
    return sha
  }

  /** 建"动手之前"的快照，返回 checkpoint id */
  async create(input: CreateCheckpointInput): Promise<CheckpointInfo> {
    await this.host.ensureGitDir()
    const id = `${input.turnId}-${Date.now()}`
    const label = input.label || `turn ${input.turnId}`
    const sha = await this.snapshot(`${BEFORE_PREFIX}${id}`, label)
    return {
      id,
      turnId: input.turnId,
      createdAt: new Date().toISOString(),
      label,
      filesChanged: 0,
      added: 0,
      removed: 0,
      settled: false,
      before: sha,
    }
  }

  /** Agent 写完（或本轮结束）时补上"写完之后"的快照，回滚才有基准分清谁改的 */
  async settle(checkpointId: string): Promise<void> {
    await this.host.ensureGitDir()
    if (!(await this.resolve(`${BEFORE_PREFIX}${checkpointId}`))) {
      throw new Error(`没有这个 checkpoint：${checkpointId}`)
    }
    if (await this.resolve(`${AFTER_PREFIX}${checkpointId}`)) return
    await this.snapshot(`${AFTER_PREFIX}${checkpointId}`, `after ${checkpointId}`)
  }

  async list(limit: number): Promise<CheckpointInfo[]> {
    await this.host.ensureGitDir()
    const out = await this.git(['for-each-ref', '--format=%(objectname) %(refname)', `${BEFORE_PREFIX}*`])
    const entries = out
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '')
      .map((l) => {
        const [sha, ref] = l.split(' ')
        return { sha: sha ?? '', ref: ref ?? '', id: (ref ?? '').replace(BEFORE_PREFIX, '') }
      })
      // ref 名里带毫秒数：同一秒建的快照也能排出真实先后
      .sort((a, b) => Number(b.id.split('-').pop()) - Number(a.id.split('-').pop()))

    const items: CheckpointInfo[] = []
    for (const entry of entries.slice(0, limit)) {
      const after = await this.resolve(`${AFTER_PREFIX}${entry.id}`)
      const stats = after ? await this.numstat(entry.sha, after) : { filesChanged: 0, added: 0, removed: 0 }
      items.push({
        id: entry.id,
        turnId: entry.id.replace(/-\d+$/, ''),
        createdAt: (await this.commitDate(entry.sha)) ?? new Date(0).toISOString(),
        label: (await this.git(['show', '-s', '--format=%s', entry.sha])).trim(),
        filesChanged: stats.filesChanged,
        added: stats.added,
        removed: stats.removed,
        settled: after !== null,
        before: entry.sha,
      })
    }
    return items
  }

  /**
   * 回滚到某份快照（`before` 那一刻）。两条硬规则：
   *   ① 只动这份快照 `before → after` 涉及的文件；Agent 没碰过的文件谁也无权替用户改；
   *   ② `merge`（默认）下当前内容 ≠ `after` 的文件进 conflicts、**不覆盖**；
   *      只有 `hard` 才覆盖。
   */
  async restore(checkpointId: string, strategy: 'hard' | 'merge'): Promise<CheckpointRestoreResult> {
    await this.host.ensureGitDir()
    const before = await this.resolve(`${BEFORE_PREFIX}${checkpointId}`)
    if (!before) throw new Error(`没有这个 checkpoint：${checkpointId}`)
    const after = await this.resolve(`${AFTER_PREFIX}${checkpointId}`)

    // 没 settle 的快照无法判断"之后的改动是谁做的"：把所有差异都当冲突，绝不自作主张
    const paths = after
      ? (await this.git(['diff', '--name-only', before, after]))
      : (await this.git(['diff', '--name-only', before]))
    const changed = paths
      .split('\n')
      .map((l) => l.trim())
      // 旧快照可能录过敏感文件：回滚也绝不读写它们（它们不应出现在新快照里）
      .filter((l) => l !== '' && sensitivePathReason(l) === undefined)
    if (changed.length === 0) return { ok: true, restored: [], conflicts: [] }

    const conflicts: { path: string; ours: string; theirs: string }[] = []
    const toRestore: string[] = []
    for (const path of changed) {
      const theirs = await this.showFile(before, path)
      const ours = await this.host.readWorkingFile(path)
      const afterContent = after ? await this.showFileOrNull(after, path) : null
      const untouched = after !== null && ours === afterContent
      if (strategy === 'merge' && !untouched) {
        if (ours === theirs) continue // 已经在目标状态，不用动
        conflicts.push({ path, ours: ours ?? '', theirs })
        continue
      }
      toRestore.push(path)
    }

    if (toRestore.length > 0) {
      // 用 checkout 从 before 提交取回内容：删除的文件会被重建，新建的文件会被删除
      // （新建文件在 before 里不存在 ⇒ 先 checkout 再删，见下）
      const existing: string[] = []
      const removed: string[] = []
      for (const path of toRestore) {
        const content = await this.showFileOrNull(before, path)
        if (content === null) removed.push(path)
        else existing.push(path)
      }
      if (existing.length > 0) await this.git(['checkout', before, '--', ...existing])
      for (const path of removed) {
        await this.git(['rm', '--cached', '-q', '--ignore-unmatch', '--', path])
        await this.host.deleteWorkingFile(path)
      }
    }
    return { ok: true, restored: toRestore, conflicts }
  }

  // ── 小工具 ────────────────────────────────────────────

  private async resolve(ref: string): Promise<string | null> {
    const res = await this.host.runGit([...this.baseArgs(), 'rev-parse', '--verify', '-q', ref])
    return res.code === 0 ? res.stdout.trim() : null
  }

  private async commitDate(commit: string): Promise<string | null> {
    const res = await this.host.runGit([...this.baseArgs(), 'show', '-s', '--format=%cI', commit])
    return res.code === 0 ? res.stdout.trim() : null
  }

  /** 取某个提交里某文件的内容；不存在（或被删除）时返回 '' */
  private async showFile(commit: string, path: string): Promise<string> {
    return (await this.showFileOrNull(commit, path)) ?? ''
  }

  private async showFileOrNull(commit: string, path: string): Promise<string | null> {
    const res = await this.host.runGit([...this.baseArgs(), 'show', `${commit}:${path}`])
    return res.code === 0 ? res.stdout : null
  }

  /** `--numstat` 汇总：文件数 / 增行 / 删行 */
  private async numstat(
    from: string,
    to: string,
  ): Promise<{ filesChanged: number; added: number; removed: number }> {
    const out = await this.git(['diff', '--numstat', from ?? EMPTY_TREE, to])
    let filesChanged = 0
    let added = 0
    let removed = 0
    for (const line of out.split('\n')) {
      const [a, d] = line.split('\t')
      if (a === undefined || d === undefined) continue
      filesChanged += 1
      added += a === '-' ? 0 : Number(a)
      removed += d === '-' ? 0 : Number(d)
    }
    return { filesChanged, added, removed }
  }
}