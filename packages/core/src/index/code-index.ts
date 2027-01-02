// code-index.ts — L1 代码索引：文件枚举 → 切分 → BM25 + 符号表
//
// 边界（写清楚，免得后来人误会它是"语义索引"）：
//   • 词法级：标识符切分 + BM25 打分 + 符号表，**没有** embedding/向量/模型调用
//   • 文件一律经壳读取（Core 不许碰 fs），因此索引速度受 IPC 往返限制
//   • 结果通过壳的 storage 能力落盘（版本化 JSON）：重启后加载，按文件版本
//     增量校准；壳未声明 storage 时纯内存运行，不假装已经持久化
//   • 忠实记录跳过/截断（skippedLarge / truncatedFiles），不假装覆盖全量

import { Bm25Index } from './bm25.js'
import { INDEX_ARCHIVE_VERSION, parseIndexArchive, type IndexArchive } from './cache.js'
import { INDEXABLE_EXTENSIONS, langOf, outline, type SymbolChunk, type SymbolKind } from './chunker.js'
import { queryTokens, tokenize } from './tokenize.js'

/** 索引向壳要文件的最小接口（EditorGateway 天然满足；测试用假的） */
export interface IndexSource {
  glob(pattern: string, limit: number): Promise<{ files: string[]; truncated: boolean }>
  read(path: string): Promise<{ text: string; version: string; truncated?: boolean }>
  /** 只取版本、不搬正文：缓存校准时用；壳拿不到版本时退化为重新读取 */
  stat?(path: string): Promise<{ exists: boolean; version?: string }>
}

/** 磁盘缓存的抽象存取口；Core 只通过它调壳的 storage/read|write */
export interface IndexStore {
  load(): Promise<string | null>
  save(content: string): Promise<void>
}

export interface IndexProgress {
  phase: 'scanning' | 'ready' | 'failed'
  done: number
  total: number
  message?: string
}

export interface IndexStats {
  files: number
  symbols: number
  tokens: number
  skippedLarge: number
  truncatedFiles: number
  truncatedGlob: boolean
  builtAt: string
}

export interface IndexOptions {
  /** 最多索引多少个文件（超出的部分直接不读，stats 里能看出来） */
  maxFiles?: number
  /** 单文件字节上限（超过的跳过并计数） */
  maxFileBytes?: number
  /** 并发读文件数（IPC 往返，太大只会压垮壳） */
  concurrency?: number
  /** 一次源码枚举最多要多少条（再按 maxFiles 截断） */
  globLimit?: number
  /** 编辑后合并缓存写入的等待毫秒数；期间再有改动会重新计时 */
  saveDelayMs?: number
  /** 壳支持 storage 时传入；缺省表示只驻留内存 */
  store?: IndexStore
  onProgress?: (p: IndexProgress) => void
  /** 缓存读写失败只报告、不影响索引与对话 */
  onPersistError?: (err: unknown) => void
}

export interface SymbolHit {
  path: string
  name: string
  kind: SymbolKind
  startLine: number
  endLine: number
  score: number
  /** 声明行原文（去掉左右空白），给模型看位置时够用了 */
  line: string
}

export interface FileRecord {
  version: string
  symbols: SymbolChunk[]
  /** 壳读取时已截断：计数在增量更新/删除时也要能正确回退 */
  truncated: boolean
  /** 超过 Core 字节上限：统计同样要跟着文件走 */
  skippedLarge: boolean
}

const DEFAULT_MAX_FILES = 400
const DEFAULT_MAX_FILE_BYTES = 200_000
const DEFAULT_CONCURRENCY = 8
const DEFAULT_GLOB_LIMIT = 500
const DEFAULT_SAVE_DELAY_MS = 1_000

/** 所有源码扩展名合成一次 glob：20 个扩展名不该把整棵树走 20 遍 */
const INDEX_GLOB = `**/*.{${INDEXABLE_EXTENSIONS.join(',')}}`

export class CodeIndex {
  private readonly bm25 = new Bm25Index()
  /** 文档 id → 符号元数据（文档 id 形如 `path#name#startLine`） */
  private readonly entries = new Map<string, SymbolHit & { text: string }>()
  private readonly files = new Map<string, FileRecord>()
  private readonly opts: Required<Omit<IndexOptions, 'onProgress' | 'store' | 'onPersistError'>> &
    Pick<IndexOptions, 'onProgress' | 'store' | 'onPersistError'>
  private stats: IndexStats = {
    files: 0,
    symbols: 0,
    tokens: 0,
    skippedLarge: 0,
    truncatedFiles: 0,
    truncatedGlob: false,
    builtAt: '',
  }
  private buildPromise: Promise<IndexStats> | undefined
  private loadAttempted = false
  private saveDirty = false
  private savePromise: Promise<void> | undefined
  private saveTimer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly source: IndexSource, options: IndexOptions = {}) {
    this.opts = {
      maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
      maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
      globLimit: options.globLimit ?? DEFAULT_GLOB_LIMIT,
      saveDelayMs: options.saveDelayMs ?? DEFAULT_SAVE_DELAY_MS,
      ...(options.store === undefined ? {} : { store: options.store }),
      ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      ...(options.onPersistError === undefined ? {} : { onPersistError: options.onPersistError }),
    }
  }

  /** 已索引状态快照（不触发构建） */
  get built(): boolean {
    return this.stats.builtAt !== ''
  }

  get snapshot(): IndexStats {
    return { ...this.stats, symbols: this.entries.size, tokens: this.bm25.vocabulary }
  }

  /** 建（或重建）索引。并发调用共享同一次构建，不会同时读两遍文件 */
  build(): Promise<IndexStats> {
    if (this.buildPromise !== undefined) return this.buildPromise
    this.buildPromise = this.doBuild().finally(() => {
      this.buildPromise = undefined
    })
    return this.buildPromise
  }

  /**
   * 只建一次：已建过就直接返回当前 stats。
   * 首次调用先尝试加载磁盘缓存并按版本校准；缓存不可用时才全量重建。
   */
  async ensureBuilt(): Promise<IndexStats> {
    if (this.built) return this.snapshot
    if (!this.loadAttempted && this.opts.store !== undefined) {
      this.loadAttempted = true
      try {
        const raw = await this.opts.store.load()
        if (raw !== null && this.restoreArchive(raw)) {
          try {
            await this.reconcile()
          } catch (err) {
            // 缓存本身可用：校准失败时保留旧索引，下次检索仍能工作
            this.reportPersistError(err)
          }
          await this.flushPersistence()
          if (this.built) return this.snapshot
        }
      } catch (err) {
        this.reportPersistError(err)
      }
    }
    return await this.build()
  }

  private async doBuild(): Promise<IndexStats> {
    const progress = this.opts.onProgress
    this.reset()
    try {
      progress?.({ phase: 'scanning', done: 0, total: 0, message: '正在枚举工作区源码文件' })

      const { all, truncatedGlob } = await this.discover()

      const listed = all.slice(0, this.opts.maxFiles)
      // 枚举时已经少了：这不是"文件不存在"，要在 stats 里如实写
      const truncated = truncatedGlob || all.length > listed.length
      progress?.({
        phase: 'scanning',
        done: 0,
        total: listed.length,
        message: `发现 ${all.length} 个源码文件${truncated ? `（只索引前 ${listed.length} 个）` : ''}`,
      })

      let done = 0
      const queue = [...listed]
      const workers: Promise<void>[] = []
      for (let w = 0; w < this.opts.concurrency; w++) {
        workers.push(
          (async () => {
            for (;;) {
              const path = queue.shift()
              if (path === undefined) return
              await this.indexFile(path)
              done++
              // 每 10 个报一次进度：事件刷得太密会把壳的面板刷花
              if (done % 10 === 0 || done === listed.length) {
                progress?.({
                  phase: 'scanning',
                  done,
                  total: listed.length,
                  message: `已索引 ${done}/${listed.length} 个文件`,
                })
              }
            }
          })(),
        )
      }
      await Promise.all(workers)

      this.stats = {
        files: this.files.size,
        symbols: this.entries.size,
        tokens: this.bm25.vocabulary,
        skippedLarge: this.stats.skippedLarge,
        truncatedFiles: this.stats.truncatedFiles,
        truncatedGlob: truncated,
        builtAt: new Date().toISOString(),
      }
      progress?.({
        phase: 'ready',
        done: listed.length,
        total: listed.length,
        message: `索引就绪：${this.stats.files} 个文件 / ${this.stats.symbols} 个符号`,
      })
      this.queueSave()
      await this.flushPersistence()
      return this.snapshot
    } catch (err) {
      progress?.({
        phase: 'failed',
        done: 0,
        total: 0,
        message: err instanceof Error ? err.message : String(err),
      })
      throw err
    }
  }

  /** 读完一个文件并重新算它的符号块与 BM25 文档 */
  /** 一次扩展开列，去重排序后交给调用方；被截断的事实保留到 stats。 */
  private async discover(): Promise<{ all: string[]; truncatedGlob: boolean }> {
    const res = await this.source.glob(INDEX_GLOB, this.opts.globLimit)
    const discovered = new Set(res.files.map(normalizePath))
    return { all: [...discovered].sort(), truncatedGlob: res.truncated }
  }

  private async indexFile(path: string): Promise<void> {
    let read: { text: string; version: string; truncated?: boolean }
    try {
      read = await this.source.read(path)
    } catch {
      // 单个文件读失败不该让整次构建失败（权限/被删/超大）；它只是不在索引里
      return
    }
    this.applyFile(path, read)
  }

  private applyFile(
    path: string,
    read: { text: string; version: string; truncated?: boolean },
  ): void {
    let chunks = outline(path, read.text)

    // 没有识别到声明的文件：退化成整文件块（文件名/路径本身也是检索线索）
    if (chunks.length === 0 && langOf(path) !== undefined && read.text.trim() !== '') {
      const lines = read.text.split('\n')
      chunks = [
        {
          name: basename(path),
          kind: 'module',
          startLine: 1,
          endLine: lines.length,
          text: lines.slice(0, 200).join('\n'),
        },
      ]
    }

    this.installFile(path, {
      version: read.version,
      symbols: chunks,
      // 壳的 read 截断只影响块正文，不影响"这个文件被索引过"
      truncated: read.truncated === true,
      skippedLarge: byteLength(read.text) > this.opts.maxFileBytes,
    })
  }

  private installFile(path: string, record: FileRecord): void {
    this.dropFile(path)
    this.files.set(path, record)
    if (record.truncated) this.stats.truncatedFiles++
    if (record.skippedLarge) this.stats.skippedLarge++
    for (const c of record.symbols) {
      const id = `${path}#${c.name}#${c.startLine}`
      // 存档里的块正文从声明行开始；首行就是给模型看的声明原文
      const head = (c.text.split('\n')[0] ?? '').trim()
      this.entries.set(id, {
        path,
        name: c.name,
        kind: c.kind,
        startLine: c.startLine,
        endLine: c.endLine,
        score: 0,
        line: head,
        text: c.text,
      })
      this.bm25.add({ id, tokens: tokenize(`${c.name} ${path} ${c.text}`) })
    }
  }

  private dropFile(path: string): void {
    this.bm25.removeByPrefix(`${path}#`)
    for (const id of [...this.entries.keys()]) {
      if (id.startsWith(`${path}#`)) this.entries.delete(id)
    }
    const old = this.files.get(path)
    if (old !== undefined) {
      if (old.truncated) this.stats.truncatedFiles = Math.max(0, this.stats.truncatedFiles - 1)
      if (old.skippedLarge) this.stats.skippedLarge = Math.max(0, this.stats.skippedLarge - 1)
    }
    this.files.delete(path)
  }

  /** 单文件增量刷新（写文件或用户编辑通知后调用；文件被删就只摘掉，不报错） */
  async refresh(path: string): Promise<{ updated: boolean }> {
    const result = await this.refreshInternal(normalizePath(path), true)
    // 用户连续输入时只合并到下一次延后写入；进程退出前 flushPersistence 兜底
    if (result.changed) this.queueSave()
    return { updated: result.updated }
  }

  private async refreshInternal(
    path: string,
    force: boolean,
  ): Promise<{ updated: boolean; changed: boolean }> {
    const before = this.files.get(path)
    try {
      const read = await this.source.read(path)
      if (
        !force &&
        before !== undefined &&
        before.version === read.version &&
        before.truncated === (read.truncated === true) &&
        before.skippedLarge === (byteLength(read.text) > this.opts.maxFileBytes)
      ) {
        return { updated: true, changed: false }
      }
      this.applyFile(path, read)
      this.syncStats()
      return { updated: true, changed: true }
    } catch {
      if (before === undefined) return { updated: false, changed: false }
      this.dropFile(path)
      this.syncStats()
      return { updated: true, changed: true }
    }
  }

  /** 加载缓存后的校准：列目录、只对变更文件读取，删除已消失的文件。 */
  async reconcile(): Promise<{ changed: boolean }> {
    const { all, truncatedGlob } = await this.discover()
    const listed = all.slice(0, this.opts.maxFiles)
    const truncated = truncatedGlob || all.length > listed.length
    const listedSet = new Set(listed)
    let changed = false

    if (!truncated) {
      for (const p of [...this.files.keys()]) {
        if (!listedSet.has(p)) {
          this.dropFile(p)
          changed = true
        }
      }
    }

    const queue = [...listed]
    const workers: Promise<void>[] = []
    for (let w = 0; w < this.opts.concurrency; w++) {
      workers.push(
        (async () => {
          for (;;) {
            const path = queue.shift()
            if (path === undefined) return
            const record = this.files.get(path)
            let canSkip = false
            if (this.source.stat !== undefined) {
              try {
                const st = await this.source.stat(path)
                if (!st.exists) {
                  if (record !== undefined) {
                    this.dropFile(path)
                    changed = true
                  }
                  canSkip = true
                } else if (record !== undefined && st.version !== undefined && record.version === st.version) {
                  canSkip = true
                }
              } catch {
                // stat 失败时退回读取，不能用“拿不到版本”推断文件没变
              }
            }
            if (canSkip) continue
            const res = await this.refreshInternal(path, false)
            if (res.changed) changed = true
          }
        })(),
      )
    }
    await Promise.all(workers)

    const metaChanged = this.stats.truncatedGlob !== truncated
    this.stats.truncatedGlob = truncated
    this.syncStats()
    if (changed || metaChanged) {
      this.queueSave()
      return { changed: true }
    }
    return { changed: false }
  }

  exportArchive(): IndexArchive {
    const files = [...this.files.entries()]
      .map(([path, r]) => ({
        path,
        version: r.version,
        symbols: r.symbols,
        truncated: r.truncated,
        skippedLarge: r.skippedLarge,
      }))
      .sort((a, b) => a.path.localeCompare(b.path))
    return {
      version: INDEX_ARCHIVE_VERSION,
      builtAt: this.stats.builtAt,
      truncatedGlob: this.stats.truncatedGlob,
      files,
    }
  }

  /** 从校验过的存档恢复；任何坏数据都不改变当前状态并返回 false。 */
  restoreArchive(raw: string): boolean {
    const archive = parseIndexArchive(raw)
    if (archive === null) return false
    this.reset()
    for (const f of archive.files) {
      this.installFile(f.path, {
        version: f.version,
        symbols: f.symbols,
        truncated: f.truncated,
        skippedLarge: f.skippedLarge,
      })
    }
    this.stats.truncatedGlob = archive.truncatedGlob
    this.stats.builtAt = archive.builtAt
    this.syncStats()
    return true
  }

  private queueSave(): void {
    if (this.opts.store === undefined || !this.built) return
    this.saveDirty = true
    // 正在写时不用再开定时器：保存循环会看到 dirty 再写一轮
    if (this.savePromise !== undefined || this.saveTimer !== undefined) return
    const timer = setTimeout(() => {
      this.saveTimer = undefined
      this.startSave()
    }, this.opts.saveDelayMs)
    // 待写缓存不该拖住短命进程；正常退出由 flushPersistence 负责
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    this.saveTimer = timer
  }

  private startSave(): void {
    if (this.savePromise !== undefined || !this.saveDirty) return
    this.savePromise = (async () => {
      while (this.saveDirty) {
        this.saveDirty = false
        if (!this.built || this.opts.store === undefined) continue
        const payload = JSON.stringify(this.exportArchive())
        try {
          await this.opts.store.save(payload)
        } catch (err) {
          this.reportPersistError(err)
        }
      }
    })().finally(() => {
      this.savePromise = undefined
    })
  }

  private cancelScheduledSave(): void {
    if (this.saveTimer === undefined) return
    clearTimeout(this.saveTimer)
    this.saveTimer = undefined
  }

  /** 立即冲刷待写缓存并等待结束（构建完成、加载校准、shutdown 用） */
  async flushPersistence(): Promise<void> {
    this.cancelScheduledSave()
    for (;;) {
      if (this.savePromise === undefined && this.saveDirty) this.startSave()
      const pending = this.savePromise
      if (pending === undefined) return
      await pending
      // 保存期间又进来的改动不带定时器，下一轮循环继续写干净
      this.cancelScheduledSave()
    }
  }

  private reportPersistError(err: unknown): void {
    if (this.opts.onPersistError !== undefined) {
      try {
        this.opts.onPersistError(err)
      } catch {
        /* 报告失败的兜底：缓存不是正确性依赖 */
      }
    }
  }

  private syncStats(): void {
    this.stats = {
      ...this.stats,
      files: this.files.size,
      symbols: this.entries.size,
      tokens: this.bm25.vocabulary,
    }
  }

  private reset(): void {
    this.bm25.removeByPrefix('')
    this.entries.clear()
    this.files.clear()
    this.stats = {
      files: 0,
      symbols: 0,
      tokens: 0,
      skippedLarge: 0,
      truncatedFiles: 0,
      truncatedGlob: false,
      builtAt: '',
    }
  }

  /**
   * 符号检索：BM25 分数 + 名称命中加权。
   *
   * 名称加权是必须的：`getUserProfile` 这种精确/前缀命中必须是第一梯队，
   * 否则一个长函数正文里恰好提到两次 `user` 反而会排在真声明前面。
   */
  findSymbols(
    query: string,
    options: { kind?: SymbolKind; pathPrefix?: string; limit?: number } = {},
  ): SymbolHit[] {
    const limit = options.limit ?? 10
    const q = query.trim()
    if (q === '') return []
    const qLower = q.toLowerCase()
    const bm25Hits = this.bm25.search(queryTokens(q), Math.max(limit * 5, 50))
    const byId = new Map<string, number>()
    for (const h of bm25Hits) byId.set(h.id, h.score)

    const results: SymbolHit[] = []
    for (const entry of this.entries.values()) {
      if (options.kind !== undefined && entry.kind !== options.kind) continue
      if (options.pathPrefix !== undefined && !entry.path.startsWith(options.pathPrefix)) continue
      let score = 0
      const id = `${entry.path}#${entry.name}#${entry.startLine}`
      score += byId.get(id) ?? 0
      const nameLower = entry.name.toLowerCase()
      const nameTokens = queryTokens(q)
      if (nameLower === qLower) score += 6
      else if (nameLower.startsWith(qLower)) score += 3
      else if (nameLower.includes(qLower)) score += 1.5
      // query 的每个 token 都出现在符号名里（`user profile` → getUserProfile）
      if (nameTokens.length > 0 && nameTokens.every((t) => nameLower.includes(t))) score += 2
      if (score <= 0) continue
      results.push({
        path: entry.path,
        name: entry.name,
        kind: entry.kind,
        startLine: entry.startLine,
        endLine: entry.endLine,
        score: Math.round(score * 1000) / 1000,
        line: entry.line,
      })
    }
    results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine)
    return results.slice(0, limit)
  }

  /** 单文件符号大纲：已索引就直接给；没索引过则现读一次（不打扰构建流程） */
  async outlineOf(path: string): Promise<{ path: string; symbols: SymbolChunk[]; indexed: boolean }> {
    const p = normalizePath(path)
    const record = this.files.get(p)
    if (record !== undefined) return { path: p, symbols: record.symbols, indexed: true }
    const read = await this.source.read(p)
    const symbols = outline(p, read.text)
    if (symbols.length === 0 && read.text.trim() !== '') {
      return {
        path: p,
        symbols: [
          {
            name: basename(p),
            kind: 'module',
            startLine: 1,
            endLine: read.text.split('\n').length,
            text: read.text.split('\n').slice(0, 200).join('\n'),
          },
        ],
        indexed: false,
      }
    }
    return { path: p, symbols, indexed: false }
  }

  /** 路径命中：哪些被索引的文件本身看起来像 query（`user`→`src/user.ts`） */
  findPaths(query: string, limit = 10): string[] {
    const q = query.toLowerCase()
    const out: string[] = []
    for (const p of this.files.keys()) {
      if (p.toLowerCase().includes(q)) out.push(p)
      if (out.length >= limit) break
    }
    return out
  }
}

function normalizePath(p: string): string {
  return p.replaceAll('\\', '/').replace(/^\.\//, '')
}

function basename(p: string): string {
  const i = p.lastIndexOf('/')
  return i < 0 ? p : p.slice(i + 1)
}

function byteLength(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : 3
  }
  return n
}