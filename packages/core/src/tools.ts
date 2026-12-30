// 工具层（M1 · 1.1 只读三件套）：Agent 与 IDE 之间唯一的知识入口。
//
// 三条设计约束：
//   ① 工具永不直接读盘——一律经 EditorGateway 反向调用壳（未保存 buffer、ignore 规则都在壳里）
//   ② 每次调用先过 PermissionEngine；被拒时**根本不发 IPC**，
//      这样"权限"不是 UI 上的装饰，而是物理上到不了壳
//   ③ 拿不到审批通道时**默认拒绝**（fail closed）。宁可让 Agent 卡住，
//      也不能因为"审批 UI 还没接上"就默默放行

import {
  ListDirArgs,
  ReadFileArgs,
  SearchFilesArgs,
  type PermissionDecision,
  type PermissionRequest,
  type Risk,
  type ToolName,
  type ToolSpec,
} from '@vibecoding/protocol'

import type { EditorGateway } from './editor-gateway.js'
import type { PermissionEngine } from './permission.js'

/** 工具目录：交给模型的 function calling 定义，同时是 risk 的唯一来源 */
export const TOOL_CATALOG: readonly ToolSpec[] = [
  {
    name: 'read_file',
    description:
      '读取工作区内一个文件的文本。返回带行号的片段；文件在 IDE 里有未保存修改时返回缓冲区内容。',
    risk: 'read',
    params: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区根的路径' },
        startLine: { type: 'number', description: '起始行（1-based，含）' },
        endLine: { type: 'number', description: '结束行（1-based，含）' },
      },
      required: ['path'],
    },
  },
  {
    name: 'list_dir',
    description: '列出工作区内某个目录下的条目，遵守 IDE 的忽略规则（.gitignore 等）。',
    risk: 'read',
    params: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对路径，默认工作区根' },
        depth: { type: 'number', description: '递归深度 1–3，默认 1' },
      },
      required: [],
    },
  },
  {
    name: 'search_files',
    description: '在工作区内做全文检索（字面量或正则），返回命中的文件、行号与该行内容。',
    risk: 'read',
    params: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要搜索的文本' },
        isRegex: { type: 'boolean', description: '是否按正则解释，默认 false' },
        caseSensitive: { type: 'boolean', description: '是否区分大小写，默认 false' },
        glob: { type: 'string', description: '可选的文件过滤，如 src/**/*.ts' },
      },
      required: ['query'],
    },
  },
] as const

const RISK_BY_TOOL: Record<ToolName, Risk> = {
  read_file: 'read',
  list_dir: 'read',
  search_files: 'read',
}

export type ToolOutcome =
  | { status: 'done'; preview: string; result: unknown; risk: Risk }
  | { status: 'denied'; preview: string; reason: string; ruleHits: string[]; risk: Risk }
  | { status: 'failed'; preview: string; error: string; risk: Risk }

/** 审批通道：由壳实现（request/permission 往返）。拿不到就拒绝执行。 */
export interface ToolApprover {
  approve(request: PermissionRequest): Promise<PermissionDecision>
}

export interface ToolInvocation {
  tool: ToolName
  args: Record<string, unknown>
  turnId: string
  callId: string
  /** 即将弹审批时通知上层（UI 由 toolCall 事件驱动，需要知道现在是"等人"还是"在跑"） */
  onAsk?: () => void
}

/** 预览文本要短：它会进 toolCall 事件与 UI，也会进下一轮上下文 */
const MAX_PREVIEW = 400

function preview(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length <= MAX_PREVIEW ? oneLine : `${oneLine.slice(0, MAX_PREVIEW)}…`
}

function parseArgs(tool: ToolName, args: Record<string, unknown>): Record<string, unknown> {
  switch (tool) {
    case 'read_file':
      return ReadFileArgs.parse(args)
    case 'list_dir':
      return ListDirArgs.parse(args)
    case 'search_files':
      return SearchFilesArgs.parse(args)
  }
}

export class ToolLayer {
  constructor(
    private readonly editor: EditorGateway,
    private readonly permission: PermissionEngine,
    private readonly approver?: ToolApprover,
  ) {}

  list(): readonly ToolSpec[] {
    return TOOL_CATALOG
  }

  async invoke(input: ToolInvocation): Promise<ToolOutcome> {
    const risk = RISK_BY_TOOL[input.tool]

    let args: Record<string, unknown>
    try {
      args = parseArgs(input.tool, input.args)
    } catch (err) {
      return {
        status: 'failed',
        preview: '参数不合法',
        error: err instanceof Error ? err.message : String(err),
        risk,
      }
    }

    const gate = await this.gate(input, args, risk)
    if (gate.kind === 'deny') {
      return {
        status: 'denied',
        preview: preview(gate.reason),
        reason: gate.reason,
        ruleHits: gate.ruleHits,
        risk,
      }
    }
    // 用户可能在审批时改了参数：以改后的为准，但必须重新过一遍权限
    args = gate.args

    try {
      const result = await this.execute(input.tool, args, input.turnId)
      return { status: 'done', preview: preview(describe(result)), result, risk }
    } catch (err) {
      return {
        status: 'failed',
        preview: '执行失败',
        error: err instanceof Error ? err.message : String(err),
        risk,
      }
    }
  }

  /** 返回 deny，或带着（可能被用户改过的）args 放行 */
  private async gate(
    input: ToolInvocation,
    args: Record<string, unknown>,
    risk: Risk,
  ): Promise<GateResult> {
    return await gateToolCall({
      permission: this.permission,
      ...(this.approver === undefined ? {} : { approver: this.approver }),
      tool: input.tool,
      risk,
      args,
      turnId: input.turnId,
      callId: input.callId,
      ...(input.onAsk === undefined ? {} : { onAsk: input.onAsk }),
    })
  }

  private async execute(
    tool: ToolName,
    args: Record<string, unknown>,
    _turnId: string,
  ): Promise<unknown> {
    switch (tool) {
      case 'read_file': {
        const a = args as { path: string; startLine?: number; endLine?: number }
        const read = await this.editor.fsRead(a.path, 'buffer')
        const lines = read.text.split('\n')
        const start = Math.max(1, a.startLine ?? 1)
        const end = Math.min(lines.length, a.endLine ?? lines.length)
        const sliced = lines.slice(start - 1, end)
        const numbered = sliced.map((line, i) => `${start + i}\t${line}`).join('\n')
        return {
          path: a.path,
          fromBuffer: read.fromBuffer,
          version: read.version,
          eol: read.eol,
          truncated: read.truncated || end < lines.length,
          totalLines: lines.length,
          text: numbered,
        }
      }
      case 'list_dir': {
        const a = args as { path: string; depth: number }
        return await this.editor.fsList({ path: a.path, depth: a.depth, limit: 200, includeHidden: false })
      }
      case 'search_files': {
        const a = args as {
          query: string
          isRegex: boolean
          caseSensitive: boolean
          glob?: string
        }
        return await this.editor.fsSearch({
          query: a.query,
          isRegex: a.isRegex,
          caseSensitive: a.caseSensitive,
          ...(a.glob === undefined ? {} : { glob: a.glob }),
          maxResults: 100,
        })
      }
    }
  }
}

/** 一行摘要，进 toolCall 事件的 resultPreview */
function describe(result: unknown): string {
  const r = result as Record<string, unknown>
  if (typeof r.text === 'string') {
    const total = typeof r.totalLines === 'number' ? `（共 ${r.totalLines} 行）` : ''
    return `${String(r.path)} 读取成功${total}`
  }
  if (Array.isArray(r.entries)) return `列出 ${r.entries.length} 个条目`
  if (Array.isArray(r.matches)) return `命中 ${r.matches.length} 处`
  return '完成'
}

export type GateResult =
  | { kind: 'deny'; reason: string; ruleHits: string[] }
  | { kind: 'go'; args: Record<string, unknown> }

export interface GateContext {
  permission: PermissionEngine
  approver?: ToolApprover
  tool: ToolName
  risk: Risk
  args: Record<string, unknown>
  turnId: string
  callId: string
  onAsk?: () => void
}

/**
 * 审批循环：判定 → （必要时）问人 → 复核。
 *
 * 单独抽出来测试的理由很实在：当只读工具还能"直接放行"的时候，
 * 这段逻辑在真实调用里根本走不到，而它恰恰是最危险的代码
 * （fail-open 一次就等于没有权限系统）。所以它必须能被直接测。
 */
export async function gateToolCall(ctx: GateContext): Promise<GateResult> {
  let current = ctx.args

  for (let attempt = 0; attempt < 3; attempt++) {
    const verdict = ctx.permission.evaluate({
      tool: ctx.tool,
      risk: ctx.risk,
      args: current,
      turnId: ctx.turnId,
    })

    if (verdict.action === 'allow') return { kind: 'go', args: current }
    if (verdict.action === 'deny') {
      return { kind: 'deny', reason: verdict.reason, ruleHits: verdict.ruleHits }
    }

    // 需要审批：没有审批通道就失败关闭
    if (!ctx.approver) {
      return {
        kind: 'deny',
        reason: '需要人工审批，但当前没有审批通道（壳尚未实现 request/permission），已拒绝执行',
        ruleHits: verdict.ruleHits,
      }
    }

    ctx.onAsk?.()
    const decision = await ctx.approver.approve({
      requestId: `${ctx.callId}:${attempt}`,
      turnId: ctx.turnId,
      tool: ctx.tool,
      args: current,
      risk: ctx.risk,
      ruleHits: verdict.ruleHits,
      ...(verdict.forceAskReason === undefined ? {} : { forceAskReason: verdict.forceAskReason }),
    })

    if (decision.decision === 'deny') {
      return { kind: 'deny', reason: decision.reason ?? '用户拒绝', ruleHits: verdict.ruleHits }
    }
    if (decision.decision === 'approveTurn') {
      ctx.permission.approveForTurn(ctx.turnId, ctx.tool, ctx.risk)
      return { kind: 'go', args: current }
    }
    if (decision.decision === 'edit') {
      // 用户改过的参数必须重新校验：不能因为"人点了同意"就跳过路径检查
      current = decision.args
      continue
    }
    return { kind: 'go', args: current }
  }

  return { kind: 'deny', reason: '审批反复修改参数超过上限，已放弃', ruleHits: ['approval-loop'] }
}
