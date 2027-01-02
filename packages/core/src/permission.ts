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

import {
  effectivePolicyModes,
  mustAlwaysAsk,
  policyAllowsTool,
  sensitivePathReason,
  terminalCommandSensitiveReason,
  type Policy,
  type Risk,
  type ToolName,
} from '@vibecoding/protocol'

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
  /** 企业管理策略（由壳读取、Core 裁决）；未提供时保持原有规则 */
  policy?: Policy
  /** 策略来源说明（仅展示） */
  policySource?: string
  /** 策略文件实际路径，用于保护该文件不被 Agent 改写 */
  policyPath?: string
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
    this.policy = options.policy
    this.policySource = options.policySource
    this.policyPath = options.policyPath
  }

  private policy: Policy | undefined
  private policySource: string | undefined
  private policyPath: string | undefined

  /** 热更新：同一轮里正在执行的工具调用也要立即使用最新策略 */
  setPolicy(policy: Policy | undefined, policySource?: string, policyPath?: string): void {
    this.policy = policy
    this.policySource = policySource
    this.policyPath = policyPath
  }

  setMode(mode: PermissionMode): void {
    this.mode = mode
  }

  getMode(): PermissionMode {
    return this.mode
  }

  /** 用户在审批 UI 里选了"本轮同类操作都放行" */
  approveForTurn(turnId: string, tool: ToolName, risk: Risk): void {
    // 硬编码不可放行项与终端命令都不能批量放行：终端是任意代码执行入口，必须逐条确认
    if (mustAlwaysAsk(risk) || tool === 'run_terminal') return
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

  /** 策略文件本身（工作区默认位置或显式来源）是受保护配置，不允许 Agent 写入 */
  private isPolicyFile(rawPath: string): boolean {
    const normalized = normalizePath(rawPath)
    if (normalized === '.vibecoding/policy.json' || normalized.endsWith('/.vibecoding/policy.json')) {
      return true
    }
    if (this.policyPath === undefined) return false
    const resolved = resolveWorkspacePath(rawPath, this.roots)
    return (
      resolved.ok &&
      normalizePath(resolved.path) === normalizePath(this.policyPath)
    )
  }

  evaluate(input: PermissionInput): Verdict {
    const { tool, risk, args } = input

    // 换轮即清空：不能只在「新的一轮来放行」时才清。
    // 否则上一轮的批量放行会悄悄延续到下一轮——测试里就是这么抓住的。
    if (this.turnId !== input.turnId) {
      this.turnId = input.turnId
      this.turnApprovals.clear()
    }

    // ⓪ 企业策略：工具与执行模式必须被允许。策略只能收紧，不能放宽下面的硬规则。
    if (!policyAllowsTool(this.policy, tool)) {
      return {
        action: 'deny',
        ruleHits: ['policy:tool'],
        reason: `企业策略禁止使用工具：${tool}`,
      }
    }
    if (!effectivePolicyModes(this.policy).includes(this.mode)) {
      return {
        action: 'deny',
        ruleHits: ['policy:mode'],
        reason: `企业策略禁止当前执行模式：${this.mode}`,
      }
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
      const reason = sensitivePathReason(value, this.policy?.sensitivePaths)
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
      const sensitiveReason = terminalCommandSensitiveReason(
        args.command,
        this.policy?.sensitivePaths,
      )
      if (sensitiveReason !== undefined) {
        return {
          action: 'deny',
          ruleHits: ['command:sensitive-path'],
          reason: `命令直接引用了敏感路径（${sensitiveReason}），已拒绝执行（敏感路径不参与读取/检索/索引）`,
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

    // ③' 策略文件不可由 Agent 改写：工作区策略若被 Agent 改掉，下一轮就能自我提权。
    if (risk === 'write' && typeof args.path === 'string' && this.isPolicyFile(args.path)) {
      return {
        action: 'deny',
        ruleHits: ['policy:file-write'],
        reason: '企业策略文件不允许由 Agent 改写',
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

    // ⑥' 终端命令逐条确认：静态扫描只是第一层，不能因为 yolo / 本轮批量放行就跳过人工确认
    if (tool === 'run_terminal' && risk === 'execute') {
      return {
        action: 'ask',
        ruleHits: ['terminal:per-command'],
        forceAskReason: '终端命令可能读写任意文件或泄露环境信息，每次都必须人工确认（不受执行模式与本轮批量放行影响）',
      }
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
