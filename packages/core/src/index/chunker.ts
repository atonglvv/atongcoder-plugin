// chunker.ts — 把源文件切成"符号块"（L1 索引的切分器）
//
// 设计取舍：这里**不做真正的语法解析**。
// 理由：Core 不许引原生模块，PSI/ast 都在 IDE 里，而索引需要在两个壳上一致地工作；
// 用「按行正则找声明头 + 花括号/缩进配对找结尾」对 8 种语言够用，
// 代价是：① 宏/模板字符串里带大括号会让块结尾偏；② 一行里写两个符号只认第一个。
// 这两条在文档里写清楚，不假装它是解析器。

export type SymbolKind =
  | 'function'
  | 'class'
  | 'method'
  | 'interface'
  | 'type'
  | 'const'
  | 'enum'
  | 'module'

export interface SymbolChunk {
  name: string
  kind: SymbolKind
  /** 1-based，含 */
  startLine: number
  /** 1-based，含 */
  endLine: number
  /** 块正文（受 maxChunkLines 截断） */
  text: string
  /** 紧邻声明上方的注释（JSDoc/KDoc/行注释），只用于检索线索，不改变 startLine */
  doc?: string
}

interface Decl {
  name: string
  kind: SymbolKind
  /** 若为 true，块结尾靠花括号配对（否则靠下一符号/文件尾） */
  brace: boolean
  /** 仅 python：靠缩进判断结尾 */
  indent?: boolean
}

const EXT_LANG: Record<string, string> = {
  ts: 'ts',
  tsx: 'ts',
  mts: 'ts',
  cts: 'ts',
  js: 'js',
  jsx: 'js',
  mjs: 'js',
  cjs: 'js',
  kt: 'kotlin',
  kts: 'kotlin',
  java: 'java',
  py: 'python',
  go: 'go',
  rs: 'rust',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  swift: 'swift',
  scala: 'scala',
}

/** 只索引这些语言；其它文件退化成"整文件一个 module 块" */
export function langOf(path: string): string | undefined {
  const dot = path.lastIndexOf('.')
  if (dot < 0) return undefined
  return EXT_LANG[path.slice(dot + 1).toLowerCase()]
}

/** 该扩展名是否值得进索引（二进制/资源/锁文件一律不进） */
export const INDEXABLE_EXTENSIONS = Object.keys(EXT_LANG)

const IDENT = '[A-Za-z_$][A-Za-z0-9_$]*'

function declFor(lang: string, line: string): Decl | undefined {
  const t = line.trim()
  if (t === '' || t.startsWith('//') || t.startsWith('#') || t.startsWith('*')) return undefined

  switch (lang) {
    case 'ts':
    case 'js': {
      // function foo( / async function foo( / export default function foo(
      let m = new RegExp(`\\b(?:async\\s+)?function\\s*\\*?\\s*(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'function', brace: true }
      // const foo = (…) => / export const foo = async (…)
      m = new RegExp(`\\b(?:export\\s+)?(?:const|let)\\s+(${IDENT})\\s*(?::[^=]+)?=\\s*(?:async\\s*)?(?:\\(|function\\b)`).exec(t)
      if (m) return { name: m[1]!, kind: 'function', brace: true }
      // const FOO = 1（全大写常量：接口/枚举值这类东西，值得能被搜到）
      m = new RegExp(`\\b(?:export\\s+)?const\\s+([A-Z][A-Z0-9_]{2,})\\b`).exec(t)
      if (m) return { name: m[1]!, kind: 'const', brace: false }
      m = new RegExp(`\\bclass\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'class', brace: true }
      m = new RegExp(`\\binterface\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'interface', brace: true }
      m = new RegExp(`\\btype\\s+(${IDENT})\\s*(?:<[^>]*>)?\\s*=`).exec(t)
      if (m) return { name: m[1]!, kind: 'type', brace: true }
      m = new RegExp(`\\b(?:const\\s+)?enum\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'enum', brace: true }
      return undefined
    }
    case 'kotlin': {
      let m = new RegExp(`\\bfun\\s+(?:<[^>]*>\\s*)?(?:(?:${IDENT})\\.)?(${IDENT})\\s*\\(`).exec(t)
      if (m) {
        const isLocal = t.startsWith('fun ') && line.length > 0 && line !== t
        return { name: m[1]!, kind: isLocal ? 'function' : 'method', brace: true }
      }
      m = new RegExp(`\\b(?:data\\s+|sealed\\s+|abstract\\s+|open\\s+|inner\\s+|value\\s+)*class\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'class', brace: true }
      m = new RegExp(`\\binterface\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'interface', brace: true }
      m = new RegExp(`\\bobject\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'module', brace: true }
      m = new RegExp(`\\benum\\s+class\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'enum', brace: true }
      return undefined
    }
    case 'java':
    case 'csharp': {
      let m = new RegExp(`\\bclass\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'class', brace: true }
      m = new RegExp(`\\binterface\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'interface', brace: true }
      m = new RegExp(`\\benum\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'enum', brace: true }
      m = new RegExp(`(?:(?:public|private|protected|static|final|synchronized|override|async|internal)\\s+)+(?:<[^>]*>\\s*)?(?:[\\w<>\\[\\],.?]+\\s+)?(${IDENT})\\s*\\(`).exec(t)
      if (m) return { name: m[1]!, kind: 'method', brace: true }
      return undefined
    }
    case 'python': {
      let m = new RegExp(`^\\s*(?:async\\s+)?def\\s+(${IDENT})\\s*\\(`).exec(line)
      if (m) return { name: m[1]!, kind: t.startsWith('def ') || t.startsWith('async def ') ? 'function' : 'method', brace: false, indent: true }
      m = new RegExp(`^\\s*class\\s+(${IDENT})`).exec(line)
      if (m) return { name: m[1]!, kind: 'class', brace: false, indent: true }
      return undefined
    }
    case 'go': {
      let m = new RegExp(`^func\\s+(?:\\([^)]*\\)\\s*)?(${IDENT})\\s*\\(`).exec(t)
      if (m) return { name: m[1]!, kind: 'function', brace: true }
      m = new RegExp(`^type\\s+(${IDENT})\\s+(?:struct|interface)\\b`).exec(t)
      if (m) return { name: m[1]!, kind: 'class', brace: true }
      return undefined
    }
    case 'rust': {
      let m = new RegExp(`\\bfn\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'function', brace: true }
      m = new RegExp(`\\b(?:struct|enum|trait)\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'class', brace: true }
      m = new RegExp(`\\bimpl(?:<[^>]*>)?\\s+(?:[\\w:<>]+\\s+for\\s+)?(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'module', brace: true }
      return undefined
    }
    case 'ruby': {
      const m = new RegExp(`^\\s*(?:def|class|module)\\s+([A-Za-z_$][A-Za-z0-9_$?!]*)`).exec(line)
      if (!m) return undefined
      const kind: SymbolKind = t.startsWith('class') ? 'class' : t.startsWith('module') ? 'module' : 'method'
      return { name: m[1]!, kind, brace: false }
    }
    case 'php': {
      const m = new RegExp(`\\b(?:function|class|interface|trait)\\s+(${IDENT})`).exec(t)
      if (!m) return undefined
      const kind: SymbolKind = t.includes('class') ? 'class' : t.includes('interface') ? 'interface' : 'function'
      return { name: m[1]!, kind, brace: true }
    }
    case 'swift':
    case 'scala': {
      let m = new RegExp(`\\bfunc\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'function', brace: true }
      m = new RegExp(`\\b(?:class|struct|enum|trait|object|protocol|interface)\\s+(${IDENT})`).exec(t)
      if (m) return { name: m[1]!, kind: 'class', brace: true }
      return undefined
    }
    default:
      return undefined
  }
}

/**
 * 从 startLine（0-based）开始数花括号，返回配对的结束行（0-based）。
 * 简化：不区分字符串/注释里的大括号——代码里 `'{'` 这种字符字面量偶尔会让结果偏一行，
 * 块仍可用（索引只需要"大致范围"），但别把它当权威语法结构用。
 */
function braceEnd(lines: readonly string[], startLine: number, maxLine: number): number {
  let depth = 0
  let sawOpen = false
  for (let i = startLine; i <= maxLine; i++) {
    const line = lines[i] ?? ''
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]
      if (ch === '{') {
        depth++
        sawOpen = true
      } else if (ch === '}') {
        depth--
        if (sawOpen && depth <= 0) return i
      }
    }
  }
  return -1
}

/** python：靠缩进判断块结尾（遇到缩进 <= 声明行的非空行即结束） */
function indentEnd(lines: readonly string[], startLine: number, maxLine: number): number {
  const head = lines[startLine] ?? ''
  const baseIndent = head.length - head.trimStart().length
  let last = startLine
  for (let i = startLine + 1; i <= maxLine; i++) {
    const line = lines[i] ?? ''
    if (line.trim() === '') continue
    const indent = line.length - line.trimStart().length
    if (indent <= baseIndent) return last
    last = i
  }
  return last
}

/** 紧贴声明上方的连续注释行；空行或代码行会截断，避免把文件头注释算到第一个符号上 */
function leadingComment(lines: readonly string[], startLine: number): string {
  const out: string[] = []
  let i = startLine - 1
  while (i >= 0) {
    const t = (lines[i] ?? '').trim()
    if (t === '') break
    const isComment =
      t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('*/') || t.startsWith('#')
    if (!isComment) break
    out.unshift(lines[i] ?? '')
    i--
  }
  return out.join('\n').trim()
}

export interface OutlineOptions {
  /** 单块最多保留多少行正文（超出的部分截断，只留头） */
  maxChunkLines?: number
  /** 单文件最多切多少块（防止巨型生成文件把索引撑爆） */
  maxChunks?: number
}

/**
 * 切出一个文件的符号块。没有识别到任何声明的文件返回空数组——
 * 调用方自己决定要不要退化成整文件块（见 code-index.ts）。
 */
export function outline(path: string, text: string, opts: OutlineOptions = {}): SymbolChunk[] {
  const lang = langOf(path)
  if (lang === undefined || text === '') return []
  const maxChunkLines = opts.maxChunkLines ?? 200
  const maxChunks = opts.maxChunks ?? 200
  const lines = text.split('\n')
  const lastLine = lines.length - 1

  const heads: Array<{ line: number; decl: Decl }> = []
  for (let i = 0; i <= lastLine; i++) {
    const decl = declFor(lang, lines[i] ?? '')
    if (decl !== undefined) heads.push({ line: i, decl })
  }

  const chunks: SymbolChunk[] = []
  for (let h = 0; h < heads.length && chunks.length < maxChunks; h++) {
    const { line: start, decl } = heads[h]!
    const nextStart = heads[h + 1]?.line ?? lastLine + 1
    let end = nextStart - 1
    if (decl.brace) {
      // 不按"下一个声明"截断：类成员本身就在父块内部，
      // 父块必须一直延伸到它自己的右花括号（子块会单独再出一份）。
      const matched = braceEnd(lines, start, lastLine)
      end = matched >= 0 ? matched : start
    } else if (decl.indent === true) {
      end = indentEnd(lines, start, lastLine)
    }
    if (end < start) end = start
    const sliced = lines.slice(start, Math.min(end + 1, start + maxChunkLines))
    const doc = leadingComment(lines, start)
    chunks.push({
      name: decl.name,
      kind: decl.kind,
      startLine: start + 1,
      endLine: end + 1,
      text: sliced.join('\n'),
      ...(doc === '' ? {} : { doc }),
    })
  }
  return chunks
}