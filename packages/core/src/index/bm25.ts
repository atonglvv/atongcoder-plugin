// bm25.ts — BM25 打分（Okapi），零依赖、纯内存、可增量增删。

/** 一篇文档 = 一个符号块（或一个文件）；id 必须在索引内唯一 */
export interface Bm25Document {
  id: string
  tokens: readonly string[]
}

export interface Bm25Hit {
  id: string
  score: number
}

interface Entry {
  tf: Map<string, number>
  len: number
}

/**
 * k1 / b 用业界默认值：k1=1.2（词频饱和速度）、b=0.75（长度归一强度）。
 * 代码检索里"长度归一"很重要——短符号（`getUser`）不该被长函数的正文淹没。
 */
const K1 = 1.2
const B = 0.75

export class Bm25Index {
  private readonly entries = new Map<string, Entry>()
  /** 倒排表：token → (docId → 词频) */
  private readonly postings = new Map<string, Map<string, number>>()
  private readonly df = new Map<string, number>()
  private totalLen = 0

  get size(): number {
    return this.entries.size
  }

  /** 词表大小（唯一 token 数），用于 stats/观测 */
  get vocabulary(): number {
    return this.postings.size
  }

  has(id: string): boolean {
    return this.entries.has(id)
  }

  add(doc: Bm25Document): void {
    if (this.entries.has(doc.id)) this.remove(doc.id)
    const tf = new Map<string, number>()
    for (const t of doc.tokens) tf.set(t, (tf.get(t) ?? 0) + 1)
    const len = doc.tokens.length
    this.entries.set(doc.id, { tf, len })
    this.totalLen += len
    for (const [token, count] of tf) {
      let posting = this.postings.get(token)
      if (posting === undefined) {
        posting = new Map<string, number>()
        this.postings.set(token, posting)
      }
      posting.set(doc.id, count)
      this.df.set(token, (this.df.get(token) ?? 0) + 1)
    }
  }

  remove(id: string): void {
    const entry = this.entries.get(id)
    if (entry === undefined) return
    this.entries.delete(id)
    this.totalLen -= entry.len
    for (const token of entry.tf.keys()) {
      const posting = this.postings.get(token)
      if (posting === undefined) continue
      posting.delete(id)
      const df = (this.df.get(token) ?? 1) - 1
      if (df <= 0) {
        this.postings.delete(token)
        this.df.delete(token)
      } else {
        this.df.set(token, df)
      }
    }
  }

  /** 删掉某个前缀下的全部文档（按路径增量更新时用：`path#` 前缀） */
  removeByPrefix(prefix: string): number {
    const victims: string[] = []
    for (const id of this.entries.keys()) {
      if (id.startsWith(prefix)) victims.push(id)
    }
    for (const id of victims) this.remove(id)
    return victims.length
  }

  /**
   * 查询：任一 query token 命中即参与打分（OR 语义），返回 score 降序。
   * 用 OR 而不是 AND：用户搜 "read file buffer" 时，命中两个词的文档就该排在前面，
   * 命中一个词的也不该被丢掉——否则模型只会看到一个空结果。
   */
  search(queryTokens: readonly string[], limit = 10): Bm25Hit[] {
    const n = this.entries.size
    if (n === 0 || queryTokens.length === 0) return []
    const avgdl = this.totalLen / n
    const scores = new Map<string, number>()
    for (const token of queryTokens) {
      const posting = this.postings.get(token)
      if (posting === undefined) continue
      const df = this.df.get(token) ?? 0
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
      for (const [id, tf] of posting) {
        const entry = this.entries.get(id)
        if (entry === undefined) continue
        const denom = tf + K1 * (1 - B + (B * entry.len) / (avgdl === 0 ? 1 : avgdl))
        const score = idf * ((tf * (K1 + 1)) / denom)
        scores.set(id, (scores.get(id) ?? 0) + score)
      }
    }
    const hits: Bm25Hit[] = []
    for (const [id, score] of scores) hits.push({ id, score })
    hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    return hits.slice(0, limit)
  }
}