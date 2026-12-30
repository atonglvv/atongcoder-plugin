// code-index.ts — L1 代码索引：文件枚举 → 切分 → BM25 + 符号表
//
// 边界（写清楚，免得后来人误会它是"语义索引"）：
//   • 词法级：标识符切分 + BM25 打分 + 符号表，**没有** embedding/向量/模型调用
//   • 文件一律经壳读取（Core 不许碰 fs），因此索引速度受 IPC 往返限制
//   • 内存驻留：不落盘、不跨进程共享；进程退出即丢，下次按需重建
//   • 忠实记录跳过/截断（skippedLarge / truncatedFiles），不假装覆盖全量

import { Bm25Index } from './bm25.js'
import { INDEXABLE_EXTENSIONS, langOf, outline, type SymbolChunk, type SymbolKind } from './chunker.js'
import { queryTokens, tokenize } from './tokenize.js'

/** 索引向壳要文件的最小接口（EditorGateway 天然满足；测试用假的） */
export interface IndexSource {
  glob(pattern: string, limit: number): Promise<{ files: string[]; truncated: boolean }>
  read(path: string): Promise<{ text: string; version: string; truncated?: boolean }>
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
  /** 每个 glob 最多要多少条（聚合后再按 maxFiles 截断） */
  globLimit?: number
  onProgress?: (p: IndexProgress) => void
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
}

const DEFAULT_MAX_FILES = 400
const DEFAULT_MAX_FILE_BYTES = 200_000
const DEFAULT_CONCURRENCY = 8
const DEFAULT_GLOB_LIMIT = 500

export class CodeIndex {
  private readonly bm25 = new Bm25Index()
  /** 文档 id → 符号元数据（文档 id 形如 `path#name#startLine`） */
  private readonly entries = new Map<string, SymbolHit & { text: string }>()
  private readonly files = new Map<string, FileRecord>()
  private readonly opts: Required<Omit<IndexOptions, 'onProgress'>> & Pick<IndexOptions, 'onProgress'>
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

  constructor(private readonly source: IndexSource, options: IndexOptions = {}) {
    this.opts = {
      maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
      maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
      globLimit: options.globLimit ?? DEFAULT_GLOB_LIMIT,
      ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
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

  /** 只建一次：已建过就直接返回当前 stats */
  async ensureBuilt(): Promise<IndexStats> {
    if (this.built) return this.snapshot
    return await this.build()
  }

  private async doBuild(): Promise<IndexStats> {
    const progress = this.opts.onProgress
    this.reset()
    try {
      progress?.({ phase: 'scanning', done: 0, total: 0, message: '正在枚举工作区源码文件' })

      const patterns = INDEXABLE_EXTENSIONS.map((ext) => `**/*.${ext}`)
      const discovered = new Set<string>()
      let truncatedGlob = false
      for (const pattern of patterns) {
        const res = await this.source.glob(pattern, this.opts.globLimit)
        if (res.truncated) truncatedGlob = true
        for (const f of res.files) discovered.add(normalizePath(f))
      }

      const all = [...discovered].sort()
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
  private async indexFile(path: string): Promise<void> {
    let read: { text: string; version: string; truncated?: boolean }
    try {
      read = await this.source.read(path)
    } catch {
      // 单个文件读失败不该让整次构建失败（权限/被删/超大）；它只是不在索引里
      return
    }
    // 壳的 read 是截断过的：截断只影响块正文，不影响"这个文件被索引过"
    if (read.truncated === true) this.stats.truncatedFiles++
    if (byteLength(read.text) > this.opts.maxFileBytes) this.stats.skippedLarge++
    this.applyFile(path, read.version, read.text)
  }

  private applyFile(path: string, version: string, text: string): void {
    this.dropFile(path)
    let chunks = outline(path, text)

    // 没有识别到声明的文件：退化成整文件块（文件名/路径本身也是检索线索）
    if (chunks.length === 0 && langOf(path) !== undefined && text.trim() !== '') {
      const lines = text.split('\n')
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

    const record: FileRecord = { version, symbols: chunks }
    this.files.set(path, record)
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i]!
      const id = `${path}#${c.name}#${c.startLine}`
      const head = (text.split('\n')[c.startLine - 1] ?? '').trim()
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
    this.files.delete(path)
  }

  /** 单文件增量刷新（写文件之后调用；文件被删就只摘掉，不报错） */
  async refresh(path: string): Promise<{ updated: boolean }> {
    const before = this.files.has(path)
    try {
      const read = await this.source.read(path)
      this.applyFile(normalizePath(path), read.version, read.text)
      this.syncStats()
      return { updated: true }
    } catch {
      this.dropFile(normalizePath(path))
      this.syncStats()
      return { updated: before }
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