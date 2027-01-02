// vibecoding agent 协议 v0.1 —— Core 与两端壳之间的唯一契约。
// 规则：只加字段不改语义；改语义必须换方法名并 bump 主版本。
// Kotlin 侧按本文件的 schema 手写 data class，并由 fixture 契约测试保证不漂移。
// 契约测试的做法：本包导出 JSON fixture（见 fixtures/），TS 与 Kotlin 各自反序列化同一份文件。

import { z } from 'zod'

export * from './sensitive-paths.js'
export * from './terminal-safety.js'
export * from './terminal-redaction.js'

// 帧格式属于契约的一部分（Kotlin 侧要按同一套规则实现），因此一并导出
export * from './framing.js'

export const PROTOCOL_VERSION = '0.1.0'
export const SUPPORTED_PROTOCOL_VERSIONS = ['0.1.0'] as const

// ─────────────────────────────────────────────────────────────
// 0. 通用
// ─────────────────────────────────────────────────────────────

export const Platform = z.enum([
  'win32-x64',
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'linux-arm64',
])
export type Platform = z.infer<typeof Platform>

export const Risk = z.enum(['read', 'write', 'execute', 'network', 'destructive'])
export type Risk = z.infer<typeof Risk>

/** 审批不可被跳过的风险级。Core 与壳都必须硬编码这一条，yolo 模式也不例外。 */
export const ALWAYS_ASK: readonly Risk[] = Object.freeze(['destructive'] as const)

/** 判断某个风险级是否必须审批（即使 mode=yolo） */
export function mustAlwaysAsk(risk: Risk): boolean {
  return ALWAYS_ASK.includes(risk)
}

export const Mode = z.enum(['plan', 'act', 'yolo'])
export type Mode = z.infer<typeof Mode>
export const MODE_NAMES: readonly Mode[] = Object.freeze([...Mode.options])

export const ToolName = z.enum([
  'read_file',
  'list_dir',
  'search_files',
  'write_file',
  // 符号级检索：L1 索引（词法切分 + 符号表 + BM25），不是语义检索
  'find_symbol',
  'file_outline',
  // 读 IDE 诊断：改完之后看编译器/语言服务怎么说，Agent 才能自纠
  'get_diagnostics',
  // 跑一条命令：Agent 自己跑测试/构建来验证改动，而不是嘴上说"应该没问题"
  'run_terminal',
])
export type ToolName = z.infer<typeof ToolName>
/** 稳定顺序的全部工具名（策略过滤与工具目录共用） */
export const TOOL_NAMES: readonly ToolName[] = Object.freeze([...ToolName.options])

export const ErrorCode = z.enum([
  'PROTOCOL_INCOMPATIBLE',
  'PROVIDER_AUTH',
  'PROVIDER_RATE_LIMIT',
  'PROVIDER_QUOTA', // 余额/额度不足：重试无用，需要充值或换 key
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_CONTEXT_OVERFLOW',
  'TOOL_DENIED_BY_USER',
  'TOOL_PATH_ESCAPED',
  'TOOL_WRITE_CONFLICT', // baseVersion 不匹配：用户手改了文件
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
  storage: z.boolean().optional(), // 壳实现了 request/editor 的 storage/read、storage/write（跨进程会话恢复）
  /**
   * 壳是否实现了 `checkpoint/*`。Core 拿它决定"写之前要不要建回滚点"——
   * 不能假设壳支持；当前 VS Code 与 JetBrains 壳都声明 true。
   */
  checkpoint: z.boolean().optional(),
})
export type ClientCapabilities = z.infer<typeof ClientCapabilities>

export const CoreCapabilities = z.object({
  streaming: z.boolean(),
  checkpoint: z.boolean(),
  mcpServer: z.boolean(),
  semanticIndex: z.boolean().optional(),
  /** L1 代码索引（词法符号 + BM25）。与 semanticIndex（向量检索）是两件事，别混为一谈 */
  codeIndex: z.boolean().optional(),
  /** 内联改写（inline/edit）：单次模型调用，只返回替换文本，不自行落盘 */
  inlineEdit: z.boolean().optional(),
})
export type CoreCapabilities = z.infer<typeof CoreCapabilities>

/**
 * 企业管理策略：壳从受信任的策略文件读取后原样传给 Core，Core 负责裁决。
 *
 * - 省略的字段 = 不做额外限制；只有显式配置才会收紧权限，不会放宽任何既有硬规则。
 * - `allowedTools` 与 `allowTerminal` 同时存在时取更严格的结果（terminal=false 永远禁用）。
 * - `sensitivePaths` 与内置敏感路径规则叠加，命中即拒绝，yolo/审批均不能豁免。
 * - 版本号必须显式写 1：配置写错时宁可拒绝启动，也不静默忽略。
 */
export const Policy = z
  .object({
    version: z.literal(1),
    allowedModes: z.array(Mode).min(1).max(3).optional(),
    allowedTools: z.array(ToolName).min(1).optional(),
    allowTerminal: z.boolean().optional(),
    sensitivePaths: z.array(z.string().trim().min(1).max(512)).max(200).optional(),
  })
  .strict()
export type Policy = z.infer<typeof Policy>

/** 握手结果里的生效策略摘要：让壳/用户看得见当前限制，不把策略当秘密 */
export const PolicySummary = z.object({
  source: z.string(),
  allowedModes: z.array(Mode).min(1),
  allowedTools: z.array(ToolName).min(1),
  allowTerminal: z.boolean(),
  sensitivePaths: z.array(z.string()),
})
export type PolicySummary = z.infer<typeof PolicySummary>

/** 策略允许的执行模式；未配置时保持原有三档可用 */
export function effectivePolicyModes(policy: Policy | undefined): readonly Mode[] {
  return policy?.allowedModes ?? MODE_NAMES
}

/**
 * 策略允许的工具（已合并 allowTerminal=false 的收窄）。
 * 注意：这不是权限的全部——敏感路径、plan 模式、终端逐条审批等硬规则仍由 PermissionEngine 执行。
 */
export function effectivePolicyTools(policy: Policy | undefined): readonly ToolName[] {
  const allowed = policy?.allowedTools ?? TOOL_NAMES
  if (policy?.allowTerminal === false) return allowed.filter((tool) => tool !== 'run_terminal')
  return allowed
}

export function policyAllowsTool(policy: Policy | undefined, tool: ToolName): boolean {
  return effectivePolicyTools(policy).includes(tool)
}

export function summarizePolicy(policy: Policy, source: string): PolicySummary {
  return {
    source,
    allowedModes: [...effectivePolicyModes(policy)],
    allowedTools: [...effectivePolicyTools(policy)],
    allowTerminal: policy.allowTerminal !== false,
    sensitivePaths: [...(policy.sensitivePaths ?? [])],
  }
}

/**
 * 策略文件损坏且此前没有有效策略时的只读兜底。
 * 它不表示“没有策略”，而是明确收窄到只读，避免热更新失败意外放开写入/终端。
 */
export function safeFallbackPolicy(): Policy {
  return {
    version: 1,
    allowedModes: ['plan'],
    allowedTools: [
      'read_file',
      'list_dir',
      'search_files',
      'find_symbol',
      'file_outline',
      'get_diagnostics',
    ],
    allowTerminal: false,
  }
}

/**
 * Core 访问模型端点（含 embedding）时使用的网络配置。
 *
 * 代理/CA 属于进程级基础设施，不属于某个 provider：同一个进程里换 provider 不应换代理。
 * 证书内容是 PEM 文本，由壳读取文件后传入；Core 不碰文件系统，也不落盘。
 * 未提供时 Core 仍会读取 VIBECODING_PROXY / HTTPS_PROXY / HTTP_PROXY、NO_PROXY 与
 * VIBECODING_PROXY_STRICT_SSL 环境变量作为兜底（证书可继续用 NODE_EXTRA_CA_CERTS）。
 */
export const NetworkConfig = z
  .object({
    /** HTTP/HTTPS 代理地址；支持 http:// 与 https://，可带 user:password */
    proxyUrl: z.string().min(8).max(4096).optional(),
    /** 直连绕过的目标主机列表（host、host:port、.example.com、*.example.com） */
    noProxy: z.array(z.string().min(1).max(512)).max(200).optional(),
    /** 额外信任的 CA 证书 PEM（可多条）；会与运行时默认根证书合并，不替换系统信任库 */
    caCertificates: z.array(z.string().min(1).max(1_000_000)).max(32).optional(),
    /** 是否校验证书链与主机名，默认 true；只有显式 false 才关闭校验 */
    strictSSL: z.boolean().optional(),
  })
  .strict()
export type NetworkConfig = z.infer<typeof NetworkConfig>

export const InitializeParams = z.object({
  protocolVersion: z.string(),
  client: z.object({
    name: z.enum(['vscode', 'jetbrains']),
    ideVersion: z.string(),
    clientVersion: z.string(),
    platform: Platform,
    /** 注意：Remote-SSH / Dev Containers 下这里必须是「远端」平台，不是本地平台 */
    workspaceRoots: z.array(z.string()).min(1),
  }),
  capabilities: ClientCapabilities,
  /** 企业管理策略；由壳从策略文件读取并校验，Core 不再访问文件系统 */
  policy: Policy.optional(),
  /** 策略来源说明（工作区默认位置/环境变量），用于日志与展示 */
  policySource: z.string().max(2000).optional(),
  /** 策略文件的实际路径；Core 用它保护该文件不被 Agent 改写 */
  policyPath: z.string().min(1).max(4096).optional(),
  /** 可选：企业代理、自签 CA 与 TLS 严格校验；进程级配置，仅在 initialize 时生效 */
  network: NetworkConfig.optional(),
})
export type InitializeParams = z.infer<typeof InitializeParams>

export const InitializeResult = z.object({
  protocolVersion: z.string(),
  coreVersion: z.string(),
  capabilities: CoreCapabilities,
  compatible: z.boolean(),
  /** compatible=false 时给出人话原因与升级指引，UI 必须原样展示，禁止静默降级 */
  message: z.string().optional(),
  /** 当前生效的企业策略摘要；没有策略文件时不返回 */
  policy: PolicySummary.optional(),
})
export type InitializeResult = z.infer<typeof InitializeResult>

/** 壳通知 Core 替换当前企业策略；省略 policy 表示取消策略（只能由壳在文件被移除时发送）。 */
export const PolicyUpdateParams = z
  .object({
    policy: Policy.optional(),
    policySource: z.string().min(1).max(4096).optional(),
    policyPath: z.string().min(1).max(4096).optional(),
  })
  .strict()
export type PolicyUpdateParams = z.infer<typeof PolicyUpdateParams>

export const PolicyUpdateResult = z.object({
  /** 更新后生效的策略摘要；无策略时不返回 */
  policy: PolicySummary.optional(),
})
export type PolicyUpdateResult = z.infer<typeof PolicyUpdateResult>

// ─────────────────────────────────────────────────────────────
// 2. 上下文（由壳采集后传入，Core 不自行猜测编辑器状态）
// ─────────────────────────────────────────────────────────────

export const Eol = z.enum(['\n', '\r\n'])
export type Eol = z.infer<typeof Eol>

export const ContextItem = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('selection'),
    path: z.string(),
    text: z.string(),
    startLine: z.number().int(),
    endLine: z.number().int(),
    eol: Eol, // CRLF 陷阱：必须显式携带，并作为改写约束
    dirty: z.boolean(), // 来自未保存 buffer
  }),
  z.object({
    kind: z.literal('file'),
    path: z.string(),
    text: z.string(),
    eol: Eol,
    version: z.string(),
    dirty: z.boolean(),
  }),
  z.object({
    kind: z.literal('diagnostics'),
    path: z.string(),
    items: z.array(
      z.object({
        severity: z.enum(['error', 'warning']),
        line: z.number().int(),
        message: z.string(),
        source: z.string().optional(),
      }),
    ),
  }),
  z.object({ kind: z.literal('terminalOutput'), id: z.string(), tail: z.string() }),
  z.object({ kind: z.literal('note'), text: z.string() }), // 用户手写的补充说明
])
export type ContextItem = z.infer<typeof ContextItem>

// ─────────────────────────────────────────────────────────────
// 3. 会话
// ─────────────────────────────────────────────────────────────

export const SessionCreateParams = z.object({
  mode: Mode.default('act'),
  /** 指定模型；省略时用当前默认模型 */
  model: z.string().optional(),
})
export type SessionCreateParams = z.infer<typeof SessionCreateParams>

export const SessionCreateResult = z.object({
  sessionId: z.string(),
  model: z.string(),
  provider: z.string(),
})
export type SessionCreateResult = z.infer<typeof SessionCreateResult>

/**
 * 会话内的模型消息。会话存档与 session/load 都用这一个形状，
 * 壳展示历史时不需要理解 OpenAI / Anthropic 两套协议差异。
 */
export const SessionMessage = z.object({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.string().nullable(),
  toolCalls: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        arguments: z.string(),
      }),
    )
    .optional(),
  toolCallId: z.string().optional(),
})
export type SessionMessage = z.infer<typeof SessionMessage>

/** 壳 → Core 通知：IDE 里的文档内容发生变化（含未保存 buffer），请求刷新该文件的 L1 索引 */
export const EditorChangedParams = z.object({
  /** 工作区相对路径，分隔符统一为 `/` */
  path: z.string().min(1).max(4096),
})
export type EditorChangedParams = z.infer<typeof EditorChangedParams>

/**
 * session/load：按 id 恢复会话。
 * Core 只在内存或壳存储里找到完整存档时才返回成功，绝不"新建一个空会话假装恢复"。
 */
export const SessionLoadParams = z.object({
  // 只接受 Core 实际生成的形状；限制在安全整数范围，避免畸形 id 污染 sessionSeq
  sessionId: z.string().min(1).max(200).regex(/^sess_[1-9][0-9]{0,14}$/),
})
export type SessionLoadParams = z.infer<typeof SessionLoadParams>

export const SessionLoadResult = z.object({
  sessionId: z.string(),
  mode: Mode,
  createdAt: z.string(),
  messages: z.array(SessionMessage),
  /** 被压缩掉的更早对话摘要；壳展示历史时不需要重放摘要 */
  summary: z.string(),
  model: z.string(),
  provider: z.string(),
})
export type SessionLoadResult = z.infer<typeof SessionLoadResult>

/**
 * 壳存储中的会话存档。版本号让格式升级时能明确拒绝旧稿，
 * 而不是把半个会话误当成完整历史。
 */
export const SessionArchive = SessionLoadResult.extend({
  version: z.literal(1),
})
export type SessionArchive = z.infer<typeof SessionArchive>

export const PromptParams = z.object({
  sessionId: z.string(),
  text: z.string(),
  context: z.array(ContextItem).default([]),
})
export type PromptParams = z.infer<typeof PromptParams>

export const PromptResult = z.object({ turnId: z.string() }) // 正文走通知流，不走 result
export type PromptResult = z.infer<typeof PromptResult>

export const CancelParams = z.object({ sessionId: z.string(), turnId: z.string().optional() })
export type CancelParams = z.infer<typeof CancelParams>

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
export type Diff = z.infer<typeof Diff>

export const PermissionRequest = z.object({
  requestId: z.string(),
  turnId: z.string(),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
  risk: Risk,
  /** 命中黑名单规则时给出命中项，UI 高亮显示，让用户知道为什么被拦 */
  ruleHits: z.array(z.string()).default([]),
  diff: Diff.optional(),
  /** yolo 模式下也强制审批的原因（如 destructive） */
  forceAskReason: z.string().optional(),
})
export type PermissionRequest = z.infer<typeof PermissionRequest>

export const PermissionDecision = z.discriminatedUnion('decision', [
  z.object({ requestId: z.string(), decision: z.literal('approve') }),
  z.object({ requestId: z.string(), decision: z.literal('approveTurn') }), // 本轮同类操作都放行
  z.object({
    requestId: z.string(),
    decision: z.literal('edit'),
    args: z.record(z.string(), z.unknown()),
  }), // 用户改参数后放行
  z.object({ requestId: z.string(), decision: z.literal('deny'), reason: z.string().optional() }),
])
export type PermissionDecision = z.infer<typeof PermissionDecision>

// ─────────────────────────────────────────────────────────────
// 5. 编辑器反向调用（Core → 壳）：文件与终端的唯一出口
//    Core 永远不直接持有 fs / shell 句柄。原因：
//    ① 未保存 buffer 只在壳里 ② 写必须进 IDE 的 undo 栈 ③ 终端要用户可见可中断
// ─────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────
// 5.0 Checkpoint 快照（Agent 的准入证）——实体由壳维护，Core 只转发
// ─────────────────────────────────────────────────────────────

export const CheckpointInfo = z.object({
  id: z.string(),
  turnId: z.string(),
  createdAt: z.string(), // ISO 8601
  label: z.string(),
  filesChanged: z.number().int(),
  added: z.number().int(),
  removed: z.number().int(),
  /**
   * 是否已经拍到"Agent 写完之后"的状态。
   * 只有拍过才分得清"Agent 写的"和"用户后来手改的"；没拍过时回滚一律按冲突处理。
   */
  settled: z.boolean().default(false),
  /** "动手之前"那棵树的提交 sha（壳内部用，Core 原样转发） */
  before: z.string().optional(),
})
export type CheckpointInfo = z.infer<typeof CheckpointInfo>

export const CheckpointRestoreParams = z.object({
  checkpointId: z.string(),
  strategy: z.enum(['hard', 'merge']).default('merge'),
})
export type CheckpointRestoreParams = z.infer<typeof CheckpointRestoreParams>

export const CheckpointRestoreResult = z.object({
  ok: z.boolean(),
  restored: z.array(z.string()),
  /** 用户在 checkpoint 之后又手改过的文件：绝不静默覆盖，交回用户决定 */
  conflicts: z.array(z.object({ path: z.string(), ours: z.string(), theirs: z.string() })),
})
export type CheckpointRestoreResult = z.infer<typeof CheckpointRestoreResult>

export const EditorOp = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('fs/read'),
    path: z.string(),
    prefer: z.enum(['buffer', 'disk']).default('buffer'),
  }),
  z.object({
    op: z.literal('fs/write'),
    path: z.string(),
    content: z.string(),
    baseVersion: z.string(),
    eol: Eol,
  }),
  z.object({ op: z.literal('fs/stat'), path: z.string() }),
  // 只读：列目录 / 全文检索。都由壳执行（Core 没有 fs），
  // 这样搜索结果能否尊重排除规则（.gitignore、IDE 索引范围）取决于壳的实现：
  //   VS Code 侧走 findFiles 因而尊重；JetBrains 侧目前自写递归，**不读** ignore 规则。
  z.object({
    op: z.literal('fs/list'),
    path: z.string(),
    depth: z.number().int().min(1).max(3).default(1),
    limit: z.number().int().min(1).max(2000).default(200),
    includeHidden: z.boolean().default(false),
  }),
  z.object({
    op: z.literal('fs/search'),
    query: z.string().min(1),
    isRegex: z.boolean().default(false),
    caseSensitive: z.boolean().default(false),
    // 形如 **/*.ts 的 glob，由壳用自己的实现（避免 Core 再带一份）
    glob: z.string().optional(),
    maxResults: z.number().int().min(1).max(500).default(100),
  }),
  // 按 glob 列文件：索引要枚举工作区文件，而 fs/list 的深度/条数上限不适合做全量枚举。
  // 和 fs/search 一样由壳用自己的实现（尊重 .gitignore / IDE 排除规则）。
  z.object({
    op: z.literal('fs/glob'),
    pattern: z.string().min(1),
    limit: z.number().int().min(1).max(5000).default(500),
  }),
  z.object({ op: z.literal('fs/previewDiff'), diff: Diff }), // 只预览不落盘
  z.object({
    op: z.literal('terminal/run'),
    // Core 生成的本次终端调用 id。壳据此把后续 `terminal/cancel` 通知对到这条命令；
    // 可选是为了兼容尚未实现取消的旧壳，但 Core 会始终带上。
    terminalId: z.string().min(1).max(200).optional(),
    command: z.string(),
    cwd: z.string(),
    timeoutMs: z.number().int().default(120_000),
    maxOutputBytes: z.number().int().default(65_536),
  }),
  // 读 IDE 诊断（编译错误/警告）。paths 必填：先只查关心的文件，
  // 不做"全工作区诊断"（IDEA 侧全量高亮代价高，且语义两端不同）。
  z.object({
    op: z.literal('diagnostics/get'),
    paths: z.array(z.string().min(1)).min(1).max(50),
  }),
  z.object({ op: z.literal('open/show'), path: z.string(), line: z.number().int().optional() }),
  // 会话存档由壳保管：Core 不碰 fs，重启后靠壳的持久化存储恢复。
  // key 只允许安全字符，壳必须把它限制在自己的存储根目录内。
  z.object({
    op: z.literal('storage/read'),
    key: z.string().min(1).max(200).regex(/^[A-Za-z0-9._-]+$/),
  }),
  z.object({
    op: z.literal('storage/write'),
    key: z.string().min(1).max(200).regex(/^[A-Za-z0-9._-]+$/),
    content: z.string(),
  }),
  // 影子仓库（shadow git dir）由壳维护：Core 没有 fs，也不该直接 spawn git。
  // 壳负责把快照与回滚做真：VS Code 与 JetBrains 两端都已实现。
  z.object({
    op: z.literal('checkpoint/create'),
    turnId: z.string(),
    label: z.string().default(''),
  }),
  z.object({
    op: z.literal('checkpoint/list'),
    limit: z.number().int().min(1).max(200).default(20),
  }),
  // Agent 写完（本轮结束）补拍"写完之后"的状态；没有它就没法区分谁改的文件
  z.object({ op: z.literal('checkpoint/settle'), checkpointId: z.string().min(1) }),
  z.object({
    op: z.literal('checkpoint/restore'),
    checkpointId: z.string().min(1),
    strategy: z.enum(['hard', 'merge']).default('merge'),
  }),
])
export type EditorOp = z.infer<typeof EditorOp>

export const StorageReadResult = z.object({
  /** null 表示没有这条存档，不是空字符串存档 */
  content: z.string().nullable(),
})
export type StorageReadResult = z.infer<typeof StorageReadResult>

export const StorageWriteResult = z.object({
  ok: z.boolean(),
})
export type StorageWriteResult = z.infer<typeof StorageWriteResult>

export const FsReadResult = z.object({
  text: z.string(),
  version: z.string(),
  eol: Eol,
  fromBuffer: z.boolean(),
  truncated: z.boolean(),
})
export type FsReadResult = z.infer<typeof FsReadResult>

export const FsStatResult = z.object({
  exists: z.boolean(),
  isFile: z.boolean(),
  isDirectory: z.boolean(),
  size: z.number().int().optional(),
  version: z.string().optional(),
})
export type FsStatResult = z.infer<typeof FsStatResult>

export const FsWriteResult = z.object({
  ok: z.boolean(),
  newVersion: z.string(),
  appliedVia: z.enum(['workspaceEdit', 'psi', 'fs']),
  conflict: z.boolean().optional(),
})
export type FsWriteResult = z.infer<typeof FsWriteResult>

export const FsListEntry = z.object({
  path: z.string(),
  isDirectory: z.boolean(),
  size: z.number().int().optional(),
})
export type FsListEntry = z.infer<typeof FsListEntry>

export const FsListResult = z.object({
  entries: z.array(FsListEntry),
  truncated: z.boolean(),
  /** 被忽略的隐藏项数量：让 Agent 知道"这里还有东西"，不必反复试探 */
  hiddenSkipped: z.number().int().default(0),
})
export type FsListResult = z.infer<typeof FsListResult>

export const FsSearchMatch = z.object({
  path: z.string(),
  /** 1-based，与 IDE 的跳转行号一致 */
  line: z.number().int(),
  column: z.number().int(),
  preview: z.string(),
})
export type FsSearchMatch = z.infer<typeof FsSearchMatch>

export const FsSearchResult = z.object({
  matches: z.array(FsSearchMatch),
  truncated: z.boolean(),
  filesScanned: z.number().int(),
})
export type FsSearchResult = z.infer<typeof FsSearchResult>

export const FsGlobResult = z.object({
  /** 相对工作区根的路径，分隔符统一为 `/` */
  files: z.array(z.string()),
  truncated: z.boolean(),
})
export type FsGlobResult = z.infer<typeof FsGlobResult>

export const DiagnosticSeverity = z.enum(['error', 'warning', 'info', 'hint'])
export type DiagnosticSeverity = z.infer<typeof DiagnosticSeverity>

export const DiagnosticItem = z.object({
  /** 相对工作区的路径，分隔符统一为 `/` */
  path: z.string(),
  /** 1-based，与 IDE 的跳转行号/列号一致 */
  line: z.number().int(),
  column: z.number().int(),
  severity: DiagnosticSeverity,
  message: z.string(),
  /** 产出这条诊断的工具名，如 `ts` / `kotlin`；壳拿不到就不填 */
  source: z.string().optional(),
  /** 诊断码，如 `TS2322`；壳拿不到就不填 */
  code: z.string().optional(),
})
export type DiagnosticItem = z.infer<typeof DiagnosticItem>

export const DiagnosticsResult = z.object({
  items: z.array(DiagnosticItem),
  /** 壳侧按 caps 截断后如实标记；不是"没有更多问题" */
  truncated: z.boolean(),
  /** 请求了这几个文件，其中有多少个文件壳真的分析过（没分析的不会假装 0 问题） */
  analyzed: z.number().int().default(0),
})
export type DiagnosticsResult = z.infer<typeof DiagnosticsResult>

export const TerminalResult = z.object({
  /** 正常退出是进程退出码；被信号杀掉时为 null（壳拿不到就不许编 0） */
  exitCode: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  /** 壳侧有界累积时已经丢过内容；Core 还会按 maxOutputBytes 再做一次展示级截断 */
  truncated: z.boolean(),
  timedOut: z.boolean(),
  /** 启发式判断"这命令像是卡在等输入"——不是真的检测 TTY，会漏报也会误报 */
  interactiveDetected: z.boolean().default(false),
  /** 壳侧是否已经对输出做过脱敏（Core 仍会再做一次模式/已知模型密钥脱敏） */
  redacted: z.boolean().default(false),
  /** 用户取消导致命令被壳主动终止；此时不把退出码 0 当成成功 */
  cancelled: z.boolean().default(false),
})
export type TerminalResult = z.infer<typeof TerminalResult>

/** Core → 壳通知：取消一条仍在运行的 `terminal/run`（按 terminalId 关联，无响应） */
export const TerminalCancelParams = z.object({ terminalId: z.string().min(1).max(200) })
export type TerminalCancelParams = z.infer<typeof TerminalCancelParams>

// ─────────────────────────────────────────────────────────────
// 5.1 工具（M1 · 只读工具先落地）
//
// 工具名与参数 schema 是 Core 与模型之间的契约，但**风险等级属于产品规则**：
// 同一个 `read_file` 在不同产品里风险不同，所以 risk 由 Core 的工具目录给出，
// 壳只负责把它展示出来并让用户决定。
// ─────────────────────────────────────────────────────────────


export const ToolSpec = z.object({
  name: ToolName,
  description: z.string(),
  risk: Risk,
  /** 交给模型的 JSON Schema（function calling 的 parameters） */
  params: z.record(z.string(), z.unknown()),
  /**
   * 会不会改动工作区文件。Core 用它决定"写之前必须先有回滚点"，
   * 而不是靠工具名猜（猜错一次就可能留下回不去的改动）。
   */
  mutates: z.boolean().optional(),
})
export type ToolSpec = z.infer<typeof ToolSpec>

/** 从壳侧单独调用 Core 的一个只读工具（VS Code 原生 Chat 的 LanguageModelTool 用） */
export const ToolInvokeParams = z.object({
  name: ToolName,
  args: z.record(z.string(), z.unknown()).default({}),
})
export type ToolInvokeParams = z.infer<typeof ToolInvokeParams>

export const ToolInvokeResult = z.object({
  status: z.enum(['done', 'denied', 'failed']),
  /** 给模型/用户看的纯文本结果；失败时是原因 */
  text: z.string(),
})
export type ToolInvokeResult = z.infer<typeof ToolInvokeResult>

/** 工具参数：与 ToolSpec.params 一一对应，Core 侧用它们做入参校验 */
export const ReadFileArgs = z.object({
  path: z.string().min(1),
  /** 1-based 起始行；缺省读全文（受 Core 截断策略约束） */
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
})
export type ReadFileArgs = z.infer<typeof ReadFileArgs>

export const ListDirArgs = z.object({
  path: z.string().default('.'),
  depth: z.number().int().min(1).max(3).default(1),
})
export type ListDirArgs = z.infer<typeof ListDirArgs>

export const SearchFilesArgs = z.object({
  query: z.string().min(1),
  isRegex: z.boolean().default(false),
  caseSensitive: z.boolean().default(false),
  glob: z.string().optional(),
})
export type SearchFilesArgs = z.infer<typeof SearchFilesArgs>

export const FindSymbolArgs = z.object({
  /** 符号名或自然语言关键词；标识符会先按 camelCase/snake_case 切开再匹配 */
  query: z.string().min(1),
  kind: z
    .enum(['function', 'class', 'method', 'interface', 'type', 'const', 'enum', 'module'])
    .optional(),
  /** 只看某个文件/目录（相对路径前缀） */
  path: z.string().optional(),
  limit: z.number().int().min(1).max(50).default(10),
})
export type FindSymbolArgs = z.infer<typeof FindSymbolArgs>

export const FileOutlineArgs = z.object({
  path: z.string().min(1),
})
export type FileOutlineArgs = z.infer<typeof FileOutlineArgs>

export const GetDiagnosticsArgs = z.object({
  /** 要查的文件（相对工作区）；必须是刚改过或正要改的文件 */
  paths: z.array(z.string().min(1)).min(1).max(50),
  /** 只看不低于这个级别的诊断，默认 error（先让 Agent 聚焦真正的错） */
  minSeverity: DiagnosticSeverity.default('error'),
  limit: z.number().int().min(1).max(200).default(50),
})
export type GetDiagnosticsArgs = z.infer<typeof GetDiagnosticsArgs>

export const RunTerminalArgs = z.object({
  /** 要执行的命令（走壳的 shell：posix 是 /bin/sh -c，Windows 是 cmd /d /s /c） */
  command: z.string().min(1).max(2000),
  /** 工作目录（相对工作区）；不填就是工作区根。越界路径在权限引擎里就拒了 */
  cwd: z.string().max(500).optional(),
  /** 超时毫秒：1s–5min，默认 120s。超了先 SIGTERM 再强杀，并如实标 timedOut */
  timeoutMs: z.number().int().min(1_000).max(300_000).default(120_000),
  /** 回给模型的输出上限（字节）：1KB–256KB，默认 64KB。超出按头 25% + 尾 75% 截断 */
  maxOutputBytes: z.number().int().min(1_024).max(262_144).default(65_536),
})
export type RunTerminalArgs = z.infer<typeof RunTerminalArgs>

export const WriteFileArgs = z.object({
  path: z.string().min(1),
  /** 完整的新文件内容（不是补丁）。整文件写才是可回滚、可 diff 的 */
  content: z.string(),
  /** 调用方读到的版本；不传则用 Core 自己刚读到的版本 */
  baseVersion: z.string().optional(),
})
export type WriteFileArgs = z.infer<typeof WriteFileArgs>

// ─────────────────────────────────────────────────────────────
// 6. 流式事件（Core → 壳 通知）
// ─────────────────────────────────────────────────────────────

export const ToolCallStatus = z.enum([
  'pending',
  'awaitingApproval',
  'approved',
  'running',
  'done',
  'failed',
  'denied',
])
export type ToolCallStatus = z.infer<typeof ToolCallStatus>

export const Event = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), turnId: z.string(), partId: z.string(), part: z.string() }),
  z.object({
    type: z.literal('reasoning'),
    turnId: z.string(),
    partId: z.string(),
    part: z.string(),
  }),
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
  z.object({
    type: z.literal('plan'),
    turnId: z.string(),
    steps: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        status: z.enum(['todo', 'doing', 'done', 'skipped']),
      }),
    ),
  }),
  z.object({
    type: z.literal('tokenUsage'),
    turnId: z.string(),
    input: z.number().int(),
    output: z.number().int(),
    cacheRead: z.number().int(),
    cacheWrite: z.number().int(),
    costUsd: z.number().optional(),
  }),
  z.object({
    type: z.literal('checkpoint'),
    turnId: z.string(),
    filesChanged: z.number().int(),
    added: z.number().int(),
    removed: z.number().int(),
  }),
  z.object({
    type: z.literal('indexStatus'),
    phase: z.enum(['idle', 'scanning', 'embedding', 'ready', 'failed']),
    done: z.number().int(),
    total: z.number().int(),
    message: z.string().optional(),
  }),
  /** 本轮注入的上下文统计：注入了什么、裁掉了什么、用了多少预算 */
  z.object({
    type: z.literal('context'),
    turnId: z.string(),
    budgetChars: z.number().int(),
    usedChars: z.number().int(),
    items: z.array(
      z.object({
        kind: z.string(),
        path: z.string().optional(),
        chars: z.number().int(),
        truncated: z.boolean(),
      }),
    ),
    skipped: z.array(
      z.object({
        kind: z.string(),
        path: z.string().optional(),
        reason: z.string(),
      }),
    ),
    references: z.array(z.string()),
  }),
  /** 本轮（或本轮之前）历史被压缩成摘要的统计 */
  z.object({
    type: z.literal('compaction'),
    turnId: z.string(),
    beforeChars: z.number().int(),
    afterChars: z.number().int(),
    summarizedMessages: z.number().int(),
    summaryChars: z.number().int(),
  }),
  z.object({
    type: z.literal('error'),
    turnId: z.string().optional(),
    code: ErrorCode,
    retryable: z.boolean(),
    detail: z.string(),
    hint: z.string().optional(),
  }),
  z.object({
    type: z.literal('turnEnd'),
    turnId: z.string(),
    stopReason: z.enum([
      'endTurn',
      'cancelled',
      'budgetExceeded',
      'loopDetected',
      'maxSteps',
      'error',
    ]),
  }),
  /** 供 VS Code LanguageModelChatProvider 等直接模型调用使用的增量文本 */
  z.object({
    type: z.literal('modelDelta'),
    completionId: z.string(),
    text: z.string(),
  }),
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
export type ProviderCaps = z.infer<typeof ProviderCaps>

/** 提供方标识。openai-compatible 覆盖自建网关 / vLLM / 中转站等一切 OpenAI 协议端点 */
export const ProviderId = z.enum([
  'openai',
  'anthropic',
  'deepseek',
  'openai-compatible',
  'ollama',
  'lmstudio',
])
export type ProviderId = z.infer<typeof ProviderId>

export const ModelInfo = z.object({
  id: z.string(),
  provider: ProviderId,
  label: z.string(),
  caps: ProviderCaps,
  local: z.boolean(),
  pricing: z
    .object({
      inputPerMTok: z.number(),
      outputPerMTok: z.number(),
      cacheReadPerMTok: z.number().optional(),
    })
    .optional(),
})
export type ModelInfo = z.infer<typeof ModelInfo>

// ─────────────────────────────────────────────────────────────
// 9. JSON-RPC 信封（与帧格式分离：帧负责切分，信封负责语义）
// ─────────────────────────────────────────────────────────────

export const JsonRpcId = z.union([z.number().int(), z.string()])
export type JsonRpcId = z.infer<typeof JsonRpcId>

export const RpcRequest = z.object({
  jsonrpc: z.literal('2.0'),
  id: JsonRpcId,
  method: z.string(),
  params: z.unknown().optional(),
})
export type RpcRequest = z.infer<typeof RpcRequest>

export const RpcNotification = z.object({
  jsonrpc: z.literal('2.0'),
  method: z.string(),
  params: z.unknown().optional(),
})
export type RpcNotification = z.infer<typeof RpcNotification>

export const RpcErrorObject = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
})
export type RpcErrorObject = z.infer<typeof RpcErrorObject>

export const RpcResponse = z.object({
  jsonrpc: z.literal('2.0'),
  id: JsonRpcId,
  result: z.unknown().optional(),
  error: RpcErrorObject.optional(),
})
export type RpcResponse = z.infer<typeof RpcResponse>

/** JSON-RPC 2.0 标准错误码 + 本协议扩展（-32000 ~ -32099 保留给实现） */
export const RpcErrorCodes = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  // 自定义
  unsupportedOp: -32001,
  peerUnavailable: -32002,
  timeout: -32003,
} as const

// ── 凭据与端点 ───────────────────────────────────────────────
// 密钥只在这一条消息里出现，Core 只存内存、绝不落盘：持久化是壳的责任
// （VS Code SecretStorage / IDEA PasswordSafe）。这样 Core 就没有"能读密钥文件"
// 的那条路径，被第三方进程读到 .env 的风险也随之消失。

export const ProviderConfigureParams = z.object({
  provider: ProviderId,
  /** 端点根地址，省略时用内置默认值。自建网关/中转站靠它接进来 */
  baseUrl: z.string().url().optional(),
  /** 空字符串 = 清除（退出登录），undefined = 保持不变 */
  apiKey: z.string().optional(),
  /** 设为本会话默认模型，省略时用该提供方的内置默认 */
  model: z.string().optional(),
  /** 可选：压缩/摘要步骤用的小模型 id（省略保持不变，空字符串清除）。解析不到时回退确定性摘要 */
  summaryModel: z.string().optional(),
  /** 可选：plan 模式（规划步骤）用的强模型 id（省略保持不变，空字符串清除）。解析不到时用默认模型 */
  planModel: z.string().optional(),
  /**
   * 可选：L2 语义索引用的 embedding 模型 id（省略保持不变，空字符串清除）。
   * 复用同一个提供方的 baseUrl/apiKey，调用 OpenAI 兼容的 `/embeddings`；
   * 未配置时只做 L1 词法检索，不会发起任何 embedding 请求。
   */
  embeddingModel: z.string().optional(),
})
export type ProviderConfigureParams = z.infer<typeof ProviderConfigureParams>

export const ProviderEntry = z.object({
  provider: ProviderId,
  label: z.string(),
  baseUrl: z.string(),
  hasApiKey: z.boolean(),
  models: z.array(ModelInfo),
})
export type ProviderEntry = z.infer<typeof ProviderEntry>

export const ProviderConfigureResult = z.object({
  ok: z.boolean(),
  entry: ProviderEntry,
})
export type ProviderConfigureResult = z.infer<typeof ProviderConfigureResult>

export const ProviderListResult = z.object({
  providers: z.array(ProviderEntry),
  /** 当前会话默认模型，未配置时为 null */
  defaultModel: z.string().nullable(),
  /** 可选：压缩摘要路由模型，未配置时为 null */
  summaryModel: z.string().nullable(),
  /** 可选：plan 模式规划路由模型，未配置时为 null */
  planModel: z.string().nullable(),
})
export type ProviderListResult = z.infer<typeof ProviderListResult>

export const ProviderProbeParams = z.object({ model: z.string().optional() })
export type ProviderProbeParams = z.infer<typeof ProviderProbeParams>

export const ProviderProbeResult = z.object({
  ok: z.boolean(),
  model: z.string(),
  latencyMs: z.number().int(),
  /** 模型真实回显的文本片段，用于证明"这条通道真的通了" */
  reply: z.string(),
})
export type ProviderProbeResult = z.infer<typeof ProviderProbeResult>

// ── 单次模型补全（无工具循环、无会话状态）──────────────
// 专供 VS Code LanguageModelChatProvider 把模型暴露给原生 Chat：
// 壳发消息，Core 走已配置的 provider，工具调用由 VS Code 自己执行。

export const ModelCompleteMessage = SessionMessage
export type ModelCompleteMessage = SessionMessage

export const ModelCompleteTool = z.object({
  name: z.string().min(1),
  description: z.string().default(''),
  inputSchema: z.record(z.unknown()).default({ type: 'object', properties: {} }),
})
export type ModelCompleteTool = z.infer<typeof ModelCompleteTool>

export const ModelCompleteParams = z.object({
  /** 壳生成的本次流 id，用于把 modelDelta 事件对上 */
  completionId: z.string().min(1).max(200),
  /** 省略时用已配置的默认模型；显式指定时按模型名解析 */
  model: z.string().optional(),
  messages: z.array(ModelCompleteMessage).min(1),
  tools: z.array(ModelCompleteTool).optional(),
  toolChoice: z.enum(['auto', 'none', 'required']).optional(),
  maxTokens: z.number().int().min(1).max(200_000).optional(),
})
export type ModelCompleteParams = z.infer<typeof ModelCompleteParams>

export const ModelCompleteResult = z.object({
  model: z.string(),
  provider: ProviderId,
  text: z.string(),
  toolCalls: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      arguments: z.string(),
    }),
  ),
  finishReason: z.string().nullable(),
  usage: z.object({
    input: z.number().int(),
    output: z.number().int(),
    cacheRead: z.number().int(),
  }),
})
export type ModelCompleteResult = z.infer<typeof ModelCompleteResult>

export const ModelCancelParams = z.object({ completionId: z.string().min(1).max(200) })
export type ModelCancelParams = z.infer<typeof ModelCancelParams>

// ── 内联改写（Cmd/Ctrl+I）────────────────────────────────
// Core 只做一次无工具的改写并返回替换文本；选区位置、版本校验、diff 预览、
// 用户确认与真正写入都由壳负责。Core 不读文件、不落盘、不建会话。

export const InlineEditParams = z
  .object({
    path: z.string().min(1).max(1_000),
    instruction: z.string().trim().min(1).max(2_000),
    /** 壳当前缓冲区全文（UTF-16 下标与编辑器一致） */
    documentText: z.string().max(1_000_000),
    selectionStart: z.number().int().nonnegative(),
    selectionEnd: z.number().int().nonnegative(),
    languageId: z.string().max(100).optional(),
    /** 省略时使用当前默认模型 */
    model: z.string().optional(),
    /** 可选取消 id；与 `model/cancel` 使用同一取消表，壳可据此取消本次改写 */
    requestId: z.string().min(1).max(200).optional(),
  })
  .refine((p) => p.selectionStart < p.selectionEnd, {
    message: 'selectionStart 必须小于 selectionEnd',
    path: ['selectionEnd'],
  })
  .refine((p) => p.selectionEnd <= p.documentText.length, {
    message: '选区超出文档范围',
    path: ['selectionEnd'],
  })
export type InlineEditParams = z.infer<typeof InlineEditParams>

export const InlineEditResult = z.object({
  path: z.string().min(1).max(1_000),
  /** 仅替换选区的 LF 文本；壳按当前文档 EOL 转换后再应用 */
  replacement: z.string(),
  model: z.string(),
  provider: ProviderId,
  finishReason: z.string().nullable(),
  usage: z.object({
    input: z.number().int(),
    output: z.number().int(),
    cacheRead: z.number().int(),
  }),
})
export type InlineEditResult = z.infer<typeof InlineEditResult>

// ─────────────────────────────────────────────────────────────
// 10. 方法名常量（两端与 CI 都从这里取，禁止裸字符串）
// ─────────────────────────────────────────────────────────────

export const Methods = {
  // 壳 → Core
  initialize: 'initialize',
  /** 壳 → Core：企业策略文件已变化，替换当前生效策略 */
  policyUpdate: 'policy/update',
  shutdown: 'shutdown',
  sessionCreate: 'session/create',
  sessionPrompt: 'session/prompt',
  sessionCancel: 'session/cancel',
  sessionLoad: 'session/load',
  permissionRespond: 'permission/respond',
  providerList: 'provider/list',
  providerConfigure: 'provider/configure',
  providerProbe: 'provider/probe',
  indexBuild: 'index/build',
  indexStatus: 'index/status',
  checkpointList: 'checkpoint/list',
  checkpointRestore: 'checkpoint/restore',
  modelComplete: 'model/complete',
  modelCancel: 'model/cancel',
  inlineEdit: 'inline/edit',
  /** 壳按需执行 Core 的只读工作区工具（不建会话、不跑模型） */
  toolInvoke: 'tool/invoke',
  /** 壳 → Core 通知（无 id）：文档内容变了，刷新对应文件的 L1 索引 */
  editorChanged: 'editor/changed',
  // Core → 壳
  event: 'event',
  requestPermission: 'request/permission',
  requestEditor: 'request/editor',
  terminalCancel: 'terminal/cancel',
} as const

export type MethodName = (typeof Methods)[keyof typeof Methods]

// ─────────────────────────────────────────────────────────────
// 11. 未决问题（M0 必须给出书面答案，见 01-架构设计 §12）
// ─────────────────────────────────────────────────────────────
// 1. 多窗口同仓库：索引属主与文件锁归谁？
// 2. Core 崩溃后的会话恢复语义（进行中的 turn 是丢弃还是续跑？）
// 3. Remote-SSH：二进制分发与平台判定细节
// 4. baseVersion 冲突的完整交互（本文只定义了 TOOL_WRITE_CONFLICT 与 conflicts 字段）
// 5. 超大仓库索引的资源上限与降级路径