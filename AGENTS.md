# AGENTS.md — 给 AI 编码代理的交接说明

> 状态：现行 · 最后更新 2026-12-31 · 适用：任何接管本仓库的 AI agent / LLM
>
> 如果你是接手这个仓库的自动化代理，**先读完本文件再动手**。人类请从
> [`docs/handbook/onboarding.md`](docs/handbook/onboarding.md) 开始。

## 1. 项目一句话

JetBrains IDEA 与 VS Code 的**自主改代码**插件（类 Cline / Devin 的架构）：
共享 TypeScript Core（独立子进程、编译成单二进制）+ 两个薄壳，中间是一条自己定义的
stdio JSON-RPC 协议。团队项目，目标是从骨架长成正式产品。

**当前状态：M2 部分完成 + M3 内联指令已接入（代码索引 L1/L2、黄金任务集 v1 首次真模型基线 30/30、上下文构建器、历史压缩已落地；M3 内联改写已有 Core 与两端壳实现，真 IDE 手测待补）。** 模型接入 + Agent 循环 + 只读工具层 + **上下文构建器（选区/当前文件/诊断 + `@文件`/`@文件夹` 预算化注入）** + **多轮历史压缩（compaction，确定性摘要 + 可选小模型摘要路由）** +
`write_file` + checkpoint/回滚 + **代码索引（L1 词法 BM25；可选 L2 embedding 混合检索，未配置时纯 L1）** +
**诊断回灌（`get_diagnostics` + 写完自动查一次，两端壳都实现了取数）** +
**`run_terminal` / `terminal/run`（两边壳都起进程，截断在 Core 做）** +
**黄金任务集 v1（30 个任务，`pnpm golden:replay` 进 CI；2027-01-02 首次 `golden:live` 真模型基线 30/30）** +
**内联指令 Cmd/Ctrl+I（`inline/edit`：单次模型改写 → 壳侧 diff 预览 → 确认后应用）两端壳已接入**已接通；
**VS Code 侧**"读 → 提议改 → 人批准 → 落盘 → 不满意就回滚"这条链端到端跑通（冒烟测试五轮真跑）。
仍缺：云端 embedding 服务的计费/限流实测，L2 本地真实模型端到端已验证（质量有限，见 `docs/as-built/testing.md` §5.2.1）；JetBrains 侧写入与审批弹窗**没在真实 IDE 里人手点击过**（详见 §已知缺口）。
所以准确说法是"**VS Code 里能改代码（每次改动都要你点同意，改错能一键回滚），IDEA 里目前只能读**"。

## 2. 三条不能破的约束（破了就白做）

1. **stdout 只承载协议帧。** 日志一律走 stderr。`--version` 是唯一例外。
   破坏它 = 整条链路静默失效，且极难排查。
2. **Core 里不许出现 `fs` / `child_process` / `vscode` / IntelliJ API。**
   想读写文件 → 扩 `EditorGateway` + 协议 op，让壳去做。
   有护栏脚本 `pnpm plain:check`，CI 会拦。
3. **不覆盖用户数据。** 写文件必须带 `baseVersion` 乐观锁；`destructive` 操作永远询问用户
   （`ALWAYS_ASK` 被 `Object.freeze`，任何模式不能绕过）。

这三条都有 ADR 支撑：`docs/adr/0001` `0002` `0003`。**推演它们之前先读 ADR。**

## 3. 验证命令（改完必须跑）

```bash
export PATH="$HOME/.local/bin:$PATH"   # 本机需要（bun 在 ~/.bun/bin）
pnpm verify     # typecheck + build + plain:check + 版本号一致 + protocol/core 测试 + 冒烟
pnpm preflight  # verify + 按宿主机打包 Core + 探测二进制 + 黄金任务集 replay（= CI verify job 的覆盖面，推送前跑这个）
pnpm ci:status  # 查当前 HEAD 的 CI 真实结论（公开 REST API，无需 gh/token；退出码 2 = 还在跑）
```

分步诊断：

```bash
pnpm typecheck
pnpm build              # 顺序：protocol → core → vscode，不能反
pnpm plain:check
pnpm -r test
pnpm smoke              # VS Code 无头冒烟（真实起进程）
pnpm core:pack:host     # 只编译当前平台二进制（快）
pnpm probe dist/core/vibecoding-core-darwin-arm64   # 真实握手探测
pnpm golden:replay      # 黄金任务集：假模型 + 真 Core + 隐藏测试判分（链路/判分器自检，不衡量模型）
pnpm golden:live        # 黄金任务集真模型跑分（要 GOLDEN_API_KEY/GOLDEN_MODEL，不在 CI；首次基线 30/30，见 golden-tasks.md）
pnpm fixtures:check    # Kotlin 侧帧契约（需 kotlinc；TS 侧已在 pnpm test 里）
pnpm check:jb          # Kotlin 壳全量编译 + Policy/Provider/FileOps/WritePlan/Diagnostics/Checkpoint/Session/Terminal/InlineEdit 纯逻辑检查
pnpm check:inline-edit # 只跑内联改写的 Kotlin 纯逻辑检查
pnpm release:manifest && pnpm release:verify   # 发布前：产物清单 + 校验和自验
```

Gradle 跑不动时（沙箱/网络受限）：`scripts/check-kotlin.sh` 用 IDEA 自带 jars 直接编译 Kotlin，
10 秒内告诉你有没有语法/类型错误（**但不校验 plugin.xml 装配与运行时行为**）。

## 4. 代码地图（快速定位）

| 想改 | 文件 |
|---|---|
| 协议字段/方法/错误码/枚举 | `packages/protocol/src/index.ts`（523 行，**唯一事实来源**） |
| 帧编解码 | `packages/protocol/src/framing.ts` |
| 帧契约 fixture（两端共用） | `fixtures/protocol/*.json` + `*.frame`（改帧格式必改这里） |
| 方法分发、握手、能力声明 | `packages/core/src/server.ts` 的 `handle()` |
| RPC 内核（id 配对、超时、反向调用） | `packages/core/src/rpc.ts`（`Peer` 类） |
| Core 请求壳做编辑器操作 | `packages/core/src/editor-gateway.ts` |
| 代码索引（切分/BM25/符号表/L2 向量） | `packages/core/src/index/`（`tokenize.ts` `bm25.ts` `chunker.ts` `code-index.ts` `embedding.ts` `vector-cache.ts` `cache.ts`） |
| 内联改写（M3） | Core：`packages/core/src/inline-edit.ts`（提示词/上下文裁剪/输出清洗）；VS Code：`src/inlineEdit.ts` + `extension.ts` 的 `vibecoding.inlineEdit`；JetBrains：`InlineEdit.kt` + `InlineEditAction.kt` + `InlineEditPreviewDialog` |
| 进程入口、stdout 纪律 | `packages/core/src/main.ts`（87 行） |
| 五平台交叉编译 | `packages/core/scripts/pack.ts` 的 `TARGETS` |
| 零原生模块护栏 | `packages/core/scripts/check-plain.ts` |
| VS Code 启动/握手/`fs/*` 实现 | `extensions/vscode/src/coreClient.ts` |
| VS Code 面板 UI | `extensions/vscode/src/chatPanel.ts` |
| Kotlin 帧实现 | `extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/Framing.kt` |
| Kotlin 连接与 `fs/*` | `.../CoreConnection.kt` |
| IDEA 面板 + toolWindow 工厂 | `.../ChatPanel.kt`（含 `VibecodingToolWindowFactory`） |
| 上下文构建器（预算/优先级/@引用） | `packages/core/src/context.ts`（壳侧采集：VS Code `src/context.ts`、JetBrains `PromptContext.kt`） |
| 多轮历史压缩（compaction） | `packages/core/src/compaction.ts`（事件与摘要口径见 `docs/as-built/protocol-reference.md`） |
| 黄金任务集跑分器 | `scripts/golden.mjs`（剧情与口径见 `docs/as-built/golden-tasks.md`） |
| 黄金任务：夹具 / 任务 | `golden/workspace/`（故意有缺陷的小 JS 库）、`golden/tasks/<id>/`（30 个任务，含 2 个多文件） |
| CI | `.github/workflows/ci.yml` |

完整逐文件说明见 [`docs/as-built/repo-map.md`](docs/as-built/repo-map.md)。

## 5. 已实现 vs 未实现（不要假设）

| 能力 | 状态 |
|---|---|
| `initialize` `shutdown` `session/create` `session/prompt` | ✅ 已实现（prompt = 真实调模型 + 流式回显 + Agent 工具循环，最多 12 步） |
| `session/cancel` | ✅ 真实中断（abort 网络流 → `turnEnd{stopReason:'cancelled'}`） |
| `provider/list` `provider/configure` `provider/probe` | ✅ 已实现（密钥只在 Core 内存，不回显、不落盘） |
| `checkpoint/list` `checkpoint/restore` | ✅ 已注册（校验参数；壳没声明 `checkpoint` 能力时回 `unsupportedOp`，不假装有） |
| `session/load` | ✅ 已实现：按 `session_sess_N` 经壳 `storage/read` 恢复历史并继续对话；缺失/损坏/版本不符明确报错，不新建空会话；两端壳首次发消息会自动恢复上次会话 |
| `request/editor`: `checkpoint/create` `checkpoint/settle` `checkpoint/list` `checkpoint/restore` | ✅ VS Code 与 JetBrains 壳（影子 git 仓库；JetBrains 快照覆盖未保存缓冲区，回滚写回 IDE、已打开文件进 undo 栈） |
| `permission/respond` `index/status` | ❌ 未注册 → `methodNotFound` |
| `request/editor`: `storage/read` `storage/write` | ✅ VS Code 与 JetBrains 壳（工作区隔离目录、临时文件 + 原子重命名） |
| `request/editor`: VS Code `fs/read` `fs/write` `fs/stat` `fs/previewDiff` `open/show` | ✅ |
| `request/editor`: JetBrains `fs/stat` `fs/read` | ✅ |
| `request/editor`: JetBrains `fs/write` | ✅ `Document.setText` + `WriteCommandAction`（**进 undo 栈**），带 `baseVersion` 乐观锁、冲突不覆盖 |
| `request/editor`: `terminal/run` | ✅ 两端壳都已实现（VS Code `spawn`、JetBrains `ProcessBuilder`），带 stdout/stderr 分离与有界累积、超时 SIGTERM→2s→SIGKILL、stdin 立即关闭、cwd 越界拒绝；展示级截断在 Core（头 25% + 尾 75%）。**没在真 IDE 里跑过**；无 TTY，交互式命令需非交互参数；Windows 分支仅单测 |
| JetBrains 侧 provider 配置 | ✅ 设置页（端点/模型）+ 钥匙串（API Key）+ 握手后下发；**未在真机上点过**，逻辑有 `pnpm check:jb` 守着 |
| 模型调用 | ✅ OpenAI 兼容（DeepSeek 为默认目录项）+ Anthropic 原生 Messages API（`provider/anthropic.ts`，含 tool_use/tool_result 翻译与流式事件）；真密钥往返均未验证。可选 `summaryModel` 摘要路由与小上下文降级（≤32k token 更早压缩、工具结果截 500 字符、小步走提示）仅用本地假端点验证 |
| `request/editor`: `fs/glob` | ✅ 两端壳已实现（都自写遍历，读根/嵌套 `.gitignore` 并跳过常见构建/依赖目录，支持花括号 glob），供索引枚举文件 |
| 工具层（Core 内） | ✅ 8 个工具：`read_file` `list_dir` `search_files` `find_symbol` `file_outline` `get_diagnostics` + `write_file` + `run_terminal` + 权限引擎 + `PermissionBroker` 已接进 turn 循环；e2e 覆盖往返/未知工具/原地打转/`write_file` 审批往返与拒绝不落盘/`run_terminal` 审批后跑命令，详见 [`docs/as-built/tools-and-permissions.md`](docs/as-built/tools-and-permissions.md) |
| 写类工具 `write_file` | ✅ 整文件覆盖 + diff 随审批请求下发 + `baseVersion` 乐观锁（审批期间被改则 conflict 失败）+ 换行风格沿用；`diffStats` 只数增删行，不做 LCS |
| 审批 UI（VS Code） | ✅ 面板卡片：允许一次 / 本轮同类都允许（`destructive` 与强制询问不提供）/ 改参数（必须 JSON 对象，否则按拒绝）/ 拒绝；面板不可见回落原生 modal、面板关闭作废待批。**卡片 DOM 未在真机上点过**，冒烟只验证了消息与决策结果 |
| 审批 UI（JetBrains） | ✅ 原生 `DialogWrapper`：允许一次 / 本轮同类都允许 / 改参数（JSON 校验）/ 拒绝，含 diff 预览；`read` 自动放行，`destructive` 不给批量；**弹窗未在真机上人手点过**（策略有断言） |
| `toolCall` 事件渲染 | ✅ 两端：VS Code 按 `callId` 复用一行；JetBrains 在 JCEF 面板里按状态（准备中/等待批准/执行中/完成/拒绝/失败）输出中文行 |
| 诊断回灌（M1 · 1.6） | ✅ `diagnostics/get`（`paths` 必填、1–50 个）+ `get_diagnostics` 工具（`minSeverity` 默认 `error`，`limit` 默认 50）；壳声明 `capabilities.diagnostics` 时 `write_file` 成功后自动对刚写的文件补查一次，把 `errors/warnings/items/analyzed` 挂进写入结果。`analyzed=0` 明确提示"别当成没有错误"。**未在真 IDE/真项目里跑过**，等待窗口（VS Code 3×150ms、IDEA 单次 restart）没有真实数据 |
| `request/editor`: `fs/list` `fs/search` | ✅ 两端壳已实现（检索都自写遍历并读根/嵌套 `.gitignore`，隐藏文件可搜但跳过 `.git` 与常见构建/依赖目录；列目录另有自己的隐藏项规则），逻辑各有真跑测试；Core 侧已由工具循环发出这些调用 |
| `request/permission` 往返 | ✅ Core 侧 `PermissionBroker`（5 分钟超时；超时/非法/`requestId` 不匹配一律拒绝），壳侧两端有最小应答 |
| Agent 循环 | ✅ v1（模型 → 工具 → 回灌，最多 12 步；步数/重复/取消三道刹车） |
| checkpoint / 回滚 | ✅ 两端：每轮第一次改文件前自动建快照（影子 git 仓库，不碰用户 `.git`），本轮结束补记"写完之后"；命令/菜单「回滚到某个版本」按文件回滚，用户手改过的只报冲突不覆盖；JetBrains 快照包含未保存缓冲区，回滚已打开文件走 `Document.setText`（进 undo 栈）。VS Code 11 例真 git 单测 + 冒烟真回滚；JetBrains 14 例真 git 断言 + 隔离 IDEA 自动链路 14 项通过；**没有真机人手点击验证**，二进制文件两端都不直接恢复 |
| 上下文构建器（M2） | ✅ `packages/core/src/context.ts` + 两端壳采集（VS Code `src/context.ts`、JetBrains `PromptContext.kt`）：选区/当前文件/诊断由壳送来，`@文件`/`@文件夹/`（含 `"带空格路径"`、忽略代码块与邮箱）经壳的 `fs/read`/`fs/glob` 展开；优先级 选区 → 诊断 → 当前文件 → @文件 → @文件夹 → 终端 → 备注；预算取模型窗口 25%（4k–48k 字符），超限保留头尾并标注省略字符数，重复/预算不足/失败记入 `context` 事件的 `skipped`。**VS Code 单测覆盖采集逻辑；JetBrains 只过 `pnpm check:jb` 编译，未在真机跑过；真模型效果无数据** |
| 多轮历史压缩（M2） | ✅ `packages/core/src/compaction.ts`：普通模型历史超窗口 65%（夹 8k–160k 字符）、小上下文模型（≤32k）按 35%（夹 4k–16k 字符）时，从最老完整轮次压成确定性摘要，最近 2 个完整轮次原样保留；绝不拆散 `assistant(tool_calls)` 与 `tool` 结果；小上下文还会把历史工具结果截到 500 字符并标注；摘要上限 6000 字符；摘要以 system 消息插在系统提示后；推 `compaction` 事件。可选 `summaryModel` 在压缩时用配置模型重写摘要，失败/未配置回退确定性摘要（路由用量暂不计入本轮汇总）。core 测试 210 条。**未在真模型上验证摘要质量，未做 planning 强模型路由** |
| 内联指令（M3） | ✅ `inline/edit` 单次模型调用，不建会话、不调工具、不落盘；Core 只返回 LF 替换文本并清洗围栏，超 60k 选区/空输出/截断明确拒绝，支持 `model/cancel`。VS Code 用 `vscode.diff` 确认后 `WorkspaceEdit` 替换，JetBrains 用模态预览框确认后 `WriteCommandAction` 替换；应用前校验文档版本，换行风格沿用原文件。**Core 用假模型验证，两端壳只有纯逻辑断言与编译，真 IDE 与真模型未手测** |
| 黄金任务集（M2 评测） | 🟡 v1：**30 个任务**（含 2 个多文件），夹具为零依赖 JS 小库；`pnpm golden:replay` 在 CI 里守 harness 与隐藏测试（30/30，负向对照全红，可见测试 24/24 门禁，判分器做过变异验证）。**2027-01-02 首次 `golden:live` 真模型基线：DeepSeek `deepseek-chat` 30/30（100%）**，203 步（均 6.8、最多 14）、输入 667,524（缓存命中 526,336）/ 输出 50,537、总耗时 235.8s；该次运行负向对照 30/30 如期失败、可见测试未篡改。评测壳自实现 fs/terminal，不走真 IDE 壳，`diagnostics/get` 恒 `analyzed:0`、审批自动放行；仍只代表小库，详见 [`docs/as-built/golden-tasks.md`](docs/as-built/golden-tasks.md) |
| 代码索引（L1/L2） | L1 ✅：`fs/glob` 枚举 → `fs/read` 读文本 → 正则切符号块 + BM25 排序 + 符号表；`index/build` 可显式重建，进度经 `indexStatus` 事件（scanning/embedding/ready/failed）推到两端壳；`find_symbol` 始终可用（L1），配置后对查询做 L2 混合检索，`file_outline` 只列符号；`write_file` 成功后自动刷新该文件。L1 经壳 `storage/write` 落盘为 `index_l1_v1`（仅声明 `storage: true`），启动用 `fs/stat.version` 校准，损坏/旧版回退重建，300ms 防抖的 `editor/changed` 刷新；多窗口无跨进程锁。L2 ✅（可选）：`provider/configure.embeddingModel` 配置后复用提供方 baseUrl/apiKey 调 OpenAI 兼容 `/embeddings`，默认 `maxEmbeddingChunks=2000`、`batch=32`；向量按文件版本存 `index_l2_v1`，严格校验 provider/端点指纹/模型/维度/数量，按 provider/模型/端点变化与文件刷新淘汰；`find_symbol` 用 BM25 + 余弦混合排序并返回 `mode`/`semantic` 统计；缺 key、端点失败、无向量均退回 L1 且错误只记 `semantic.error`；**未配置时不发任何 embedding 请求**。`capabilities.semanticIndex=true` 表示支持能力，不代表已配置。符号块会把紧邻声明上方的注释纳入 BM25/embedding 文本（行号仍指向声明）。**已用本地真实 embedding 模型经 HTTP `/embeddings` 端到端实测**：1250 符号冷建 22.6s、重启复用 0.11s、断连降级 L1；中文语义查询 top1 2/10、top5 3/10（见 `docs/as-built/testing.md` §5.2.1）。云端计费/限流未测 |

**写代码前先确认真实状态**，别基于"应该有"的假设扩展。协议里定义了 ≠ Core 注册了。

## 6. 常用工作流

### 加一个协议字段
1. 改 `packages/protocol/src/index.ts`（只加不改语义）
2. 必要时 bump `PROTOCOL_VERSION` 与 `SUPPORTED_PROTOCOL_VERSIONS`
3. 同步两端壳的解析
4. 加断言证明旧报文仍可解析
5. 更新 `docs/as-built/protocol-reference.md`

### 加一个工具（M1 起）
工具执行必须在 Core，但副作用必须经 `EditorGateway` → `request/editor` → 壳。
工具调用要发 `toolCall` 事件，走 7 态状态机。落地清单：

1. `packages/protocol/src/index.ts`：加 `EditorOp` 分支（若需要新原语）+ 工具入参 schema
2. `packages/core/src/tools.ts`：`TOOL_CATALOG` 加 spec（risk 的唯一来源）、`parseArgs`、`execute`
3. `packages/core/src/editor-gateway.ts`：加反向调用封装
4. **两端壳实现该 op**——否则真机一调用就是 `-32001`
5. 测试：`test/tools.test.ts` 至少覆盖"deny 时不发 IPC"；需要审批的工具用 `gateToolCall` 直接测
6. 更新 `docs/as-built/tools-and-permissions.md` 与 CHANGELOG

### 改 CI
- 产物名**唯一来源**是 `pack.ts` 的 `TARGETS`（形如 `vibecoding-core-win32-x64.exe`）
- 只用 artifact 的 job **也必须 `actions/checkout`**（探测脚本在仓库里）
- `gradle.properties` 不能有空值属性（会让 Gradle 在解析阶段崩）
- `concurrency.cancel-in-progress` 只在 PR 上为 true：`main` 上连推两次如果取消旧 run，
  前一个提交就**永远没有完整结论**（`08a96bd` 的 macOS verify 就这样丢了）。
  `main` 的 run 是串行排队的，等一会儿是正常现象，别手动取消

## 7. 不要做的事

- 不要改 `docs/vibecoding-plan/protocol-draft.ts`（已作废的早期草案）
- 不要在 `extensions/jetbrains/settings.gradle.kts` 声明 `intellij.platform.settings`
- 不要用 `create("IC", ...)` 或 `IntelliJPlatformType.IntellijIdeaCommunity`（2025.3 起不再发布）
- 不要在 Core 里加原生模块依赖（`better-sqlite3` 之类）
- 不要把 Agent 逻辑写进壳
- 不要在文档里写"已实现/已验证"而你并没有真的验证过——**这是本仓库最被看重的诚信底线**
- 不要把真实 token/密钥写进任何文件、日志、示例
- 不要只改一端帧实现而不同步 `fixtures/protocol/`——两端契约就靠它守着

## 8. 环境注意（本机 macOS arm64 实测）

```bash
export PATH="$HOME/.local/bin:/opt/homebrew/bin:$HOME/.bun/bin:$PATH"
```

- JDK 21 已装（`/Library/Java/JavaVirtualMachines/jdk-21.jdk`，2026-12-29 补装）。
  Gradle 必须用它：`export JAVA_HOME=$(/usr/libexec/java_home -v 21)`；IDEA 里还要把
  `Settings → Gradle → Gradle JVM` 设成 21，否则会用自带 JBR 25 跑 `jvmToolchain(21)` 失败
- Gradle 9.9.4 在 `/tmp/gradle-9.9.4`（**/tmp 会被清空**，建议跑一次
  `gradle wrapper --gradle-version 9.9.4` 固定下来）
- Gradle 在沙箱里会因 `~` 不可写而崩：设 `GRADLE_USER_HOME=<repo>/.cache/gradle-home`、`TMPDIR=<repo>/.cache/tmp`
- 没有 `gh` CLI，但**可以查 CI 状态**：`pnpm ci:status`（走公开 REST API，无需 token）。
  注意它退出码 2 表示"还在跑"，别当成通过
- macOS 无 `timeout` 命令；`ps` 在沙箱被拒

## 9. 文档地图（改代码时顺手维护）

| 文档 | 内容 |
|---|---|
| `docs/as-built/architecture.md` | 现在代码长什么样（进程模型、时序、职责边界） |
| `docs/as-built/protocol-reference.md` | 协议完整参考 + 两端实现矩阵 |
| `docs/as-built/repo-map.md` | 逐文件说明 + "想改 X 动哪里" |
| `docs/as-built/testing.md` | 测试分层、CI 结构、**未覆盖的缺口** |
| `docs/as-built/golden-tasks.md` | 黄金任务集（M2 评测）：结构、跑分器、两种模式、已验证/不能说明的事 |
| `docs/handbook/` | 新人上手、术语表 |
| `docs/process/` | 协作流程、发布流程、DoD、**踩坑记录** |
| `docs/process/signing.md` | 签名与完整性：哪条已验证、哪条没跑过、证书怎么给 |
| `docs/vibecoding-plan/` | 设计意图与路线图（历史文档，非当前事实） |
| `docs/adr/` | 已定型的架构决策 |

优先级：**代码 > as-built > ADR > 设计稿 > 环境记录**。发现文档与代码不一致时，改文档。

## 10. 已知高价值待办

1. ~~JetBrains 插件在真机 IDEA 里跑通~~ ✅ 2026-12-29 已完成（加载 + JCEF 渲染 +
   双向链路全部真机验证，见 `docs/as-built/testing.md` §5.1）。
   ~~打包时把 Core 复制进 `bin/`~~ ✅ `buildPlugin` 自动带上（0.0.3 起就有，现在版本号已统一为 0.1.0），装完即用，
   无需 `-Dvibecoding.corePath`（日志可证 Core 从插件内 `bin/` 拉起）。
   ~~只打构建主机平台~~ ✅ 2026-12-29 起 `pnpm jetbrains:package <平台>|--all` 按平台出包
   （产物名带平台后缀），已实测 darwin-arm64 / win32-x64 两个平台
2. ~~建 TS ↔ Kotlin 协议 fixture 双向校验~~ ✅ 2026-12-29：`fixtures/protocol/` 8 组
   用例（正文 + 完整帧字节），TS 在 `pnpm test` 里跑、Kotlin 用 `pnpm fixtures:check`，
   CI 有 `protocol-fixtures` job。做过变异验证（改长度语义就红），不是空转
3. ~~VS Code 打包只支持单平台、Core 靠手工复制~~ ✅ 2026-12-29 起由
   `scripts/package-vscode.mjs` 全自动：选平台 → 放对应二进制 → 清掉其它 → `vsce --target`，
   产物名带平台后缀，中间目录 `bin/` 用完即删
4. ~~二进制签名 / SHA256 校验~~ 🟡 2026-12-29：**骨架已通，真证书没配**
   - 完整性：`pnpm release:manifest` 出 `SHA256SUMS` + `release-manifest.json`，
     `pnpm release:verify` 复算比对（含 SHA256SUMS 自身），`shasum -a 256 -c` 可直接用
   - macOS：`scripts/sign-artifacts.mjs` 走 codesign（硬运行时 + JIT entitlements）
     + 签名后跑 `--version` 证明没签坏；公证挂 `--notarize`
   - Windows：Authenticode（osslsigncode）路径写了，本机无工具、无证书，**没跑过**
   - IDEA 插件：`signPlugin` 已接线（证书只读环境变量），用自签证书实测签出并
     被官方 signer CLI 验签通过；篡改后验签失败
   - **仍缺**：三张真证书、公证账号、Windows 签名工具链。没配证书的产物在
     manifest 里会明确写成 adhoc/未签，不要当已签发布
5. ~~VS Code 真机窗口验证~~ ✅ 2026-12-29 已完成（vsix 真机安装 + 面板 + 双向链路）
   **剩余**：空窗口时的提示「请先打开一个工作区文件夹」缺少操作指引（用户按不到具体动作）
6. Windows / Linux 的包**没在真机装过**：多平台产物能打出来，但能否装、能否跑未知。
   别在文档或对外的说法里把它当"已支持"
7. M1：provider 接入 ✅ → 工具层（只读）✅ → VS Code 审批 UI + 渲染 ✅ → 写类工具 `write_file`
   ✅（VS Code 端到端可用）→ checkpoint / 回滚 ✅（两端）→
   ~~JetBrains 审批 UI + `fs/write`~~ ✅（回滚点已补）→ 代码索引 L1 ✅
   （词法符号 + BM25；L2 可选 embedding 混合检索已补，已用本地真实模型实测）→ ~~诊断回灌 1.6~~ ✅（两端壳都取了数，
   真机未点）→ ~~`terminal/run`~~ ✅（两端壳都起进程，**真机未跑**；无 TTY）
   → 上下文构建器 ✅（选区/当前文件/诊断 + @文件/@文件夹 预算化注入；VS Code 采集有单测，JetBrains 仅编译通过）→ 多轮历史压缩 ✅（确定性摘要、保最近完整轮次、不拆工具配对；真模型质量未验证）→ 黄金任务集 v1 ✅（**30/30 个任务**，含 2 个多文件；判分器含可见测试门禁；replay 跑分进 CI；**2027-01-02 live 真模型基线 30/30**）
   → 仍缺：真机/真模型下的验收演示、更难任务/多模型对比与成本口径

7.1 **CI 的 macOS job 会因 runner 供给不足被 cancelled**（2026-12-30 连续两次：
   `verify (macos-latest)` / `run binary (macos-latest)` 记了开始时间但 `steps` 为 0、
   约 15 分钟后变成 `cancelled`）。这是 GitHub 侧没分到机器，不是用例失败——
   同一个 run 里其余 8 个 job 全绿。判断方法：job 的 `started_at` 有值但 `steps` 为空。
   处置：等 macOS 队列缓解后重跑；macOS 行为本身靠本机 `pnpm preflight`（含 darwin-arm64 二进制真跑）兜底。

8. **JetBrains 侧审批弹窗仍没人工点过；回滚点已做隔离 IDEA 自动真机验证**：`fs/write` + 审批弹窗靠
   ① `pnpm check:jb`（对真实 IDEA jar 全量编译）② `gradle --offline buildPlugin` 打包成功
   ③ `tools/WritePlanCheck.kt` 17 例断言（版本口径 / 换行归一 / 乐观锁 / diff 预览 / 审批策略）。
   2026-12-31 在隔离配置的真实 IDEA 中用临时验证插件跑通 14 项：`fs/write` 写入未保存缓冲区、
   回滚点 merge/hard、用户手改冲突不覆盖、删除 Agent 新建文件、回滚进 undo 栈、真实 Core 握手并
   转发 `checkpoint/list`。**没做**：在真 IDEA 里手点审批弹窗与回滚菜单、观察人工保存流程。
   回滚点已实现并声明 `capabilities.checkpoint = true`；写入仍只改缓冲区，落盘时机由用户决定。

细化现状见 [`docs/vibecoding-plan/02-路线图.md`](docs/vibecoding-plan/02-路线图.md) 的「实际进度」表。