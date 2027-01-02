// 工具层测试：重点不是"读得到文件"，而是三件安全性质：
//   ① 被权限拒绝时，**一次 IPC 都不发**（权限不是 UI 装饰）
//   ② 没有审批通道时失败关闭（宁可卡住也不默默放行）
//   ③ 用户在审批里改了参数，改后的参数要重新过路径检查

import { describe, expect, it, vi } from 'vitest'
import { Methods } from '@vibecoding/protocol'
import type { PermissionDecision, PermissionRequest } from '@vibecoding/protocol'

import { EditorGateway } from '../src/editor-gateway.js'
import { PermissionEngine } from '../src/permission.js'
import { ToolLayer, diffStats, gateToolCall } from '../src/tools.js'
import type { Peer } from '../src/rpc.js'

const ROOT = '/repo'

/** 记录 IPC 的假壳：任何一次 request/editor 都会被记账 */
function fakeShell(handlers: Record<string, (params: any) => unknown> = {}) {
  const calls: Array<{ method: string; params: any }> = []
  const notifications: Array<{ method: string; params: any }> = []
  const peer = {
    async call(method: string, params: any): Promise<unknown> {
      calls.push({ method, params })
      const op = params?.op as string | undefined
      const handler = op ? handlers[op] : undefined
      if (handler) return handler(params)
      if (op === 'fs/read') {
        return {
          text: 'line one\nline two\nline three',
          version: 'v1',
          eol: '\n',
          fromBuffer: true,
          truncated: false,
        }
      }
      if (op === 'fs/list') {
        return { entries: [{ path: 'src/a.ts', isDirectory: false }], truncated: false, hiddenSkipped: 0 }
      }
      if (op === 'fs/search') {
        return {
          matches: [{ path: 'src/a.ts', line: 1, column: 1, preview: 'const a = 1' }],
          truncated: false,
          filesScanned: 1,
        }
      }
      throw new Error(`未预期的 op: ${String(op)}`)
    },
    notify(method: string, params: any): void {
      notifications.push({ method, params })
    },
  }
  return { peer: peer as unknown as Peer, calls, notifications }
}

function layer(mode: 'plan' | 'act' | 'yolo' = 'act', approver?: unknown) {
  const shell = fakeShell()
  const permission = new PermissionEngine({ workspaceRoots: [ROOT], mode })
  const tools = new ToolLayer(
    new EditorGateway(shell.peer),
    permission,
    approver as never,
  )
  return { tools, shell, permission }
}

describe('ToolLayer：只读工具', () => {
  it('read_file 走壳的 fs/read，并要求未保存 buffer', async () => {
    const { tools, shell } = layer()
    const out = await tools.invoke({
      tool: 'read_file',
      args: { path: 'src/a.ts' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('done')
    expect(shell.calls).toHaveLength(1)
    expect(shell.calls[0].params).toMatchObject({ op: 'fs/read', path: 'src/a.ts', prefer: 'buffer' })
  })

  it('read_file 按行切块并带行号', async () => {
    const { tools } = layer()
    const out = await tools.invoke({
      tool: 'read_file',
      args: { path: 'src/a.ts', startLine: 2, endLine: 2 },
      turnId: 't1',
      callId: 'c1',
    })
    const result = (out as { result: { text: string } }).result
    expect(result.text).toBe('2\tline two')
  })

  it('list_dir / search_files 也经壳，不自带 fs', async () => {
    const { tools, shell } = layer()
    await tools.invoke({ tool: 'list_dir', args: { path: 'src' }, turnId: 't1', callId: 'c1' })
    await tools.invoke({
      tool: 'search_files',
      args: { query: 'const' },
      turnId: 't1',
      callId: 'c2',
    })
    expect(shell.calls.map((c) => c.params.op)).toEqual(['fs/list', 'fs/search'])
  })

  it('参数不合法时不发 IPC', async () => {
    const { tools, shell } = layer()
    const out = await tools.invoke({
      tool: 'search_files',
      args: { query: '' }, // query 至少 1 个字符
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('failed')
    expect(shell.calls).toHaveLength(0)
  })
})

describe('ToolLayer：权限是物理闸门，不是 UI 装饰', () => {
  it('路径逃逸被拒时，一次 IPC 都不发', async () => {
    const { tools, shell } = layer('yolo')
    const out = await tools.invoke({
      tool: 'read_file',
      args: { path: '../../etc/passwd' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('denied')
    expect(shell.calls).toHaveLength(0)
  })

  it('没有审批通道时失败关闭，并说明原因', async () => {
    const { permission } = layer('act')
    const gate = await gateToolCall({
      permission,
      tool: 'read_file',
      risk: 'write', // 写类操作在 act 下必须问人
      args: { path: 'a.ts' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(gate.kind).toBe('deny')
    if (gate.kind === 'deny') expect(gate.reason).toContain('没有审批通道')
  })
})

describe('gateToolCall：审批往返', () => {
  function engine(mode: 'plan' | 'act' | 'yolo' = 'act') {
    return new PermissionEngine({ workspaceRoots: [ROOT], mode })
  }

  it('用户同意后放行，且请求里带着 risk 与规则命中', async () => {
    const seen: PermissionRequest[] = []
    const approver = {
      async approve(req: PermissionRequest): Promise<PermissionDecision> {
        seen.push(req)
        return { requestId: req.requestId, decision: 'approve' }
      },
    }
    const gate = await gateToolCall({
      permission: engine(),
      approver,
      tool: 'read_file',
      risk: 'write',
      args: { path: '.github/workflows/ci.yml' }, // 非敏感但需单独确认的目标
      turnId: 't1',
      callId: 'c1',
    })
    expect(gate.kind).toBe('go')
    expect(seen).toHaveLength(1)
    expect(seen[0].ruleHits.some((h) => h.includes('ci-workflow'))).toBe(true)
  })

  it('用户拒绝时不执行，理由是用户给的', async () => {
    const approver = {
      async approve(req: PermissionRequest): Promise<PermissionDecision> {
        return { requestId: req.requestId, decision: 'deny', reason: '别动这个文件' }
      },
    }
    const gate = await gateToolCall({
      permission: engine(),
      approver,
      tool: 'read_file',
      risk: 'write',
      args: { path: 'a.ts' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(gate).toMatchObject({ kind: 'deny', reason: '别动这个文件' })
  })

  it('「本轮都放行」只管同类操作', async () => {
    const permission = engine()
    const decisions: PermissionDecision['decision'][] = ['approveTurn']
    const approver = {
      async approve(req: PermissionRequest): Promise<PermissionDecision> {
        const decision = decisions.shift() ?? 'deny'
        return decision === 'deny'
          ? { requestId: req.requestId, decision: 'deny' }
          : decision === 'approveTurn'
            ? { requestId: req.requestId, decision: 'approveTurn' }
            : { requestId: req.requestId, decision: 'approve' }
      },
    }
    const first = await gateToolCall({
      permission,
      approver,
      tool: 'read_file',
      risk: 'write',
      args: { path: 'a.ts' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(first.kind).toBe('go')
    // 同类操作不再问人（approver 已被消耗光，再问就会 deny）
    const second = await gateToolCall({
      permission,
      approver,
      tool: 'read_file',
      risk: 'write',
      args: { path: 'b.ts' },
      turnId: 't1',
      callId: 'c2',
    })
    expect(second.kind).toBe('go')
    // 换工具就还得问
    const third = await gateToolCall({
      permission,
      approver,
      tool: 'list_dir',
      risk: 'write',
      args: { path: 'c' },
      turnId: 't1',
      callId: 'c3',
    })
    expect(third.kind).toBe('deny')
  })

  it('用户在审批里改成逃逸路径 → 重新校验后拒绝', async () => {
    const approver = {
      async approve(req: PermissionRequest): Promise<PermissionDecision> {
        return {
          requestId: req.requestId,
          decision: 'edit',
          args: { path: '../../etc/passwd' },
        }
      },
    }
    const gate = await gateToolCall({
      permission: engine('act'),
      approver,
      tool: 'read_file',
      risk: 'write',
      args: { path: 'a.ts' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(gate.kind).toBe('deny')
    if (gate.kind === 'deny') expect(gate.ruleHits).toContain('path-escape')
  })

  it('反复修改参数超过上限就放弃（防审批死循环）', async () => {
    // 每次都改成一个"合法但仍需审批"的参数：不设上限就会无限问人
    const approve = vi.fn(async (req: PermissionRequest): Promise<PermissionDecision> => ({
      requestId: req.requestId,
      decision: 'edit',
      args: { path: `a${req.requestId.length}.ts` },
    }))
    const gate = await gateToolCall({
      permission: engine('act'),
      approver: { approve },
      tool: 'read_file',
      risk: 'write',
      args: { path: 'a.ts' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(gate).toMatchObject({ kind: 'deny', ruleHits: ['approval-loop'] })
    expect(approve).toHaveBeenCalledTimes(3)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// write_file：会改用户文件的工具。这里测的不是"能不能写"，而是四条护栏：
//   ① 审批里必须带着 diff（看不见改动就是盲签）
//   ② 落盘必须带 baseVersion（别人的改动不能被静默覆盖）
//   ③ 冲突要失败退出，而不是强行写
//   ④ plan 模式根本不该问人，直接拒
// ─────────────────────────────────────────────────────────────────────────────

interface WriteShell {
  exists?: boolean
  isDirectory?: boolean
  text?: string
  version?: string
  conflict?: boolean
  /** 壳返回的诊断（写完之后自动回灌用）；缺省表示壳不支持 diagnostics */
  diagnostics?: { items: unknown[]; truncated?: boolean; analyzed?: number }
  /** 壳返回的终端结果（run_terminal 用）；缺省表示壳没实现 terminal/run */
  terminal?: {
    exitCode?: number | null
    stdout?: string
    stderr?: string
    truncated?: boolean
    timedOut?: boolean
    interactiveDetected?: boolean
    redacted?: boolean
    cancelled?: boolean
  }
  /** 可选：自定义 terminal/run 的异步响应（取消联动测试用） */
  terminalHandler?: (params: any) => Promise<unknown>
}

function writeShell(opts: WriteShell = {}) {
  const calls: Array<{ method: string; params: any }> = []
  const notifications: Array<{ method: string; params: any }> = []
  const peer = {
    async call(method: string, params: any): Promise<unknown> {
      calls.push({ method, params })
      switch (params?.op) {
        case 'fs/stat':
          return {
            exists: opts.exists ?? true,
            isFile: !(opts.isDirectory ?? false),
            isDirectory: opts.isDirectory ?? false,
            version: opts.version ?? 'v1',
          }
        case 'fs/read':
          return {
            text: opts.text ?? 'line one\nline two',
            version: opts.version ?? 'v1',
            eol: '\r\n',
            fromBuffer: true,
            truncated: false,
          }
        case 'fs/write':
          return opts.conflict
            ? { ok: false, newVersion: 'v2-disk', appliedVia: 'fs', conflict: true }
            : { ok: true, newVersion: 'v9', appliedVia: 'workspaceEdit' }
        case 'terminal/run': {
          if (opts.terminalHandler !== undefined) return await opts.terminalHandler(params)
          const t = opts.terminal
          if (t === undefined) throw new Error('壳未实现 terminal/run')
          return {
            exitCode: t.exitCode === undefined ? 0 : t.exitCode,
            stdout: t.stdout ?? '',
            stderr: t.stderr ?? '',
            truncated: t.truncated ?? false,
            timedOut: t.timedOut ?? false,
            interactiveDetected: t.interactiveDetected ?? false,
            redacted: t.redacted ?? false,
            cancelled: t.cancelled ?? false,
          }
        }
        case 'diagnostics/get': {
          const d = opts.diagnostics
          if (d === undefined) throw new Error('壳未实现 diagnostics/get')
          return { items: d.items, truncated: d.truncated ?? false, analyzed: d.analyzed ?? 1 }
        }
        default:
          throw new Error(`未预期的 op: ${String(params?.op)}`)
      }
    },
    notify(method: string, params: any): void {
      notifications.push({ method, params })
    },
  }
  return { peer: peer as unknown as Peer, calls, notifications }
}

function writeLayer(
  opts: WriteShell,
  mode: 'plan' | 'act' | 'yolo',
  decision: (req: PermissionRequest) => PermissionDecision,
  options: { autoDiagnostics?: boolean; terminalSecrets?: () => readonly string[] } = {},
) {
  const shell = writeShell(opts)
  const requests: PermissionRequest[] = []
  const approver = {
    async approve(req: PermissionRequest): Promise<PermissionDecision> {
      requests.push(req)
      return decision(req)
    },
  }
  const permission = new PermissionEngine({ workspaceRoots: [ROOT], mode })
  const tools = new ToolLayer(new EditorGateway(shell.peer), permission, approver, undefined, options)
  return { tools, shell, requests }
}

const approve = (req: PermissionRequest): PermissionDecision => ({
  requestId: req.requestId,
  decision: 'approve',
})

describe('write_file：diff 先给人看，再谈落盘', () => {
  it('审批请求里带着 diff（全文 + 行数统计），批准后用读到的版本落盘', async () => {
    const { tools, shell, requests } = writeLayer({ text: 'a\nb', version: 'v1' }, 'act', approve)
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: 'src/a.ts', content: 'a\nB\nc' },
      turnId: 't1',
      callId: 'c1',
    })

    expect(out.status).toBe('done')
    expect(requests).toHaveLength(1)
    expect(requests[0].diff).toMatchObject({
      path: 'src/a.ts',
      before: 'a\nb',
      after: 'a\nB\nc',
      baseVersion: 'v1',
      stats: { added: 2, removed: 1 },
    })

    const write = shell.calls.find((c) => c.params.op === 'fs/write')
    expect(write?.params).toMatchObject({
      path: 'src/a.ts',
      content: 'a\nB\nc',
      baseVersion: 'v1',
      eol: '\r\n', // 沿用原文件的换行风格，不把 CRLF 文件改脏
    })
  })

  it('用户拒绝时绝不落盘', async () => {
    const { tools, shell } = writeLayer({}, 'act', (req) => ({
      requestId: req.requestId,
      decision: 'deny',
      reason: '这个文件别动',
    }))
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: 'src/a.ts', content: 'x' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('denied')
    expect(shell.calls.some((c) => c.params.op === 'fs/write')).toBe(false)
  })

  it('审批期间文件被改 → 失败退出，并告诉模型重新读', async () => {
    const { tools } = writeLayer({ conflict: true }, 'act', approve)
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: 'src/a.ts', content: 'x' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('failed')
    if (out.status === 'failed') {
      expect(out.error).toContain('重新读取')
      expect(out.error).toContain('v2-disk')
    }
  })

  it('模型给的 baseVersion 已过期：直接失败，不打扰用户也不落盘', async () => {
    const { tools, shell, requests } = writeLayer({ version: 'v5' }, 'act', approve)
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: 'src/a.ts', content: 'x', baseVersion: 'v1' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('failed')
    if (out.status === 'failed') expect(out.error).toContain('重新读取')
    expect(requests).toHaveLength(0)
    expect(shell.calls.some((c) => c.params.op === 'fs/write')).toBe(false)
  })

  it('新建文件：before 为空，用"缺失"版本号开锁', async () => {
    const { tools, requests } = writeLayer({ exists: false }, 'act', approve)
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: 'src/new.ts', content: 'hello\n' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('done')
    expect(requests[0].diff).toMatchObject({
      before: '',
      after: 'hello\n',
      baseVersion: 'sha1:missing',
      stats: { added: 2, removed: 0 },
    })
  })

  it('目标其实是目录：不进入审批，直接失败', async () => {
    const { tools, requests } = writeLayer({ isDirectory: true }, 'act', approve)
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: 'src', content: 'x' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('failed')
    expect(requests).toHaveLength(0)
  })

  it('plan 模式下写操作直接拒，不会去问人', async () => {
    const { tools, requests, shell } = writeLayer({}, 'plan', approve)
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: 'src/a.ts', content: 'x' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('denied')
    expect(requests).toHaveLength(0)
    expect(shell.calls.some((c) => c.params.op === 'fs/write')).toBe(false)
  })

  it('写进 .git/ 是硬拒（连审批都不弹）', async () => {
    const { tools, requests, shell } = writeLayer({}, 'yolo', approve)
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: '.git/config', content: 'x' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('denied')
    expect(requests).toHaveLength(0)
    expect(shell.calls).toHaveLength(0)
  })

  it('敏感文件在准备 diff 前就拒绝，一次 IPC 都不发', async () => {
    const { tools, requests, shell } = writeLayer({}, 'yolo', approve)
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: 'config/.env.local', content: 'x' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('denied')
    expect(requests).toHaveLength(0)
    expect(shell.calls).toHaveLength(0)
  })
})

describe('get_diagnostics：把 IDE 的真话交给模型', () => {
  const DIAG = {
    items: [
      { path: 'src/a.ts', line: 7, column: 3, severity: 'warning', message: '未使用变量' },
      { path: 'src/a.ts', line: 2, column: 1, severity: 'error', message: '类型不匹配' },
      { path: 'src/a.ts', line: 9, column: 5, severity: 'hint', message: '可以简化' },
    ],
    truncated: false,
    analyzed: 1,
  }

  it('默认只要 error：按严重级排序、给出计数，hint 被过滤掉', async () => {
    const shell = fakeShell({ 'diagnostics/get': () => DIAG })
    const tools = new ToolLayer(new EditorGateway(shell.peer), new PermissionEngine({
      workspaceRoots: [ROOT],
      mode: 'act',
    }))
    const out = await tools.invoke({
      tool: 'get_diagnostics',
      args: { paths: ['src/a.ts'] },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('done')
    const r = out.status === 'done' ? (out.result as any) : undefined
    expect(r.items).toHaveLength(1)
    expect(r.items[0].message).toBe('类型不匹配')
    expect(r.counts).toEqual({ error: 1, warning: 1, info: 0, hint: 1 })
    expect(r.analyzed).toBe(1)
    expect(r.truncated).toBe(false)
  })

  it('minSeverity=warning 时保留警告，并按 limit 截断且如实置 truncated', async () => {
    const shell = fakeShell({ 'diagnostics/get': () => DIAG })
    const tools = new ToolLayer(new EditorGateway(shell.peer), new PermissionEngine({
      workspaceRoots: [ROOT],
      mode: 'act',
    }))
    const out = await tools.invoke({
      tool: 'get_diagnostics',
      args: { paths: ['src/a.ts'], minSeverity: 'warning', limit: 1 },
      turnId: 't1',
      callId: 'c1',
    })
    const r = out.status === 'done' ? (out.result as any) : undefined
    expect(r.items).toHaveLength(1)
    expect(r.items[0].severity).toBe('error')
    expect(r.truncated).toBe(true)
  })

  it('壳一个文件都没分析时，明确提示"别当成没有错误"', async () => {
    const shell = fakeShell({
      'diagnostics/get': () => ({ items: [], truncated: false, analyzed: 0 }),
    })
    const tools = new ToolLayer(new EditorGateway(shell.peer), new PermissionEngine({
      workspaceRoots: [ROOT],
      mode: 'act',
    }))
    const out = await tools.invoke({
      tool: 'get_diagnostics',
      args: { paths: ['src/new.ts'] },
      turnId: 't1',
      callId: 'c1',
    })
    const r = out.status === 'done' ? (out.result as any) : undefined
    expect(r.analyzed).toBe(0)
    expect(String(r.hint)).toContain('不要据此认为没有错误')
  })

  it('paths 为空是被拒的参数（不发 IPC）', async () => {
    const shell = fakeShell({})
    const tools = new ToolLayer(new EditorGateway(shell.peer), new PermissionEngine({
      workspaceRoots: [ROOT],
      mode: 'act',
    }))
    const out = await tools.invoke({
      tool: 'get_diagnostics',
      args: { paths: [] },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('failed')
    expect(shell.calls.some((c) => c.params.op === 'diagnostics/get')).toBe(false)
  })
})

describe('写完之后自动回灌诊断', () => {
  const BAD = {
    items: [{ path: 'src/a.ts', line: 3, column: 1, severity: 'error', message: '找不到名字 x' }],
    analyzed: 1,
  }

  it('开启后写入结果里带上 errors/warnings 与首条消息', async () => {
    const { tools } = writeLayer({ text: 'a\nb', version: 'v1', diagnostics: BAD }, 'act', approve, {
      autoDiagnostics: true,
    })
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: 'src/a.ts', content: 'a\nb\nc' },
      turnId: 't1',
      callId: 'c1',
    })
    const r = out.status === 'done' ? (out.result as any) : undefined
    expect(r.ok).toBe(true)
    expect(r.diagnostics.errors).toBe(1)
    expect(r.diagnostics.items[0].message).toBe('找不到名字 x')
  })

  it('未开启（壳没声明 diagnostics）时完全不发 diagnostics/get', async () => {
    const { tools, shell } = writeLayer({ text: 'a\nb', version: 'v1' }, 'act', approve)
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: 'src/a.ts', content: 'a\nb\nc' },
      turnId: 't1',
      callId: 'c1',
    })
    expect(out.status).toBe('done')
    expect(shell.calls.some((c) => c.params.op === 'diagnostics/get')).toBe(false)
  })

  it('壳查诊断时抛错，写入本身仍然是成功', async () => {
    const { tools } = writeLayer({ text: 'a\nb', version: 'v1' }, 'act', approve, {
      autoDiagnostics: true,
    })
    const out = await tools.invoke({
      tool: 'write_file',
      args: { path: 'src/a.ts', content: 'a\nb\nc' },
      turnId: 't1',
      callId: 'c1',
    })
    const r = out.status === 'done' ? (out.result as any) : undefined
    expect(out.status).toBe('done')
    expect(r.ok).toBe(true)
    expect(String(r.diagnostics.unavailable)).toContain('diagnostics/get')
  })
})

describe('diffStats', () => {
  it('按公共前后缀裁剪，得出增删行数', () => {
    expect(diffStats('a\nb\nc', 'a\nB\nc')).toEqual({ added: 1, removed: 1 })
    expect(diffStats('', 'a\nb')).toEqual({ added: 2, removed: 0 })
    expect(diffStats('a\nb', '')).toEqual({ added: 0, removed: 2 })
    expect(diffStats('same', 'same')).toEqual({ added: 0, removed: 0 })
  })
})

describe('run_terminal：跑命令必须过审批，结果如实转述', () => {
  it('act 模式下跑命令要问人：批准后才发 terminal/run，并回传退出码与输出', async () => {
    const { tools, shell, requests } = writeLayer(
      { terminal: { exitCode: 0, stdout: 'ok 3 tests' } },
      'act',
      approve,
    )
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'pnpm test' },
      turnId: 't1',
      callId: 'c1',
    })

    expect(out.status).toBe('done')
    expect(requests).toHaveLength(1)
    expect(requests[0].tool).toBe('run_terminal')
    expect(requests[0].risk).toBe('execute')
    const sent = shell.calls.find((c) => c.params?.op === 'terminal/run')
    expect(sent?.params.command).toBe('pnpm test')
    expect(sent?.params.cwd).toBe('/repo')
    expect(sent?.params.timeoutMs).toBe(120_000)
    expect(out.result).toMatchObject({ command: 'pnpm test', cwd: '/repo', exitCode: 0, ok: true })
  })

  it('yolo 模式也逐条请求审批；用户拒绝时命令一条 IPC 都不发', async () => {
    const { tools, shell, requests } = writeLayer({}, 'yolo', (req) => ({
      requestId: req.requestId,
      decision: 'deny',
      reason: '测试拒绝',
    }))
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'pnpm test' },
      turnId: 't1',
      callId: 'c1',
    })

    expect(out.status).toBe('denied')
    expect(requests).toHaveLength(1)
    expect(requests[0].forceAskReason).toContain('终端命令')
    expect(shell.calls).toHaveLength(0)
  })

  it('命令命中黑名单（rm -rf /）直接拒绝，且一条 IPC 都不发', async () => {
    const { tools, shell, requests } = writeLayer({}, 'act', approve)
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'rm -rf /' },
      turnId: 't1',
      callId: 'c1',
    })

    expect(out.status).toBe('denied')
    expect(out.ruleHits).toContain('command:rm-rf-root')
    expect(shell.calls).toHaveLength(0)
    expect(requests).toHaveLength(0)
  })

  it('cwd 逃出工作区直接拒绝，一条 IPC 都不发', async () => {
    const { tools, shell } = writeLayer({}, 'yolo', approve)
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'ls', cwd: '../../etc' },
      turnId: 't1',
      callId: 'c1',
    })

    expect(out.status).toBe('denied')
    expect(out.ruleHits).toContain('cwd-escape')
    expect(shell.calls).toHaveLength(0)
  })

  it('用户拒绝时不执行命令（零 IPC）', async () => {
    const { tools, shell } = writeLayer({}, 'act', (req) => ({
      requestId: req.requestId,
      decision: 'deny',
    }))
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'pnpm build' },
      turnId: 't1',
      callId: 'c1',
    })

    expect(out.status).toBe('denied')
    expect(shell.calls).toHaveLength(0)
  })

  it('没有审批通道时失败关闭（act 模式不允许悄悄跑命令）', async () => {
    const shell = writeShell({ terminal: {} })
    const permission = new PermissionEngine({ workspaceRoots: [ROOT], mode: 'act' })
    const tools = new ToolLayer(new EditorGateway(shell.peer), permission)
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'pnpm test' },
      turnId: 't1',
      callId: 'c1',
    })

    expect(out.status).toBe('denied')
    expect(shell.calls).toHaveLength(0)
  })

  it('超时被终止时如实标记 timedOut，并说明输出可能不完整', async () => {
    const { tools } = writeLayer(
      { terminal: { exitCode: null, stdout: 'partial', timedOut: true } },
      'yolo',
      approve,
    )
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'sleep 999', timeoutMs: 5_000 },
      turnId: 't1',
      callId: 'c1',
    })

    expect(out.status).toBe('done')
    expect(out.result).toMatchObject({ timedOut: true, exitCode: null, ok: false })
    expect(String((out.result as { notes?: string[] }).notes?.join(' '))).toContain('超时')
  })

  it('长输出按 maxOutputBytes 截断，头尾都留并如实标记 truncated', async () => {
    const long = `HEAD${'x'.repeat(50_000)}TAIL`
    const { tools } = writeLayer({ terminal: { stdout: long } }, 'yolo', approve)
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'cat big.log', maxOutputBytes: 2_048 },
      turnId: 't1',
      callId: 'c1',
    })

    const r = out.result as { stdout: string; truncated: boolean; notes?: string[] }
    expect(r.truncated).toBe(true)
    expect(Buffer.byteLength(r.stdout, 'utf8')).toBeLessThanOrEqual(2_048)
    expect(r.stdout.startsWith('HEAD')).toBe(true)
    expect(r.stdout.endsWith('TAIL')).toBe(true)
    expect(r.notes?.join(' ')).toContain('截断')
  })

  it('输出脱敏：常见凭据形态与已知模型密钥都不进结果，并如实带 redacted/note', async () => {
    const secret = 'sk-provider-secret-123456'
    const { tools } = writeLayer(
      {
        terminal: {
          stdout: `Authorization: Bearer abcdef123456\nDEEPSEEK_API_KEY=${secret}\nnormal output`,
          stderr: `https://alice:hunter2@example.com/repo.git\ntoken=opaque-token-123`,
        },
      },
      'yolo',
      approve,
      { terminalSecrets: () => [secret] },
    )
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'print-config' },
      turnId: 't1',
      callId: 'c1',
    })
    const r = out.result as {
      stdout: string
      stderr: string
      redacted: boolean
      notes?: string[]
    }
    expect(out.status).toBe('done')
    expect(r.redacted).toBe(true)
    expect(r.stdout).toContain('normal output')
    expect(r.stdout).not.toContain('abcdef123456')
    expect(r.stdout).not.toContain(secret)
    expect(r.stderr).not.toContain('hunter2')
    expect(r.stderr).not.toContain('opaque-token-123')
    expect(r.notes?.join(' ')).toContain('脱敏')
  })

  it('脱敏在截断之前做：超长凭据值不会在截断边界留下半截', async () => {
    const value = `sk-${'z'.repeat(4000)}`
    const { tools } = writeLayer(
      { terminal: { stdout: `password=${value}\n${'x'.repeat(5_000)}\nEND` } },
      'yolo',
      approve,
    )
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'print-config', maxOutputBytes: 2_048 },
      turnId: 't1',
      callId: 'c1',
    })
    const r = out.result as { stdout: string; truncated: boolean; redacted: boolean }
    expect(r.redacted).toBe(true)
    expect(r.truncated).toBe(true)
    expect(r.stdout).not.toContain('zzzzzzzzzzzzzzzz')
    expect(r.stdout).toContain('[REDACTED]')
  })

  it('壳已脱敏但 Core 没再命中模式时，仍保留 redacted 标记与说明', async () => {
    const { tools } = writeLayer(
      { terminal: { stdout: 'already cleaned', redacted: true } },
      'yolo',
      approve,
    )
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'echo cleaned' },
      turnId: 't1',
      callId: 'c1',
    })
    const r = out.result as { redacted: boolean; notes?: string[] }
    expect(r.redacted).toBe(true)
    expect(r.notes?.join(' ')).toContain('脱敏')
  })

  it('普通输出不误标 redacted，也不追加噪音说明', async () => {
    const { tools } = writeLayer(
      { terminal: { stdout: 'PASS 3 tests\nToken count: 42' } },
      'yolo',
      approve,
    )
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'pnpm test' },
      turnId: 't1',
      callId: 'c1',
    })
    const r = out.result as { redacted: boolean; notes?: string[] }
    expect(r.redacted).toBe(false)
    expect(r.notes?.join(' ') ?? '').not.toContain('脱敏')
  })

  it('看起来在等输入时给出可执行的建议（加 -y/--yes），而不是只说失败', async () => {
    const { tools } = writeLayer(
      { terminal: { exitCode: null, timedOut: true, interactiveDetected: true } },
      'yolo',
      approve,
    )
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'some-cli init' },
      turnId: 't1',
      callId: 'c1',
    })

    const notes = (out.result as { notes?: string[] }).notes?.join(' ') ?? ''
    expect(notes).toContain('--yes')
  })

  it('壳报告 cancelled 时 ok=false，并说明是用户取消而非信号终止', async () => {
    const { tools } = writeLayer(
      { terminal: { exitCode: null, cancelled: true, stdout: 'partial' } },
      'yolo',
      approve,
    )
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'npm run dev' },
      turnId: 't1',
      callId: 'c1',
    })

    expect(out.status).toBe('done')
    expect(out.result).toMatchObject({ ok: false, cancelled: true, exitCode: null })
    const notes = (out.result as { notes?: string[] }).notes?.join(' ') ?? ''
    expect(notes).toContain('取消')
    expect(notes).not.toContain('进程被信号终止')
  })

  it('执行期间中止：向壳发 terminal/cancel，按 terminalId 关联且同一 id 不再执行', async () => {
    let resolveTerminal: ((value: unknown) => void) | undefined
    let sent: any
    const { tools, shell } = writeLayer(
      {
        terminalHandler: (params) => {
          sent = params
          return new Promise((resolve) => {
            resolveTerminal = resolve
          })
        },
      },
      'yolo',
      approve,
    )
    const controller = new AbortController()
    const running = tools.invoke({
      tool: 'run_terminal',
      args: { command: 'npm run dev' },
      turnId: 't1',
      callId: 'c1',
      signal: controller.signal,
    })

    await vi.waitFor(() => expect(sent).toBeDefined())
    expect(typeof sent.terminalId).toBe('string')
    expect(sent.terminalId.length).toBeGreaterThan(0)

    controller.abort()
    await vi.waitFor(() => expect(shell.notifications).toHaveLength(1))
    expect(shell.notifications[0]).toEqual({
      method: Methods.terminalCancel,
      params: { terminalId: sent.terminalId },
    })

    resolveTerminal?.({
      exitCode: null,
      stdout: 'partial',
      stderr: '',
      truncated: false,
      timedOut: false,
      interactiveDetected: false,
      redacted: false,
      cancelled: true,
    })
    const out = await running
    expect(out.status).toBe('done')
    expect(out.result).toMatchObject({ ok: false, cancelled: true, exitCode: null })
    expect((out.result as { notes?: string[] }).notes?.join(' ')).toContain('取消')
  })

  it('开始前已取消：不审批、不发 terminal/run、不发取消通知', async () => {
    const { tools, shell, requests } = writeLayer({ terminal: {} }, 'yolo', approve)
    const controller = new AbortController()
    controller.abort()
    const out = await tools.invoke({
      tool: 'run_terminal',
      args: { command: 'pnpm test' },
      turnId: 't1',
      callId: 'c1',
      signal: controller.signal,
    })

    expect(out.status).toBe('failed')
    expect(String((out as { error?: string }).error)).toContain('取消')
    expect(requests).toHaveLength(0)
    expect(shell.calls).toHaveLength(0)
    expect(shell.notifications).toHaveLength(0)
  })

  it('参数非法（空命令 / 超范围超时）直接失败且不发 IPC', async () => {
    const { tools, shell } = writeLayer({}, 'yolo', approve)
    for (const args of [{ command: '' }, { command: 'ls', timeoutMs: 10 }, { command: 'ls', maxOutputBytes: 7 }]) {
      const out = await tools.invoke({
        tool: 'run_terminal',
        args,
        turnId: 't1',
        callId: 'c1',
      })
      expect(out.status).toBe('failed')
    }
    expect(shell.calls).toHaveLength(0)
  })
})
