// 列目录 / 全文检索的实现（M1 · 工具层 1.1 的壳侧一半）。
//
// 为什么单独放一个文件、并且把 IDE 能力做成注入的 host：
//   ① 这两段逻辑最容易写错（递归、上限、隐藏文件、忽略规则），必须能在 Node 里真跑测试，
//      而不是"装个 VS Code 手工点一下看起来没问题"
//   ② 测试用真实的临时目录 + node:fs 充当 host，测的是真逻辑，不是 mock 的期望值

import type { FsListEntry, FsListResult, FsSearchMatch, FsSearchResult } from '@vibecoding/protocol'

export interface DirEntry {
  name: string
  isDirectory: boolean
  size?: number
}

/** 壳提供给这两段逻辑的最小能力面（VS Code 实现见 coreClient.ts） */
export interface FileOpsHost {
  /** 列一层目录（不递归），路径为相对工作区根的路径 */
  readDirectory(dir: string): Promise<DirEntry[]>
  /** 读文本文件（相对工作区根） */
  readFile(path: string): Promise<string>
  /**
   * 枚举候选文件（相对路径）；VS Code 侧走 findFiles，因此天然尊重
   * .gitignore / files.exclude / search.exclude
   *
   * limit 是"最多取几条"，用于 glob 枚举时多取 1 条判断是否截断。
   */
  findFiles(options: { glob?: string; limit?: number }): Promise<string[]>
}

export interface ListInput {
  path: string
  depth: number
  limit: number
  includeHidden: boolean
}

export interface SearchInput {
  query: string
  isRegex: boolean
  caseSensitive: boolean
  glob?: string
  maxResults: number
}

/** 无论用户怎么排除，这两个目录都不该被"列目录"展开：它们会让结果瞬间爆掉 */
const ALWAYS_SKIP = new Set(['.git', '.hg', '.svn'])

/** 检索的护栏：宁可少给结果也不要把 IDE 卡死 */
const MAX_FILES_SCANNED = 2000
const MAX_FILE_BYTES = 2 * 1024 * 1024
const MAX_PREVIEW_CHARS = 200

function joinRel(base: string, name: string): string {
  if (base === '' || base === '.') return name
  return `${base.replace(/\/+$/, '')}/${name}`
}

const isHidden = (name: string): boolean => name.startsWith('.')

function isBinary(text: string): boolean {
  // 只看头部：NUL 基本能判定二进制，无需完整扫描
  return text.slice(0, 8000).includes('\u0000')
}

export async function listDirectory(host: FileOpsHost, input: ListInput): Promise<FsListResult> {
  const entries: FsListEntry[] = []
  let hiddenSkipped = 0
  let truncated = false

  const walk = async (dir: string, depthLeft: number): Promise<void> => {
    let children: DirEntry[]
    try {
      children = await host.readDirectory(dir)
    } catch {
      // 目录不存在 / 无权限：交给上层当作空目录，别让一个坏路径毁掉整次调用
      return
    }
    // 目录在前、同类按名字排：让 Agent 看到的顺序稳定，可复现
    children.sort((a, b) => (a.isDirectory === b.isDirectory ? a.name.localeCompare(b.name) : a.isDirectory ? -1 : 1))

    for (const child of children) {
      if (entries.length >= input.limit) {
        truncated = true
        return
      }
      if (ALWAYS_SKIP.has(child.name)) continue
      if (isHidden(child.name) && !input.includeHidden) {
        hiddenSkipped += 1
        continue
      }
      const rel = joinRel(dir, child.name)
      const entry: FsListEntry = { path: rel, isDirectory: child.isDirectory }
      if (!child.isDirectory && child.size !== undefined) entry.size = child.size
      entries.push(entry)
      if (child.isDirectory && depthLeft > 1) await walk(rel, depthLeft - 1)
    }
  }

  await walk(input.path, Math.max(1, input.depth))
  return { entries, truncated, hiddenSkipped }
}

export async function searchFiles(
  host: FileOpsHost,
  input: SearchInput,
): Promise<FsSearchResult> {
  let matcher: RegExp
  if (input.isRegex) {
    try {
      matcher = new RegExp(input.query, input.caseSensitive ? 'g' : 'gi')
    } catch (err) {
      throw new Error(`正则不合法：${(err as Error).message}`)
    }
  } else {
    const escaped = input.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    matcher = new RegExp(escaped, input.caseSensitive ? 'g' : 'gi')
  }

  const matches: FsSearchMatch[] = []
  let filesScanned = 0
  let truncated = false

  const candidates = (await host.findFiles(input.glob === undefined ? {} : { glob: input.glob })).sort()

  for (const path of candidates) {
    if (filesScanned >= MAX_FILES_SCANNED) {
      truncated = true
      break
    }
    filesScanned += 1
    let text: string
    try {
      text = await host.readFile(path)
    } catch {
      continue // 大文件 / 二进制 / 读取失败：静默跳过，别让一个文件毁掉整次检索
    }
    if (text.length > MAX_FILE_BYTES || isBinary(text)) continue

    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? ''
      matcher.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = matcher.exec(line)) !== null) {
        if (matches.length >= input.maxResults) {
          truncated = true
          break
        }
        matches.push({
          path,
          line: i + 1,
          column: m.index + 1,
          preview: line.trim().slice(0, MAX_PREVIEW_CHARS),
        })
        if (m[0].length === 0) matcher.lastIndex += 1 // 防零宽匹配死循环
      }
      if (truncated) break
    }
    if (truncated) break
  }

  return { matches, truncated, filesScanned }
}

/**
 * 按 glob 枚举工作区文件（供代码索引全量枚举用）。
 *
 * 与 listDirectory 不同，这里**不在 Node 侧自己遍历**：直接交给宿主（VS Code 的
 * workspace.findFiles），这样 `.gitignore` / `files.exclude` / `search.exclude`
 * 的语义由 IDE 给出，也不会把 `.git`、`node_modules` 之类拖进来。
 *
 * 截断判断：多取 1 条（limit + 1），排序后如果超过了 limit 就说明还有，
 * 多取的那 1 条不返回给调用方。
 */
export async function globFiles(
  host: Pick<FileOpsHost, 'findFiles'>,
  pattern: string,
  limit: number,
): Promise<{ files: string[]; truncated: boolean }> {
  // Core 侧已校验 1..5000；这里再兜一层，避免调用方传 0 / 负数时多取逻辑失效
  const safeLimit = Math.max(1, Math.floor(limit))
  const found = await host.findFiles({ glob: pattern, limit: safeLimit + 1 })

  // VS Code 在 Windows 上给的是反斜杠；协议统一用 `/`，否则 Core 侧拼路径会错
  // 多根工作区里同一路径可能出现两次，去重后排序，保证结果稳定、可复现
  const files = Array.from(new Set(found.map((p) => p.split('\\').join('/')))).sort()
  const truncated = files.length > safeLimit
  return { files: truncated ? files.slice(0, safeLimit) : files, truncated }
}
