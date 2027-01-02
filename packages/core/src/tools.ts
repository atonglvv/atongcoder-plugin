// 工具层（M1 · 1.1 只读三件套）：Agent 与 IDE 之间唯一的知识入口。
//
// 三条设计约束：
//   ① 工具永不直接读盘——一律经 EditorGateway 反向调用壳（未保存 buffer、ignore 规则都在壳里）
//   ② 每次调用先过 PermissionEngine；被拒时**根本不发 IPC**，
//      这样"权限"不是 UI 上的装饰，而是物理上到不了壳
//   ③ 拿不到审批通道时**默认拒绝**（fail closed）。宁可让 Agent 卡住，
//      也不能因为"审批 UI 还没接上"就默默放行

import {
  FileOutlineArgs,
  FindSymbolArgs,
  GetDiagnosticsArgs,
  ListDirArgs,
  ReadFileArgs,
  RunTerminalArgs,
  SearchFilesArgs,
  WriteFileArgs,
  redactTerminalOutput,
  type DiagnosticSeverity,
  type Diff,
  type PermissionDecision,
  type PermissionRequest,
  type Risk,
  type ToolName,
  type ToolSpec,
} from '@vibecoding/protocol'

import type { EditorGateway } from './editor-gateway.js'
import type { SymbolKind } from './index/chunker.js'
import type { CodeIndex } from './index/code-index.js'
import type { PermissionEngine } from './permission.js'
import { truncateOutput } from './terminal-output.js'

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
    name: 'write_file',
    description:
      '写入工作区内的一个文本文件（整文件覆盖）。必须先读过该文件；写入前后会计算 diff 交给用户审批，' +
      '磁盘内容在期间被改动则拒绝覆盖。',
    risk: 'write',
    mutates: true,
    params: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区根的路径' },
        content: { type: 'string', description: '新的完整文件内容' },
        baseVersion: { type: 'string', description: '可选：你读到的版本号，用于防止覆盖别人的改动' },
      },
      required: ['path', 'content'],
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
  {
    name: 'find_symbol',
    description:
      '按符号名或关键词定位代码位置（函数/类/方法/接口/类型/常量），返回文件、行号与声明行。' +
      '默认是词法索引（标识符切分 + BM25）；配置了 embedding 模型时用 BM25 + 向量混合检索，' +
      '并如实返回 mode（keyword/hybrid）与 semantic 统计。词法命中正文/注释也算，' +
      '拿到候选后仍应 read_file 确认。首次调用会先建索引（新工程可能要几秒）。',
    risk: 'read',
    params: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '符号名或关键词，如 getUserProfile、用户 校验' },
        kind: {
          type: 'string',
          description: '可选：function/class/method/interface/type/const/enum/module',
        },
        path: { type: 'string', description: '可选：只看某个文件或目录下的结果（路径前缀）' },
        limit: { type: 'number', description: '返回条数 1–50，默认 10' },
      },
      required: ['query'],
    },
  },
  {
    name: 'file_outline',
    description: '列出一个源文件的符号大纲（声明名、种类、起止行号），用来快速了解文件结构。',
    risk: 'read',
    params: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对于工作区根的文件路径' },
      },
      required: ['path'],
    },
  },
  {
    name: 'get_diagnostics',
    description:
      '读 IDE 对这些文件报的诊断（编译错误/警告），用来验证自己刚改的代码是否真的能过。' +
      '改完文件后建议立刻查一次：空数组才说明这一处没报错；壳没分析的文件不计入 analyzed，' +
      '不要把"没有诊断"和"没法分析"混为一谈。',
    risk: 'read',
    params: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '要查的文件（相对工作区），最多 50 个',
        },
        minSeverity: {
          type: 'string',
          description: '只看不低于此级别的诊断：error（默认）/warning/info/hint',
        },
        limit: { type: 'number', description: '返回条数 1–200，默认 50' },
      },
      required: ['paths'],
    },
  },
  {
    name: 'run_terminal',
    description:
      '在工作区里跑一条命令（跑测试、构建、类型检查、git diff 都行），把退出码和输出拿回来。' +
      '改完代码想确认"真的没坏"就用它，别靠猜。命令没有 TTY：需要交互参数时自己加（-y/--yes/--no-pager）。',
    risk: 'execute',
    params: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令行，走 shell，如 pnpm test -- --run' },
        cwd: { type: 'string', description: '可选：工作目录（相对工作区），默认工作区根' },
        timeoutMs: { type: 'number', description: '超时毫秒 1000–300000，默认 120000' },
        maxOutputBytes: {
          type: 'number',
          description: '回给你的输出上限（字节）1024–262144，默认 65536；超出按头 25% + 尾 75% 截断',
        },
      },
      required: ['command'],
    },
  },
] as const

let terminalSeq = 0
/** 进程内单调递增的终端调用 id：只用于把 terminal/cancel 对到 terminal/run。 */
function nextTerminalId(): string {
  return `term_${Date.now().toString(36)}_${++terminalSeq}`
}

const RISK_BY_TOOL: Record<ToolName, Risk> = {
  read_file: 'read',
  list_dir: 'read',
  search_files: 'read',
  write_file: 'write',
  // 索引只读工作区、只读返回结果；它不落盘、不改文件
  find_symbol: 'read',
  file_outline: 'read',
  // 只读 IDE 诊断，不改任何东西
  get_diagnostics: 'read',
  // 跑命令：可能改工作区、可能很慢，但用户按一次同意只给一次
  run_terminal: 'execute',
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
  /** 审批真的过了（没问人的调用不会触发），用于 UI 打出"已批准" */
  onApproved?: () => void
  /** 真正开始执行的那一刻——放在审批之后，避免 UI 先显示"执行中"再显示"等你批准" */
  onStart?: () => void
  /** 本轮/当前请求的取消信号；终端执行期间取消会通知壳终止子进程 */
  signal?: AbortSignal
}

/** 预览文本要短：它会进 toolCall 事件与 UI，也会进下一轮上下文 */
const MAX_PREVIEW = 400

function preview(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length <= MAX_PREVIEW ? oneLine : `${oneLine.slice(0, MAX_PREVIEW)}…`
}

/**
 * diff 的行数统计。
 *
 * 这里刻意不做 LCS：Core 不引入 diff 库，代价是"增删行数"比较粗。
 * 它只用于让人一眼看出改动规模，**不是**补丁的权威表示——
 * 权威内容是 `before` / `after` 全文，壳用它们渲染真正的 diff。
 */
export function diffStats(before: string, after: string): { added: number; removed: number } {
  const a = before === '' ? [] : before.split('\n')
  const b = after === '' ? [] : after.split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++
  }
  return { added: b.length - head - tail, removed: a.length - head - tail }
}

/** 严重级排序权重；集中一处，壳不必各自再写一遍排序规则 */
function severityRank(severity: DiagnosticSeverity): number {
  switch (severity) {
    case 'error':
      return 3
    case 'warning':
      return 2
    case 'info':
      return 1
    case 'hint':
      return 0
  }
}

function parseArgs(tool: ToolName, args: Record<string, unknown>): Record<string, unknown> {
  switch (tool) {
    case 'read_file':
      return ReadFileArgs.parse(args)
    case 'list_dir':
      return ListDirArgs.parse(args)
    case 'search_files':
      return SearchFilesArgs.parse(args)
    case 'write_file':
      return WriteFileArgs.parse(args)
    case 'find_symbol':
      return FindSymbolArgs.parse(args)
    case 'file_outline':
      return FileOutlineArgs.parse(args)
    case 'run_terminal':
      return RunTerminalArgs.parse(args) as unknown as Record<string, unknown>
    case 'get_diagnostics':
      return GetDiagnosticsArgs.parse(args)
  }
}

export class ToolLayer {
  constructor(
    private readonly editor: EditorGateway,
    private readonly permission: PermissionEngine,
    private readonly approver?: ToolApprover,
    /** 代码索引：缺省时两个符号类工具会明确报"索引未启用"，而不是假装查过了 */
    private readonly index?: CodeIndex,
    /**
     * 写完之后自动回灌 IDE 诊断。壳没声明 `capabilities.diagnostics` 时关闭——
     * 那时发 `diagnostics/get` 只会换回一个 unsupportedOp 错误，纯属浪费往返。
     */
    private readonly options: {
      autoDiagnostics?: boolean
      /** Core 已知的凭据值（模型 API Key 等）；执行终端时用于额外脱敏 */
      terminalSecrets?: () => readonly string[]
    } = {},
  ) {}

  list(): readonly ToolSpec[] {
    return TOOL_CATALOG
  }

  async invoke(input: ToolInvocation): Promise<ToolOutcome> {
    const risk = RISK_BY_TOOL[input.tool]

    // 请求已经取消：不解析参数、不准备 diff、更不弹审批
    if (input.signal?.aborted) {
      return {
        status: 'failed',
        preview: '已取消',
        error: '用户已取消，工具未执行',
        risk,
      }
    }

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

    // 硬拒绝（路径逃逸 / 敏感路径等）必须在任何预读之前生效：
    // 否则 write_file 为准备 diff 会先 stat/read 敏感文件。
    const preflight = this.permission.evaluate({
      tool: input.tool,
      risk,
      args,
      turnId: input.turnId,
    })
    if (preflight.action === 'deny') {
      return {
        status: 'denied',
        preview: preview(preflight.reason),
        reason: preflight.reason,
        ruleHits: preflight.ruleHits,
        risk,
      }
    }

    // 写类工具：先读出当前内容算 diff，连同审批请求一起给用户看。
    // 这一步发生在"问人"之前——用户看不见要改什么，就只会在盲签。
    let prep: WritePrep | undefined
    if (input.tool === 'write_file') {
      const prepared = await this.prepareWrite(args as unknown as WriteFileArgs)
      if ('error' in prepared) {
        return { status: 'failed', preview: '无法准备写入', error: prepared.error, risk }
      }
      prep = prepared
      args = { ...args, baseVersion: prepared.baseVersion }
    }

    const gate = await this.gate(input, args, risk, prep?.diff)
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

    // 审批期间用户已经点了停止：不再起任何新工具（尤其是终端）
    if (input.signal?.aborted) {
      return {
        status: 'failed',
        preview: '已取消',
        error: '用户已取消，工具未执行',
        risk,
      }
    }

    try {
      input.onStart?.()
      const result = await this.execute(input.tool, args, input.turnId, prep, input.signal)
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

  private requireIndex(): CodeIndex {
    if (this.index === undefined) {
      throw new Error('代码索引未启用：当前 Core 没有挂载索引，请改用 read_file / search_files')
    }
    return this.index
  }

  /** 返回 deny，或带着（可能被用户改过的）args 放行 */
  private async gate(
    input: ToolInvocation,
    args: Record<string, unknown>,
    risk: Risk,
    diff?: Diff,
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
      ...(input.onApproved === undefined ? {} : { onApproved: input.onApproved }),
      ...(diff === undefined ? {} : { diff }),
    })
  }

  /**
   * 读现状 + 算 diff。
   * 文件不存在是正常场景（新建），此时 before 为空、baseVersion 用壳的"缺失"标记；
   * 调用方自己带了 baseVersion 且与现状不符时**直接失败**，让人重新读一遍，
   * 而不是让"旧内容 + 新内容"生成一份谁也没看过的 diff。
   */
  private async prepareWrite(args: WriteFileArgs): Promise<WritePrep | { error: string }> {
    const stat = await this.editor.fsStat(args.path)
    if (stat.exists && stat.isDirectory) {
      return { error: `${args.path} 是目录，write_file 只能写文件` }
    }

    let before = ''
    let baseVersion = 'sha1:missing'
    let eol: '\n' | '\r\n' = '\n'
    if (stat.exists) {
      const read = await this.editor.fsRead(args.path, 'buffer')
      before = read.text
      baseVersion = read.version
      eol = read.eol
    }

    if (args.baseVersion !== undefined && args.baseVersion !== baseVersion) {
      return {
        error: `文件 ${args.path} 已被改动（版本 ${baseVersion}，你读到的是 ${args.baseVersion}）。请重新读取后再写`,
      }
    }

    const diff: Diff = {
      path: args.path,
      before,
      after: args.content,
      baseVersion,
      stats: diffStats(before, args.content),
    }
    return { baseVersion, eol, diff }
  }

  private async execute(
    tool: ToolName,
    args: Record<string, unknown>,
    _turnId: string,
    prep?: WritePrep,
    signal?: AbortSignal,
  ): Promise<unknown> {
    switch (tool) {
      case 'find_symbol': {
        const a = args as { query: string; kind?: SymbolKind; path?: string; limit: number }
        const index = this.requireIndex()
        const result = await index.searchSymbols(a.query, {
          ...(a.kind === undefined ? {} : { kind: a.kind }),
          ...(a.path === undefined ? {} : { pathPrefix: a.path }),
          limit: a.limit,
        })
        const stats = index.snapshot
        const hits = result.hits
        return {
          query: a.query,
          hits,
          mode: result.mode,
          semantic: result.semantic,
          // 如实报索引覆盖情况：被截断时模型该知道"可能还有别处"，别把空结果当不存在
          index: {
            files: stats.files,
            symbols: stats.symbols,
            truncated: stats.truncatedGlob,
            skippedLarge: stats.skippedLarge,
          },
          hint:
            hits.length === 0
              ? '索引里没有命中。可以换更短的关键词、去掉 kind/path 过滤，或用 search_files 做全文检索。'
              : undefined,
        }
      }
      case 'file_outline': {
        const a = args as { path: string }
        const index = this.requireIndex()
        const out = await index.outlineOf(a.path)
        return {
          path: out.path,
          symbols: out.symbols.map((s) => ({
            name: s.name,
            kind: s.kind,
            startLine: s.startLine,
            endLine: s.endLine,
          })),
          // 现读的文件不在索引里：说明它是新文件或索引没覆盖到
          indexed: out.indexed,
        }
      }
      case 'get_diagnostics': {
        const a = args as {
          paths: string[]
          minSeverity: DiagnosticSeverity
          limit: number
        }
        const res = await this.editor.diagnostics(a.paths)
        // minSeverity 过滤与截断都在 Core 做：壳只负责"如实交出它看到的全部诊断"，
        // 这样"谁过滤的"只有一个地方，两端壳不必各写一遍排序规则。
        const floor = severityRank(a.minSeverity)
        const kept = res.items.filter((d) => severityRank(d.severity) >= floor)
        kept.sort(
          (x, y) =>
            severityRank(y.severity) - severityRank(x.severity) ||
            x.path.localeCompare(y.path) ||
            x.line - y.line,
        )
        const items = kept.slice(0, a.limit)
        const counts = { error: 0, warning: 0, info: 0, hint: 0 }
        for (const d of res.items) counts[d.severity] += 1
        return {
          items,
          // 壳截断过、或者 Core 自己按 limit/minSeverity 砍掉了，都必须如实标记
          truncated: res.truncated || kept.length > items.length,
          analyzed: res.analyzed,
          requested: a.paths.length,
          counts,
          hint:
            res.analyzed === 0
              ? '这些文件 IDE 都没能分析（可能是新文件、二进制、或不在工程内）。不要据此认为没有错误。'
              : items.length === 0
                ? '没有达到该级别的诊断。仍需自己确认改动逻辑是否正确——没有编译错误不等于改对了。'
                : undefined,
        }
      }
      case 'run_terminal': {
        const a = args as unknown as RunTerminalArgs
        // cwd 的越界检查在权限引擎里（rule ①'）；这里只负责解析成绝对路径
        const resolved = this.permission.resolvePath(a.cwd)
        if (!resolved.ok) {
          throw new Error(resolved.reason ?? '工作目录不在工作区内')
        }
        const result = await this.editor.runTerminal({
          terminalId: nextTerminalId(),
          command: a.command,
          cwd: resolved.path,
          timeoutMs: a.timeoutMs,
          maxOutputBytes: a.maxOutputBytes,
          ...(signal === undefined ? {} : { signal }),
        })
        // 脱敏必须在展示级截断之前：先截断会把凭据模式切成半截，反而漏掉。
        // 壳已经用自身的敏感环境值脱敏过；Core 再用模型 API Key 与模式做一遍兜底。
        const knownSecrets = this.options.terminalSecrets?.() ?? []
        const outRedacted = redactTerminalOutput(result.stdout, { knownSecrets })
        const errRedacted = redactTerminalOutput(result.stderr, { knownSecrets })
        // 展示级截断统一在 Core 做（两端壳只做有界累积），头尾都留：
        // 报错在尾部，而"我在跑什么、从哪开始"在头部
        const out = truncateOutput(outRedacted.text, a.maxOutputBytes)
        const err = truncateOutput(errRedacted.text, a.maxOutputBytes)
        const redacted = result.redacted || outRedacted.redacted || errRedacted.redacted
        const notes: string[] = []
        if (result.timedOut) {
          notes.push(`命令超时（${a.timeoutMs}ms）已被终止，输出可能不完整`)
        }
        if (result.cancelled) {
          notes.push('用户取消了这一轮，命令已被终止；输出可能不完整')
        }
        if (result.exitCode === null && !result.timedOut && !result.cancelled) {
          notes.push('进程被信号终止：拿不到退出码，不要当成"成功"')
        }
        if (result.interactiveDetected) {
          notes.push('这条命令看起来在等输入：子进程没有 TTY，改用非交互参数（-y/--yes/--no-pager）')
        }
        if (result.truncated || out.truncated || err.truncated) {
          notes.push('输出已被截断，中间丢了内容')
        }
        if (redacted) {
          notes.push('输出中的常见凭据/已知敏感值已脱敏；无法保证覆盖任意编码或自定义格式')
        }
        return {
          command: a.command,
          cwd: resolved.path,
          exitCode: result.exitCode,
          ok: result.exitCode === 0 && !result.cancelled,
          timedOut: result.timedOut,
          cancelled: result.cancelled,
          interactiveDetected: result.interactiveDetected,
          truncated: result.truncated || out.truncated || err.truncated,
          redacted,
          stdout: out.text,
          stderr: err.text,
          stdoutBytes: out.bytes,
          stderrBytes: err.bytes,
          ...(notes.length > 0 ? { notes } : {}),
        }
      }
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
      case 'write_file': {
        const a = args as { path: string; content: string; baseVersion?: string }
        const baseVersion = prep?.baseVersion ?? a.baseVersion ?? 'sha1:missing'
        const written = await this.editor.fsWrite({
          path: a.path,
          content: a.content,
          baseVersion,
          eol: prep?.eol ?? '\n',
        })
        if (!written.ok) {
          // 冲突不是"执行失败"那么含糊：把原因说清楚，模型才知道该重读再写
          throw new Error(
            `写入被拒绝：${a.path} 在审批期间被改动过（磁盘版本 ${written.newVersion}）。请重新读取后再写`,
          )
        }
        // 写完立刻更新索引：否则模型下一步按符号定位会拿到旧行号，
        // 而旧行号正是"改完代码后瞎猜位置"的根源。失败不影响写结果本身。
        // 只在索引已经建过时才刷新：没建过的索引不该因为一次写就多花一次 IPC
        if (this.index?.built === true) {
          try {
            await this.index.refresh(a.path)
          } catch {
            /* 索引是加速器，不是正确性依赖 */
          }
        }
        return {
          path: a.path,
          ok: true,
          newVersion: written.newVersion,
          appliedVia: written.appliedVia,
          stats: prep?.diff.stats,
          // 诊断回灌：模型改完立刻看到"你刚写的这行编译不过"，
          // 比让它自己想起来再查一次靠谱得多。查不到不算写失败。
          ...(this.options.autoDiagnostics === true
            ? { diagnostics: await this.collectDiagnostics([a.path]) }
            : {}),
        }
      }
    }
  }

  /** 自动回灌用：只要错误/警告摘要，绝不让诊断问题掩盖写入本身的结果 */
  private async collectDiagnostics(paths: string[]): Promise<unknown> {
    try {
      const res = await this.editor.diagnostics(paths)
      const important = res.items
        .filter((d) => severityRank(d.severity) >= 2)
        .sort(
          (x, y) =>
            severityRank(y.severity) - severityRank(x.severity) || x.line - y.line,
        )
      return {
        errors: important.filter((d) => d.severity === 'error').length,
        warnings: important.filter((d) => d.severity === 'warning').length,
        items: important.slice(0, 5),
        truncated: res.truncated || important.length > 5,
        analyzed: res.analyzed,
        hint:
          res.analyzed === 0
            ? 'IDE 没有分析这个文件（新文件/不在工程内），不要据此认为没有错误。'
            : important.length > 0
              ? '这些是刚写入后 IDE 报的问题，优先修掉它们再继续。'
              : undefined,
      }
    } catch (err) {
      return { unavailable: err instanceof Error ? err.message : String(err) }
    }
  }
}

/** 一行摘要，进 toolCall 事件的 resultPreview */
function describe(result: unknown): string {
  const r = result as Record<string, unknown>
  if (Array.isArray(r.hits)) {
    const first = r.hits[0] as { name?: string; path?: string; startLine?: number } | undefined
    if (first === undefined) return '索引里没有命中'
    const more = r.hits.length > 1 ? ` 等 ${r.hits.length} 处` : ''
    return `定位到 ${String(first.name)}（${String(first.path)}:${String(first.startLine)}）${more}`
  }
  if (Array.isArray(r.symbols)) return `列出 ${r.symbols.length} 个符号`
  if (typeof r.command === 'string' && 'exitCode' in r) {
    const code = r.exitCode === null ? '被信号终止' : `退出码 ${String(r.exitCode)}`
    return `跑命令「${r.command}」：${code}`
  }
  if (Array.isArray(r.items)) {
    const c = r.counts as { error?: number; warning?: number } | undefined
    const head = `${r.items.length} 条诊断（错误 ${c?.error ?? 0} / 警告 ${c?.warning ?? 0}）`
    const first = r.items[0] as { message?: string; line?: number } | undefined
    if (first === undefined) return `没有诊断（分析了 ${String(r.analyzed ?? 0)} 个文件）`
    return `${head}：${String(first.message ?? '')} 第 ${String(first.line ?? '?')} 行`
  }
  if (typeof r.text === 'string') {
    const total = typeof r.totalLines === 'number' ? `（共 ${r.totalLines} 行）` : ''
    return `${String(r.path)} 读取成功${total}`
  }
  if (Array.isArray(r.entries)) return `列出 ${r.entries.length} 个条目`
  if (Array.isArray(r.matches)) return `命中 ${r.matches.length} 处`
  if (typeof r.newVersion === 'string' && typeof r.path === 'string') {
    const st = r.stats as { added?: number; removed?: number } | undefined
    const size = st ? `（+${st.added ?? 0} −${st.removed ?? 0}）` : ''
    return `已写入 ${String(r.path)}${size}`
  }
  return '完成'
}

/** 写类工具在执行前准备好的东西：目的是让 diff 与 baseVersion 只读一次 */
interface WritePrep {
  baseVersion: string
  eol: '\n' | '\r\n'
  diff: Diff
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
  /** 审批通过时回调（没问人的调用不触发） */
  onApproved?: () => void
  /** 写类工具的 diff：审批 UI 用它渲染"将要改什么" */
  diff?: Diff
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
      ...(ctx.diff === undefined ? {} : { diff: ctx.diff }),
    })

    if (decision.decision === 'deny') {
      return { kind: 'deny', reason: decision.reason ?? '用户拒绝', ruleHits: verdict.ruleHits }
    }
    if (decision.decision === 'approveTurn') {
      ctx.permission.approveForTurn(ctx.turnId, ctx.tool, ctx.risk)
      ctx.onApproved?.()
      return { kind: 'go', args: current }
    }
    if (decision.decision === 'edit') {
      // 用户改过的参数必须重新校验：不能因为"人点了同意"就跳过路径检查
      current = decision.args
      continue
    }
    ctx.onApproved?.()
    return { kind: 'go', args: current }
  }

  return { kind: 'deny', reason: '审批反复修改参数超过上限，已放弃', ruleHits: ['approval-loop'] }
}
