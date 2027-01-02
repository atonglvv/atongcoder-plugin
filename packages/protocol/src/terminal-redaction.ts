// 终端输出的展示级脱敏（纯字符串处理，不做 I/O、不解析真实密钥格式）。
//
// 这不是 DLP：只识别常见凭据形态与调用方明确告知的已知凭据值，无法覆盖任意编码、
// 自定义格式、分片输出或命令自己做的变换。脱敏必须在截断之前做：先截断可能把模式
// 切成半截，反而漏掉本可识别的凭据。Kotlin 壳的 TerminalSafety.kt 需逐条镜像。

export const TERMINAL_REDACTED = '[REDACTED]'
const REDACTED_PRIVATE_KEY = '[REDACTED PRIVATE KEY]'

/** 已知凭据值的最小长度：太短的值（如 "x"）替换会把正常输出全毁掉。 */
export const MIN_KNOWN_SECRET_LENGTH = 8

export interface TerminalRedactionResult {
  text: string
  redacted: boolean
}

export interface TerminalRedactionOptions {
  /** 调用方已知的凭据值（例如已清洗掉的敏感环境变量值），长度不足 8 的忽略 */
  knownSecrets?: readonly string[]
}

// PEM 私钥块：到 END 为止；输出被截断导致没有 END 时，从 BEGIN 一直脱敏到文本末尾。
const PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g

// URL 里的 user:password@：保留用户名，只抹掉密码部分。
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi

// Authorization: Bearer/Basic/Token xxx
const AUTH_HEADER = /\b((?:Proxy-)?Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s"',;]+/gi

// 没有头部的独立 Bearer xxx（常见于日志里打印的请求头）。
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi

// key=value / key: value；允许 JSON 引号与变量名前缀（DEEPSEEK_API_KEY=...）。
const KEY_VALUE =
  /((?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|session[_-]?token|secret|token|password|passwd|pwd|passphrase|credentials?)\b["']?\s*[:=]\s*["']?)(?!\[REDACTED(?:\s+PRIVATE KEY)?\])([^"'\s,;}\]]+)/gi

const JWT = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g

// 常见凭据前缀：保守要求足够长的随机部分，避免把普通英文单词当成密钥。
const TOKEN_PREFIX =
  /(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{20,}|pypi-Ag[A-Za-z0-9_-]{20,})/g

/**
 * 对终端输出做模式脱敏，并额外抹掉调用方提供的已知凭据值。
 *
 * 返回 `redacted` 表示至少发生过一次替换；为空文本时保持原样、不标红。
 * 不保证能识别所有凭据，也不修改截断/字节统计逻辑——调用方仍需在结果中如实说明。
 */
export function redactTerminalOutput(
  text: string,
  options: TerminalRedactionOptions = {},
): TerminalRedactionResult {
  const original = text
  let out = text

  // 已知值优先处理，且先长后短：避免短值先替换后把长值切碎。
  const secrets = [...new Set(options.knownSecrets ?? [])]
    .filter((secret) => secret.length >= MIN_KNOWN_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length)
  for (const secret of secrets) {
    out = out.split(secret).join(TERMINAL_REDACTED)
  }

  out = out.replace(PRIVATE_KEY, REDACTED_PRIVATE_KEY)
  out = out.replace(URL_CREDENTIALS, (_m, scheme: string, user: string) => {
    return `${scheme}${user}:[REDACTED]@`
  })
  out = out.replace(AUTH_HEADER, `$1${TERMINAL_REDACTED}`)
  out = out.replace(BEARER, `Bearer ${TERMINAL_REDACTED}`)
  out = out.replace(KEY_VALUE, `$1${TERMINAL_REDACTED}`)
  out = out.replace(JWT, TERMINAL_REDACTED)
  out = out.replace(TOKEN_PREFIX, TERMINAL_REDACTED)

  return { text: out, redacted: out !== original }
}
