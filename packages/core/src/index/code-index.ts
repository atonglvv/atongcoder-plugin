// code-index.ts — L1 词法索引（BM25 + 符号表）与可选的 L2 混合检索（向量重排）
//
// 边界：
//   • L1 永远可用：标识符切分 + BM25 + 符号表，不依赖 embedding/模型
//   • L2 是可选的：配置 embeddingModel 后才调用 provider 的 `/embeddings`；
//     未配置、超限或请求失败时自动降级回 L1，不阻断索引与对话
//   • 文件一律经壳读取（Core 不许碰 fs），因此索引速度受 IPC 往返限制
//   • L1/L2 分别通过壳的 storage 能力落盘（版本化 JSON）：重启后按文件版本
//     校准；壳未声明 storage 时纯内存运行，不假装已经持久化
//   • 忠实记录跳过/截断（skippedLarge / truncatedFiles），不假装覆盖全量

import { sensitivePathReason } from '@vibecoding/protocol'

import { Bm25Index } from './bm25.js'
import { INDEX_ARCHIVE_VERSION, parseIndexArchive, type IndexArchive } from './cache.js'
import { INDEXABLE_EXTENSIONS, langOf, outline, type SymbolChunk, type SymbolKind } from './chunker.js'
import type { EmbeddingProvider } from './embedding.js'
import { queryTokens, tokenize } from './tokenize.js'
import {
  VECTOR_ARCHIVE_VERSION,
  decodeVector,
  encodeVector,
  parseVectorArchive,
  type VectorArchive,
  type VectorArchiveFile,
} from './vector-cache.js'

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
  phase: 'scanning' | 'embedding' | 'ready' | 'failed'
  done: number
  total: number
  message?: string
}

/** 语义索引的公开口径：配置了才算“已配置”，有权重才算“已启用” */
export interface SemanticStats {
  /** 当前有可用的 embedding provider（不含只填了模型名但缺 key/端点的状态） */
  enabled: boolean
  /** 用户显式配置了 embeddingModel（即使解析失败也如实为 true） */
  configured: boolean
  provider?: string
  model?: string
  dimensions?: number
  /** 已缓存的符号向量数（只数仍在 L1 索引里的符号） */
  embedded: number
  /** 还没有向量的符号数 */
  pending: number
  /// 运行时 embedding 失败或配置错误；存在时检索仍走 L1
  error?: string
}

export interface IndexStats {
  files: number
  symbols: number
  tokens: number
  skippedLarge: number
  truncatedFiles: number
  truncatedGlob: boolean
  builtAt: string
  semantic: SemanticStats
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
  /** 可选的 embedding provider；缺省即纯 L1 词法检索 */
  embedding?: EmbeddingProvider
  /** L2 向量缓存的存取口；缺省表示向量只驻留内存 */
  vectorStore?: IndexStore
  /** 一次运行最多向量化多少个符号（防止大仓库把首轮请求拖到不可用） */
  maxEmbeddingChunks?: number
  /** 每个 embeddings 请求最多携带多少个符号块 */
  embeddingBatchSize?: number
  onProgress?: (p: IndexProgress) => void
  /** 缓存读写失败只报告、不影响索引与对话 */
  onPersistError?: (err: unknown) => void
  /** 企业策略追加的敏感路径（动态读取；initialize 前为空） */
  extraSensitivePaths?: () => readonly string[] | undefined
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
  /** 混合检索时附带的两路原始分（纯 L1 结果不带） */
  lexicalScore?: number
  semanticScore?: number
}

export interface HybridSearchResult {
  hits: SymbolHit[]
  /** hybrid = 查询向量与缓存向量都成功；keyword = 仅 L1（未配置/失败/无向量） */
  mode: 'keyword' | 'hybrid'
  semantic: SemanticStats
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
const DEFAULT_MAX_EMBEDDING_CHUNKS = 2_000
const DEFAULT_EMBEDDING_BATCH_SIZE = 32
const MAX_EMBEDDING_TEXT_CHARS = 8_000

/** 所有源码扩展名合成一次 glob：20 个扩展名不该把整棵树走 20 遍 */
const INDEX_GLOB = `**/*.{${INDEXABLE_EXTENSIONS.join(',')}}`

export class CodeIndex {
  private readonly bm25 = new Bm25Index()
  /** 文档 id → 符号元数据（文档 id 形如 `path#name#startLine`） */
  private readonly entries = new Map<string, SymbolHit & { text: string }>()
  private readonly files = new Map<string, FileRecord>()
  private readonly opts: Required<
    Omit<IndexOptions, 'onProgress' | 'store' | 'onPersistError' | 'embedding' | 'vectorStore' | 'extraSensitivePaths'>
  > &
    Pick<IndexOptions, 'onProgress' | 'store' | 'onPersistError'>
  private stats: IndexStats = {
    files: 0,
    symbols: 0,
    tokens: 0,
    skippedLarge: 0,
    truncatedFiles: 0,
    truncatedGlob: false,
    builtAt: '',
    semantic: { enabled: false, configured: false, embedded: 0, pending: 0 },
  }
  private buildPromise: Promise<IndexStats> | undefined
  private loadAttempted = false
  private saveDirty = false
  private savePromise: Promise<void> | undefined
  private saveTimer: ReturnType<typeof setTimeout> | undefined

  // ── L2：向量（与 L1 独立，失败不影响 L1）──────────────────
  private embedding: EmbeddingProvider | undefined
  private readonly extraSensitivePaths: (() => readonly string[] | undefined) | undefined
  private readonly vectorStore: IndexStore | undefined
  private semanticConfigured = false
  private semanticConfigError: string | undefined
  private semanticError: string | undefined
  /** path → { 文件版本, id → Float32Array }；id 与 L1 文档 id 完全一致 */
  private readonly vectors = new Map<string, { version: string; byId: Map<string, Float32Array> }>()
  private vectorDimensions: number | undefined
  private vectorLoaded = false
  private vectorDirty = false
  private vectorSavePromise: Promise<void> | undefined
  private vectorSaveTimer: ReturnType<typeof setTimeout> | undefined
  private vectorSyncPromise: Promise<void> | undefined
  private embeddingGeneration = 0

  private sensitivePathReason(path: string): string | undefined {
    return sensitivePathReason(path, this.extraSensitivePaths?.())
  }

  constructor(private readonly source: IndexSource, options: IndexOptions = {}) {
    this.opts = {
      maxFiles: options.maxFiles ?? DEFAULT_MAX_FILES,
      maxFileBytes: options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES,
      concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
      globLimit: options.globLimit ?? DEFAULT_GLOB_LIMIT,
      saveDelayMs: options.saveDelayMs ?? DEFAULT_SAVE_DELAY_MS,
      maxEmbeddingChunks: options.maxEmbeddingChunks ?? DEFAULT_MAX_EMBEDDING_CHUNKS,
      embeddingBatchSize: options.embeddingBatchSize ?? DEFAULT_EMBEDDING_BATCH_SIZE,
      ...(options.store === undefined ? {} : { store: options.store }),
      ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      ...(options.onPersistError === undefined ? {} : { onPersistError: options.onPersistError }),
    }
    this.extraSensitivePaths = options.extraSensitivePaths
    this.vectorStore = options.vectorStore
    this.embedding = options.embedding
    if (this.embedding !== undefined) {
      this.semanticConfigured = true
    }
    this.syncStats()
  }

  /** 当前是否配置了可调用的 embedding provider（配置失败时为 false，详见 snapshot.semantic） */
  get semanticEnabled(): boolean {
    return this.embedding !== undefined
  }

  /**
   * 更新 embedding 目标。provider/model 变了（或关闭了 L2）就丢弃内存向量；
   * 配置失败时传 undefined + error，让 snapshot 能解释为什么降级。
   */
  setEmbedding(provider: EmbeddingProvider | undefined, configError?: string): void {
    const configured = provider !== undefined || configError !== undefined
    const sameActive =
      this.embedding?.id === provider?.id && this.embedding?.model === provider?.model
    const sameEnabled = (this.embedding !== undefined) === (provider !== undefined)
    const sameConfigured = this.semanticConfigured === configured
    const sameError = this.semanticConfigError === configError
    if (sameActive && sameEnabled && sameConfigured && sameError) return

    this.embedding = provider
    this.semanticConfigured = configured
    this.semanticConfigError = configError
    this.semanticError = undefined
    if (!sameActive || !sameEnabled) {
      this.clearVectors()
    }
    this.syncStats()
  }

  private clearVectors(): void {
    this.embeddingGeneration += 1
    this.vectors.clear()
    this.vectorDimensions = undefined
    this.vectorLoaded = false
    this.vectorDirty = false
    this.vectorSyncPromise = undefined
    this.cancelScheduledVectorSave()
  }

  /** 已索引状态快照（不触发构建） */
  get built(): boolean {
    return this.stats.builtAt !== ''
  }

  get snapshot(): IndexStats {
    return {
      ...this.stats,
      symbols: this.entries.size,
      tokens: this.bm25.vocabulary,
      semantic: this.semanticStats(),
    }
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
    this.semanticError = undefined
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
        semantic: this.semanticStats(),
      }
      this.queueSave()
      await this.flushPersistence()
      if (this.embedding !== undefined) await this.syncVectors()
      const semantic = this.semanticStats()
      let semanticNote = ''
      if (this.embedding !== undefined) {
        semanticNote =
          semantic.error !== undefined
            ? '；语义向量不可用，已降级为 L1'
            : `；语义向量 ${semantic.embedded}/${this.entries.size}`
      }
      progress?.({
        phase: 'ready',
        done: listed.length,
        total: listed.length,
        message: `索引就绪：${this.stats.files} 个文件 / ${this.stats.symbols} 个符号${semanticNote}`,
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
  /** 一次扩展开列，去重排序后交给调用方；被截断的事实保留到 stats。 */
  private async discover(): Promise<{ all: string[]; truncatedGlob: boolean }> {
    const res = await this.source.glob(INDEX_GLOB, this.opts.globLimit)
    // 壳漏过滤也不能让敏感文件进入索引；被排除的不计入文件数
    const discovered = new Set(
      res.files.map(normalizePath).filter((p) => this.sensitivePathReason(p) === undefined),
    )
    return { all: [...discovered].sort(), truncatedGlob: res.truncated }
  }

  private async indexFile(path: string): Promise<void> {
    if (this.sensitivePathReason(path) !== undefined) return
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
    if (this.sensitivePathReason(path) !== undefined) return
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
    // 旧存档或漏过滤的壳可能带来敏感路径：这里统一拒绝安装（只更新内存，不读取文件）
    if (this.sensitivePathReason(path) !== undefined) return
    // 只替换 L1；旧向量留给 L2 同步时按文件版本复用/淘汰，避免 force 重建就重算全部 embedding
    this.dropFile(path, false)
    this.files.set(path, record)
    if (record.truncated) this.stats.truncatedFiles++
    if (record.skippedLarge) this.stats.skippedLarge++
    for (const c of record.symbols) {
      const id = `${path}#${c.name}#${c.startLine}`
      // 存档里的块正文从声明行开始；首行就是给模型看的声明原文
      const head = (c.text.split('\n')[0] ?? '').trim()
      const text = c.doc === undefined || c.doc === '' ? c.text : `${c.doc}\n${c.text}`
      this.entries.set(id, {
        path,
        name: c.name,
        kind: c.kind,
        startLine: c.startLine,
        endLine: c.endLine,
        score: 0,
        line: head,
        text,
      })
      this.bm25.add({ id, tokens: tokenize(`${c.name} ${path} ${text}`) })
    }
  }

  private dropFile(path: string, dropVectors = true): void {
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
    if (dropVectors && this.removeVectorsForPath(path)) this.vectorDirty = true
  }

  private removeVectorsForPath(path: string): boolean {
    return this.vectors.delete(path)
  }

  /** 单文件增量刷新（写文件或用户编辑通知后调用；文件被删就只摘掉，不报错） */
  async refresh(path: string): Promise<{ updated: boolean }> {
    const result = await this.refreshInternal(normalizePath(path), true)
    // 用户连续输入时只合并到下一次延后写入；进程退出前 flushPersistence 兜底
    if (result.changed) {
      this.queueSave()
      if (this.vectorDirty) this.queueVectorSave()
    }
    return { updated: result.updated }
  }

  private async refreshInternal(
    path: string,
    force: boolean,
  ): Promise<{ updated: boolean; changed: boolean }> {
    const before = this.files.get(path)
    if (this.sensitivePathReason(path) !== undefined) {
      // 旧索引可能残留敏感文件：文件编辑事件到来时顺手清理，不读正文
      if (before !== undefined) {
        this.dropFile(path)
        this.syncStats()
        return { updated: true, changed: true }
      }
      return { updated: false, changed: false }
    }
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
      if (this.removeVectorsForPath(path)) this.vectorDirty = true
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
    let changed = false
    // 旧版本索引可能包含敏感路径；即使目录枚举被截断也必须先清掉
    for (const p of [...this.files.keys()]) {
      if (this.sensitivePathReason(p) !== undefined) {
        this.dropFile(p)
        changed = true
      }
    }
    const listed = all.slice(0, this.opts.maxFiles)
    const truncated = truncatedGlob || all.length > listed.length
    const listedSet = new Set(listed)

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

  // ── L2：向量缓存、embedding 同步与混合检索 ─────────────────

  private semanticStats(): SemanticStats {
    let embedded = 0
    for (const rec of this.vectors.values()) {
      for (const id of rec.byId.keys()) {
        if (this.entries.has(id)) embedded++
      }
    }
    const error = this.semanticError ?? this.semanticConfigError
    const out: SemanticStats = {
      enabled: this.embedding !== undefined,
      configured: this.semanticConfigured || this.embedding !== undefined,
      embedded,
      pending: Math.max(0, this.entries.size - embedded),
    }
    if (this.embedding !== undefined) {
      out.provider = this.embedding.id
      out.model = this.embedding.model
    }
    if (this.vectorDimensions !== undefined) out.dimensions = this.vectorDimensions
    if (error !== undefined) out.error = error
    return out
  }

  /** 首次需要向量时读 L2 存档；没有 storage 就纯内存计算 */
  private async loadVectorsIfNeeded(): Promise<void> {
    if (this.vectorLoaded || this.embedding === undefined || this.vectorStore === undefined) return
    this.vectorLoaded = true
    let raw: string | null = null
    try {
      raw = await this.vectorStore.load()
    } catch (err) {
      this.reportPersistError(err)
      return
    }
    if (raw === null) return
    if (!this.restoreVectorArchive(raw)) {
      // 坏存档或 provider/model/dimension 变更：整体丢弃，按需要重建
      this.vectors.clear()
      this.vectorDimensions = undefined
    }
    this.syncStats()
  }

  /**
   * 从校验过的 L2 存档恢复。provider/model 必须与当前目标一致；
   * 失败时不改变当前状态（调用方决定是否清空）。
   */
  restoreVectorArchive(raw: string): boolean {
    const archive = parseVectorArchive(raw)
    if (archive === null) return false
    if (this.embedding === undefined) return false
    if (archive.providerId !== this.embedding.id || archive.model !== this.embedding.model) return false
    const next = new Map<string, { version: string; byId: Map<string, Float32Array> }>()
    for (const file of archive.files) {
      const byId = new Map<string, Float32Array>()
      for (const item of file.vectors) {
        const vector = decodeVector(item.vector, archive.dimensions)
        if (vector === null) return false
        byId.set(`${file.path}#${item.name}#${item.startLine}`, vector)
      }
      next.set(file.path, { version: file.version, byId })
    }
    this.vectors.clear()
    for (const [path, rec] of next) this.vectors.set(path, rec)
    this.vectorDimensions = archive.dimensions
    this.vectorLoaded = true
    this.syncStats()
    return true
  }

  /** 导出当前向量存档；尚未确定维度/未配置 provider 时返回 null（无内容可写） */
  exportVectorArchive(): VectorArchive | null {
    if (this.embedding === undefined || this.vectorDimensions === undefined) return null
    const files: VectorArchiveFile[] = []
    const paths = [...this.vectors.keys()].sort()
    for (const path of paths) {
      const rec = this.vectors.get(path)
      if (rec === undefined) continue
      const vectors: VectorArchiveFile['vectors'] = []
      for (const id of [...rec.byId.keys()].sort()) {
        const entry = this.entries.get(id)
        const vector = rec.byId.get(id)
        if (entry === undefined || vector === undefined) continue
        vectors.push({ name: entry.name, startLine: entry.startLine, vector: encodeVector(vector) })
      }
      if (vectors.length > 0) files.push({ path, version: rec.version, vectors })
    }
    return {
      version: VECTOR_ARCHIVE_VERSION,
      builtAt: this.stats.builtAt,
      providerId: this.embedding.id,
      model: this.embedding.model,
      dimensions: this.vectorDimensions,
      files,
    }
  }

  /** 按当前 L1 的文件版本/符号集合淘汰陈旧向量；返回是否有改动 */
  private pruneVectors(): boolean {
    let changed = false
    for (const [path, rec] of [...this.vectors.entries()]) {
      const file = this.files.get(path)
      if (file === undefined || file.version !== rec.version) {
        this.vectors.delete(path)
        changed = true
        continue
      }
      const validIds = new Set(file.symbols.map((c) => `${path}#${c.name}#${c.startLine}`))
      for (const id of [...rec.byId.keys()]) {
        if (!validIds.has(id)) {
          rec.byId.delete(id)
          changed = true
        }
      }
      if (rec.byId.size === 0) this.vectors.delete(path)
    }
    if (changed) this.vectorDirty = true
    return changed
  }

  /** 供 index/build 等显式入口触发 L2 同步（已内置则立即返回） */
  async syncSemanticVectors(): Promise<void> {
    if (this.embedding === undefined || !this.built) return
    await this.syncVectors()
  }

  /** 补算缺失向量；任何 embedding/存储失败都只记到 semantic.error，不向外抛 */
  private syncVectors(): Promise<void> {
    if (this.embedding === undefined || !this.built) return Promise.resolve()
    if (this.vectorSyncPromise !== undefined) return this.vectorSyncPromise
    const promise = (async () => {
      await this.doSyncVectors()
      if (this.vectorDirty && this.canSaveVectors()) {
        this.queueVectorSave()
        await this.flushPersistence()
      }
    })()
    this.vectorSyncPromise = promise
    const clear = (): void => {
      if (this.vectorSyncPromise === promise) this.vectorSyncPromise = undefined
    }
    promise.then(clear, clear)
    return promise
  }

  private async doSyncVectors(): Promise<void> {
    const embedder = this.embedding
    if (embedder === undefined || !this.built) return
    const generation = this.embeddingGeneration
    await this.loadVectorsIfNeeded()
    if (generation !== this.embeddingGeneration || embedder !== this.embedding) return
    this.semanticError = undefined
    this.pruneVectors()

    const missing: Array<[string, SymbolHit & { text: string }]> = []
    for (const [id, entry] of this.entries) {
      const rec = this.vectors.get(entry.path)
      if (rec === undefined || !rec.byId.has(id)) missing.push([id, entry])
    }
    if (missing.length === 0) {
      this.syncStats()
      return
    }
    const limit = Math.max(0, this.opts.maxEmbeddingChunks)
    const todo = missing.slice(0, limit)
    if (todo.length === 0) {
      this.syncStats()
      return
    }
    const batchSize = Math.max(1, this.opts.embeddingBatchSize)
    const progress = this.opts.onProgress
    progress?.({
      phase: 'embedding',
      done: 0,
      total: todo.length,
      message: `正在生成语义向量：0/${todo.length} 个符号`,
    })

    let done = 0
    for (let offset = 0; offset < todo.length; offset += batchSize) {
      const batch = todo.slice(offset, offset + batchSize)
      try {
        const vectors = await embedder.embed(batch.map(([, entry]) => embeddingText(entry)))
        if (generation !== this.embeddingGeneration || embedder !== this.embedding) return
        this.installEmbeddings(batch, vectors)
      } catch (err) {
        if (generation !== this.embeddingGeneration || embedder !== this.embedding) return
        this.semanticError = errorMessage(err)
        progress?.({
          phase: 'embedding',
          done,
          total: todo.length,
          message: `语义向量生成失败，已降级为 L1：${this.semanticError}`,
        })
        break
      }
      done += batch.length
      this.syncStats()
      progress?.({
        phase: 'embedding',
        done,
        total: todo.length,
        message: `已生成 ${done}/${todo.length} 个符号向量`,
      })
    }
    this.syncStats()
  }

  private installEmbeddings(
    batch: Array<[string, SymbolHit & { text: string }]>,
    vectors: number[][],
  ): void {
    if (vectors.length !== batch.length) {
      throw new Error(`embeddings 返回数量不符：需要 ${batch.length}，收到 ${vectors.length}`)
    }
    let dimensions = this.vectorDimensions
    const validated: Array<{ id: string; entry: SymbolHit & { text: string }; vector: Float32Array }> = []
    for (let i = 0; i < batch.length; i++) {
      const raw = vectors[i]
      if (!Array.isArray(raw) || raw.length === 0) throw new Error('embeddings 返回空向量')
      if (raw.length > 8192) throw new Error('embeddings 维度超过上限 8192')
      if (dimensions === undefined) dimensions = raw.length
      else if (dimensions !== raw.length) {
        throw new Error(`embeddings 维度与缓存不一致：缓存 ${dimensions}，返回 ${raw.length}`)
      }
      const vector = new Float32Array(raw.length)
      for (let j = 0; j < raw.length; j++) {
        const value = raw[j] ?? Number.NaN
        if (!Number.isFinite(value)) throw new Error('embeddings 返回非有限数值')
        vector[j] = value
      }
      const [id, entry] = batch[i]!
      validated.push({ id, entry, vector })
    }
    if (dimensions === undefined) return
    this.vectorDimensions = dimensions
    for (const { id, entry, vector } of validated) {
      const file = this.files.get(entry.path)
      if (file === undefined) continue
      let rec = this.vectors.get(entry.path)
      if (rec === undefined || rec.version !== file.version) {
        rec = { version: file.version, byId: new Map() }
        this.vectors.set(entry.path, rec)
      }
      rec.byId.set(id, vector)
      this.vectorDirty = true
    }
    this.syncStats()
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
      if (this.sensitivePathReason(f.path) !== undefined) continue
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

  private canSaveVectors(): boolean {
    return (
      this.vectorStore !== undefined &&
      this.embedding !== undefined &&
      this.vectorDimensions !== undefined &&
      this.built
    )
  }

  private queueVectorSave(): void {
    if (!this.canSaveVectors()) return
    this.vectorDirty = true
    if (this.vectorSavePromise !== undefined || this.vectorSaveTimer !== undefined) return
    const timer = setTimeout(() => {
      this.vectorSaveTimer = undefined
      this.startVectorSave()
    }, this.opts.saveDelayMs)
    if (typeof timer === 'object' && 'unref' in timer) timer.unref()
    this.vectorSaveTimer = timer
  }

  private startVectorSave(): void {
    if (this.vectorSavePromise !== undefined || !this.vectorDirty) return
    if (!this.canSaveVectors()) {
      this.vectorDirty = false
      return
    }
    this.vectorSavePromise = (async () => {
      while (this.vectorDirty) {
        this.vectorDirty = false
        if (!this.canSaveVectors() || this.vectorStore === undefined) continue
        try {
          const archive = this.exportVectorArchive()
          if (archive !== null) await this.vectorStore.save(JSON.stringify(archive))
        } catch (err) {
          this.reportPersistError(err)
        }
      }
    })().finally(() => {
      this.vectorSavePromise = undefined
    })
  }

  private cancelScheduledVectorSave(): void {
    if (this.vectorSaveTimer === undefined) return
    clearTimeout(this.vectorSaveTimer)
    this.vectorSaveTimer = undefined
  }

  /** 立即冲刷待写缓存并等待结束（构建完成、加载校准、shutdown 用） */
  async flushPersistence(): Promise<void> {
    this.cancelScheduledSave()
    this.cancelScheduledVectorSave()
    for (;;) {
      if (this.savePromise === undefined && this.saveDirty) this.startSave()
      if (this.vectorSavePromise === undefined && this.vectorDirty) {
        if (this.canSaveVectors()) this.startVectorSave()
        else this.vectorDirty = false
      }
      const pendingL1 = this.savePromise
      const pendingL2 = this.vectorSavePromise
      if (pendingL1 === undefined && pendingL2 === undefined) return
      await Promise.all([pendingL1, pendingL2])
      // 保存期间又进来的改动不带定时器，下一轮循环继续写干净
      this.cancelScheduledSave()
      this.cancelScheduledVectorSave()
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
      semantic: this.semanticStats(),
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
      semantic: this.semanticStats(),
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
    const nameTokens = queryTokens(q)
    const bm25Hits = this.bm25.search(nameTokens, Math.max(limit * 5, 50))
    const byId = new Map<string, number>()
    for (const h of bm25Hits) byId.set(h.id, h.score)

    const results: SymbolHit[] = []
    for (const entry of this.entries.values()) {
      if (options.kind !== undefined && entry.kind !== options.kind) continue
      if (options.pathPrefix !== undefined && !entry.path.startsWith(options.pathPrefix)) continue
      const id = `${entry.path}#${entry.name}#${entry.startLine}`
      const score = (byId.get(id) ?? 0) + nameWeight(entry.name, qLower, nameTokens)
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

  /**
   * L2 混合检索：BM25/名称分 + 查询向量与符号向量的余弦相似度。
   * 任一步失败都退回 `findSymbols`（调用方看 mode/semantic 就能知道是否降级）。
   */
  async searchSymbols(
    query: string,
    options: { kind?: SymbolKind; pathPrefix?: string; limit?: number } = {},
  ): Promise<HybridSearchResult> {
    await this.ensureBuilt()
    const q = query.trim()
    const embedder = this.embedding
    if (q === '' || embedder === undefined) {
      return { hits: this.findSymbols(query, options), mode: 'keyword', semantic: this.semanticStats() }
    }

    await this.syncVectors()
    if (embedder !== this.embedding) {
      return { hits: this.findSymbols(query, options), mode: 'keyword', semantic: this.semanticStats() }
    }
    if (this.semanticStats().embedded > 0 && this.vectorDimensions !== undefined) {
      try {
        const [raw] = await embedder.embed([q])
        if (embedder !== this.embedding) {
          return { hits: this.findSymbols(query, options), mode: 'keyword', semantic: this.semanticStats() }
        }
        if (!Array.isArray(raw) || raw.length === 0 || raw.length > 8192) {
          throw new Error('查询 embedding 返回空向量或维度超限')
        }
        if (raw.length !== this.vectorDimensions) {
          throw new Error(`查询 embedding 维度不符：索引 ${this.vectorDimensions}，查询 ${raw.length}`)
        }
        const queryVector = new Float32Array(raw.length)
        for (let i = 0; i < raw.length; i++) {
          const value = raw[i] ?? Number.NaN
          if (!Number.isFinite(value)) throw new Error('查询 embedding 包含非有限数值')
          queryVector[i] = value
        }
        this.semanticError = undefined
        return {
          hits: this.hybridRank(query, options, queryVector),
          mode: 'hybrid',
          semantic: this.semanticStats(),
        }
      } catch (err) {
        if (embedder === this.embedding) {
          this.semanticError = `查询向量生成失败：${errorMessage(err)}`
          this.syncStats()
        }
      }
    }
    return { hits: this.findSymbols(query, options), mode: 'keyword', semantic: this.semanticStats() }
  }

  private hybridRank(
    query: string,
    options: { kind?: SymbolKind; pathPrefix?: string; limit?: number },
    queryVector: Float32Array,
  ): SymbolHit[] {
    const limit = options.limit ?? 10
    const q = query.trim()
    if (q === '') return []
    const qLower = q.toLowerCase()
    const nameTokens = queryTokens(q)
    const bm25Hits = this.bm25.search(nameTokens, this.entries.size)
    const byId = new Map<string, number>()
    for (const h of bm25Hits) byId.set(h.id, h.score)
    const queryNorm = vectorNorm(queryVector)
    if (queryNorm === 0) return []

    const results: SymbolHit[] = []
    for (const entry of this.entries.values()) {
      if (options.kind !== undefined && entry.kind !== options.kind) continue
      if (options.pathPrefix !== undefined && !entry.path.startsWith(options.pathPrefix)) continue
      const id = `${entry.path}#${entry.name}#${entry.startLine}`
      const lexical = (byId.get(id) ?? 0) + nameWeight(entry.name, qLower, nameTokens)
      const vector = this.vectors.get(entry.path)?.byId.get(id)
      const semantic =
        vector !== undefined && vector.length === queryVector.length
          ? cosineSimilarity(queryVector, vector, queryNorm)
          : 0
      if (lexical <= 0 && semantic <= 0) continue
      const normLexical = lexical > 0 ? lexical / (1 + lexical) : 0
      const normSemantic = Math.max(0, semantic)
      const combined = 0.6 * normLexical + 0.4 * normSemantic
      if (combined <= 0) continue
      results.push({
        path: entry.path,
        name: entry.name,
        kind: entry.kind,
        startLine: entry.startLine,
        endLine: entry.endLine,
        score: Math.round(combined * 1_000_000) / 1_000_000,
        line: entry.line,
        lexicalScore: Math.round(lexical * 1_000_000) / 1_000_000,
        semanticScore: Math.round(semantic * 1_000_000) / 1_000_000,
      })
    }
    results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine)
    return results.slice(0, limit)
  }

  /** 单文件符号大纲：已索引就直接给；没索引过则现读一次（不打扰构建流程） */
  async outlineOf(path: string): Promise<{ path: string; symbols: SymbolChunk[]; indexed: boolean }> {
    const p = normalizePath(path)
    const reason = this.sensitivePathReason(p)
    if (reason !== undefined) throw new Error(`敏感路径禁止访问：${p}（${reason}）`)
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

function nameWeight(name: string, qLower: string, nameTokens: readonly string[]): number {
  const nameLower = name.toLowerCase()
  let weight = 0
  if (nameLower === qLower) weight += 6
  else if (nameLower.startsWith(qLower)) weight += 3
  else if (nameLower.includes(qLower)) weight += 1.5
  // query 的每个 token 都出现在符号名里（`user profile` → getUserProfile）
  if (nameTokens.length > 0 && nameTokens.every((t) => nameLower.includes(t))) weight += 2
  return weight
}

function embeddingText(entry: SymbolHit & { text: string }): string {
  const text = `${entry.path}\n${entry.kind} ${entry.name}\n${entry.text}`
  return text.length > MAX_EMBEDDING_TEXT_CHARS ? text.slice(0, MAX_EMBEDDING_TEXT_CHARS) : text
}

function vectorNorm(vector: Float32Array): number {
  let sum = 0
  for (let i = 0; i < vector.length; i++) sum += vector[i]! * vector[i]!
  return Math.sqrt(sum)
}

function cosineSimilarity(a: Float32Array, b: Float32Array, aNorm: number): number {
  if (a.length !== b.length) return 0
  let dot = 0
  let bSum = 0
  for (let i = 0; i < a.length; i++) {
    const bv = b[i]!
    dot += a[i]! * bv
    bSum += bv * bv
  }
  const bNorm = Math.sqrt(bSum)
  if (aNorm === 0 || bNorm === 0) return 0
  return dot / (aNorm * bNorm)
}

function errorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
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