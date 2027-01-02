// vector-cache.ts — L2 向量缓存的版本化格式与严格校验。
//
// 和 L1 存档分开（键 `index_l2_v1`）：没有配置 embedding 时 L1 仍照常工作；
// provider/model 变更时只让向量缓存失效，不连累符号/BM25 索引。
// 向量以 little-endian Float32 的 base64 落盘，避免 JSON 数组把体积和精度都放大。

export const VECTOR_ARCHIVE_VERSION = 1
export const INDEX_VECTOR_CACHE_KEY = 'index_l2_v1'

export interface VectorArchiveItem {
  name: string
  startLine: number
  /** base64(Float32 little-endian)，长度必须恰好等于 dimensions * 4 */
  vector: string
}

export interface VectorArchiveFile {
  path: string
  version: string
  vectors: VectorArchiveItem[]
}

export interface VectorArchive {
  version: typeof VECTOR_ARCHIVE_VERSION
  builtAt: string
  providerId: string
  model: string
  dimensions: number
  files: VectorArchiveFile[]
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function validText(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length <= max && !v.includes('\u0000')
}

export function encodeVector(vector: Float32Array): string {
  const bytes = Buffer.allocUnsafe(vector.length * 4)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < vector.length; i++) view.setFloat32(i * 4, vector[i]!, true)
  return bytes.toString('base64')
}

export function decodeVector(encoded: string, dimensions: number): Float32Array | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length !== Math.ceil((dimensions * 4) / 3) * 4) {
    return null
  }
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length !== dimensions * 4) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out = new Float32Array(dimensions)
  for (let i = 0; i < dimensions; i++) {
    const value = view.getFloat32(i * 4, true)
    if (!Number.isFinite(value)) return null
    out[i] = value
  }
  return out
}

/** 解析并校验存档；任何不合法都整体拒绝，调用方应按“向量缓存不可用”重建。 */
export function parseVectorArchive(raw: string): VectorArchive | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (parsed['version'] !== VECTOR_ARCHIVE_VERSION) return null
  if (!validText(parsed['builtAt'], 128) || parsed['builtAt'] === '') return null
  if (!validText(parsed['providerId'], 200) || parsed['providerId'] === '') return null
  if (!validText(parsed['model'], 200) || parsed['model'] === '') return null
  const dimensions = parsed['dimensions']
  if (!Number.isSafeInteger(dimensions) || (dimensions as number) < 1 || (dimensions as number) > 8192) {
    return null
  }
  const dims = dimensions as number
  const files = parsed['files']
  if (!Array.isArray(files) || files.length > 10_000) return null
  const seenPaths = new Set<string>()
  const out: VectorArchiveFile[] = []
  let totalVectors = 0
  for (const item of files) {
    if (!isRecord(item)) return null
    if (!validText(item['path'], 4096) || item['path'].length === 0) return null
    if (seenPaths.has(item['path'])) return null
    seenPaths.add(item['path'])
    if (!validText(item['version'], 512)) return null
    const vectors = item['vectors']
    if (!Array.isArray(vectors) || vectors.length > 10_000) return null
    totalVectors += vectors.length
    if (totalVectors > 50_000) return null
    const seenIds = new Set<string>()
    const parsedVectors: VectorArchiveItem[] = []
    for (const v of vectors) {
      if (!isRecord(v)) return null
      if (!validText(v['name'], 512) || v['name'].length === 0) return null
      if (!Number.isSafeInteger(v['startLine']) || (v['startLine'] as number) < 1) return null
      const startLine = v['startLine'] as number
      const key = `${v['name']}#${startLine}`
      if (seenIds.has(key)) return null
      seenIds.add(key)
      if (typeof v['vector'] !== 'string' || decodeVector(v['vector'], dims) === null) return null
      parsedVectors.push({ name: v['name'], startLine, vector: v['vector'] })
    }
    out.push({
      path: item['path'],
      version: item['version'],
      vectors: parsedVectors,
    })
  }
  return {
    version: VECTOR_ARCHIVE_VERSION,
    builtAt: parsed['builtAt'],
    providerId: parsed['providerId'],
    model: parsed['model'],
    dimensions: dims,
    files: out,
  }
}