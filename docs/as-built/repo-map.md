# as-built · 仓库地图（新人 tour）

> 状态：现行 · 最后更新 2026-12-31
>
> 用途：知道"想改某件事该动哪个文件"。**先读本文再读代码，能省半天。**

## 1. 一览

```
vibecoding/
├── packages/
│   ├── protocol/          ← 协议包（唯一事实来源）：帧编解码 + zod schema
│   ├── core/              ← Core：JSON-RPC 服务端 + 分发 + 编辑器网关 + 打包
│   └── mcp/               ← 独立 MCP server（stdio，直接读写工作区）
├── extensions/
│   ├── vscode/            ← VS Code 扩展（TypeScript，esbuild 打包）
│   └── jetbrains/         ← IDEA 插件（Kotlin + Gradle + JCEF）
├── scripts/               ← 跨仓工具：二进制探测、本机打包、Kotlin 编译校验
├── docs/                  ← 文档（本目录）
└── .github/workflows/ci.yml
```

## 2. 逐文件说明

### packages/protocol（约 880 行）

| 文件 | 行数 | 干什么 |
|---|---|---|
| `src/sensitive-paths.ts` | — | 敏感路径统一策略：目录段/精确文件名/后缀/模式，归一化分隔符与 `..`；`sensitivePathReason` / `isSensitivePath` 支持策略追加路径，导出 checkpoint glob |
| `src/index.ts`（Policy 部分） | — | 企业策略严格 schema（版本/允许模式/允许工具/终端开关/追加敏感路径）与 `effectivePolicyModes` / `effectivePolicyTools` / `policyAllowsTool` / `summarizePolicy`；`initialize` 增加 `policy` / `policySource` / `policyPath`；新增 `policy/update` 与 `safeFallbackPolicy` |
| `src/sensitive-paths.test.ts` | — | 33 项规则测试（拒绝、不误杀、大小写/分隔符/`..`、checkpoint glob） |
| `src/index.ts` | 761 | **协议唯一事实来源**：所有 zod schema、枚举（`Platform`/`Risk`/`Mode`/`ErrorCode`）、`Methods` 常量表、`ALWAYS_ASK`、`mustAlwaysAsk()` |
| `src/framing.ts` | 124 | `encodeFrame()` / `FrameDecoder`：`Content-Length` 帧的增量编解码状态机 |
| `src/framing.test.ts` | 91 | 10 项帧格式测试（半包、多帧、多字节字符、超长、坏头） |
| `src/fixtures.test.ts` | 88 | 27 项契约测试：两端共用的 `fixtures/protocol/` 样例必须仍能解析 |
| `package.json` | — | `@vibecoding/protocol`，build = `tsc`（产出 dist 供另两个包消费） |

### packages/core（约 7200 行）

| 文件 | 行数 | 干什么 |
|---|---|---|
| `src/main.ts` | 87 | 入口：`--stdio` / `--version` 参数、stdout 纪律、进程生命周期 |
| `src/server.ts` | — | 方法分发（switch）、`initialize` 校验与能力声明、会话记账、turn 循环、`model/*`、只读 `tool/invoke`、`index/build`、`editor/changed` 通知处理、索引缓存存取、`shutdown` |
| `src/context.ts` + `src/index/code-index.ts` | — | 上下文构建与 L1 索引均接受策略追加的敏感路径并过滤 |
| `src/tools.ts` | 846 | 八个工具的目录（risk 唯一来源）与参数解析、`ToolLayer`、审批循环、写前 `prepareWrite`、`describe()` 一行摘要；`run_terminal` 接回合 abort signal、发送 `terminal/cancel` 并透传 `cancelled` |
| `src/terminal-output.ts` | 70 | 终端输出的**展示级**截断（头 25% + 尾 75%，按字节且不切多字节字符，标记计入预算）；输出脱敏在截断前由 `terminal-redaction.ts` 完成 |
| `src/permission.ts` + `permission-broker.ts` | 约 400 | 纯函数式判定（企业策略工具/模式/终端限制、路径逃逸、敏感路径硬拒绝、终端静态扫描、终端逐条必问、策略文件写保护）+ `request/permission` 往返（超时/非法一律拒绝）；终端输出脱敏策略在 protocol |
| `src/index/*.ts` | 1966 | L1/L2 代码索引：`tokenize` / `bm25` / `chunker` / `code-index`（索引、刷新、混合检索与缓存队列）/ `cache`（L1 存档校验）/ `embedding`（OpenAI 兼容 `/embeddings` 客户端、错误脱敏、端点指纹）/ `vector-cache`（`index_l2_v1` 向量存档编解码与校验）；均经 `IndexStore` 接壳 storage，无原生模块 |
| `src/index/cache.ts` | 103 | L1 索引存档 `IndexArchive v1` 严格解析：版本/长度/符号类型/行号/可选注释/路径唯一性校验，损坏或旧版返回 `null` 触发重建 |
| `src/index/embedding.ts` | 146 | 可选 embedding provider 抽象与 HTTP 实现：OpenAI 兼容 `/embeddings`、可选 Bearer 鉴权、数量/维度/有限值校验、错误信息脱敏 |
| `src/index/vector-cache.ts` | 122 | L2 向量存档 `VectorArchive v1` 校验：provider/端点指纹/模型/维度、文件版本、数量上限与唯一性、Float32 小端 base64 |
| `src/provider/anthropic.ts` | — | Anthropic 原生 Messages API 流式客户端（tool_use/tool_result 翻译、SSE 事件、错误映射） |
| `src/provider/openai.ts` | — | OpenAI 兼容 `/chat/completions` 流式客户端 |
| `src/inline-edit.ts` | — | M3 内联改写纯逻辑：提示词构造、选区前后上下文按行裁剪（选区上限 60k、两侧各 12k）、模型输出清洗（一层围栏、LF、空行、保留首行缩进） |
| `src/compaction.ts` | — | 多轮历史压缩：按模型窗口把最老完整轮次压成摘要、保留最近完整轮次、不拆散工具配对；小上下文模型更早压缩并截短历史工具结果 |
| `src/rpc.ts` | 227 | `Peer` 类：帧读写、id 分配、超时、反向调用 `call()`、错误信封 |
| `src/editor-gateway.ts` | 155 | `EditorGateway`：把 `fsRead/fsWrite/fsList/fsSearch/fsGlob/diagnostics/runTerminal/checkpoint*/storageRead/storageWrite` 变成 `request/editor` 往返；敏感路径输入拒绝、列表/检索结果过滤 |
| `src/version.ts` | 1 | 版本号单一来源（`--version` 与握手都用它） |
| `scripts/pack.ts` | 191 | `TARGETS` 表（5 平台）→ `bun build --compile`，先确保 protocol 已构建 |
| `scripts/check-plain.ts` | 154 | `plain:check`：扫 Core 源码禁止出现 fs/child_process/vscode/com.intellij 等符号 |
| `test/e2e.test.ts` | — | 43 项端到端测试（真实 spawn 子进程 + 真 SSE + 假壳；含索引缓存跨重启复用、编辑通知刷新回写） |
| `test/index.test.ts` | — | 34 项索引单测（切分/BM25/切块/增量刷新/截断/进度/磁盘缓存与版本校准/合并写/多窗口收敛/失败降级；符号块附带紧邻注释并保持声明行号） |

### packages/mcp（独立 MCP server）

| 文件 | 行数 | 干什么 |
|---|---|---|
| `src/server.ts` | — | MCP JSON-RPC 处理器：initialize / tools/list / tools/call / ping；read_file、list_dir、search_files（默认只读），`--allow-write` 时加 write_file（baseVersion 乐观锁）；工作区路径与符号链接逃逸检查、企业策略工具过滤/敏感路径/策略文件写保护 |
| `src/index.ts` | — | stdio 入口：换行分隔 JSON-RPC，日志只进 stderr；`--workspace`、`--allow-write`、`--version` |
| `src/policy.ts` | — | MCP 企业策略加载：`VIBECODING_POLICY_FILE` 优先，否则工作区 `.vibecoding/policy.json`；严格校验、1 MiB 上限、失败即退出（与双端壳同规则） |
| `test/mcp.test.mjs` | 10 | 初始化/工具列表/读写工具/路径越界/符号链接/乐观锁/错误处理、企业策略过滤/敏感路径/写保护、默认非法 fail closed、入口加载失败退出 |
| `test/client.test.mjs` | 4 | 官方 `@modelcontextprotocol/sdk` Client + StdioClientTransport 真实子进程：initialize/tools/list/tools/call、只读拒绝写入、--allow-write 乐观锁、符号链接越界、敏感路径读写/列表/检索拒绝、企业策略文件限制工具/敏感路径/策略文件写保护 |

### extensions/vscode（约 930 行）

| 文件 | 行数 | 干什么 |
|---|---|---|
| `src/extension.ts` | — | 激活入口：注册命令（含 `vibecoding.inlineEdit`：输入指令 → Core 改写 → `vscode.diff` 预览 → 明确确认后 `WorkspaceEdit` 应用）、`LanguageModelChatProvider`（`vendor: vibecoding`）、6 个只读 `LanguageModelTool`、文档编辑监听（300ms 防抖发 `editor/changed`） |
| `src/policy.ts` | — | 企业策略定位/读取/严格校验：`VIBECODING_POLICY_FILE` 优先，否则首个工作区 `.vibecoding/policy.json`；1 MiB 上限，缺失/非法 fail closed；导出 `nativeChatAllowed`（策略生效时隐藏原生 Chat 的 Vibecoding 模型） |
| `src/coreClient.ts` | — | 起子进程、**读取并校验企业策略文件（启动前 fail closed）**、**幂等懒启动 `ensureStarted()`**、握手、请求/响应配对、**实现 `request/editor` 的 `fs/*` / `diagnostics/get` / `terminal/run` / `checkpoint/*` / `open/show`**、`terminal/cancel` 按 `terminalId` 触发 AbortController、`fs/write` 乐观锁、每个 editor op 的敏感路径词法 + realpath/最近父目录检查 |
| `src/terminal.ts` | 423 | `terminal/run` 的纯逻辑（不 import vscode）：`buildSpawn`（posix / win32 `cmd /d /s /c`）、环境清洗、`resolveTerminalCwd`（词法+realpath）、有界累积、超时/取消 SIGTERM→2s→SIGKILL、`cancelled` 结果、交互式启发式 |
| `src/fileOps.ts` | 349 | 列目录 / 检索 / `fs/glob` 的纯逻辑；自写遍历并应用 `.gitignore`、花括号 glob 与内置跳过目录；敏感路径在隐藏/忽略/计数前排除（注入 `readDirectory`/`readFile` 以便纯 node 单测） |
| `src/gitignore.ts` | 121 | 工作区 `.gitignore` 最小实现：根/嵌套规则、取反、目录规则、锚定、`**`/`*`/`?` |
| `src/context.ts` | — | 上下文采集纯逻辑：活动编辑器选区 / 当前文件 / 诊断（error/warning ≤20 条；>200k 字符的巨文件不传；敏感活动文件直接返回空） |
| `src/inlineEdit.ts` | — | M3 内联改写的 VS Code 纯逻辑：请求构造/校验、按文档 EOL 规范化替换、选区替换、版本与文档关闭保护 |
| `test/inlineEdit.test.mjs` | 5 | 内联改写纯逻辑断言（请求、拒绝非法选区、EOL、版本保护） |
| `src/chatPanel.ts` | — | Webview 面板：渲染事件流与恢复历史、CSP、主题颜色变量；首次发消息尝试 `session/load` 记录/恢复 `workspaceState` 会话 id |
| `src/lmChatProvider.ts` | — | VS Code 原生 Chat 的 `LanguageModelChatProvider`：列模型、消息/工具翻译、流式文本、回传工具调用；列模型/补全前懒启动 Core |
| `src/lmTools.ts` | — | 6 个只读 `LanguageModelTool`：参数校验、`prepareInvocation`、经 Core `tool/invoke` 调用、懒启动 Core |
| `test/smoke.mjs` | 195 | 无头冒烟：不开编辑器窗口，直接跑 Core 链路，验退出与孤儿进程 |
| `esbuild.mjs` | — | 打包成单文件 `out/extension.js` |
| `package.json` | — | 配置项 `corePath` / `coreArgs` / `logCoreStderr`、命令、菜单、`languageModelChatProviders` 与 `languageModelTools` 贡献点 |

### extensions/jetbrains（约 670 行 Kotlin）

| 文件 | 行数 | 干什么 |
|---|---|---|
| `src/main/kotlin/.../Framing.kt` | 85 | Kotlin 侧帧编解码（与 TS 版本对等实现，**这就是需要 fixture 校验的地方**） |
| `.../CoreConnection.kt` | 起进程、握手、请求配对、`fs/*` / `diagnostics/get` / `terminal/run` / `terminal/cancel` / `request/permission` / `checkpoint/*` / `storage/*` 实现、其余 op 返回 `-32001` |
| `.../Terminal.kt` | 255 | 终端纯逻辑：`buildCommand`（posix / win32）、`truncate`（按码点字节）、`detectInteractive`（启发式）、`resolveCwd`（canonical，拒越界/不存在）、`Outcome.toWire`、`CancelState`（取消/attach 竞态状态机） |
| `.../TerminalSafety.kt` | 约 280 | 终端安全的 Kotlin 镜像：凭据环境变量识别与清洗、敏感路径命令静态扫描（引号/转义/大括号/隐藏 glob/`id_*`）、输出脱敏（常见形态与已知敏感环境值） |
| `.../TerminalGateway.kt` | 299 | `ProcessBuilder` + 两个 daemon 读线程 + `BoundedSink`、`destroy()`→2s→`destroyForcibly()`、stdin 立即 close；按 `terminalId` 保存取消控制，支持启动前取消与运行中终止；由终端 worker 调用 |
| `.../RequestExecutor.kt` | 新 | 单线程 daemon worker：把 `terminal/run` 的阻塞等待移出 Core 读帧线程，`shutdownNow()` 中断并拒绝新任务 |
| `.../ChatPanel.kt` | — | `VibecodingToolWindowFactory` + JCEF 面板 + 输入输出 + 回滚点选择/确认；首次发消息尝试恢复 `PropertiesComponent` 会话 id 并回显历史 |
| `.../SensitivePaths.kt` | — | 与 TS 策略逐条镜像的 Kotlin 敏感路径判定；导出 checkpoint glob |
| `.../Policy.kt` | — | 企业策略的 Kotlin 定位/读取/解析/序列化，规则与 VS Code 加载器一致（`PolicyCheck.kt` 5 项检查） |
| `.../EditorGateway.kt` | — | 文件读写（缓冲区优先、`WriteCommandAction` 进 undo 栈）、未保存缓冲区枚举、回滚写回/删除；`resolve` 按工作区根规范化并拒敏感路径（含 canonical path） |
| `.../CheckpointStore.kt` | — | 回滚点影子 git 仓库：create/settle/list/restore、未保存缓冲区覆盖、merge 冲突保护、hard、二进制拒绝；敏感 glob exclude 与旧快照路径过滤 |
| `.../SessionFiles.kt` | — | 会话存档纯文件逻辑：工作区哈希作用域、安全 key、临时文件 + 原子写入 |
| `.../IdeCheckpointHost.kt` | — | 生产宿主：影子仓库放 IDE 系统目录，git 子进程读写，未保存缓冲区与回滚委托 `EditorGateway` |
| `.../CheckpointRestoreAction.kt` | — | Tools/Project 菜单「回滚到某个版本…」入口 |
| `.../PromptContext.kt` | — | 上下文采集：selectedTextEditor 选区 / 当前文件 / 诊断（最多 20 条，>200k 字符不传；敏感文件不采集） |
| `.../InlineEdit.kt` | — | 内联改写纯逻辑：请求构造/校验、按文档 EOL 规范化替换、选区替换、版本与文档身份保护 |
| `.../InlineEditAction.kt` | — | 编辑器选区 / 右键 / Tools 菜单的 `Vibecoding.InlineEdit`：输入指令、后台调 Core、发送 `model/cancel`、模态预览确认后 `WriteCommandAction` 替换 |
| `.../InlineEditDialogs.kt` | — | 内联改写模态预览框（`DialogWrapper`），显示指令与 diff 预览，只有确认「应用」才写入 |
| `src/main/resources/META-INF/plugin.xml` | — | 插件 id `dev.vibecoding`、toolWindow 注册、只依赖 `com.intellij.modules.platform`（保证 Community 可用） |
| `build.gradle.kts` | — | IntelliJ Platform Gradle Plugin **2.20.1**、`intellijIdea(platformVersion)`、JDK 21 |
| `settings.gradle.kts` | — | 仅依赖仓库声明。**不要在这里声明 `intellij.platform.settings`**（会把插件塞进 classpath 且版本未知） |

### scripts/

| 文件 | 干什么 |
|---|---|
| `probe-binary.mjs` | 对任意平台二进制做真实握手：`--version` + `initialize`，CI 的 `smoke-binary` 用它 |
| `pack-host.mjs` | 只编译"当前主机平台"的 Core，本地快验用 |
| `package-vscode.mjs` | 按平台打 vsix：确认/交叉编译 Core → 放进 `extension/bin/` → 清掉其它平台 → `vsce --target`。**不再需要手工复制二进制** |
| `check-protocol-fixtures.sh` | 用 kotlinc 编译 `Framing.kt` + 校验器，把 fixtures 喂给 Kotlin 侧。**不需要 IDEA**，CI 里也跑 |
| `package-jetbrains.mjs` | 按平台打 zip：确认 Core 二进制 → `gradle buildPlugin -PcorePlatform=<平台>`。Gradle 取 `$GRADLE_CMD` → PATH → `./gradlew` |
| `check-kotlin.sh` | 用 IDEA 自带 jars 直接 `kotlinc` 编译 JetBrains 源码（`-Xskip-metadata-version-check`）。**Gradle 跑不动时的快速替代** |
| `check-policy.sh` | 编译运行 `Policy.kt` + `PolicyCheck.kt`（5 项纯逻辑策略检查） |
| `check-terminal.sh` | 编译 `Terminal.kt`/`TerminalSafety.kt`/`SensitivePaths.kt`/`RequestExecutor.kt` + `TerminalCheck.kt`/`RequestExecutorCheck.kt` 跑 28 + 4 项断言（不需要 IDEA jar，并入 `pnpm check:jb` / `pnpm check:terminal`） |
| `check-inline-edit.sh` | 只编译 `InlineEdit.kt` + `InlineEditCheck.kt` 跑 5 项断言（不需要 IDEA jar，并入 `pnpm check:jb` / `pnpm check:inline-edit`） |
| `check-checkpoints.sh` | 只编译 `SensitivePaths.kt` + `CheckpointStore.kt` + `CheckpointCheck.kt` 跑 15 项真 git 断言（不需要 IDEA jar，并入 `pnpm check:jb`） |
| `check-session-storage.sh` | 只编译 `SessionFiles.kt` + `SessionStorageCheck.kt` 跑 5 项工作区隔离/安全 key/原子写入断言（并入 `pnpm check:jb`） |
| `golden.mjs` | 黄金任务集跑分器：真 Core 二进制 + 评测壳（真 fs / 真 spawn）+ 隐藏测试判分；`--mode replay`（假模型，CI）与 `--mode live`（真 provider，本地）。详见 `docs/as-built/golden-tasks.md` |

### golden/

| 文件 | 说明 |
|---|---|
| `golden/workspace/**` | 夹具：零依赖 ESM JS 小库（13 模块 + 可见测试 24 条），JSDoc 是契约，代码故意留缺陷/缺失 |
| `golden/tasks/<id>/` | 30 个任务（含 2 个多文件）：`task.json`（prompt）、`<id>.test.mjs`（隐藏测试，172 用例）、`solution.json`（replay 神谕写入） |
| `golden/reports/` | 跑分产物（gitignore） |

### 顶层与配置

| 文件 | 说明 |
|---|---|
| `package.json` | 工作区脚本入口：`verify`（全部检查）、`core:pack`、`probe` 等 |
| `tsconfig.base.json` | 严格模式、`module: nodenext`、目标 ES2022 |
| `.vscode/launch.json` / `tasks.json` | 本地调试扩展与任务 |
| `.github/workflows/ci.yml` | 4 个 job，见 [testing.md](testing.md) |

## 3. "我想改 X，该动哪里"

| 想做的事 | 动这里 | 注意 |
|---|---|---|
| 加一个协议字段/方法 | `packages/protocol/src/index.ts` → 两壳解析 → `docs/as-built/protocol-reference.md` | 必须同步三处；只加不改语义 |
| 改 Core 对请求的处理 | `packages/core/src/server.ts` 的 `handle()` switch | 未注册方法要落到 `methodNotFound` |
| 让 Core 能读写文件 | 不直接写 fs，扩 `EditorGateway` + 协议 op | 见 [ADR-0002](../adr/0002-no-native-modules-in-core.md) |
| 接一个新模型提供方（OpenAI 兼容） | `packages/core/src/provider/catalog.ts` 加一条目录项 | 只需目录项；非兼容协议（如 Anthropic 原生）才要新客户端 |
| 改 Anthropic 原生协议适配 | `packages/core/src/provider/anthropic.ts` | 请求体翻译、SSE 事件解析、错误映射都在这里；改完同步 `test/anthropic.test.ts` |
| 改模型请求/流式解析 | `packages/core/src/provider/openai.ts` + `sse.ts` | `sse.ts` 有按字节切分的穷举测试，改它必须让那些测试继续绿 |
| 改错误码映射 | `packages/core/src/provider/openai.ts` 的 `mapStatus()` | 同步 `docs/as-built/protocol-reference.md` §7.5 表 |
| 改上下文怎么变成 prompt | `packages/core/src/prompt.ts`、`packages/core/src/context.ts` | 会同时影响历史消息语义（M1 全量重放）；预算/优先级/@引用都在 `context.ts` |
| 改壳怎么拿密钥（VS Code） | `extensions/vscode/src/providerSettings.ts` | 密钥只进 SecretStorage，永不进设置文件 |
| 改壳怎么拿密钥（JetBrains） | `ProviderSettings.kt` 的 `ApiKeyStore` | 同上；钥匙串是 PasswordSafe。两端的"该不该下发"判断必须一致 |
| 改 JetBrains 设置界面 | `VibecodingConfigurable.kt` | 密钥框永不回显已存值；留空 = 不修改 |
| 校验 JetBrains provider 配置逻辑 | `pnpm check:jb`（`tools/ProviderConfigCheck.kt`） | 纯逻辑用 kotlinc 跑，不需要启 IDE |
| 改 VS Code 面板 UI | `extensions/vscode/src/chatPanel.ts` | 别把 Agent 逻辑塞进壳 |
| 改内联改写 | Core `src/inline-edit.ts` + `server.ts`；VS Code `src/inlineEdit.ts`/`extension.ts`；JetBrains `InlineEdit*.kt` | 核心约束：模型输出绝不自动应用；壳负责 diff 预览、显式确认、版本校验、EOL 转换与 undoable 写入 |
| 改 IDEA 面板 | `ChatPanel.kt` | JCEF 里是 HTML 字符串 |
| 实现 JetBrains 写入 | 必须走 PSI + `WriteCommandAction` | 直接落盘会毁 undo 栈 |
| 加平台产物 | `packages/core/scripts/pack.ts` 的 `TARGETS` + 协议 `Platform` 枚举 + CI 矩阵 | 三处命名必须一致 |
| 改 CI | `.github/workflows/ci.yml` | 见 [testing.md](testing.md) 的坑 |
| 调依赖版本 | 各 `package.json` / `gradle.properties` | JetBrains 插件要 Gradle 9.0+ |

## 4. 读代码建议顺序（约 1 小时）

1. `packages/protocol/src/framing.ts`（124 行，最短，理解帧）
2. `packages/protocol/src/index.ts` 只看 §0 通用 + §1 握手 + §4/§5 反向调用
3. `packages/core/src/main.ts`（87 行，看进程怎么起）
4. `packages/core/src/server.ts` 的 `handle()` 与 `initialize()`
5. `extensions/vscode/src/coreClient.ts` 的握手与 `request/editor` 分发
6. `packages/core/src/provider/sse.ts`（不到 100 行，但注释里全是真实世界的边界情况）
7. `packages/core/test/e2e.test.ts` + `packages/core/test/provider.test.ts` —— **最快的整体理解方式**，
   它们把每条路径（含失败路径、取消、限流、假端点流式）都演示了一遍

## 5. 不要做的事（踩过的）

- 不要往 stdout 打日志（会污染协议流）——有测试守着
- 不要在 Core 里 `import fs` / `child_process`——`plain:check` 会失败
- 不要改 `docs/vibecoding-plan/protocol-draft.ts`（已作废）
- 不要在 `extensions/jetbrains/settings.gradle.kts` 声明 `intellij.platform.settings`
- 不要在 CI 里硬编码二进制文件名（`pack.ts` 才是命名来源）