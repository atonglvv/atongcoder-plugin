// cache.ts — L1 索引磁盘缓存的版本化格式与严格校验。
//
// 缓存由壳的 storage 能力保管（Core 不碰 fs）。坏缓存、旧版本或字段不全时
// 必须返回 null 让调用方回退到重建，绝不能带着半截数据继续检索。

import type { SymbolChunk, SymbolKind } from './chunker.js'

export const INDEX_ARCHIVE_VERSION = 1
export const INDEX_CACHE_KEY = 'index_l1_v1'

const KINDS: ReadonlySet<string> = new Set<SymbolKind>([
  'function',
  'class',
  'method',
  'interface',
  'type',
  'const',
  'enum',
  'module',
])

export interface IndexArchiveFile {
  path: string
  version: string
  symbols: SymbolChunk[]
  truncated: boolean
  skippedLarge: boolean
}

export interface IndexArchive {
  version: typeof INDEX_ARCHIVE_VERSION
  builtAt: string
  truncatedGlob: boolean
  files: IndexArchiveFile[]
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function validText(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length <= max && !v.includes('\u0000')
}

function validSymbol(v: unknown): v is SymbolChunk {
  if (!isRecord(v)) return false
  return (
    validText(v['name'], 512) &&
    v['name'].length > 0 &&
    typeof v['kind'] === 'string' &&
    KINDS.has(v['kind']) &&
    Number.isSafeInteger(v['startLine']) &&
    (v['startLine'] as number) >= 1 &&
    Number.isSafeInteger(v['endLine']) &&
    (v['endLine'] as number) >= (v['startLine'] as number) &&
    validText(v['text'], 2_000_000) &&
    (v['doc'] === undefined || validText(v['doc'], 200_000))
  )
}

/** 解析并校验存档；任何不合法都整体拒绝，调用方应按“缓存不可用”重建。 */
export function parseIndexArchive(raw: string): IndexArchive | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (parsed['version'] !== INDEX_ARCHIVE_VERSION) return null
  if (!validText(parsed['builtAt'], 128) || parsed['builtAt'] === '') return null
  if (typeof parsed['truncatedGlob'] !== 'boolean') return null
  const files = parsed['files']
  if (!Array.isArray(files) || files.length > 10_000) return null

  const seen = new Set<string>()
  const out: IndexArchiveFile[] = []
  for (const item of files) {
    if (!isRecord(item)) return null
    if (!validText(item['path'], 4096) || item['path'].length === 0) return null
    if (item['path'].includes('\u0000')) return null
    if (seen.has(item['path'])) return null
    seen.add(item['path'])
    if (!validText(item['version'], 512)) return null
    if (typeof item['truncated'] !== 'boolean') return null
    if (typeof item['skippedLarge'] !== 'boolean') return null
    const symbols = item['symbols']
    if (!Array.isArray(symbols) || symbols.length > 10_000) return null
    if (!symbols.every(validSymbol)) return null
    out.push({
      path: item['path'],
      version: item['version'],
      symbols,
      truncated: item['truncated'],
      skippedLarge: item['skippedLarge'],
    })
  }
  return {
    version: INDEX_ARCHIVE_VERSION,
    builtAt: parsed['builtAt'],
    truncatedGlob: parsed['truncatedGlob'],
    files: out,
  }
}
