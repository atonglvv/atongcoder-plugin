// 终端执行的共享安全策略（Core、VS Code 壳、JetBrains 壳、MCP/命令检查共用）。
//
// 这不是 shell 沙箱：命令最终仍由系统 shell 执行，任意脚本、变量展开、别名或外部程序
// 都可能绕开静态检查。这里只做三件可验证的保守加固：
//   ① 命令里直接出现的敏感路径（含引号/转义拼接、常见大括号展开、隐藏文件 glob）拒绝；
//   ② 子进程环境去掉明显的凭据变量，避免 `env`/`printenv` 把 IDE 进程里的 key 原样吐出；
//   ③ 所有规则只看字符串，不做 I/O、不嗅探内容，便于 Core 保持纯函数。
//
// Kotlin 壳无法 import 本文件，JetBrains 侧的 TerminalSafety.kt 必须逐条镜像。

import { sensitivePathReason } from './sensitive-paths.js'

/**
 * 环境变量名是否像凭据。
 *
 * 只看名字，宁可不传给子进程也不要赌：这些值经 `env`、`printenv` 或子进程启动日志
 * 很容易出现在模型上下文里。普通变量（PATH/HOME/LANG/CI...）不在拒绝范围。
 */
const SENSITIVE_ENV_NAME_PATTERNS: readonly RegExp[] = [
  /(^|_)(API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|CREDENTIALS|AUTH_?TOKEN|SESSION_?TOKEN|COOKIE)(_|$)/i,
  /(^|_)KEY$/i,
  /(^|_)(SSH_AUTH_SOCK|SSH_AGENT_PID|GPG_AGENT_INFO|KRB5CCNAME)(_|$)/i,
  /(^|_)(DATABASE_URL|REDIS_URL|MONGO_URL|MONGODB_URI|SENTRY_DSN)$/i,
]

/** 判断环境变量名是否属于凭据类（大小写不敏感）。 */
export function isSensitiveEnvironmentVariable(name: string): boolean {
  return SENSITIVE_ENV_NAME_PATTERNS.some((re) => re.test(name))
}

/**
 * 收集凭据类环境变量的值，供终端输出脱敏使用（长度过滤在 redactTerminalOutput 内做）。
 * 只返回非空字符串，不修改传入对象；调用方不要把结果写入日志或持久化。
 */
export function sensitiveEnvironmentValues(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  const values = new Set<string>()
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && value !== '' && isSensitiveEnvironmentVariable(name)) values.add(value)
  }
  return [...values]
}

/**
 * 复制一份可以交给终端子进程的环境：去掉凭据类变量与 undefined。
 * 不修改传入对象；只清理名字，不读取或解析值。
 */
export function sanitizeTerminalEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (isSensitiveEnvironmentVariable(name)) continue
    out[name] = value
  }
  return out
}

const WORD_BREAK = new Set([' ', '\t', '\r', '\n', '|', '&', ';', '<', '>', '(', ')', '`'])

/** 去掉 shell 引号/转义，按 shell 词法切词；保留大括号、方括号与 `$` 供后续模式检查。 */
function shellWords(command: string): string[] {
  const words: string[] = []
  let current = ''
  let active = false
  let quote: "'" | '"' | undefined
  let i = 0
  const flush = (): void => {
    if (active) words.push(current)
    current = ''
    active = false
  }
  while (i < command.length) {
    const ch = command[i] ?? ''
    if (quote === "'") {
      if (ch === "'") quote = undefined
      else current += ch
      active = true
      i++
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = undefined
        i++
      } else if (ch === '\\' && i + 1 < command.length && '"\\$`'.includes(command[i + 1] ?? '')) {
        current += command[i + 1]
        i += 2
      } else {
        current += ch
        i++
      }
      active = true
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      active = true
      i++
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[i + 1]
      active = true
      i += 2
      continue
    }
    if (WORD_BREAK.has(ch)) {
      flush()
      i++
      continue
    }
    current += ch
    active = true
    i++
  }
  flush()
  return words
}

/** 旧式/宽松分词：只用于补充引号内部的命令替换、Python 字符串等片段。 */
function looseTokens(command: string): string[] {
  return command.split(/[\s"'`=|&;<>()[\]{},]+/).filter(Boolean)
}

/** 展开简单的 shell 大括号列表（`{env,env.local}`），有结果数上限，防止恶意嵌套膨胀。 */
function expandBraces(word: string, limit = 64): string[] {
  const open = word.indexOf('{')
  if (open < 0) return [word]
  let depth = 0
  let close = -1
  const commas: number[] = []
  for (let i = open; i < word.length; i++) {
    const ch = word[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        close = i
        break
      }
    } else if (ch === ',' && depth === 1) commas.push(i)
  }
  if (close < 0 || commas.length === 0) return [word]
  const prefix = word.slice(0, open)
  const suffix = word.slice(close + 1)
  const body = word.slice(open + 1, close)
  const parts: string[] = []
  let start = 0
  for (const comma of commas) {
    // comma 是整词下标，body 从 open+1 开始
    const at = comma - (open + 1)
    parts.push(body.slice(start, at))
    start = at + 1
  }
  parts.push(body.slice(start))
  const out: string[] = []
  for (const part of parts) {
    for (const variant of expandBraces(prefix + part + suffix, limit)) {
      out.push(variant)
      if (out.length >= limit) return out
    }
  }
  return out
}

function hasHiddenGlob(word: string): boolean {
  return word
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) => /^\.[^/]*[*?\[]/.test(segment))
}

function hasKeyGlob(word: string): boolean {
  const base = word.replace(/\\/g, '/').split('/').pop() ?? ''
  return /^id_[*?\[]/i.test(base)
}

function tokenSensitiveReason(
  token: string,
  extraPaths?: readonly string[],
): string | undefined {
  const trimmed = token.replace(/[.,:;!?]+$/, '')
  if (trimmed === '') return undefined
  const direct = sensitivePathReason(trimmed, extraPaths)
  if (direct !== undefined) return direct
  if (hasHiddenGlob(trimmed)) return '敏感路径隐藏文件模式'
  if (hasKeyGlob(trimmed)) return '敏感文件模式 id_*'
  return undefined
}

/**
 * 终端命令是否直接引用敏感路径；命中时返回可展示原因。
 *
 * 支持：单/双引号包裹、反斜杠转义、相邻引号拼接（`.e"n"v`）、简单大括号展开、
 * 隐藏文件 glob（`.*` / `.e*`）、`id_*` 模式，以及引号内部/命令替换/脚本字符串中的直接路径。
 * **不支持也不声称支持**：变量拼接（`f=.e; cat ${f}nv`）、base64/编码、别名、shell 函数、
 * 外部程序间接读取；要真正隔离必须使用操作系统级沙箱。
 */
export function terminalCommandSensitiveReason(
  command: string,
  extraPaths?: readonly string[],
): string | undefined {
  for (const word of shellWords(command)) {
    for (const variant of expandBraces(word)) {
      const reason = tokenSensitiveReason(variant, extraPaths)
      if (reason !== undefined) return reason
      // `--file=.env` / `FOO=.env`：检查赋值等号右侧，避免只看整词漏掉
      let eq = variant.indexOf('=')
      while (eq >= 0) {
        const value = variant.slice(eq + 1)
        const valueReason = tokenSensitiveReason(value, extraPaths)
        if (valueReason !== undefined) return valueReason
        eq = variant.indexOf('=', eq + 1)
      }
    }
  }
  for (const token of looseTokens(command)) {
    const reason = tokenSensitiveReason(token, extraPaths)
    if (reason !== undefined) return reason
  }
  return undefined
}

/** 便捷判定：终端命令是否直接引用敏感路径。 */
export function isTerminalCommandSensitive(
  command: string,
  extraPaths?: readonly string[],
): boolean {
  return terminalCommandSensitiveReason(command, extraPaths) !== undefined
}
