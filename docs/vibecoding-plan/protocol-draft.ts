// ⚠️⚠️⚠️ 已归档：本文件是协议 v0.1 的**早期草案**，已被代码取代，请勿据此实现。
// 真实协议（含后续冻结的 MAX_FRAME_BYTES、ALWAYS_ASK、Platform 枚举、client.name 枚举约束等）
// 以 packages/protocol/src/index.ts 为准；两者冲突时永远以代码为准。
// 保留本文件仅为记录当初的设计意图，不要再修改它。
//
// packages/protocol/src/index.ts
// vibecoding agent 协议 v0.1 —— Core 与两端壳之间的唯一契约。
// 规则：只加字段不改语义；改语义必须换方法名并 bump 主版本。
// Kotlin 侧由本文件生成 data class，并由 fixture 契约测试保证不漂移。

import { z } from 'zod'

export const PROTOCOL_VERSION = '0.1.0'
export const SUPPORTED_PROTOCOL_VERSIONS = ['0.1.0'] as const

// ─────────────────────────────────────────────────────────────
// 0. 通用
// ─────────────────────────────────────────────────────────────

export const Platform = z.enum(['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'])
export type Platform = z.infer<typeof Platform>

export const Risk = z.enum(['read', 'write', 'execute', 'network', 'destructive'])
export type Risk = z.infer<typeof Risk>

/** 审批不可被跳过的风险级。Core 与壳都必须硬编码这一条。 */
export const ALWAYS_ASK: Risk[] = ['destructive']

export const Mode = z.enum(['plan', 'act', 'yolo'])
export type Mode = z.infer<typeof Mode>

export const ErrorCode = z.enum([
  'PROTOCOL_INCOMPATIBLE',
  'PROVIDER_AUTH',
  'PROVIDER_RATE_LIMIT',
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_CONTEXT_OVERFLOW',
  'TOOL_DENIED_BY_USER',
  'TOOL_PATH_ESCAPED',
  'TOOL_WRITE_CONFLICT',   // baseVersion 不匹配：用户手改了文件
  'TOOL_TIMEOUT',
  'LOOP_DETECTED',
  'BUDGET_EXCEEDED',
  'CANCELLED',
  'CORE_CRASHED',
  'INTERNAL',
])
export type ErrorCode = z.infer<typeof ErrorCode>

// ─────────────────────────────────────────────────────────────
// 1. 握手
// ─────────────────────────────────────────────────────────────

export const ClientCapabilities = z.object({
  diffPreview: z.boolean(),
  terminal: z.boolean(),
  diagnostics: z.boolean(),
  psiAwareEdit: z.boolean().optional(), // JetBrains 独有：走 PSI 的结构化改写
})

export const CoreCapabilities = z.object({
  streaming: z.boolean(),
  checkpoint: z.boolean(),
  mcpServer: z.boolean(),
  semanticIndex: z.boolean().optional(),
})

export const InitializeParams = z.object({
  protocolVersion: z.string(),
  client: z.object({
    name: z.enum(['vscode', 'jetbrains']),
    ideVersion: z.string(),
    clientVersion: z.string(),
    platform: Platform,
    // 注意：Remote-SSH / Dev Containers 下这里必须是「远端」平台，不是本地
    workspaceRoots: z.array(z.string()).min(1),
  }),
  capabilities: ClientCapabilities,
})

export const InitializeResult = z.object({
  protocolVersion: z.string(),
  coreVersion: z.string(),
  capabilities: CoreCapabilities,
  compatible: z.boolean(),
  /** compatible=false 时给出人话原因与升级指引，UI 必须原样展示，禁止静默降级 */
  message: z.string().optional(),
})

// ─────────────────────────────────────────────────────────────
// 2. 上下文（由壳采集后传入，Core 不自行猜测编辑器状态）
// ─────────────────────────────────────────────────────────────

export const ContextItem = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('selection'),
    path: z.string(),
    text: z.string(),
    startLine: z.number().int(),
    endLine: z.number().int(),
    eol: z.enum(['\n', '\r\n']),   // CRLF 陷阱：必须显式携带并作为改写约束
    dirty: z.boolean(),            // 来自未保存 buffer
  }),
  z.object({ kind: z.literal('file'), path: z.string(), text: z.string(), eol: z.enum(['\n', '\r\n']), version: z.string(), dirty: z.boolean() }),
  z.object({ kind: z.literal('diagnostics'), path: z.string(), items: z.array(z.object({ severity: z.enum(['error', 'warning']), line: z.number().int(), message: z.string(), source: z.string().optional() })) }),
  z.object({ kind: z.literal('terminalOutput'), id: z.string(), tail: z.string() }),
  z.object({ kind: z.literal('note'), text: z.string() }), // 用户手写的补充说明
])
export type ContextItem = z.infer<typeof ContextItem>

// ─────────────────────────────────────────────────────────────
// 3. 会话
// ─────────────────────────────────────────────────────────────

export const SessionCreateParams = z.object({ mode: Mode.default('act') })
export const SessionCreateResult = z.object({ sessionId: z.string(), model: z.string(), provider: z.string() })

export const PromptParams = z.object({
  sessionId: z.string(),
  text: z.string(),
  context: z.array(ContextItem).default([]),
})
export const PromptResult = z.object({ turnId: z.string() }) // 正文走通知流，不走 result

// ─────────────────────────────────────────────────────────────
// 4. 权限审批（Core → 壳 反向请求）
// ─────────────────────────────────────────────────────────────

export const Diff = z.object({
  path: z.string(),
  before: z.string(),
  after: z.string(),
  baseVersion: z.string(), // 乐观锁：壳落盘前必须重校验
  stats: z.object({ added: z.number().int(), removed: z.number().int() }),
})

export const PermissionRequest = z.object({
  requestId: z.string(),
  turnId: z.string(),
  tool: z.string(),
  args: z.record(z.unknown()),
  risk: Risk,
  /** 命中黑名单规则时给出命中项，UI 高亮显示，让用户知道为什么被拦 */
  ruleHits: z.array(z.string()).default([]),
  diff: Diff.optional(),
  /** yolo 模式下也强制审批的原因（如 destructive） */
  forceAskReason: z.string().optional(),
})

export const PermissionDecision = z.discriminatedUnion('decision', [
  z.object({ requestId: z.string(), decision: z.literal('approve') }),
  z.object({ requestId: z.string(), decision: z.literal('approveTurn') }), // 本轮同类操作都放行
  z.object({ requestId: z.string(), decision: z.literal('edit'), args: z.record(z.unknown()) }), // 用户改参数后放行
  z.object({ requestId: z.string(), decision: z.literal('deny'), reason: z.string().optional() }),
])

// ─────────────────────────────────────────────────────────────
// 5. 编辑器反向调用（Core → 壳）：文件与终端的唯一出口
//    设计要点：Core 永远不直接持有 fs / shell 句柄。
//    原因：① 未保存 buffer 只在壳里 ② 写必须进 IDE 的 undo 栈 ③ 终端要用户可见可中断
// ─────────────────────────────────────────────────────────────

export const EditorOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('fs/read'), path: z.string(), prefer: z.enum(['buffer', 'disk']).default('buffer') }),
  z.object({ op: z.literal('fs/write'), path: z.string(), content: z.string(), baseVersion: z.string(), eol: z.enum(['\n', '\r\n']) }),
  z.object({ op: z.literal('fs/stat'), path: z.string() }),
  z.object({ op: z.literal('fs/previewDiff'), diff: Diff }), // 只预览不落盘
  z.object({ op: z.literal('terminal/run'), command: z.string(), cwd: z.string(), timeoutMs: z.number().int().default(120_000), maxOutputBytes: z.number().int().default(65_536) }),
  z.object({ op: z.literal('diagnostics/get'), paths: z.array(z.string()) }),
  z.object({ op: z.literal('open/show'), path: z.string(), line: z.number().int().optional() }),
])
export type EditorOp = z.infer<typeof EditorOp>

export const FsReadResult = z.object({ text: z.string(), version: z.string(), eol: z.enum(['\n', '\r\n']), fromBuffer: z.boolean(), truncated: z.boolean() })
export const FsWriteResult = z.object({ ok: z.boolean(), newVersion: z.string(), appliedVia: z.enum(['workspaceEdit', 'psi', 'fs']), conflict: z.boolean().optional() })
export const TerminalResult = z.object({ exitCode: z.number().int().nullable(), stdout: z.string(), stderr: z.string(), truncated: z.boolean(), timedOut: z.boolean(), interactiveDetected: z.boolean().default(false) })

// ─────────────────────────────────────────────────────────────
// 6. 流式事件（Core → 壳 通知）
// ─────────────────────────────────────────────────────────────

export const ToolCallStatus = z.enum(['pending', 'awaitingApproval', 'approved', 'running', 'done', 'failed', 'denied'])

export const Event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), turnId: z.string(), partId: z.string(), part: z.string() }),
  z.object({ type: z.literal('reasoning'), turnId: z.string(), partId: z.string(), part: z.string() }),
  z.object({
    type: z.literal('toolCall'),
    turnId: z.string(),
    callId: z.string(),
    tool: z.string(),
    argsPreview: z.string(),
    risk: Risk,
    status: ToolCallStatus,
    resultPreview: z.string().optional(),
    durationMs: z.number().int().optional(),
  }),
  z.object({ type: z.literal('plan'), turnId: z.string(), steps: z.array(z.object({ id: z.string(), title: z.string(), status: z.enum(['todo', 'doing', 'done', 'skipped']) })) }),
  z.object({ type: z.literal('tokenUsage'), turnId: z.string(), input: z.number().int(), output: z.number().int(), cacheRead: z.number().int(), cacheWrite: z.number().int(), costUsd: z.number().optional() }),
  z.object({ type: z.literal('checkpoint'), turnId: z.string(), filesChanged: z.number().int(), added: z.number().int(), removed: z.number().int() }),
  z.object({ type: z.literal('indexStatus'), phase: z.enum(['idle', 'scanning', 'embedding', 'ready', 'failed']), done: z.number().int(), total: z.number().int(), message: z.string().optional() }),
  z.object({ type: z.literal('error'), turnId: z.string().optional(), code: ErrorCode, retryable: z.boolean(), detail: z.string(), hint: z.string().optional() }),
  z.object({ type: z.literal('turnEnd'), turnId: z.string(), stopReason: z.enum(['endTurn', 'cancelled', 'budgetExceeded', 'loopDetected', 'maxSteps', 'error']) }),
])
export type Event = z.infer<typeof Event>

// ─────────────────────────────────────────────────────────────
// 7. Provider / 模型
// ─────────────────────────────────────────────────────────────

export const ProviderCaps = z.object({
  streaming: z.boolean(),
  toolCalling: z.enum(['none', 'serial', 'parallel']),
  vision: z.boolean(),
  reasoning: z.boolean(),
  maxContext: z.number().int(),
  maxOutput: z.number().int(),
  jsonMode: z.boolean(),
  /** 探测来源：auto=连接时探测得到，user=用户手改。UI 需区分展示 */
  source: z.enum(['builtin', 'auto', 'user']).default('builtin'),
})

export const ModelInfo = z.object({
  id: z.string(),
  provider: z.enum(['openai', 'anthropic', 'deepseek', 'openai-compatible', 'ollama', 'lmstudio']),
  label: z.string(),
  caps: ProviderCaps,
  local: z.boolean(),
  pricing: z.object({ inputPerMTok: z.number(), outputPerMTok: z.number(), cacheReadPerMTok: z.number().optional() }).optional(),
})

// ─────────────────────────────────────────────────────────────
// 8. Checkpoint（Agent 的准入证，不是可选功能）
// ─────────────────────────────────────────────────────────────

export const CheckpointInfo = z.object({
  id: z.string(),
  turnId: z.string(),
  createdAt: z.string(), // ISO
  label: z.string(),
  filesChanged: z.number().int(),
  added: z.number().int(),
  removed: z.number().int(),
})
export const CheckpointRestoreParams = z.object({ checkpointId: z.string(), strategy: z.enum(['hard', 'merge']).default('merge') })
export const CheckpointRestoreResult = z.object({
  ok: z.boolean(),
  restored: z.array(z.string()),
  /** 用户在 checkpoint 之后又手改过的文件：绝不静默覆盖，交回用户决定 */
  conflicts: z.array(z.object({ path: z.string(), ours: z.string(), theirs: z.string() })),
})

// ─────────────────────────────────────────────────────────────
// 9. JSON-RPC 信封
// ─────────────────────────────────────────────────────────────

export const RpcRequest = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number().int(), z.string()]),
  method: z.string(),
  params: z.unknown().optional(),
})

export const RpcNotification = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string(),
  params: z.unknown().optional(),
})

// ─────────────────────────────────────────────────────────────
// 10. 方法名常量（两端与 CI 都从这里取，禁止裸字符串）
// ─────────────────────────────────────────────────────────────

export const Methods = {
  // 壳 → Core
  initialize: 'initialize',
  sessionCreate: 'session/create',
  sessionPrompt: 'session/prompt',
  sessionCancel: 'session/cancel',
  sessionLoad: 'session/load',
  permissionRespond: 'permission/respond',
  providerList: 'provider/list',
  providerProbe: 'provider/probe',
  indexBuild: 'index/build',
  indexStatus: 'index/status',
  checkpointList: 'checkpoint/list',
  checkpointRestore: 'checkpoint/restore',
  // Core → 壳
  event: 'event',
  requestPermission: 'request/permission',
  requestEditor: 'request/editor',
} as const

// ─────────────────────────────────────────────────────────────
// 11. 未决问题（M0 必须给出书面答案，见 01-架构设计 §12）
// ─────────────────────────────────────────────────────────────
// 1. 多窗口同仓库：索引属主与文件锁归谁？
// 2. Core 崩溃后的会话恢复语义（进行中的 turn 是丢弃还是续跑？）
// 3. Remote-SSH：二进制分发与平台判定细节
// 4. baseVersion 冲突的完整交互（本文只定义了 TOOL_WRITE_CONFLICT 与 conflicts 字段）
// 5. 超大仓库索引的资源上限与降级路径
