# as-built · 构建与测试策略

> 状态：现行 · 最后更新 2027-01-03
>
> 这份文档回答两个问题：**怎么证明代码是对的**，以及**哪些地方目前证明不了**。

## 1. 一条命令跑完全部检查

```bash
pnpm install
pnpm verify          # = typecheck + build + plain:check + 所有测试 + VS Code 冒烟
```

`verify` 的组成（顺序有意义，前一步失败就停）：

| 步骤 | 命令 | 作用 |
|---|---|---|
| 1 | `pnpm typecheck` | 全仓 `tsc --noEmit`，严格模式 |
| 2 | `pnpm build` | protocol → core → mcp → vscode 依次构建（**顺序不能反**） |
| 3 | `pnpm plain:check` | Core 零原生模块护栏 |
| 4 | `pnpm -r test` | protocol 143 项 + core 287 项 + MCP 18 项 + VS Code 壳 91 项 |
| 5 | `pnpm smoke` | VS Code 无头冒烟（真实起进程） |

> 第 2 步的顺序是踩过的坑：`core` 依赖 `protocol/dist`，
> 先构建 core 会报 "Cannot find module '@vibecoding/protocol'"。

## 2. 测试分层（五层，各管一段）

| 层 | 位置 | 数量 | 证明什么 |
|---|---|---|---|
| 单元：帧格式 | `packages/protocol/src/framing.test.ts` | 10 | 编解码状态机正确（半包/多帧/多字节/超长/坏头） |
| 契约：协议 fixture | `packages/protocol/src/fixtures.test.ts` | 27 | 两端共用的帧样例可解析、错误用例被拒 |
| 敏感路径策略 | `packages/protocol/src/sensitive-paths.test.ts` | 33 | `.env`/私钥/凭据目录/VCS 元数据的拒绝、普通文件不误杀、大小写/分隔符/`..` 归一、checkpoint glob |
| 终端取消契约 | `packages/protocol/src/terminal-cancel.test.ts` | 4 | `terminal/run` 可选 `terminalId` 兼容旧壳、`terminal/cancel` 通知、`TerminalResult.cancelled` 默认值与显式取消形态 |
| 终端安全/脱敏策略 | `packages/protocol/src/terminal-safety.test.ts` / `terminal-redaction.test.ts` | 48 / 10 | 凭据环境变量名识别与清洗、命令静态敏感路径扫描（引号/转义/大括号/隐藏 glob）、常见凭据形态与已知值脱敏、幂等与无误报 |
| 单元：SSE 解析 | `packages/core/test/sse.test.ts` | 7 | 任意切分下解析结果一致（含逐字节喂入、CRLF、多行 data、无尾空行） |
| 单元：provider + 注册表 | `packages/core/test/provider.test.ts` | 23 | 真 HTTP 假端点上的流式/错误映射/取消；密钥三态与自建端点；embeddingModel 路由/清除/缺 key 降级 |
| 集成：Core 端到端 | `packages/core/test/e2e.test.ts` | 51 | 真实 spawn 子进程后的完整协议行为，含 `initialize.network` 经本地代理访问自签 HTTPS 端点完成 probe、非法代理协议返回 invalidParams，含真流式往返、取消中断、工具循环与审批往返、`find_symbol` 建索引路径、L1 缓存跨重启复用/编辑通知刷新/版本校准、`get_diagnostics` 与写完自动回灌、`run_terminal` 审批后跑命令与取消联动（发 `terminal/cancel` 并标 `cancelled`）、`@文件` 上下文经壳 `fs/read` 展开并推 `context` 事件、连续 6 轮 30k 字符触发历史压缩并断言摘要 system 消息、Anthropic 原生协议工具循环（请求头/请求体/tool_use+tool_result 翻译）、小上下文降级（系统提示+工具结果截断）、`summaryModel` 摘要路由、`planModel` 规划路由（plan/act 会话）、`model/complete` 流式与工具调用历史翻译、`model/cancel` 取消、`inline/edit` 清洗围栏/不建会话不调工具、越界与空选区拒绝、截断/空输出拒绝、`tool/invoke` 只读执行与非只读拒绝、配置 embeddingModel 后经假 `/embeddings` 端点完成 `find_symbol` 混合检索并校验鉴权/模式/统计、企业策略热更新/收紧/清除 |
| 网络：代理与自签 CA | `packages/core/test/network.test.ts` | 8 | 本地真实 HTTPS 端点 + 自签证书 + 真实 CONNECT 代理：额外 CA 严格校验、显式 `strictSSL:false`、代理隧道、`NO_PROXY` 绕过、代理鉴权与错误脱敏、OpenAI 流式与 embedding 经代理、环境变量兜底、SOCKS 与坏 CA 拒绝 |
| 单元：内联改写提示词 | `packages/core/test/inline-edit.test.ts` | 5 | 提示词只带选区与前后上下文并声明代码为数据/禁围栏；超长上下文按行裁剪且选区完整保留；围栏清洗、首行缩进保留、反引号内容不被误删 |
| 逻辑：VS Code 内联改写 | `extensions/vscode/test/inlineEdit.test.mjs` | 5 | 请求路径归一/指令 trim/选区下标、空与越界/过长/超大选区拒绝、按文档 EOL 还原且保持 CRLF、LF 文档、版本/关闭状态保护 |
| 逻辑：JetBrains 内联改写 | `extensions/jetbrains/tools/InlineEditCheck.kt`（`pnpm check:inline-edit`） | 5 | 同类断言 + 孤立 CR 折 LF；由 kotlinc 直接编译运行 |
| 单元：上下文构建器 | `packages/core/test/context.test.ts` | 9 | `@文件`/`@文件夹/`（含引号路径、忽略代码块与邮箱）解析、模型窗口预算夹取、优先级与去重、超限头尾裁剪与省略标记、预算耗尽记 `skipped`、无上下文直通 |
| 单元：Anthropic 适配 | `packages/core/test/anthropic.test.ts` | 5 | `/v1/messages` 路径拼接、system 顶层提取、tool_use/tool_result 翻译与连续 user 合并、工具定义 `input_schema`、SSE 事件（文本/思考/工具参数分片/usage/stop_reason）解析、401 错误映射 |
| 单元：历史压缩 | `packages/core/test/compaction.test.ts` | 9 | 窗口预算夹取（含小上下文 35%/4k–16k）、预算内不动、超预算丢最老完整轮次并生成摘要、工具调用与结果不拆散、最近单元保留、摘要上限与省略标记、`summarySystemMessage` 与消息字符估算、小上下文工具结果截短并标注、被压消息/增量摘要返回 |
| 单元：代码索引 | `packages/core/test/index.test.ts` | 34 | 标识符切分、BM25 排序与增量、符号切块行号、紧邻声明上方的注释进入检索文本但行号不变、`CodeIndex` 构建/刷新/截断/进度、存档往返与版本未变不触发 Core 重读/切块、新增/变更/删除校准、连续编辑合并写、多窗口旧存档按版本校准收敛、损坏/旧版回退、读写失败降级、截断与超大文件计数回滚 |
| 单元：L2 语义索引 | `packages/core/test/index-semantic.test.ts` | 15 | HTTP embedding 客户端路径/鉴权/索引重排/维度校验/错误中的密钥擦除/端点指纹；Float32 编解码与存档严格拒绝；未配置不发请求；配置后混合检索召回词法零命中；L1/L2 缓存分别复用且不重复生成文档向量；provider/model 变化失效；坏存档重建；运行时失败降级与统计；文件刷新淘汰；maxEmbeddingChunks 待生成；setEmbedding 清空状态；符号注释进入向量文本且行号不变 |
| 单元：权限 / 审批往返 / 工具 / 回滚 | `packages/core/test/{permission,permission-broker,tools,checkpoint}.test.ts` | 50 / 6 / 45 / 8 | 路径逃逸与模式、敏感路径硬拒绝（yolo/审批不能放行、工具预检先于读文件）、审批超时拒绝、工具经壳执行与拒绝零 IPC、诊断过滤与截断、`run_terminal` 审批/越界/超时/脱敏先于截断、取消时发 `terminal/cancel` 并返回 `cancelled`、开始前已取消不发起调用、快照幂等 |
| 单元：终端输出截断 | `packages/core/test/terminal-output.test.ts` | 10 | 头 25%/尾 75% 预算、永不超上限、多字节不留 `U+FFFD`、正好等于上限不算截断、退化只留尾 |
| 契约：零原生模块 | `packages/core/scripts/check-plain.ts` | 规则集 | Core 里没有 fs/child_process/IDE API 依赖 |
| 冒烟：壳链路 | `extensions/vscode/test/smoke.mjs` | 23 项断言 | 壳取设置+密钥 → 下发 provider 配置 → 真流式 SSE → 事件到 webview；模型请求经壳下发的 CONNECT 代理访问自签 HTTPS 端点并校验额外 CA，可断言代理连接次数与 Core 网络日志；含 LM Provider 列模型 → 经 Core 流式补全 → `progress` 文本增量；6 个只读 `LanguageModelTool` 经 Core `tool/invoke` 读真文件、越界被拒；未保存 buffer 编辑通知经 300ms 防抖刷新索引，且 `index_l1_v1` 经壳 storage 落盘（stub VS Code API + 真 Core/假端点） |
| 逻辑：JetBrains 企业策略 | `extensions/jetbrains/tools/PolicyCheck.kt`（`pnpm check:jb`） | 5 | 完整解析与空白裁剪、省略字段、非法策略 fail closed、环境变量/工作区定位规则、文件缺失/目录/超大文件错误 |
| 逻辑：JetBrains 配置判定 | `extensions/jetbrains/tools/ProviderConfigCheck.kt`（`pnpm check:jb`） | 24 | 没 key 该不该下发、apiKey 省略 vs 空串、未知 provider 回落、embeddingModel 去空格/始终下发/清除与 describe 不含密钥；网络配置空值不下发、代理/NO_PROXY/strictSSL、CA 作为 PEM 下发、describe 不含凭据、相对 CA 路径拒绝（kotlinc 直跑） |
| 逻辑：JetBrains 文件枚举/检索/glob | `extensions/jetbrains/tools/FileOpsCheck.kt`（`pnpm check:jb`） | 27 | 真实临时目录上的递归、深度/条数上限、忽略规则、正则与非法正则、`**`/`*`/`?`/花括号 glob 与截断；根/嵌套 `.gitignore` 的锚定、取反、目录剪枝同时覆盖 glob 与检索、敏感路径策略与 TS 对齐、敏感文件不列出/不检索/不 glob、普通隐藏文件仍可搜、符号链接跳过 |
| 逻辑：VS Code 文件枚举/检索/glob | `extensions/vscode/test/file-ops.test.mjs` | 17 | 假宿主上的列目录/检索/glob，含深度与条数上限、二进制跳过、单文件读失败隔离、根/嵌套 `.gitignore`、花括号 glob 与内置跳过目录、敏感文件不列出/不检索/不 glob |
| 逻辑：VS Code 上下文采集 | `extensions/vscode/test/context.test.mjs` | 5 | 无活动编辑器返回空、选区/诊断/当前文件顺序与路径归一、诊断过滤（仅 error/warning、≤20）、诊断失败不拦 prompt、巨文件不整份传、敏感活动文件不采集也不请求诊断 |
| 逻辑：VS Code 诊断取数 | `extensions/vscode/test/diagnostics.test.mjs` | 12 | 假 host 上的严重级映射、1-based 行列、`code` 归一、排序与截断、打不开跳过不计 `analyzed` |
| 逻辑：JetBrains 诊断换算 | `extensions/jetbrains/tools/DiagnosticsCheck.kt`（`bash scripts/check-diagnostics.sh`，也含在 `pnpm check:jb`） | 11 | 四级别映射与 `compareTo` 兜底、offset→1-based 行列、error 优先排序、`minSeverity` 过滤、截断边界、可选字段缺失不写 null |
| 逻辑：VS Code 终端执行 | `extensions/vscode/test/terminal.test.mjs` | 25 | 假进程 + 假时钟：shell 形态（posix/win32）、空命令不 spawn、信号退出 `null`、超时 SIGTERM→SIGKILL、取消时 SIGTERM→SIGKILL 且标 `cancelled`/不重复计时、已取消不 spawn、有界累积与 `truncated`、跨 chunk UTF-8、交互式启发式三组、spawn 失败 reject、敏感路径拦截、环境清洗、输出脱敏与 `redacted` 标记 |
| 逻辑：JetBrains 终端执行 | `extensions/jetbrains/tools/TerminalCheck.kt`（`bash scripts/check-terminal.sh`，也含在 `pnpm check:jb`） | 28 | 两平台 argv、空命令抛错、按字节截断（中日韩/emoji/负上限）、交互式启发式、`resolveCwd` 越界与不存在目录、环境/命令安全、输出脱敏与幂等、`Outcome.toWire`（`null` 不是 0，含 `redacted`/`cancelled`）、`CancelState` 先取消/先 attach 两条竞态路径且只触发一次终止 |
| 逻辑：JetBrains 请求异步调度 | `extensions/jetbrains/tools/RequestExecutorCheck.kt`（`bash scripts/check-terminal.sh`，也含在 `pnpm check:jb`） | 4 | 提交立即返回不阻塞调用线程、任务异常不杀 worker、关闭时中断并拒绝新任务、任务按提交顺序串行 |
| 逻辑：JetBrains 写入与审批 | `extensions/jetbrains/tools/WritePlanCheck.kt`（`bash scripts/check-write-plan.sh`，也含在 `pnpm check:jb`） | 17 | 版本口径 `sha256:<hex>`/`missing`、乐观锁放行/冲突/新建、noChange、LF↔CRLF 与混合换行、diff 预览（改动/无改动/截断/新建）、审批策略（只有 read 自动放行、destructive 不给批量） |
| 集成：MCP server | `packages/mcp/test/mcp.test.mjs` | 11 | 初始化与工具列表、默认只读/`--allow-write` 开关、read/list/search、路径越界与符号链接逃逸、`baseVersion` 乐观锁、非法正则/未知工具、`setPolicy` 热替换 |
| 集成：官方 MCP SDK 客户端 | `packages/mcp/test/client.test.mjs` | 6 | `Client` + `StdioClientTransport` 真实 fork `dist/index.js`：initialize/tools/list/tools/call、只读拒绝写入、`--allow-write` 乐观锁、符号链接越界、敏感路径读/列/搜/写拒绝与普通隐藏文件可用、策略热更新/非法保留/只读兜底 |
| 评测：黄金任务集 replay | `scripts/golden.mjs`（`pnpm golden:replay`） | 30 任务（隐藏测试 172 用例 / 338 断言） | **真 Core 二进制 + 真 fs/真 spawn 的评测壳**：每任务先做负向对照（隐藏测试必须红），再由脚本化假模型按 `solution.json` 写入并判分；隐藏测试与可见测试（24 条，且不可被改动/删除）双绿才算通过。不衡量模型能力 |
| 本地≈CI：宿主机二进制 | `pnpm preflight`（= verify + `core:pack:host` + `probe:host` + `golden:replay`） | 1 | 与 CI verify job 对齐，避免"本地绿 CI 红" |
| 分发：真实二进制 | `scripts/probe-binary.mjs` | 每平台 1 次 | 编译产物**在目标平台**能启动、应答、并完成一次真模型往返 |

第 6 层是关键：`bun build --compile` 成功 ≠ 目标机能跑。交叉编译只保证产物生成，
不保证能执行（动态库、签名、终端差异都会咬人）。

**真端点层**：`scripts/verify-live-provider.mjs`（`pnpm provider:live`）用真 key 打真端点，
断言握手 → 配置 → probe → 一次短对话 → usage 非 0。它不进 `pnpm verify`（要钱、要联网、结果不确定），
人工按需跑。2026-12-29 首次运行因余额 0 得到 HTTP 402（据此新增 `PROVIDER_QUOTA` 错误码与 402 映射）；
**2027-01-02 重跑通过**：握手、配置、probe（270ms）、会话、16 块流式文本、usage（input 1597 / output 16）。

**黄金任务集（M2 评测）**：`docs/as-built/golden-tasks.md`。现状（2027-01-02）：replay 30/30
（判分器做过三条变异验证：改坏 solution / 改考卷 / 改坏其它模块 → 均 0/1、退出码 1）；
**首次 live 真模型基线 30/30（100%）**：`deepseek-chat`、203 步（均 6.8）、输入 667,524（缓存命中 526,336）/
输出 50,537、总耗时 235.8s；负向对照 30/30 如期失败、可见测试 30/30 未篡改。仍只有单模型一次运行，
且评测壳不走真 IDE、`diagnostics/get` 恒 `analyzed:0`、审批自动放行。

`probe-binary.mjs` 现在做两段：握手 + **真模型往返**（脚本自己起本地假 SSE 端点，
让二进制真的发 HTTP、解流、拿 usage）。第二段是为了在**编译后的运行时**里验证
fetch/SSE，因为 Node 里绿不代表 Bun 产物里也绿。已知证据：darwin-arm64、darwin-x64
通过（2026-12-29）；Windows/Linux 由 CI 跑同一脚本，**结果尚未人工确认过**。

### JetBrains 侧为什么用"能直跑的纯逻辑"补测试

Kotlin 侧没有单测框架（引入 JUnit + 平台测试框架的成本远高于一个界面 4 个字段的收益）。
所以把最容易被写错的判断——"该不该下发配置""apiKey 该省略还是发空串""未知 provider 怎么回落"
——抽成不依赖 IDE API 的 `ProviderConfig`，再用 kotlinc 编译 `ProviderConfigCheck.kt` 直接跑。
覆盖面限于纯逻辑；**设置页渲染、钥匙串读写、配置下发是否真的生效，仍只能靠真机手工验证**。

同一条路子用在写入上（`WritePlanCheck.kt`）：把版本号口径、换行归一、乐观锁、
diff 预览、审批策略抽成不碰 IDE API 的 `WritePlan` / `ApprovalPolicy`。
这几处写错了**不会抛异常，只会改坏用户的文件**，所以必须有断言。
`ApprovalDialog` / `EditorGateway` 里剩下的都是 IDE 调用本身，只由
`scripts/check-kotlin.sh`（对真实 IDEA jar 全量编译）与 `gradle buildPlugin` 覆盖——
**弹窗长什么样、Ctrl+Z 是否真能撤回，仍未经真机人手验证**。

### 企业策略与热更新测试覆盖（M3）

- protocol：`policy.test.ts` 7 项（schema/默认语义、非法配置拒绝、摘要与 `allowTerminal` 合并、策略追加敏感路径与终端扫描、`policy/update` 参数/移除语义、只读兜底）。
- Core：`permission.test.ts` 8 项企业策略断言（工具/模式/终端限制、敏感路径在 yolo 下硬拒绝、策略文件写保护、`setPolicy` 热替换），`context.test.ts` 与 `index.test.ts` 各 1 项策略路径过滤，`e2e.test.ts` 5 项（握手摘要与模式拒绝、`tool/invoke` 敏感路径、模型工具定义过滤、实际策略文件写保护、`policy/update` 热更新/清除）。
- VS Code：`policy.test.mjs` 8 项真实临时文件测试（默认/环境变量定位、显式缺失与默认非法 fail closed、1 MiB 上限、返回实际路径、策略生效时原生 Chat fail closed、策略文件变化/删除轮询通知）。
- JetBrains：`PolicyCheck.kt` 5 项纯逻辑检查，纳入 `pnpm check:jb`；`CoreConnection` 的 500ms 热更新逻辑仅靠 `kotlinc` 编译验证。
- MCP：`mcp.test.mjs` 12 项（含企业策略 5 项：工具/模式/敏感路径/写保护、相对路径匹配回归、`setPolicy` 热替换、默认非法 fail closed、入口加载失败退出）+ `client.test.mjs` 6 项官方 MCP SDK 真实子进程策略/热更新验证；MCP 共 18 项。
- **未验证**：真 IDE 启动时加载策略、热更新后的用户提示与真实界面行为、真 IDE 修改策略后的自动生效，以及 VS Code 原生 Chat 隐藏逻辑在真实界面里的表现；这些只有单元/Core e2e/VS Code 轮询/MCP 真实进程证据，没有真 IDE 手测。

### Core e2e 覆盖的关键路径（当前 49 项测试）

1. `--version` 只输出一行（壳靠它探测二进制）
2. 握手成功且**未实现的能力如实为 false**
3. 握手后 Core 能主动推通知（证明反向通道可用）
4. 协议版本不匹配 → `compatible=false` + 人话，不静默降级
5. 未 `initialize` 就调 `session/create` 被拒绝
6. 未知方法 → `methodNotFound`，不假装成功
7. 非法参数 → `invalidParams`
8. 没配模型时给出 `PROVIDER_AUTH` + 可执行 hint，`turnEnd{stopReason:'error'}`
9. 配好端点后真流式：`configure` → `probe` → `prompt` → 分块 `text` → `tokenUsage` → `turnEnd`
10. 取消真能中断进行中的流：收到第一块后 `session/cancel` → `turnEnd{cancelled}`
11. stdout 只有协议帧，日志全在 stderr
12. `shutdown` 后进程正常退出（退出码 0）
13. 壳断开 stdin → Core 自行退出（关 IDE 不留后台进程）

> M1 之前第 8/9 条测的是「prompt 反向调 fs/stat」（M0 的演示链路）。真实模型接入后
> prompt 不再走那条路，这两条改成「未配置时的可执行错误」与「真流式往返」。
> EditorGateway 的反向调用能力仍在，但当前**没有 e2e 覆盖**——工具层落地时要补回来。

## 3. CI 结构（4 个 job）

| job | 平台 | 做什么 |
|---|---|---|
| `verify` | ubuntu / windows / macos 矩阵 | `pnpm verify` 全量 + `core:pack:host` + `smoke` + `probe-binary` + `golden:replay` |
| `binaries` | ubuntu | `pnpm core:pack` 交叉编译 5 平台，上传 artifact |
| `smoke-binary` | ubuntu / windows / macos 矩阵 | 下载 artifact，按平台前缀匹配产物，跑 `--version` + 握手 |
| `jetbrains` | ubuntu | JDK 21 + Gradle 9.9.4 → `gradle buildPlugin`，上传 zip |

注意事项（都是实际踩过的）：

- **`smoke-binary` 必须先 `actions/checkout`**：探测脚本在仓库里，只下 artifact 会 `MODULE_NOT_FOUND`
- **不要硬编码二进制文件名**：产物名由 `pack.ts` 决定，CI 曾写 `windows-x64` 而产物叫 `win32-x64`
- **`jetbrains` 需要 Gradle ≥ 9.0**：IntelliJ Platform Gradle Plugin 2.20.1 硬性要求
- **`gradle.properties` 不能有空值属性**：会让 Gradle 在解析阶段就崩，且报错不指向本文件，所以 CI 有 preflight 检查
- **`main` 上的 run 互不取消**（`cancel-in-progress` 只对 PR 生效）：同一分支连推两次不会
  让前一个 run 变 `cancelled`，代价是串行排队。查结论用 `pnpm ci:status`，别手动取消

## 4. 本地工具链的特殊情况

| 场景 | 做法 |
|---|---|
| 只验 Core 能否编译 | `pnpm core:pack:host`（只编当前平台，快） |
| 验证某平台二进制 | `pnpm probe dist/core/vibecoding-core-<platform>` |
| Gradle 跑不动（沙箱/网络受限） | `scripts/check-kotlin.sh`：用 IDEA 自带 jars 直接 `kotlinc` 编译 Kotlin 源码 |
| Gradle 在本机崩溃 | `GRADLE_USER_HOME=<repo>/.cache/gradle-home`、`TMPDIR=<repo>/.cache/tmp`、`JAVA_HOME=<jdk21>` |

`check-kotlin.sh` 的价值：它能在 10 秒内回答"我的 Kotlin 改动有没有语法/类型错误"，
不用等 1.6GB 平台包下载。它**不能**替代 Gradle——它不校验 `plugin.xml` 装配、
不校验平台 API 的运行时行为。

## 5. 目前证明不了的地方（诚实清单）

### 5.1 已由真机验证关闭的缺口（2026-12-29）

| 曾经证明不了的 | 现在的事实 | 怎么验的 |
|---|---|---|
| JetBrains 插件能否被真实 IDEA 加载 | ✅ 能。IDEA 2026.1.4 (IU-261.26222.65) 上用 `Install Plugin from Disk` 装上，**无需重启**即出现工具窗口（新装插件 + 只有 toolWindow 扩展点，2026 支持动态加载） | 手工安装 CI 同款 `buildPlugin` 产物 |
| JCEF 面板能否渲染 | ✅ 能。深色主题、消息气泡、输入框、发送按钮正常 | 真机截图 |
| 壳 → Core → 壳 的双向链路是否真成立 | ✅ 成立。发 prompt → Core 收下 → Core 反向 `request/editor` 调 `fs/stat` → 壳返回 → Core 发 `turnEnd` | 面板显示 "M0 骨架打通：壳 → Core → 壳 → Core" |
| VS Code 壳能否在真窗口里跑通 | ✅ 能。安装 vsix（含 `extension/bin/` 里的 Core）→ `打开 Vibecoding 面板` → 发 prompt → 同一句 `M0 骨架打通：壳 → Core → 壳 → Core` | 用户真机安装 68MB vsix 后手动验证；空窗口下会先拦下并提示"请先打开一个工作区文件夹" |
| 发布形态能否「装完即用」（Core 随插件分发） | ✅ 能。插件（当前 0.1.0）装进 `plugins/vibecoding-jetbrains/`，Core 从**插件自己的 `bin/`** 拉起，**无需任何 VM 选项** | `idea.vmoptions` 已无 vibecoding 配置；`idea.log` 记录 `启动 Core: .../plugins/vibecoding-jetbrains/bin/vibecoding-core-darwin-arm64` |

**注意**：以上五条仍然**不在 CI 覆盖范围内**——CI 只证明"能打出 zip"。
上面是人工验证结论，改壳代码后必须重新手测，别把它当成回归保护。

### 5.2 2026-12-31 新增的真实链路验证（仍不在 CI 内）

> 另见 2027-01-02 的 **L2 真实 embedding 实测**（不仅是壳链路，见下方补充）。

| 验证 | 事实 | 边界 |
|---|---|---|
| MCP server + 官方 MCP 客户端 | `packages/mcp/test/client.test.mjs` 已纳入 `pnpm test`：用 `@modelcontextprotocol/sdk` 的 `Client` + `StdioClientTransport` 真实 fork `packages/mcp/dist/index.js`，走通 `initialize` → `tools/list` → `tools/call`，只读拒绝写入、`--allow-write` 乐观锁、符号链接越界 | **未在 Cursor / Claude Code 客户端配置里验证** |
| VS Code 真扩展宿主 | 在隔离 profile 安装本地 VSIX（VS Code 1.116.0），真实 `vscode.lm` API：`selectChatModels` 列出 `vibecoding:openai-compatible:real-vscode-model`；`model.sendRequest` 流式返回文本且请求带 6 个工具定义；模型返回 `read_file` 工具调用时 Provider 产出 `LanguageModelToolCallPart`；`vscode.lm.tools` 可见 6 个只读工具，`vscode.lm.invokeTool('vibecoding_read_file', ...)` 经 Core 读文件成功、越界路径被拒 | **原生 Chat 界面的 Agent 自动编排与工具结果回灌未验证**（测试宿主无可用 Chat Agent，干净 profile 下 `workbench.action.chat.open` 不发起模型请求）；真实外部模型端点未验证 |
| JetBrains 真 IDEA 隔离自测（回滚点） | 在隔离配置的 IDEA 2026.1.4 中启动当前 `buildPlugin` 产物 + 临时 StartupActivity 验证插件；14 项全部通过：`fs/write` 进未保存缓冲区、快照含未保存内容、`checkpoint/list` 的 settle 统计、merge 恢复、冲突不覆盖、hard 覆盖、Agent 新建文件回滚删除、回滚进 undo 栈、真实 Core 握手后转发 `checkpoint/list` | **没人工点审批弹窗/回滚菜单**；仅 macOS arm64；临时验证插件不随产品发布，不能替代 CI 回归 |

### 5.2.1 L2 真实 embedding 实测（2027-01-02，macOS arm64，不入 CI）

**环境**：DeepSeek 的 chat 凭据不提供 `/embeddings`（实测 HTTP 404），因此用本地 fastembed
`sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`（384 维）经真实的 OpenAI 兼容
HTTP `/embeddings` 服务接入；由临时壳脚本拉起编译后的真实 Core 二进制（`dist/core/vibecoding-core-darwin-arm64`），
不是单测里的假 embedding 端点，也不是云端服务。仓库为当前工作树（171 个文件、1250 个符号、7784 个词法 token）。

| 阶段 | 构建耗时 | 文档向量 | 查询耗时（10 条） | top1 / top5 / MRR | 说明 |
|---|---|---|---|---|---|
| 仅 L1（未配 embedding） | 143 ms | 0 | 0.75 ms 平均 | 0 / 0 / 0.00 | 中文自然语言问句与英文符号名无词法命中 |
| L2 冷建（首次） | 22,631 ms | 1250 | 11.97 ms 平均 | 2 / 3 / 0.22 | 真实 embedding 服务累计 60 次调用、1270 条文本、22.4 s（含查询）；每批 32 |
| L2 重启复用 | 109 ms | 1250（0 次重算） | 12.46 ms 平均 | 2 / 3 / 0.22 | `index_l2_v1` 存档 171 文件/1250 向量/384 维（2.64 MB），L1 存档 1.16 MB |
| L2 端点不可达降级 | 144 ms | 0（pending 1250） | 2.83 ms 平均（2 条） | 1 / 1 / 0.50 | 构建仍成功（171 文件/1250 符号）；`find_symbol` 返回 `mode: keyword` 与 `semantic.error=ECONNREFUSED`；词法命中 `truncateOutput` |

**质量结论与改进**：10 条查询是中文自然语言改写、目标为具体符号/路径；L1 全部无命中，L2 命中 3 条 top5。
同模型修复前 top1/top5 为 1/1（MRR 0.11），说明符号块漏掉紧邻声明上方的注释是实际召回缺陷；修复后
注释进入 BM25/embedding 文本（行号仍指向声明），top5 升到 3（MRR 0.22）。仍偏低，不能把该结果当成通用语义检索质量保证。

**验证边界**：只验证了本地模型、当前仓库和 10 条人造查询；没有云端 embedding 的计费/限流/延迟、大仓库、
真实 IDE UI 端到端；临时实测脚本与模型文件均在忽略的 `.cache`，不随仓库发布。CI 仍只用假端点与本机模型，
不要求下载模型或外部网络。

### 5.3 仍未覆盖

| 缺口 | 影响 | 补法 |
|---|---|---|
| Windows / Linux 包能否真机安装运行 | 包已能打出（见 §5.5），但**只在 macOS 上真机验证过**；Windows/Linux 的壳与 Core 都没在真机跑过 | 真机手测，或 CI 里加装壳的 smoke |
| 真实 Cursor / Claude Code 客户端接入 | 官方 SDK Client 已验证协议，但各客户端自己的配置 UI / 会话行为没有手工验证 | 真机安装客户端后按 README 配置并调用 |
| M3 内联指令的真 IDE 手测 | Core `inline/edit` 只有假模型 e2e，两端壳只有请求/EOL/版本保护纯逻辑与编译断言；**未验证 VS Code `vscode.diff` 确认框、JetBrains 模态预览框、真实模型改写质量与 Ctrl+Z 撤回** | 在真 VS Code / IDEA 选中代码执行 Cmd/Ctrl+I → 输入指令 → 查看预览 → 取消/应用 → 撤销；再补一次真模型往返 |
| 真实 VS Code Chat 界面工具回灌 | Provider 与 `LanguageModelTool` 分别验证通过，但 Chat Agent 是否在真实 UI 里自动调用并回灌未验证 | 在带 Chat Agent 的 VS Code 中按 README 手测 |
| 权限审批与回滚的人工真机手测 | JetBrains 审批弹窗未人工点过；回滚菜单/命令未人工点过（回滚底层已由隔离 IDEA 自动脚本验证） | M1 收尾（见 [ADR-0003](../adr/0003-permission-and-rollback-are-m1-gate.md)） |
| 会话恢复的壳侧真机手测 | Core 跨进程恢复与 VS Code 壳重启恢复已有自动化覆盖；JetBrains 仅覆盖存档纯逻辑与编译，**未在真 IDEA 验证重启恢复和历史渲染**；真实外部模型端点未验证 | 在真 IDE 用例：发消息 → 关 IDE/重启 → 重开面板确认历史与续聊；再补真实模型往返 |
| 索引编辑刷新的壳侧真机手测 | Core 缓存/校准、连续编辑合并写与多窗口旧存档版本校准均由单测覆盖，VS Code 冒烟覆盖未保存 buffer 编辑通知与 `index_l1_v1` 落盘；JetBrains 的 `DocumentListener` 与 `fs/stat.version` 仅通过编译与既有纯逻辑检查，**未在真 IDEA 验证编辑后自动刷新** | 在真 IDEA 打开带索引的 Kotlin/TS 文件，编辑但不保存 → 调 `find_symbol` 确认新符号可见；再重启确认缓存复用 |
| 多窗口并发写入的真机验证 | 单测只证明“旧窗口后写整份存档后，新窗口按版本校准能收敛”；没有跨进程锁、没有真双窗口并发写压力测试 | 在真 IDE 开两个窗口同仓库交替编辑与重启，确认最终索引包含两边的最新内容 |

**企业网络真机验收清单（自动化边界之外）**

自动化已覆盖 Core transport、真实子进程 `initialize.network`、VS Code 壳设置下发与无头冒烟；本地代理/自签证书网络测试在三平台 CI verify 矩阵运行。以下只用于补真 IDE 设置页与真实企业 CA/代理证据：

1. 在仓库根运行 `pnpm network:lab`，保持终端运行。
2. VS Code：填入打印的 `Proxy`、`Base URL`、`Extra CA File`，`Model` 填 `lab-model`，`Strict SSL` 勾选；保存后重载窗口。JetBrains：在设置页填同样四项并勾选「校验 TLS 证书」，保存后重新打开面板。
3. 发一条消息，应看到模型流式回复「企业网络链路可用」；实验台终端应出现 `[proxy] CONNECT` 与 `[model] POST /chat/completions`。
4. 负向检查：清空 Extra CA 文件并保持 Strict SSL 开启，重启 Core 后请求应因自签证书失败；再只把 Strict SSL 关掉，应成功。验证后恢复严格校验。
5. 该清单尚未由自动化执行；在真机勾选并确认后，再把结果写回本表。不要把 `strictSSL=false` 留在生产配置。

### 5.4 帧契约：TS 与 Kotlin 跑同一批字节（2026-12-29）

两端的手写帧实现（`framing.ts` / `Framing.kt`）此前各测各的，**没有任何东西保证它们一致**。
漂移的后果是"面板空白、日志无异常"，属于最难查的一类故障。

现在有 `fixtures/protocol/`：8 组用例，每组两个文件

- `NN-name.json`：线上应当出现的**正文精确文本**（紧凑 JSON，键序即契约）
- `NN-name.frame`：带 `Content-Length` 头的**完整帧字节**

两端各跑同一份：解码帧要与 `.json` 逐字符相同；编码 `.json` 要与 `.frame` 逐字节相同。

```bash
pnpm test              # TS 侧（在 verify 里跑，三个 OS 各一遍）
pnpm fixtures:check    # Kotlin 侧（kotlinc，无需 IDEA）
```

**这套契约是不是空转，做过变异验证**：把 Kotlin 的 `payload.size` 改成字符数
`body.length`，立刻只有 `06-unicode-and-escapes` 一条报错——正是该抓的那条
（该用例 160 字符 / 240 字节）。改回即恢复全绿。

覆盖到：键序、UTF-8 长度、转义、嵌套对象、`null`、大整数、空 params、两帧粘连、逐字节喂入。
没覆盖到：罕见字段名严格大小写（`content-length`）、超长帧上限这类边界，目前只在 TS 单测里。

### 5.5 多平台打包：能产出，不等于能运行（2026-12-31）

两个壳现在都支持按平台出包，且**产出了什么已经实测**（不是"应该能"）：

| 产物 | 命令 | 实测 |
|---|---|---|
| `vibecoding-jetbrains-<ver>-<平台>.zip` | `node scripts/package-jetbrains.mjs <平台>` | darwin-arm64（66MB）、win32-x64（78MB）已打出并解包核对：`bin/` 里是对应平台的二进制 |
| `vibecoding-vscode-<ver>-<平台>.vsix` | `node scripts/package-vscode.mjs <平台>` | darwin-arm64（68MB）、win32-x64（79MB）已打出，包内 `extension/bin/` 只含该平台一份二进制 |

**这件事证明了什么**：打包流水线按平台分开，产物名不再互相覆盖，二进制不会漏放。
**没证明什么**：Windows/Linux 的包能不能真的装起来、跑起来——那需要在那些系统上跑。
交叉编译只保证"产物生成了"，Bun 自己也这么提示。

### 5.6 敏感路径统一拒绝（2027-01-02）

- **策略单测**：protocol 33 项；Core 权限/工具/上下文/索引新增拒绝、过滤、预检零 IPC、旧缓存/存档清理断言；
  MCP 新增真实 stdio 用例（读/列/搜/写、符号链接指向敏感路径）；VS Code 新增文件枚举/上下文/回滚点真 git 断言；
  JetBrains 新增 4 项 FileOps 断言 + 1 项真实 git 回滚点断言（快照含未保存缓冲区也不收敏感文件，旧快照 hard 也不回滚）。
- **验证到的**：敏感路径在 Core/MCP/双端壳的读写、列表、检索、glob、索引、上下文、诊断路径与回滚链路上被拒绝；
  yolo 与审批不能放行；VS Code/JetBrains 对符号链接或真实路径绕过有防护；普通隐藏文件仍可用。
- **没验证到的**：终端不是沙箱，脚本/变量展开/别名/外部程序间接读取不在拦截范围；没有内容嗅探，
  自定义凭据目录不在黑名单内；真实 IDE 里手动交互未重测（本功能只做自动化与编译校验）。
- 本地结果：`pnpm test` 为 protocol 74 / Core 249 / MCP 10 / VS Code 74；`pnpm check:jb` 通过
  （含 FileOps 27 项、Checkpoint 15 项）；`pnpm verify`、`pnpm golden:replay` 见本次提交说明。

## 6. 加测试的规矩

1. **改协议 → 必须有测试**：新增字段要有一条断言证明旧报文仍可解析
2. **修 bug → 先写能复现的失败测试**，再修（否则下次同款 bug 会回来）
3. **涉及进程生命周期 → 用 e2e 那套真实 spawn**，不要 mock（mock 会掩盖孤儿进程）
4. **涉及平台差异 → 写进 CI 矩阵**，本地跑通不算数
5. 测试名用中文描述行为（如"壳断开 stdin 时 Core 自行退出"），失败时日志本身就是说明

## 7. 覆盖率的立场

暂时不追覆盖率数字。当前的标准更严格也更实用：**每一条协议路径都必须有测试**。
对 Agent 类产品，随机崩溃、静默失败、数据损坏才是致命的，
而它们在覆盖率上往往只体现为几个百分点。

等 M1 接入模型后再补覆盖率统计——那时才有稳定的、值得统计的分支结构。