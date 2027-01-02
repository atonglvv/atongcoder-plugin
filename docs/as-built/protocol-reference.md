# as-built · 协议参考（vibe-agent v0.1）

> 状态：现行 · 最后更新 2026-12-31 · 事实来源：`packages/protocol/src/index.ts`
>
> 本文是**代码的说明书**，两者冲突时以代码为准并修正本文。协议为何这么设计见
> [`../vibecoding-plan/01-架构设计.md`](../vibecoding-plan/01-架构设计.md) §3。
> ⚠️ [`../vibecoding-plan/protocol-draft.ts`](../vibecoding-plan/protocol-draft.ts) 是早期草案，已作废。

## 1. 帧格式

```
Content-Length: <字节数>\r\n
\r\n
<UTF-8 JSON body>
```

| 常量 | 值 | 说明 |
|---|---|---|
| `FRAME_HEADER_NAME` | `Content-Length` | 大小写敏感匹配 |
| `FRAME_HEADER_SEPARATOR` | `\r\n\r\n` | 头与 body 的分界 |
| `MAX_FRAME_BYTES` | 64 MiB | 超过即 `tooLarge`，**不预分配内存** |

长度按**字节**算，不是字符数——中文与 emoji 会让两者差很多，这是最常写错的地方。
解码器是增量状态机：可以逐字节喂入，也可以一次喂多帧（`FrameDecoder`）。

## 2. 信封与方法表

```jsonc
// 请求
{ "jsonrpc": "2.0", "id": 1, "method": "session/create", "params": {...} }
// 成功响应
{ "jsonrpc": "2.0", "id": 1, "result": {...} }
// 错误响应
{ "jsonrpc": "2.0", "id": 1, "error": { "code": -32602, "message": "…", "data": {...} } }
// 通知（无 id，不需应答）
{ "jsonrpc": "2.0", "method": "event", "params": {...} }
```

| 方法 | 方向 | M0 状态 |
|---|---|---|
| `initialize` | 壳 → Core | ✅ 已实现（可携带壳读取/校验后的企业策略） |
| `policy/update` | 壳 → Core | ✅ 已实现（热更新运行中策略；`PolicyUpdateParams` 可带 `policy` / `policySource` / `policyPath`，省略 `policy` 表示移除并恢复默认；结果回显 `policy` 摘要） |
| `shutdown` | 壳 → Core | ✅ 已实现 |
| `session/create` | 壳 → Core | ✅ 已实现 |
| `session/prompt` | 壳 → Core | ✅ 已实现：真实调用 OpenAI 兼容 `/chat/completions`，流式推 `text`/`reasoning`/`tokenUsage`/`turnEnd`（含工具调用与 Agent 循环：模型 → 工具 → 回灌，最多 12 步）；`context` 项与 `@文件`/`@文件夹/` 由 Core 的上下文构建器按模型窗口统一裁剪，并推 `context` 事件 |
| `session/cancel` | 壳 → Core | ✅ 已实现：带 `turnId` 只中断该轮，不带则中断全部在跑的轮次；**真断网络流**（abort → `turnEnd{stopReason:'cancelled'}`） |
| `session/load` | 壳 → Core | ✅ 已实现（壳声明 `storage: true` 才读写存档；未声明时明确 `unsupportedOp`）：按 `sessionId` 从壳 `storage/read` 读 `SessionArchive v1` 恢复历史并继续对话；缺失/损坏/版本不符明确报错，不静默新建空会话 |
| `permission/respond` | 壳 → Core | ❌ 未注册 |
| `provider/list` | 壳 → Core | ✅ 已实现（列出 6 个提供方，未配置的 `hasApiKey=false`） |
| `provider/configure` | 壳 → Core | ✅ 已实现（下发 baseUrl/model/apiKey/summaryModel/planModel/embeddingModel，**密钥只存内存、不落盘**；summaryModel 仅摘要路由，planModel 仅 plan 模式会话默认路由；embeddingModel 复用该提供方端点调用 OpenAI 兼容 `/embeddings`，空白清除并关闭 L2，未配置时不发 embedding 请求） |
| `provider/probe` | 壳 → Core | ✅ 已实现（`max_tokens:1` 的真实往返，返回延迟与回显，用于验证"通道真的通"） |
| `model/complete` | 壳 → Core | ✅ 已实现（一次性模型补全：流式文本走 `modelDelta` 事件，工具调用在 result 返回；供 VS Code `LanguageModelChatProvider` 等壳侧入口使用） |
| `model/cancel` | 壳 → Core | ✅ 已实现（按 `completionId` 中止进行中的补全，也可用 `inline/edit` 传入的 `requestId`） |
| `inline/edit` | 壳 → Core | ✅ 已实现（M3：选中代码改写，只返回 LF 替换文本；不建会话、不调工具、不碰文件系统；壳负责 diff 预览/确认/版本校验/EOL 与写入） |
| `tool/invoke` | 壳 → Core | ✅ 已实现（独立只读工具调用：仅 `read_file`/`list_dir`/`search_files`/`find_symbol`/`file_outline`/`get_diagnostics`；`write_file`/`run_terminal` 返回 `unsupportedOp`） |
| `index/build` | 壳 → Core | ✅ 建/重建索引，返回 `IndexStats & {reused: boolean}`，字段为 `{files,symbols,tokens,skippedLarge,truncatedFiles,truncatedGlob,builtAt,semantic,reused}`；`force=false` 时走 `ensureBuilt()`：先尝试恢复并校准缓存，已建好则直接复用（`reused:true`）。`semantic` 包含 `{enabled,configured,embedded,pending,provider?,model?,dimensions?,error?}`，分别表示当前有可调用 provider、用户显式配置过、已缓存向量数、待生成数及配置/运行错误。配置了 embeddingModel 时构建会尝试补算向量；未配置时只建 L1。`index/status` 仍未注册（进度走 `indexStatus` 事件） |
| `editor/changed` | 壳 → Core（通知） | ✅ 已实现：`EditorChangedParams{path}`，仅相对工作区路径、最长 4096；Core 忽略绝对路径/盘符/`..` 越界，防抖由壳负责（两端 300ms），Core 收到后刷新该文件 L1 索引；无效/越界路径静默忽略 |
| `checkpoint/list` `checkpoint/restore` | 壳 → Core | ✅ 已实现（Core 转发到壳；VS Code 与 JetBrains 壳都声明 `checkpoint: true`） |
| `event` | Core → 壳（通知） | ✅ 已实现 |
| `request/editor` | Core → 壳（反向请求） | ✅ 已实现 |
| `request/permission` | Core → 壳（反向请求） | ✅ 已实现（`destructive`/需审批工具调用前必问） |

**未注册的方法一律返回 `methodNotFound`，绝不"假装成功"**——这条在测试里守着。
虚报成功比报错危险得多：错误会立刻暴露，假成功能让用户以为操作生效了。

## 3. `initialize`

请求字段（用户可见的约束都在这里）：

```ts
InitializeParams {
  protocolVersion: string
  client: {
    name: 'vscode' | 'jetbrains'   // 严格枚举，不接受其他值
    ideVersion: string
    clientVersion: string
    platform: Platform              // Remote-SSH 下必须是"远端"平台
    workspaceRoots: string[]        // 至少 1 个
  }
  capabilities: { diffPreview, terminal, diagnostics, psiAwareEdit?, checkpoint?, storage? }
  policy?: Policy                    // 壳读取/校验后的企业策略，Core 不读文件
  policySource?: string              // 来源展示：workspace:.vibecoding/policy.json / env:VIBECODING_POLICY_FILE
  policyPath?: string                // 策略文件实际路径，仅用于禁止 Agent 改写该文件
}

Policy {
  version: 1                         // 必须显式写 1
  allowedModes?: ('plan'|'act'|'yolo')[]        // 至少 1 项
  allowedTools?: ToolName[]                    // 至少 1 项
  allowTerminal?: boolean                      // false 时总是不允许 run_terminal
  sensitivePaths?: string[]                    // 最多 200 项，每项 trim 后 1..512 字符
}                                     // 严格 schema：未知字段拒绝
```

### `policy/update`

```ts
PolicyUpdateParams {
  policy?: Policy        // 省略表示移除当前策略；存在时按严格 schema 校验
  policySource?: string  // 来源展示（workspace:... / env:... / fallback:invalid-policy）
  policyPath?: string    // 仅用于保护策略文件不被 Agent 改写
}
PolicyUpdateResult {
  policy?: { source, allowedModes, allowedTools, allowTerminal, sensitivePaths }
}
```

策略热更新由壳侧轮询文件触发（VS Code/JetBrains/MCP 均 500ms）。Core 只接收已校验的策略对象，仍不读文件；活动会话的权限引擎立即替换，后续模型步骤按新策略重算工具定义。非法更新不会送到 Core——壳保留上一份有效策略并报错；此前无有效策略时壳下发 `safeFallbackPolicy()`（仅 `plan` + 读取类工具，禁终端）。

响应：

```ts
InitializeResult {
  protocolVersion, coreVersion
  capabilities: { streaming, checkpoint, mcpServer, semanticIndex?, codeIndex?, inlineEdit? }
  compatible: boolean
  message?: string   // compatible=false 时必须给出人话原因，UI 原样展示
  policy?: { source, allowedModes, allowedTools, allowTerminal, sensitivePaths }  // 生效策略摘要
}
```

当前 Core：`streaming=true`、`checkpoint` 跟随壳能力、`mcpServer=false`、`semanticIndex=true`（表示支持 L2，**不表示已配置 embedding**，未配置时不发请求）、`codeIndex=true`、`inlineEdit=true`。`platform` 枚举固定 5 值：`win32-x64` `darwin-arm64` `darwin-x64` `linux-x64` `linux-arm64`。
二进制产物名与它同名（见 `packages/core/scripts/pack.ts` 的 `TARGETS`）。

## 4. 会话

```ts
SessionCreateParams { mode: 'plan' | 'act' | 'yolo' }     // 默认 act
SessionCreateResult { sessionId, mode }

PromptParams { sessionId, ... }
PromptResult { turnId }        // 正文走 event 流，不走 result

CancelParams { sessionId, turnId? }

SessionLoadParams { sessionId: 'sess_<N>' }
SessionLoadResult { sessionId, mode, createdAt, messages, summary, model, provider }
SessionArchive = SessionLoadResult & { version: 1 }   // 壳侧持久化的存档体
```

`session/load` 的 `sessionId` 必须匹配 `/^sess_[1-9][0-9]{0,14}$/`。只有初始化时声明 `capabilities.storage: true` 的壳才会收到
`storage/*` 反向请求并启用自动持久化；未声明的老壳不会因存档请求被拖慢。Core 每次会话变更会按会话串行写入
`session_${sessionId}`（经 `storage/write`）；缺失存档、损坏存档、版本不符都返回错误，壳只在
明确“没有存档”时清理旧 id 并新建会话，损坏/读取错误不换新会话。`SessionMessage` 用 camelCase
`toolCalls`/`toolCallId`，模型请求历史仍用 OpenAI 的 snake_case。存档由壳放在工作区哈希隔离目录中，
避免不同项目的同名 `sess_1` 互相覆盖。

注意 `PromptResult` 只回一个 `turnId`：正文全部通过 `event` 通知流回来。
原因是大模型输出是持续流，等整轮结束再返回会让用户盯着空屏十几秒。

## 4.5 风险与模式

| 风险等级 | 含义 | M0 行为 |
|---|---|---|
| `read` | 只读 | 自动放行 |
| `write` | 改文件 | 按模式 |
| `execute` | 跑命令 | 按模式 |
| `network` | 外发请求 | 按模式 |
| `destructive` | 不可逆/删数据 | **永远询问**（`ALWAYS_ASK`） |

`mustAlwaysAsk(risk)` 是代码里的函数，`ALWAYS_ASK = ['destructive']` 被 `Object.freeze`。
模式 `plan`（只出计划）/ `act`（逐步确认）/ `yolo`（全自动）**都不能绕过 `ALWAYS_ASK`**。
审批请求里带 `forceAskReason`，让 UI 能解释"为什么 yolo 模式下还要问你"。

## 5. `request/editor`（Core → 壳，唯一副作用出口）

| op | 参数要点 | 结果 |
|---|---|---|
| `fs/read` | `path`, `prefer: 'buffer' \| 'disk'` | `FsReadResult{text, version, eol, fromBuffer, truncated}` |
| `fs/write` | `path`, `content`, `baseVersion`, `eol` | `FsWriteResult{ok, newVersion, appliedVia, conflict?}` |
| `fs/stat` | `path` | `FsStatResult{exists, isFile, isDirectory, size?, version?}`；`version` 与同壳 `fs/read` 同文件一致（VS Code 打开缓冲区 `doc:<version>`、磁盘 `sha1:<hash>`；JetBrains 用可见文本的 `WritePlan.version`），供 L1 缓存校准时避免重读 |
| `fs/glob` | `pattern`（如 `**/*.ts`）, `limit=500` | `FsGlobResult{files, truncated}`；路径相对工作区根、`/` 分隔、已排序 |
| `fs/previewDiff` | `diff` | 只预览不落盘 |
| `terminal/run` | `command`, `cwd`, `timeoutMs=120000`, `maxOutputBytes=65536` | `TerminalResult{exitCode, stdout, stderr, truncated, timedOut, interactiveDetected}` |
| `diagnostics/get` | `paths[]`（**必填**，1–50 个，相对工作区） | `DiagnosticsResult{items[], truncated, analyzed}`：`items[].path/line/column`（1-based）、`severity: error\|warning\|info\|hint`、`message`、`source?`、`code?` |
| `open/show` | `path`, `line?` | 打开某文件某行 |
| `storage/read` | `key` | `StorageReadResult{content: string \| null}`；缺失返回 `content: null`；key 仅允许 `[A-Za-z0-9._-]` 且最长 200，当前用于 `session_<id>` 与 `index_l1_v1` |
| `storage/write` | `key`, `content` | `StorageWriteResult{ok: boolean}`；两端壳按工作区隔离目录、临时文件 + 原子重命名落盘；L1 索引存档 key 为 `index_l1_v1`（v1 JSON） |

`terminal/run` 的语义要点：`stdin` 立即关闭（子进程**没有 TTY**，交互式程序只能读到 EOF 或挂到超时）；
`exitCode` 为 `null` 表示被信号杀死/超时终止后拿不到退出码（**绝不编造 0**）；
`truncated` 是壳侧有界累积溢出的标记，**展示级截断在 Core**（`truncateOutput`：头 25% + 尾 75%）；
`interactiveDetected` 是**启发式**（超时且末尾像提示符，或命令是裸交互程序），不是 TTY 检测，会漏报也会误报。
`cwd` 相对路径按工作区根解析；越界时 Core 的权限引擎先 deny `cwd-escape`，壳侧再兜一层。

`diagnostics/get` 的语义要点：`paths` **必填**（不提供全工作区诊断），`analyzed` 是壳真正分析成功的文件数——
`analyzed === 0` 时必须让模型知道"这是没分析，不是没错误"。级别过滤（`minSeverity`）与 `limit` 截断
由 Core 的 `get_diagnostics` 工具做，壳只如实交出全部诊断。

**乐观锁**：`fs/write` 必须带 `baseVersion`（来自 `fs/read`）。不匹配即 `TOOL_WRITE_CONFLICT`，
不能覆盖——用户可能在 Agent 思考期间手动改了同一个文件。

### 壳侧实现矩阵（重要：不要假设两端一样）

| op | VS Code | JetBrains |
|---|---|---|
| `fs/read` | ✅ 优先未保存 buffer | ✅ 已实现 |
| `fs/stat` | ✅ | ✅ |
| `fs/write` | ✅ 有实现 | ✅ 走 `Document.setText` + `WriteCommandAction`（进 undo 栈）；乐观锁比的是缓冲区内容 |
| `fs/previewDiff` | ✅ | ❌（改动不另开窗口，直接在审批弹窗里给 diff 预览） |
| `fs/glob` | ✅ 自写遍历（`**`/`*`/`?`/花括号，读根/嵌套 `.gitignore`，跳过 `node_modules`/`build`/`.gradle` 等；截断时先按遍历序取前缀再排序） | ✅ 自写遍历（`**`/`*`/`?`/花括号，读根/嵌套 `.gitignore`，跳过 `node_modules`/`build`/`.gradle` 等；截断时先按遍历序取前缀再排序） |
| `open/show` | ✅ | ❌ |
| `terminal/run` | ✅ `spawn('/bin/sh' 或 cmd.exe /d /s /c)`，`stdio: ['ignore','pipe','pipe']`，`close` 收尾；单流上限 `maxOutputBytes*4`；SIGTERM → 2s → SIGKILL；cwd 越界拒绝；仅纯逻辑单测（`test/terminal.test.mjs` 16 例） | ✅ `ProcessBuilder` + 两个 daemon 读线程 + `BoundedSink`（同上限）；`destroy()` → 2s → `destroyForcibly()`；stdin 立刻 close；`Terminal.resolveCwd` 拒越界/不存在目录；仅编译 + `TerminalCheck` 19 项断言 |
| `diagnostics/get` | ✅ `languages.getDiagnostics`（先 `openTextDocument` 触发分析，再最多 3×150ms 轮询；打不开的文件跳过且不计入 `analyzed`） | ✅ `DaemonCodeAnalyzerImpl.getHighlights`（读不到高亮时**最多** `restart(vf)` 一次再读，不 sleep；未分析到的文件写日志，不假装 0 问题） |
| `checkpoint/*` | ✅ 影子 git 仓库；快照覆盖未保存缓冲区，merge 冲突保护/hard，二进制文件报告冲突 | ✅ 影子仓库在 IDE 系统目录；快照用未保存缓冲区覆盖 index，回滚已打开文件走 `Document.setText`（进 undo 栈），未打开文件走 VFS，二进制文件不直接恢复 |
| `storage/read` `storage/write` | ✅ `globalStorage/sessions/<工作区哈希>/<key>.json`，临时文件 + 原子重命名；会话存档与 L1 缓存 `index_l1_v1` 共用 | ✅ IDE 系统目录 `vibecoding/sessions/<工作区哈希>/<key>.json`，临时文件 + 原子重命名；纯逻辑由 `SessionStorageCheck` 5 项校验；索引缓存已接入同通道 |

JetBrains 侧的写**只能**经 `WriteCommandAction` + `Document` 完成：直接 `File.writeText`
会绕开 undo 栈，用户按 Ctrl+Z 撤不回来。写完之后文件在 IDEA 里是"未保存的脏缓冲区"，
落盘时机由用户决定，`appliedVia` 如实标成 `psi`。回滚点快照会把这些未保存缓冲区内容
覆盖进影子仓库 index；回滚已打开文件也走 `Document.setText`，因此可继续撤销。

## 6. `event` 通知（Core → 壳）

| type | 关键字段 | 用途 |
|---|---|---|
| `text` | `turnId`, `partId`, `part` | 流式正文增量 |
| `reasoning` | 同上 | 推理过程增量（与正文分开渲染） |
| `toolCall` | `callId`, `tool`, `argsPreview`, `risk`, `status`, `durationMs?` | 工具调用状态机 |
| `plan` | `steps[{id,title,status}]` | 计划清单 |
| `tokenUsage` | `input/output/cacheRead/cacheWrite`, `costUsd?` | 用量与成本 |
| `checkpoint` | `filesChanged, added, removed` | 改动摘要（M0 无产出方） |
| `indexStatus` | `phase: 'idle' \| 'scanning' \| 'embedding' \| 'ready' \| 'failed'`, `done`, `total`, `message?` | 索引进度；建索引可能几秒到几十秒，两端壳都把它渲染成中文行，否则用户以为卡死 |
| `context` | `turnId`, `budgetChars`, `usedChars`, `items[{kind,path?,chars,truncated}]`, `skipped[{kind,path?,reason}]`, `references` | 本轮上下文注入统计：注入了什么、裁掉了什么、为什么（重复路径/预算不足/读取失败） |
| `compaction` | `turnId`, `beforeChars`, `afterChars`, `summarizedMessages`, `summaryChars` | 历史超预算时最老完整轮次被压成摘要的统计（摘要随请求以 system 消息发送） |
| `error` | `code`, `retryable`, `detail`, `hint?` | 错误（**带可重试性**） |
| `turnEnd` | `stopReason` | `endTurn`/`cancelled`/`budgetExceeded`/`loopDetected`/`maxSteps`/`error` |

`toolCall.status` 取值：`pending` `awaitingApproval` `approved` `running` `done` `failed` `denied`。
UI 应当能把这 7 个状态都渲染出来，否则用户看不懂"卡住"是怎么回事。

## 7. 错误码

| code | 含义 | 谁产生 |
|---|---|---|
| `PROTOCOL_INCOMPATIBLE` | 版本不匹配 | Core |
| `PROVIDER_AUTH` / `PROVIDER_RATE_LIMIT` / `PROVIDER_UNAVAILABLE` / `PROVIDER_CONTEXT_OVERFLOW` | 模型侧问题 | Core（M1 起） |
| `TOOL_DENIED_BY_USER` | 用户否决 | Core |
| `TOOL_PATH_ESCAPED` | 越出工作区 | Core |
| `TOOL_WRITE_CONFLICT` | `baseVersion` 不匹配 | 壳回报 → Core 转事件 |
| `TOOL_TIMEOUT` | 工具超时 | Core |
| `LOOP_DETECTED` / `BUDGET_EXCEEDED` | 循环/预算熔断 | Core（M1 起） |
| `CANCELLED` | 用户取消 | Core |
| `CORE_CRASHED` | 子进程异常退出 | 壳侧判定 |
| `INTERNAL` | 兜底 | 任一端 |

JSON-RPC 层标准码另有一套：`-32700` 解析错误、`-32600` 非法请求、`-32601` 方法不存在、
`-32602` 参数非法、`-32603` 内部错误。JetBrains 侧未实现的操作走 `-32001`。

## 7.5 `provider/*`（M1 新增）

三个方法合起来回答一个问题：**壳怎么把模型配置交给 Core，同时不把密钥留在地面上。**

| 方法 | 请求 | 响应 |
|---|---|---|
| `provider/list` | 无 | `{providers: ProviderEntry[], defaultModel, summaryModel, planModel}` |
| `provider/configure` | `{provider, baseUrl?, apiKey?, model?, summaryModel?, planModel?}` | `{ok, entry}` |
| `provider/probe` | `{model?}` | `{ok, model, latencyMs, reply}` |

`ProviderEntry = {provider, label, baseUrl, hasApiKey, models: ModelInfo[]}`。

三条设计决定，都不是随手写的：

1. **`apiKey` 只在 Core 内存里。** Core 被 `pnpm plain:check` 禁止 import `node:fs`，
   所以它连"顺手写个配置文件"的能力都没有。持久化是壳的职责（VS Code SecretStorage /
   IDEA PasswordSafe），每次启动重新下发。代价是 Core 重启后必须重新配置——这个是刻意的。
   响应里只有 `hasApiKey: boolean`，**任何情况下不回显密钥**，日志同理。
2. **`apiKey` 三态**：省略 = 保持不变，空串 = 清除，非空 = 设置。
   少了这个区分，「只想改模型名」就会顺手把 key 清掉。
3. **`provider/probe` 是真的往返**（`max_tokens: 1`），不是 `/models` 之类的元数据请求。
   要证明的是"这个 key + 这个端点 + 这条网络路径此刻能用"，元数据接口通不代表补全能通。
   它不校验能力上限（context/tool calling），那些值仍来自内置目录的静态事实。

错误映射（`packages/core/src/provider/openai.ts`）：

| HTTP / 现象 | `ErrorCode` | `retryable` |
|---|---|---|
| 401 / 403 | `PROVIDER_AUTH` | false |
| 429 | `PROVIDER_RATE_LIMIT` | true（带 `retry-after` 时写进 hint） |
| 402 | `PROVIDER_QUOTA` | false（余额/额度不足，重试无用，提示充值） |
| 400 且错误体含 context/token/too long | `PROVIDER_CONTEXT_OVERFLOW` | false |
| 5xx / 408 / 504 / 连不上 | `PROVIDER_UNAVAILABLE` | true |
| 用户取消（abort） | `CANCELLED` | false |
| `finish_reason='length'` | 正文照常推完，但额外推一个 `PROVIDER_CONTEXT_OVERFLOW` 错误事件 | true |

最后一条值得强调：**被 max_tokens 截断不是"正常结束"**。只推 `turnEnd` 会让用户以为
回答完整，实际上后面半句被砍了。

`PROVIDER_QUOTA` 是 2026-12-29 用**真 DeepSeek key** 跑出来的教训：余额为 0 时它回
HTTP 402 + `insufficient_balance_error`。一开始我们把 402 归进 `PROVIDER_UNAVAILABLE`，
文案是"服务暂时不可用，可重试"——而用户重试一万次也不会变出余额。
四类问题必须在码上分开：**鉴权（换 key）/ 限流（等）/ 额度（充钱）/ 故障（重试）**。

## 7.6 `model/*`（VS Code `LanguageModelChatProvider` 接入）

这组方法给壳侧 Chat 入口提供“一次补全”，不是 Agent 会话；不改会话历史，不触发工具执行。

| 方法 | 请求 | 响应 |
|---|---|---|
| `model/complete` | `ModelCompleteParams` | `ModelCompleteResult` |
| `model/cancel` | `{completionId}` | `boolean`（是否找到并中止了对应补全） |

```ts
ModelCompleteMessage { role: 'system'|'user'|'assistant'|'tool', content: string|null,
  toolCalls?: Array<{id, name, arguments}>, toolCallId?: string }
ModelCompleteTool { name, description, inputSchema }
ModelCompleteParams { completionId, model?, messages: ModelCompleteMessage[],
  tools?: ModelCompleteTool[], toolChoice?: 'auto'|'none'|'required', maxTokens? }
ModelCompleteResult { model, provider, text, toolCalls: Array<{id, name, arguments}>,
  finishReason: string|null, usage: {input, output, cacheRead} }
```

- 流式文本增量通过 `event{type:'modelDelta', completionId, text}` 推送；`completionId` 由壳生成，
  同一 id 的增量只对应本次补全。
- 工具调用参数分片在 Core 内拼接完整后才放进 `result.toolCalls`，由壳（VS Code）负责执行。
- 未传 `model` 时走默认模型；模型无法解析或 provider 报错时返回 JSON-RPC 错误，消息沿用
  provider 错误文案（带 `code`/`hint`），不做静默降级。
- 取消：`model/cancel` 找到对应 `AbortController` 时中止网络请求并让 `model/complete` 以
  超时/取消错误返回。

## 7.7 `tool/invoke`（VS Code 原生 Chat 工具接入）

给 VS Code `LanguageModelTool` 用的独立调用入口，不走 Agent 会话、不改变会话历史，也不经过
`request/permission`（只开放只读工具）。

| 方法 | 请求 | 响应 |
|---|---|---|
| `tool/invoke` | `ToolInvokeParams { name, args }` | `ToolInvokeResult { status, text }` |

- `status`：`done`（执行完成，`text` 为工具结果）、`denied`（权限层拒绝）、`failed`（参数/执行失败）。
- `name` 只允许 6 个只读工具：`read_file` / `list_dir` / `search_files` / `find_symbol` /
  `file_outline` / `get_diagnostics`；`write_file` / `run_terminal` 等其余工具直接返回
  `unsupportedOp(-32001)`，错误文案含「只读」。
- 未 `initialize` 时调用返回 `invalidRequest`。
- `args` 仍由 Core `ToolLayer` 按原工具 schema 校验，路径越界等错误以 `status:'denied'` 或
  `status:'failed'` 返回，不伪装成功。

## 7.8 `inline/edit`（M3 内联指令）

壳侧选中代码后的一次性改写；不走 Agent 会话、不注册工具、不触发 `request/editor`，因此 Core 不需要文件系统或持久化。

| 方法 | 请求 | 响应 |
|---|---|---|
| `inline/edit` | `InlineEditParams` | `InlineEditResult` |
| `model/cancel` | `{completionId}`（传 `inline/edit` 的 `requestId`） | `boolean` |

```ts
InlineEditParams {
  path: string                 // 最长 1,000
  instruction: string          // trim 后 1–2,000
  documentText: string         // 壳当前缓冲区全文，最长 1,000,000 字符
  selectionStart: number       // UTF-16 下标
  selectionEnd: number         // selectionStart < selectionEnd <= documentText.length
  languageId?: string          // 最长 100
  model?: string               // 省略用当前默认模型
  requestId?: string           // 最长 200，可用于 model/cancel
}
InlineEditResult { path, replacement, model, provider, finishReason, usage {input, output, cacheRead} }
```

- `replacement` 只含选中区的替换文本，统一 LF；壳必须按当前文档 EOL 转换后再用于预览/应用。
- 选区上限 60,000 字符（超出返回 `invalidParams`）；提示词只带选区前后各至多 12,000 字符上下文。
- Core 清洗一层 markdown 围栏、首尾空行并保留首行缩进；模型输出被截断（`finishReason=length`）或清洗后为空时明确报错，不返回可应用文本。
- 不推 `modelDelta`/`toolCall` 事件，不建会话，不调用任何工具，也不读取/写入文件。
- 失败：未初始化 `invalidRequest`；参数/选区/模型不可用 `invalidParams`；取消 `timeout`（文案「内联改写已取消」）；provider/截断/空输出 `internalError`。

## 8. 改协议的规则（硬约束）

1. **只加字段，不改语义**；改语义必须换方法名并 bump 主版本
2. `PROTOCOL_VERSION` 与 `SUPPORTED_PROTOCOL_VERSIONS` 必须同时更新
3. 新旧版本共存期：`initialize` 里返回 `compatible=false` + `message`，由 UI 决定提示
4. 改协议必须同时更新：本文件、`packages/protocol/src/index.ts`、两端壳的解析代码
5. 协议变更 PR 必须包含一条 fixture 或断言，证明旧报文的解释没变

## 9. 待补（M1 前必须给答案）

代码里 `index.ts` 末尾已列 4 个未决问题，抄录于此以免丢：

1. 多窗口同仓库：索引属主与文件锁归谁？（当前：每个 Core 进程各自维护一份内存索引与工作区缓存 `index_l1_v1`，经壳 `storage/*` 落盘但不加跨进程锁；编辑后的写入延后 1 秒合并，但并发窗口仍可能互相覆盖整份缓存。下次加载会按文件版本校准，旧存档不会永久覆盖新内容；打开期间仍靠各窗口自己的编辑通知刷新）
2. Core 崩溃后的会话恢复语义（进行中的 turn 丢弃还是续跑？）
3. Remote-SSH：二进制分发与平台判定细节（`platform` 必须是远端）
4. `baseVersion` 冲突的完整交互（目前只定义了错误码与 `conflicts` 字段）