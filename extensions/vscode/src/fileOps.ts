// 列目录 / 全文检索的实现（M1 · 工具层 1.1 的壳侧一半）。
//
// 为什么单独放一个文件、并且把 IDE 能力做成注入的 host：
//   ① 这两段逻辑最容易写错（递归、上限、隐藏文件、忽略规则），必须能在 Node 里真跑测试，
//      而不是"装个 VS Code 手工点一下看起来没问题"
//   ② 测试用真实的临时目录 + node:fs 充当 host，测的是真逻辑，不是 mock 的期望值

import {
  sensitivePathReason,
  type FsListEntry,
  type FsListResult,
  type FsSearchMatch,
  type FsSearchResult,
} from '@vibecoding/protocol'

import { GitIgnore } from './gitignore.js'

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

/** 无论用户怎么排除，这些目录都不该被"列目录"展开：它们会让结果瞬间爆掉 */
const ALWAYS_SKIP = new Set(['.git', '.hg', '.svn'])

/** 与 JetBrains 侧一致：索引/检索不进依赖与构建产物目录 */
const SKIP_DIRS = new Set(['node_modules', 'build', 'dist', '.gradle', '.idea', 'vendor', 'target'])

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
      const rel = joinRel(dir, child.name)
      // 敏感路径即使 includeHidden=true 也不列出（.env / 私钥 / 凭据目录）
      if (sensitivePathReason(rel) !== undefined) continue
      if (isHidden(child.name) && !input.includeHidden) {
        hiddenSkipped += 1
        continue
      }
      const entry: FsListEntry = { path: rel, isDirectory: child.isDirectory }
      if (!child.isDirectory && child.size !== undefined) entry.size = child.size
      entries.push(entry)
      if (child.isDirectory && depthLeft > 1) await walk(rel, depthLeft - 1)
    }
  }

  await walk(input.path, Math.max(1, input.depth))
  return { entries, truncated, hiddenSkipped }
}

interface WalkOptions {
  glob?: string
  limit: number
  includeHidden: boolean
}

/**
 * 遍历工作区并按 glob 过滤。先读目录里的 `.gitignore` 再决定是否下钻，
 * 这样被忽略的大目录不会占用 limit 名额；limit 判定发生在壳的遍历阶段。
 *
 * 说明：workspace.findFiles 的本地实现不读取 .gitignore，而 files.exclude /
 * search.exclude 的语义这里也不再应用；索引/检索统一采用 .gitignore + 内置
 * 依赖目录规则，以换取两个壳一致、可测试的枚举结果。
 */
async function walkWorkspaceFiles(
  host: FileOpsHost,
  options: WalkOptions,
): Promise<{ files: string[]; truncated: boolean }> {
  const matcher = globToRegExp(options.glob ?? '**/*')
  const files: string[] = []
  let truncated = false

  const walk = async (dir: string, rel: string, ignore: GitIgnore): Promise<void> => {
    if (truncated) return
    let children: DirEntry[]
    try {
      children = await host.readDirectory(dir)
    } catch {
      return
    }
    children.sort((a, b) => a.name.localeCompare(b.name))

    // 当前目录的 .gitignore 先加载；即使隐藏项不会返回，也要读取它
    const ignoreEntry = children.find((child) => child.name === '.gitignore' && !child.isDirectory)
    let localIgnore = ignore
    if (ignoreEntry !== undefined) {
      try {
        const text = await host.readFile(joinRel(rel, '.gitignore'))
        localIgnore = ignore.withFile(text, rel)
      } catch {
        // 读不到 ignore 文件时退回上层规则；不要让它阻断枚举
      }
    }

    for (const child of children) {
      if (truncated) return
      const childRel = joinRel(rel, child.name)
      // 敏感路径先于隐藏/忽略规则排除：不进入索引、全文检索与 glob，不消耗 limit 名额
      if (sensitivePathReason(childRel) !== undefined) continue
      if (isHidden(child.name) && !options.includeHidden) continue
      if (ALWAYS_SKIP.has(child.name) || SKIP_DIRS.has(child.name)) continue
      if (localIgnore.isIgnored(childRel, child.isDirectory)) continue
      if (child.isDirectory) {
        await walk(childRel, childRel, localIgnore)
      } else if (matcher.test(childRel)) {
        if (files.length >= options.limit) {
          truncated = true
          return
        }
        files.push(childRel)
      }
    }
  }

  await walk('', '', GitIgnore.empty())
  return { files, truncated }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 支持 `**`、`*`、`?`、字符类与 `{a,b}`；Core 现在把源码扩展名合成一个花括号 glob */
function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${globBody(glob)}$`)
}

function globBody(glob: string): string {
  let out = ''
  let i = 0
  while (i < glob.length) {
    const c = glob[i]!
    if (c === '{') {
      const close = matchingBrace(glob, i)
      if (close < 0) {
        out += '\\{'
        i += 1
      } else {
        const parts = splitAlternatives(glob.slice(i + 1, close))
        out += `(?:${parts.map((part) => globBody(part)).join('|')})`
        i = close + 1
      }
    } else if (c === '*' && glob[i + 1] === '*') {
      i += 2
      if (glob[i] === '/') {
        out += '(?:.*/)?'
        i += 1
      } else {
        out += '.*'
      }
    } else if (c === '*') {
      out += '[^/]*'
      i += 1
    } else if (c === '?') {
      out += '[^/]'
      i += 1
    } else if (c === '[') {
      const end = glob.indexOf(']', i + 1)
      if (end < 0) {
        out += '\\['
        i += 1
      } else {
        let content = glob.slice(i + 1, end)
        if (content.startsWith('!')) content = `^${content.slice(1)}`
        out += `[${content}]`
        i = end + 1
      }
    } else {
      out += escapeRegex(c)
      i += 1
    }
  }
  return out
}

function matchingBrace(glob: string, open: number): number {
  let depth = 0
  for (let i = open; i < glob.length; i++) {
    if (glob[i] === '{') depth += 1
    if (glob[i] === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function splitAlternatives(text: string): string[] {
  const parts: string[] = []
  let current = ''
  let depth = 0
  for (const c of text) {
    if (c === '{') {
      depth += 1
      current += c
    } else if (c === '}') {
      depth -= 1
      current += c
    } else if (c === ',' && depth === 0) {
      parts.push(current)
      current = ''
    } else {
      current += c
    }
  }
  parts.push(current)
  return parts.length <= 1 ? [text] : parts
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

  // 多取一条用于识别"还有更多文件"，由 search 自己决定扫描上限
  const walked = await walkWorkspaceFiles(host, {
    glob: input.glob,
    limit: MAX_FILES_SCANNED + 1,
    includeHidden: true,
  })
  const candidates = walked.files.sort()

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
 * 不再使用 workspace.findFiles：VS Code 的本地 findFiles 不读工作区 .gitignore，
 * 被忽略的 node_modules 等会先占满 glob 上限。这里由壳按 .gitignore 与内置
 * 依赖目录规则遍历，并在遍历阶段应用 limit，结果再统一成 `/` 并排序。
 */
export async function globFiles(
  host: FileOpsHost,
  pattern: string,
  limit: number,
): Promise<{ files: string[]; truncated: boolean }> {
  // Core 侧已校验 1..5000；这里再兜一层，避免调用方传 0 / 负数时多取逻辑失效
  const safeLimit = Math.max(1, Math.floor(limit))
  const walked = await walkWorkspaceFiles(host, {
    glob: pattern,
    limit: safeLimit + 1,
    includeHidden: false,
  })
  const files = Array.from(new Set(walked.files.map((p) => p.split('\\').join('/')))).sort()
  const truncated = files.length > safeLimit
  return { files: truncated ? files.slice(0, safeLimit) : files, truncated }
}
