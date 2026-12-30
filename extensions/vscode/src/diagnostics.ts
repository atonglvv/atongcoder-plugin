// IDE 诊断（`diagnostics/get`）的实现。
//
// 为什么这段逻辑单独成文件、并且 IDE 能力全走注入的 host：
//   ① 诊断最容易被"糊"出来——语言服务是异步的，随手返回空数组就是在骗 Agent
//      "你的改动没问题"。这里的等待窗口、跳过规则、截断标记都必须是能被 Node 单测
//      钉住的确定性行为，而不是"在真 IDE 里点一下看看"
//   ② 保持不 import vscode，测试用假 host 就能覆盖严重级映射、1-based 行列、
//      路径归一、code 三种形态、排序截断与"打不开就跳过"

import type { DiagnosticItem, DiagnosticsResult } from '@vibecoding/protocol'

/** 壳从 IDE 拿到的单条原始诊断：行列沿用 IDE 的 0-based，语义留给这里统一转换 */
export interface RawDiagnostic {
  /** 0-based 行号 */
  line: number
  /** 0-based 列号 */
  column: number
  /**
   * VS Code 的 DiagnosticSeverity 数值（0=Error,1=Warning,2=Information,3=Hint），
   * 也接受大写名字，方便别的壳（如 JetBrains）直接给字符串而不必对齐枚举值
   */
  severity: number | string
  message: string
  source?: string | undefined
  /** VS Code 里可能是 number / string / { value }（带 target Uri），统一转 string */
  code?: unknown
}

/** 壳提供给诊断逻辑的最小能力面（VS Code 实现见 coreClient.ts） */
export interface DiagnosticsHost {
  /**
   * 打开文档并返回它**归一化后**的工作区相对路径（`/` 分隔）。
   * 为什么要打开：只有文档被打开过，语言服务才会对它做分析。
   * 打不开（文件不存在 / 二进制 / 无权限）必须抛错，由调用方跳过该路径。
   */
  open(path: string): Promise<string>
  /** 读该路径当前已发布的诊断；入参就是 open 返回的那个归一化路径 */
  read(path: string): Promise<RawDiagnostic[]>
  /** 只为测试注入假时钟；生产走真实 setTimeout */
  sleep?(ms: number): Promise<void>
}

/** 壳侧硬上限：一次最多回 200 条，超出就按严重级排序后截断并如实标记 */
const MAX_ITEMS = 200

/** 等待语言服务出诊断的窗口：最多 3 轮、每轮 150ms */
const WAIT_ROUNDS = 3
const WAIT_MS = 150

/** 协议里的严重级，同时也是排序权重（越靠前越严重） */
const SEVERITY_ORDER: DiagnosticItem['severity'][] = ['error', 'warning', 'info', 'hint']

const RANK: Record<DiagnosticItem['severity'], number> = {
  error: 0,
  warning: 1,
  info: 2,
  hint: 3,
}

const BY_NAME: Record<string, DiagnosticItem['severity']> = {
  error: 'error',
  warning: 'warning',
  information: 'info',
  info: 'info',
  hint: 'hint',
}

/**
 * 严重级映射。
 * 认数值是因为 coreClient 直接透传 `vscode.DiagnosticSeverity`（数值枚举，API 文档里固定）；
 * 认名字是为了别的壳能直接把字符串丢进来。
 * 认不出的级别兜底成 info：宁可多回一条不重要的，也不悄悄吞掉一条诊断。
 */
export function mapSeverity(raw: number | string): DiagnosticItem['severity'] {
  if (typeof raw === 'number') return SEVERITY_ORDER[raw] ?? 'info'
  return BY_NAME[raw.trim().toLowerCase()] ?? 'info'
}

/** code 在 VS Code 里是 number | string | { value, target }，统一成协议要求的 string */
function normalizeCode(code: unknown): string | undefined {
  if (code === undefined || code === null) return undefined
  if (typeof code === 'string') return code === '' ? undefined : code
  if (typeof code === 'number') return String(code)
  if (typeof code === 'object') {
    const value = (code as { value?: unknown }).value
    if (value === undefined || value === null) return undefined
    return String(value)
  }
  return undefined
}

/** 把 IDE 的 0-based 行列、数值严重级转成协议行为 */
function toItem(path: string, raw: RawDiagnostic): DiagnosticItem {
  const item: DiagnosticItem = {
    path,
    line: raw.line + 1,
    column: raw.column + 1,
    severity: mapSeverity(raw.severity),
    message: raw.message,
  }
  // source/code 拿不到就不填：塞空串会让 Core 侧以为"IDE 说是空工具名"
  if (raw.source !== undefined && raw.source !== '') item.source = raw.source
  const code = normalizeCode(raw.code)
  if (code !== undefined) item.code = code
  return item
}

export interface DiagnosticsOptions {
  /** 覆盖窗口轮数（测试用；生产用默认 3 轮） */
  waitRounds?: number
  waitMs?: number
  maxItems?: number
}

/**
 * 读若干文件的诊断。
 *
 * 诚实性约定（读过再改）：
 *   - 打不开的路径**跳过**，且不计入 analyzed：假装它 0 问题会让 Agent 以为改对了
 *   - 打开成功但诊断为空 → 计入 analyzed，如实返回 0 条
 *   - 全部打不开 → `{ items: [], truncated: false, analyzed: 0 }`，不抛错（不能让一次
 *     路径写错把整轮对话打崩）
 */
export async function getDiagnostics(
  host: DiagnosticsHost,
  paths: string[],
  options: DiagnosticsOptions = {},
): Promise<DiagnosticsResult> {
  const sleep = host.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const waitRounds = options.waitRounds ?? WAIT_ROUNDS
  const waitMs = options.waitMs ?? WAIT_MS
  const maxItems = Math.max(1, options.maxItems ?? MAX_ITEMS)

  const items: DiagnosticItem[] = []
  let analyzed = 0
  let overflow = false

  for (const requested of paths) {
    let relPath: string
    try {
      relPath = await host.open(requested)
    } catch {
      // 不存在 / 二进制 / 无权限：跳过它，别让一个坏路径毁掉整次请求
      continue
    }

    // 让出一次事件循环：openTextDocument resolve 时语言服务往往还没开始跑
    await sleep(0)
    let raw = await host.read(relPath)
    // 诊断是异步到达的，但也不能在这儿傻等：有限窗口内一旦有结果就停
    for (let round = 0; round < waitRounds && raw.length === 0; round++) {
      await sleep(waitMs)
      raw = await host.read(relPath)
    }

    analyzed += 1
    for (const diag of raw) items.push(toItem(relPath, diag))
  }

  // 先按严重级排（同级保持请求顺序与 IDE 给出的顺序），再截断：Agent 最该先看 error
  items.sort((a, b) => RANK[a.severity] - RANK[b.severity])
  if (items.length > maxItems) {
    items.length = maxItems
    overflow = true
  }

  return { items, truncated: overflow, analyzed }
}