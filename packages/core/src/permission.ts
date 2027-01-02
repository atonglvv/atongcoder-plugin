// 权限判定：Agent 每一次工具调用都要先过这里。
//
// 为什么这是一个独立的纯模块（不碰 fs、不发 IPC）：
//   ① 它是"会误删用户文件"那条红线的实现，必须能被穷举测试，不能夹在 I/O 里
//   ② 判定结果要能被 UI 原样解释（ruleHits 就是"为什么拦你"），
//      所以判定与"要不要弹窗"必须分开
//
// 三条不可协商的规则（ADR-0003）：
//   ① destructive 永远询问，不受 mode / 配置影响
//   ② 路径必须落在工作区根内，且词法解析后再比较（`a/../../etc/passwd` 不给过）
//   ③ 拒绝要给出可展示的理由，不能只是 false

import { mustAlwaysAsk, sensitivePathReason, type Risk, type ToolName } from '@vibecoding/protocol'

/** 执行模式：计划先行 / 逐步确认 / 全自动（ADR-0003） */
export type PermissionMode = 'plan' | 'act' | 'yolo'

export interface PermissionInput {
  tool: ToolName
  risk: Risk
  args: Record<string, unknown>
  turnId: string
}

export type Verdict =
  | { action: 'allow'; reason: string }
  | { action: 'ask'; ruleHits: string[]; forceAskReason?: string }
  | { action: 'deny'; ruleHits: string[]; reason: string }

export interface PermissionOptions {
  /** 工作区根（可多个：多根工作区）。相对路径以第一个根为基准 */
  workspaceRoots: string[]
  mode: PermissionMode
}

/** 命中即拒绝：写入这些位置没有正当理由，且一次误写就可能毁掉仓库 */
const DENY_WRITE_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['git-internals', /(^|\/)\.git\//],
]

/** 命中就单独询问（即使 yolo）：用户几乎不会希望 Agent 悄悄改这些 */
const ASK_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['ci-workflow', /(^|\/)\.github\/workflows\//],
  ['lockfile', /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock)$/],
]

/** 终端命令里是否直接提到敏感路径；这是尽力而为的防线，不是 shell 沙箱。 */
function commandMentionsSensitivePath(command: string): boolean {
  if (/(^|[\s"'=])(?:\.env\*|\.ssh\*|\.aws\*)/i.test(command)) return true
  const tokens = command.split(/[\s"'`=|&;<>()[\]{},]+/).filter(Boolean)
  for (const token of tokens) {
    if (sensitivePathReason(token) !== undefined) return true
    // 去掉参数尾部标点，避免 `cat .env;` / `cat .env)` 这类写法漏网
    const clean = token.replace(/[.,:;!?]+$/, '')
    if (clean !== token && sensitivePathReason(clean) !== undefined) return true
  }
  return false
}

/** 终端命令黑名单：命中直接拒绝，不给"改一改再试"的机会 */
const DENY_COMMANDS: ReadonlyArray<readonly [string, RegExp]> = [
  ['rm-rf-root', /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~|\$HOME)(\s|$)/],
  ['git-hard-reset', /\bgit\s+reset\s+--hard\b/],
  ['git-clean-force', /\bgit\s+clean\s+-[a-zA-Z]*[fdx]/],
  ['git-push-force', /\bgit\s+push\b[^\n]*\s(--force|-f)\b/],
  ['pipe-to-shell', /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|k)?sh\b/],
  ['disk-write', /\b(mkfs(\.\w+)?|dd)\s+[^\n]*\bof=\/dev\//],
  ['chmod-root-recursive', /\bchmod\s+-R\s+7{3}\s+\//],
  ['fork-bomb', /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/],
]

/** 把路径统一成"正斜杠 + 词法归一"的形式，供跨平台比较 */
export function normalizePath(p: string): string {
  const unified = p.replace(/\\/g, '/')
  const absolute = unified.startsWith('/') || /^[A-Za-z]:\//.test(unified)
  const segments: string[] = []
  for (const part of unified.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      // 绝对路径的 `..` 在根处夹平（和 POSIX 一致：/repo/../../etc 就是 /etc）；
      // 相对路径越过的 `..` 保留下来，让后面的"是否在根内"检查自然失败
      if (segments.length === 0) {
        if (!absolute) segments.push('..')
      } else if (segments[segments.length - 1] === '..') {
        segments.push('..')
      } else {
        segments.pop()
      }
      continue
    }
    segments.push(part)
  }
  const head = absolute ? '/' : ''
  const tail = segments.join('/')
  // Windows 盘符保留在首段里（C:/... → 首段 "C:"）
  const joined = `${head}${tail}`
  // 相对路径归一后可能什么都不剩（"." 就是工作区根本身）。
  // 这里绝不能折成 "/"——那会把"当前目录"悄悄变成文件系统根，
  // 于是相对路径 "." 会被判成"逃出工作区"（曾是真实 bug）。
  if (joined === '') return absolute ? '/' : '.'
  return joined.replace(/\/$/, '') || '/'
}

function isInside(child: string, parent: string): boolean {
  const c = normalizePath(child).toLowerCase()
  const p = normalizePath(parent).toLowerCase()
  if (c === p) return true
  return c.startsWith(p.endsWith('/') ? p : `${p}/`)
}

export interface ResolvedPath {
  ok: boolean
  /** 归一化后的绝对路径（可展示给用户） */
  path: string
  reason?: string
}

/** 把工具传入的 path 解析到工作区内；逃逸则 ok=false */
export function resolveWorkspacePath(rawPath: string | undefined, roots: string[]): ResolvedPath {
  const root = roots[0]
  if (!root) return { ok: false, path: '', reason: '没有工作区根，拒绝任何文件访问' }
  const raw = (rawPath ?? '').trim()
  if (raw === '') return { ok: true, path: normalizePath(root) }

  const normalizedRaw = normalizePath(raw)
  const absolute = normalizedRaw.startsWith('/') || /^[A-Za-z]:\//.test(normalizedRaw)
  const candidate = absolute ? normalizedRaw : `${normalizePath(root)}/${normalizedRaw}`
  const resolved = normalizePath(candidate)

  if (!roots.some((r) => isInside(resolved, r))) {
    return {
      ok: false,
      path: resolved,
      reason: `路径 ${resolved} 不在工作区内（根：${roots.map(normalizePath).join(', ')}）`,
    }
  }
  return { ok: true, path: resolved }
}

export class PermissionEngine {
  private readonly roots: string[]
  private mode: PermissionMode
  /** 本轮已被"全部放行"的 (tool, risk) 组合；换轮即清空 */
  private turnId: string | undefined
  private readonly turnApprovals = new Set<string>()

  constructor(options: PermissionOptions) {
    this.roots = options.workspaceRoots.map(normalizePath)
    this.mode = options.mode
  }

  setMode(mode: PermissionMode): void {
    this.mode = mode
  }

  getMode(): PermissionMode {
    return this.mode
  }

  /** 用户在审批 UI 里选了"本轮同类操作都放行" */
  approveForTurn(turnId: string, tool: ToolName, risk: Risk): void {
    if (mustAlwaysAsk(risk)) return // 硬编码不可放行项，批量放行也不能覆盖
    if (this.turnId !== turnId) {
      this.turnId = turnId
      this.turnApprovals.clear()
    }
    this.turnApprovals.add(`${tool}:${risk}`)
  }

  resetTurn(): void {
    this.turnId = undefined
    this.turnApprovals.clear()
  }

  /** 给工具层用：把路径解析成"工作区内的绝对路径"（越界时 ok=false） */
  resolvePath(rawPath: string | undefined): ResolvedPath {
    return resolveWorkspacePath(rawPath, this.roots)
  }

  evaluate(input: PermissionInput): Verdict {
    const { tool, risk, args } = input

    // 换轮即清空：不能只在「新的一轮来放行」时才清。
    // 否则上一轮的批量放行会悄悄延续到下一轮——测试里就是这么抓住的。
    if (this.turnId !== input.turnId) {
      this.turnId = input.turnId
      this.turnApprovals.clear()
    }

    // ① 路径逃逸：任何带 path 的工具都先过这一关
    if (typeof args.path === 'string' || risk === 'read' || risk === 'write') {
      const resolved = resolveWorkspacePath(
        typeof args.path === 'string' ? args.path : undefined,
        this.roots,
      )
      if (!resolved.ok) {
        return {
          action: 'deny',
          ruleHits: ['path-escape'],
          reason: resolved.reason ?? '路径不在工作区内',
        }
      }
    }

    // ①'' 敏感路径：环境变量、私钥、凭据目录与 VCS 内部元数据统一拒绝。
    // 必须早于「敏感目标询问」与 mode 判断——yolo 也不能放行，没有审批豁免。
    const sensitiveHits: string[] = []
    const checkSensitive = (value: unknown): void => {
      if (typeof value !== 'string' || value.trim() === '') return
      const reason = sensitivePathReason(value)
      if (reason !== undefined) sensitiveHits.push(`sensitive:${reason}`)
    }
    checkSensitive(args.path)
    checkSensitive(args.cwd)
    if (Array.isArray(args.paths)) {
      for (const item of args.paths) checkSensitive(item)
    }
    if (sensitiveHits.length > 0) {
      return {
        action: 'deny',
        ruleHits: [...new Set(sensitiveHits)],
        reason: `敏感路径禁止访问：${[...new Set(sensitiveHits)].map((h) => h.slice('sensitive:'.length)).join('; ')}`,
      }
    }

    // 诊断的 paths 数组也必须逐个留在工作区内（不能借诊断接口探测外部路径）
    if (Array.isArray(args.paths)) {
      for (const item of args.paths) {
        if (typeof item !== 'string') continue
        const resolved = resolveWorkspacePath(item, this.roots)
        if (!resolved.ok) {
          return {
            action: 'deny',
            ruleHits: ['path-escape'],
            reason: resolved.reason ?? '路径不在工作区内',
          }
        }
      }
    }

    // ①' 终端的工作目录同样必须在工作区内：cwd 逃出去等于绕过路径限制去跑命令
    if (typeof args.cwd === 'string' && args.cwd.trim() !== '') {
      const resolvedCwd = resolveWorkspacePath(args.cwd, this.roots)
      if (!resolvedCwd.ok) {
        return {
          action: 'deny',
          ruleHits: ['cwd-escape'],
          reason: resolvedCwd.reason ?? '工作目录不在工作区内',
        }
      }
    }

    // ② 终端黑名单：命中就是拒绝（不是询问——这类命令没有"再想想"的正当场景）
    if (typeof args.command === 'string') {
      const hits = DENY_COMMANDS.filter(([, re]) => re.test(args.command as string)).map(
        ([name]) => `command:${name}`,
      )
      if (hits.length > 0) {
        return { action: 'deny', ruleHits: hits, reason: `命令命中黑名单：${hits.join(', ')}` }
      }
      if (commandMentionsSensitivePath(args.command)) {
        return {
          action: 'deny',
          ruleHits: ['command:sensitive-path'],
          reason: '命令直接引用了敏感路径，已拒绝执行（敏感路径不参与读取/检索/索引）',
        }
      }
    }

    const target = typeof args.path === 'string' ? normalizePath(args.path) : undefined

    // ③ 写入禁区
    if (risk === 'write' && target) {
      const hits = DENY_WRITE_PATTERNS.filter(([, re]) => re.test(target)).map(([n]) => `write:${n}`)
      if (hits.length > 0) {
        return { action: 'deny', ruleHits: hits, reason: `不允许写入：${hits.join(', ')}` }
      }
    }

    // ④ destructive 永远询问（ADR-0003 硬约束，mode 不参与判断）
    if (mustAlwaysAsk(risk)) {
      return {
        action: 'ask',
        ruleHits: [],
        forceAskReason: 'destructive 操作永远需要人工确认（不受执行模式影响）',
      }
    }

    // ⑤ 敏感目标：即使 yolo 也单独问一次
    if (target) {
      const hits = ASK_PATTERNS.filter(([, re]) => re.test(target)).map(([n]) => `sensitive:${n}`)
      if (hits.length > 0) return { action: 'ask', ruleHits: hits }
    }

    // ⑥ plan 模式只读：说得再好听也先别落盘
    if (this.mode === 'plan' && risk !== 'read') {
      return { action: 'deny', ruleHits: ['plan-mode'], reason: 'plan 模式不执行写/执行类操作' }
    }

    // ⑦ 本轮已批量放行
    if (this.turnApprovals.has(`${tool}:${risk}`)) {
      return { action: 'allow', reason: '本轮已放行同类操作' }
    }

    // ⑧ 只读直接放行；全自动模式放行非 destructive；其余询问
    if (risk === 'read') return { action: 'allow', reason: '只读操作' }
    if (this.mode === 'yolo') return { action: 'allow', reason: 'yolo 模式' }

    return { action: 'ask', ruleHits: [] }
  }
}
