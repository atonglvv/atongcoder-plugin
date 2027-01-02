// 敏感路径的统一策略（Core、MCP、VS Code 壳、JetBrains 壳共用同一组默认规则）。
//
// 设计原则：
//   ① 默认拒绝：秘密文件不进入模型上下文、不被读取、不被索引/检索，也不允许 Agent 写入。
//      用户仍可在 IDE 里手动编辑这些文件；这里限制的是 Agent/MCP 的访问面。
//   ② 只看路径、不读内容：Core 不碰 fs，壳与 MCP 也只依据路径名执行，不尝试嗅探内容。
//   ③ 宁可保守：规则覆盖常见的环境变量、私钥、云凭据目录与包管理器令牌文件。
//   ④ Kotlin 壳无法 import 本文件，SensitivePaths.kt 必须逐条镜像这些规则；
//      两端测试都使用同一组代表性路径，防止规则漂移。

/** 任一段命中即拒绝的目录名；多段规则用于 `.config/gcloud` 这类凭据目录。 */
export const SENSITIVE_DIRECTORY_SEGMENTS: readonly (readonly string[])[] = Object.freeze([
  Object.freeze(['.git']),
  Object.freeze(['.hg']),
  Object.freeze(['.svn']),
  Object.freeze(['.ssh']),
  Object.freeze(['.aws']),
  Object.freeze(['.azure']),
  Object.freeze(['.gnupg']),
  Object.freeze(['.kube']),
  Object.freeze(['.docker']),
  Object.freeze(['.terraform']),
  Object.freeze(['.1password']),
  Object.freeze(['.bitwarden']),
  Object.freeze(['.password-store']),
  Object.freeze(['.config', 'gcloud']),
  Object.freeze(['.config', 'gh']),
])

/** 完整的敏感文件名（整段 basename 精确匹配，大小写不敏感）。 */
export const SENSITIVE_FILE_NAMES: readonly string[] = Object.freeze([
  '.env',
  '.envrc',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  '.pgpass',
  '.my.cnf',
  'credentials.json',
  'secrets.json',
  'auth.json',
  'token.json',
])

/** 敏感文件后缀（basename 以此结尾，大小写不敏感）。 */
export const SENSITIVE_FILE_SUFFIXES: readonly string[] = Object.freeze([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.p8',
  '.ppk',
  '.kdbx',
])

/** 需要按模式匹配的敏感文件名（全部大小写不敏感）。 */
const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = Object.freeze([
  /^\.env\..+$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/,
  /^service-account.*\.json$/,
])

/** 供影子仓库 checkpoint 使用的 Git excludes 路径模式（与上面的规则对应）。 */
export const SENSITIVE_CHECKPOINT_GLOBS: readonly string[] = Object.freeze([
  ...SENSITIVE_DIRECTORY_SEGMENTS.map((parts) => `**/${parts.join('/')}/**`),
  ...SENSITIVE_FILE_NAMES.map((name) => `**/${name}`),
  ...SENSITIVE_FILE_SUFFIXES.map((suffix) => `**/*${suffix}`),
  '**/.env.*',
  '**/id_rsa',
  '**/id_rsa.pub',
  '**/id_dsa',
  '**/id_dsa.pub',
  '**/id_ecdsa',
  '**/id_ecdsa.pub',
  '**/id_ed25519',
  '**/id_ed25519.pub',
  '**/service-account*.json',
])

function pathSegments(input: string): string[] {
  return input
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .map((segment) => segment.toLowerCase())
}

function extraSequences(extraPaths: readonly string[] | undefined): string[][] {
  if (extraPaths === undefined) return []
  const sequences: string[][] = []
  for (const raw of extraPaths) {
    const sequence = pathSegments(raw)
    // 空规则不匹配任何路径；loader 已拒绝空字符串，这里再守一层
    if (sequence.length > 0) sequences.push(sequence)
  }
  return sequences
}

function containsSequence(segments: readonly string[], sequence: readonly string[]): boolean {
  if (sequence.length === 0 || segments.length < sequence.length) return false
  for (let i = 0; i <= segments.length - sequence.length; i++) {
    let ok = true
    for (let j = 0; j < sequence.length; j++) {
      if (segments[i + j] !== sequence[j]) {
        ok = false
        break
      }
    }
    if (ok) return true
  }
  return false
}

/**
 * 判断路径是否命中敏感策略；命中时返回可展示的原因，否则返回 undefined。
 * 接受相对路径、绝对路径与带 `..` 的路径；不访问文件系统。
 */
export function sensitivePathReason(
  input: string,
  extraPaths?: readonly string[],
): string | undefined {
  const segments = pathSegments(input)
  if (segments.length === 0) return undefined
  const base = segments[segments.length - 1] ?? ''

  // 企业管理策略追加的路径与内置规则同等对待：命中即拒绝，yolo/审批都不能豁免。
  for (const sequence of extraSequences(extraPaths)) {
    if (containsSequence(segments, sequence)) return `策略敏感路径 ${sequence.join('/')}`
  }

  for (const sequence of SENSITIVE_DIRECTORY_SEGMENTS) {
    if (containsSequence(segments, sequence)) {
      return `敏感目录 ${sequence.join('/')}`
    }
  }

  if (SENSITIVE_FILE_NAMES.includes(base)) {
    return `敏感文件 ${base}`
  }
  for (const suffix of SENSITIVE_FILE_SUFFIXES) {
    if (base.endsWith(suffix)) return `敏感文件类型 ${suffix}`
  }
  for (const pattern of SENSITIVE_FILE_PATTERNS) {
    if (pattern.test(base)) return `敏感文件 ${base}`
  }
  return undefined
}

/** 便捷判定：命中敏感路径策略。 */
export function isSensitivePath(input: string, extraPaths?: readonly string[]): boolean {
  return sensitivePathReason(input, extraPaths) !== undefined
}
