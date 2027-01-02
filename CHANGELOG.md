# 变更日志

本文件记录所有值得用户/协作方知道的变化。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

注意：**产品版本与协议版本是两套独立版本号**（见 [`docs/process/release.md`](docs/process/release.md) §1）。

## [Unreleased]

### 新增（企业代理与自签 CA）

- 协议：`initialize.network` 新增严格网络配置 `proxyUrl` / `noProxy` / `caCertificates` / `strictSSL`，并校验代理协议、PEM 形态与长度
- Core：新增纯 Node 内置模块实现的 `NetworkTransport`，支持直连 HTTPS、HTTP 代理绝对 URI 请求、HTTPS CONNECT 隧道、代理 Basic 鉴权、`NO_PROXY` 精确/后缀/通配匹配、额外 CA 合并、严格 TLS 开关和真实 abort 传播；环境变量作为壳未显式配置时的兜底；OpenAI/Anthropic provider、embedding 客户端与 probe 全部接入
- 壳：VS Code 新增 `vibecoding.proxy` / `noProxy` / `extraCaFile` / `strictSSL` 设置并在 `initialize` 下发；JetBrains 新增对应设置项与 `NetworkConfig.kt`，由壳读取 CA 文件后发送 PEM 内容
- 测试：Core 新增 8 项真实本地 HTTPS 端点 + CONNECT 代理测试（含 provider 流式、embedding、环境变量与错误脱敏）与 2 项 `initialize.network` e2e；JetBrains 新增 7 项网络配置纯逻辑检查
- 文档同步：README、CHANGELOG、架构、测试策略、风险清单、路线图
- **验证边界**：只支持 HTTP/HTTPS 代理，不支持 SOCKS；不自动采用 `NODE_TLS_REJECT_UNAUTHORIZED=0`；网络配置为进程级，修改后需重启 Core/重新打开面板；**未在真 IDE 设置界面手工验证**，真实企业代理、Windows/Linux 证书链差异未验证
### 新增（企业策略热更新）

- 协议：新增 `policy/update`（`PolicyUpdateParams` / `PolicyUpdateResult`，严格 schema，省略 `policy` 表示移除）与只读安全兜底 `safeFallbackPolicy()`；protocol 143 项测试（新增 2）
- Core：`PermissionEngine.setPolicy()` 与活动权限引擎集合，`policy/update` 可替换/清除运行中策略并立即约束后续模式、工具调用与每轮重算的模型工具定义；Core 277 项测试（e2e 49，新增热更新 e2e 与权限引擎断言）
- VS Code：`watchPolicyFile()` 每 500ms 轮询策略文件，变化后经 `policy/update` 热更新；非法更新保留上一份有效策略并提示，无有效策略时下发只读兜底，默认文件移除后清空策略；policy 测试 8 项（扩展 91）
- JetBrains：`CoreConnection` 握手后每 500ms 轮询策略文件并请求 `policy/update`，同样保留上一份有效策略/只读兜底/移除清空；`pnpm check:jb` 编译通过
- MCP server：策略加载器新增轮询监听，`McpServer.setPolicy()` 让工具列表与调用立即使用新策略；非法更新保留上一份有效策略，无有效策略时只读兜底，默认文件移除后取消策略；MCP 17 项测试（新增 3，含真实 stdio 子进程热更新与兜底）
- 文档同步：README、CHANGELOG、协议参考、工具与权限、测试策略、仓库地图、路线图
- **验证边界**：热更新通过命中/替换内存策略和每 500ms 文件轮询实现，不是文件系统事件实时推送；**未在真 IDE 界面手工验证**，JetBrains 仅编译与既有纯逻辑检查；VS Code 原生 Chat 隐藏逻辑的真界面验证仍未做
- 全量本地验证：`pnpm verify`、`pnpm check:jb`、`pnpm golden:replay` 均已重新跑通

### 新增（企业策略边界补齐）

- MCP server：新增 `packages/mcp/src/policy.ts` 加载与双端壳同规则的策略文件（环境变量优先、工作区默认、严格校验、1 MiB、失败退出）；`tools/list` 按 `allowedTools` 过滤，`allowedModes` 仅 `plan` 时不暴露 `write_file`，策略敏感路径进入读取/列目录/检索/写入与遍历过滤，Agent 写入策略文件被拒绝；`initialize` 说明企业策略已生效
- VS Code：企业策略生效时原生 Chat 不再列出 Vibecoding 模型，`provideLanguageModelChatResponse` 直接拒绝，避免 VS Code 自己执行的写入/终端工具绕过 Core；`policy.ts` 新增 `nativeChatAllowed` 纯函数并测试
- 测试：MCP 14（新增 4，含官方 MCP SDK 真实子进程策略验证与入口 fail closed）；VS Code policy 7（新增 1，扩展 90）
- 文档同步：README、CHANGELOG、工具与权限、架构、测试策略、仓库地图、路线图
- **验证边界**：MCP 无会话模式和终端，`allowedModes` 仅用于收紧 `write_file`；当时策略尚未实现热更新（已由上方热更新条目补齐）；VS Code 原生 Chat 隐藏逻辑只有纯函数断言与构建验证，未在真 IDE 界面确认；其余真机手测未做
- 全量本地验证：`pnpm verify`、`pnpm check:jb`、`pnpm golden:replay` 均已重新跑通

### 新增（企业集中策略文件）

- 协议：新增严格 schema 的 `Policy`（`version:1`、`allowedModes`、`allowedTools`、`allowTerminal`、`sensitivePaths`）与 `PolicySummary`；`initialize` 增加 `policy` / `policySource` / `policyPath`，结果回显生效摘要；新增 `effectivePolicyModes` / `effectivePolicyTools` / `policyAllowsTool` / `summarizePolicy`；`sensitivePathReason` 与终端命令静态扫描支持策略追加路径；protocol 141 项测试（新增 policy 5 项）
- Core：`PermissionEngine` 先拒绝策略禁用工具/模式，`allowTerminal=false` 禁用 `run_terminal`，策略敏感路径与内置规则叠加且 yolo/审批不能豁免，拒绝 Agent 写入 `.vibecoding/policy.json` 或实际策略文件路径；`session/create`、`session/load`（含恢复）拒绝未授权模式；工具定义按策略过滤；编辑器网关结果、上下文构建、L1 索引和终端命令扫描全部带上策略敏感路径；Core 275 项测试（e2e 48，新增策略 e2e 4 项）
- VS Code：新增 `policy.ts` 加载器（`VIBECODING_POLICY_FILE` 优先、否则 `<首个工作区>/.vibecoding/policy.json`，显式缺失/非法/超 1MiB 与默认非法均 fail closed），握手前传策略与文件路径，默认会话模式按允许模式选择；新增 6 项加载器测试，扩展测试 89 项
- JetBrains：新增 `Policy.kt`（与 TS 同规则定位/读取/解析/序列化）与 `PolicyCheck.kt` 5 项纯逻辑检查，`CoreConnection` 握手前加载策略并传 `policyPath`，默认会话模式按允许模式选择；`check:jb` 纳入策略检查
- 文档同步：README、CHANGELOG、工具与权限、协议参考、测试策略、架构、仓库地图、路线图
- **验证边界**：策略只约束经 Core 的会话工具循环与 `tool/invoke`；VS Code 原生 Chat 自己执行的写入/终端与独立 MCP server 不读取该策略文件；当时仅在启动/握手时加载，热更新由上方条目补齐；真 IDE 手工验证未做
- 全量本地验证：`pnpm verify` 通过（protocol 141 / Core 275 / MCP 10 / VS Code 89 + 冒烟）；`pnpm check:jb` 通过（含策略 5 项）；`pnpm golden:replay` 30/30

### 新增（终端取消联动）

- 协议：`terminal/run` 增加可选 `terminalId`（Core 总是发送，兼容旧壳），新增 `terminal/cancel` 通知与 `TerminalResult.cancelled`（默认 `false`）；protocol 新增 4 项契约单测
- Core：`run_terminal` 把当前回合的 abort signal 传入壳调用；收到取消后发送 `terminal/cancel` 并返回 `cancelled: true`（`ok=false`，不伪装成信号失败）；开始前已取消则直接失败，不审批、不发 `terminal/run` 或取消通知
- VS Code：`terminalRunOp` 先注册取消控制器再处理请求；取消时对子进程先 SIGTERM、宽限后 SIGKILL，结果标 `cancelled` 且退出码为 `null`；已取消的请求不 spawn
- JetBrains：读帧线程处理 `terminal/cancel` 时只登记取消，不阻塞；worker 启动前先建取消状态，取消先到则不 spawn，进程启动后取消则 `destroy()` 并在宽限后 `destroyForcibly()`；新增可作为纯逻辑单测的 `Terminal.CancelState`
- 测试：protocol 136（新增 4）；Core 260（新增 4，含 1 项端到端取消联动）；VS Code 终端 25（新增 4，扩展 83）；JetBrains Terminal 28（新增 2）
- 文档同步：README、CHANGELOG、工具与权限、测试策略、仓库地图、路线图
- **验证边界**：取消联动只有协议/Core/两端纯逻辑单测与 Kotlin 编译证据，没有在真 IDE 里手测过；取消只终止当前终端子进程（含宽限期强杀），不改变终端不是沙箱、无 TTY、逐条审批和脱敏不是 DLP 的既有边界

### 新增（JetBrains 终端异步化）

- JetBrains 壳新增 `SerialRequestExecutor`：`terminal/run` 由专用单线程 daemon worker 执行，Core 读帧线程只负责提交；长命令等待期间其它 editor op / 事件仍可继续处理，终端命令之间保持串行，避免堆积子进程
- `CoreConnection.stop()` 与读帧循环结束都会 `shutdownNow()` 终端 worker；阻塞等待被中断后 `TerminalGateway` 会强杀子进程，避免 Core 断开后留下孤儿进程；worker 关闭后拒绝新的终端请求并回 `-32001`
- 新增 `tools/RequestExecutorCheck.kt`（4 项）：提交立即返回不阻塞调用线程、任务异常不杀 worker、关闭时中断并拒绝新任务、任务按提交顺序串行
- 文档与注释同步：README、工具与权限、测试策略、仓库地图、路线图，以及 `TerminalGateway`/`CoreConnection` 的线程模型说明
- **验证边界**：仍没有在真 IDE 里跑过长命令；worker 只保证终端等待不占住读帧循环，不改变无 TTY、非沙箱、超时强杀等既有边界

### 新增（终端输出脱敏）

- 新增 `packages/protocol/src/terminal-redaction.ts`：`redactTerminalOutput()` 覆盖私钥块、URL 密码、`Authorization`/`Proxy-Authorization`、`Bearer`、常见键值凭据（`password=`/`api_key=`/`token=`/`client_secret` 等，支持 JSON 引号）、JWT 与常见 token 前缀（`sk-`/`ghp_`/`glpat-`/`xoxb-`/`AKIA` 等），并支持调用方传入的已知凭据值（去重、长度 ≥ 8、长值优先）；输出替换为 `[REDACTED]` / `[REDACTED PRIVATE KEY]`，结果幂等；`terminal-safety.ts` 新增 `sensitiveEnvironmentValues()`
- 双端壳在返回 `terminal/run` 前用原始环境中的敏感变量值做脱敏（仅值替换，不把秘密发给 Core），VS Code `runTerminal` 与 JetBrains `TerminalGateway` 均返回 `redacted` 标记
- Core `run_terminal` 在截断之前再做一次模式脱敏，并把当前配置的模型服务商 API key 加入已知秘密；`TerminalResult` 新增 `redacted`，命中时追加说明，不命中不误标
- 测试：protocol 新增 10 项脱敏单测（总计 132）；Core 新增 4 项 `run_terminal` 脱敏断言 + 1 项 provider 密钥访问断言（总计 256）；VS Code 终端断言新增 2 项（总计 21，扩展 79）；JetBrains Terminal 新增 3 项（总计 26）
- 文档同步：README、CHANGELOG、工具与权限、架构、测试策略、仓库地图、路线图
- **验证边界**：脱敏不是 DLP；只覆盖常见凭据形态与已知敏感值，不保证覆盖任意编码、自定义格式、分片输出或磁盘文件中的秘密；已知值长度小于 8 不参与替换；脱敏先于截断，避免模式被截断边界切开

### 新增（终端安全加固）

- 新增 `packages/protocol/src/terminal-safety.ts`：统一敏感环境变量名策略、终端环境变量清洗、以及终端命令的静态敏感路径扫描（支持引号/转义/相邻引号拼接、`=` 赋值右侧、简单大括号展开、隐藏文件 glob、`id_*` 模式）；48 项 protocol 单测
- Core 权限引擎改用共享扫描器，终端命令直接引用敏感路径时仍硬拒绝（yolo 与审批不能放行）；`run_terminal`（risk `execute`）在任何模式下都必须逐次人工确认，且不受本轮批量放行影响，`plan` 模式仍直接拒绝
- VS Code 壳 `runTerminal` 清洗子进程环境（去掉 token/secret/password/私钥/数据库 URL/SSH agent 等凭据类变量），子进程只拿到清洗后的环境；`resolveTerminalCwd` 同时做词法越界与 realpath 边界检查（拒绝软链接逃逸与不存在目录）；壳侧对敏感路径命令再做一次拦截
- JetBrains 壳新增 `TerminalSafety.kt` 镜像同一组环境变量与命令扫描规则；`TerminalGateway` 清空继承环境后只放清洗后的变量，启动前再拦一次敏感路径命令；`Terminal.resolveCwd` 注释与 canonical 边界口径同步
- 测试：protocol 48 项终端安全单测；Core 新增 yolo 下终端仍逐条审批、拒绝时不 spawn 的断言；VS Code 新增壳侧拦截、环境清洗、cwd 软链越界/合法路径 3 项；JetBrains 新增命令扫描、普通命令不误杀、环境变量识别与清洗 4 项（总计 23 项）
- 文档同步：README、CHANGELOG、工具与权限、架构、测试策略、仓库地图、路线图
- **验证边界**：终端仍不是沙箱，只做静态字符串扫描与环境变量清洗；变量拼接、编码、别名、shell 函数、脚本/外部程序间接读取不会被拦住，命令仍可读取磁盘上的凭据文件；输出只做有界截断与展示级截断，不做内容脱敏；环境变量清洗按变量名判断，不检查值；`cwd` 检查与启动之间仍有 TOCTOU 窗口
- 全量本地验证：`pnpm verify` 通过（protocol 122 / Core 251 / MCP 10 / VS Code 77 + 冒烟）；`pnpm check:jb` 通过（Kotlin 编译 89 个 class + Terminal 23 项等）；`pnpm golden:replay` 30/30

### 新增（敏感路径统一硬拒绝）

- 新增 `packages/protocol/src/sensitive-paths.ts`：统一敏感目录段、精确文件名、后缀与模式策略（`.env*`、私钥、`.ssh`/`.aws`/`.gnupg`/云凭据目录、VCS 元数据、`credentials.json` 等），大小写不敏感并归一化分隔符与 `..`；导出 checkpoint 用 glob；33 项规则单测
- Core 权限引擎在审批与 mode 之前硬拒绝 `args.path`/`args.cwd`/`args.paths` 中的敏感路径，yolo 与审批均不能放行；`ToolLayer` 预检先于写入 diff 准备，拒绝时不发 `fs/stat`/`fs/read` 或任何 IPC；终端命令做直接敏感 token 尽力扫描
- Core 编辑器网关、上下文、L1/L2 索引全链路拒绝读写/枚举/检索/采集敏感路径，并清除旧缓存/存档中的敏感条目；MCP server 在词法、realpath 与最近父目录 realpath 三层校验，拒绝读取/列表/检索/写入及符号链接绕过
- VS Code 壳在 `request/editor` 入口做词法/realpath 检查，文件枚举、自动上下文与回滚点同步过滤；JetBrains 壳新增 `SensitivePaths.kt` 镜像策略，`EditorGateway`/`FileOps`/`PromptContext` 使用 canonical path 与符号链接跳过
- 双端回滚点用敏感 glob exclude，未保存缓冲区和旧快照回滚路径再过滤，防止 `.env`/私钥被复制到 globalStorage 或写回工作区
- 测试：protocol 33 项；Core 权限/工具/上下文/索引新增断言；MCP 真实 stdio 1 项；VS Code 文件枚举/上下文/回滚点 3 项；JetBrains FileOps 4 项 + 回滚点 1 项（真实 git）
- 文档同步：README、CHANGELOG、工具与权限、架构、测试策略、仓库地图、路线图
- **验证边界**：终端不是沙箱，脚本/变量展开/别名/外部程序间接读取不会被拦截；规则是保守路径黑名单，不做内容嗅探，不覆盖任意自定义凭据目录；用户在 IDE 里手动编辑敏感文件仍不受限制
- 全量本地验证：`pnpm verify` 通过（protocol 74 / Core 249 / MCP 10 / VS Code 74 + 冒烟）；`pnpm check:jb` 通过（Kotlin 编译 88 个 class + FileOps 27 项 / Checkpoint 15 项等）；`pnpm golden:replay` 30/30

### 新增（L2 真实 embedding 实测 + 符号注释召回）

- 2027-01-02 用本地 fastembed `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`（384 维）经真实 OpenAI 兼容 HTTP `/embeddings` 接入编译后的真实 Core，实测 L2 全链路：当前仓库 171 文件/1250 符号，L1 冷建 143 ms、查询均值 0.75 ms；L2 冷建 22.6 s、查询均值 12.0 ms、1250 向量落盘 2.64 MB；重启构建 0.11 s 且 0 次文档重算；查询均值 12.5 ms
- 语义质量（10 条中文自然语言查询）：L1 top1/top5 为 0/0；L2 为 2/3、MRR 0.22。实测发现符号切块未带紧邻声明上方的注释，修复后同模型 top5 从 1/10 提升到 3/10（MRR 0.11 → 0.22）；质量仍有限，已如实记录
- 降级实测：embedding 端点不可达（`ECONNREFUSED`）时，构建仍成功（171 文件/1250 符号），`embedded:0`、`pending:1250`，`find_symbol` 返回 `mode:'keyword'` 并在 `semantic.error` 记录错误；词法查询仍命中
- Core `chunker`/`cache`/`code-index`：符号块 `doc` 字段采集紧邻声明上方的连续注释，纳入 BM25 与 embedding 文本；不改变声明行号，存档校验允许可选 `doc`，旧缓存仍可加载；新增 2 项单测
- 文档同步：README、AGENTS、架构、工具与权限、测试策略（§5.2.1）、仓库地图与路线图更新“L2 未在真实服务验证”的旧表述
- 全量本地验证：`pnpm verify` 通过（protocol 41 / Core 238 / MCP 9 / VS Code 71 + 冒烟）
- **验证边界**：只有本地模型、当前仓库、10 条人造中文查询；未验证云端 embedding 的计费/限流/延迟、大仓库、真实 IDE UI 端到端；临时实测脚本与模型放在忽略的 `.cache`，CI 仍只用假 embedding 端点

### 新增（黄金任务集首次真模型基线 + 真 provider 往返）

- 2027-01-02 用 DeepSeek `deepseek-chat`（`https://api.deepseek.com/v1`）跑完整 30 个黄金任务：**30/30（100%）**；报告见 `golden/reports/live-2027-01-02T07-00-55-885Z.{json,md}`（本地忽略产物）
- 本次基线指标：203 次工具调用（平均 6.8 步/任务，最少 4、最多 14），总耗时 235.8 秒（平均 7.9 秒）；输入 667,524 tokens（其中缓存命中 526,336）/ 输出 50,537 tokens；负向对照 30/30 `failed-as-expected`，可见测试 30/30 通过且未篡改
- 真 provider 往返 `pnpm provider:live` 通过：握手、配置下发、probe（270ms）、会话、16 块流式文本、usage（input 1597 / output 16）；此前 2026-12-31 的余额 0 阻塞已解除
- 文档同步：README、AGENTS、黄金任务集说明、测试策略与路线图把“没有 live 基线”更新为本次基线，同时保留小库评测壳、自动审批与 `diagnostics/get analyzed:0` 的边界声明
- **验证边界**：本次只有单模型 `deepseek-chat` 一次 30 题运行，未做重复运行方差、多模型对比或真实 IDE 壳；不能据此推断真实项目上的成功率

### 新增（M3 内联指令 Cmd/Ctrl+I）

- 协议新增 `capabilities.inlineEdit` 能力位与方法 `inline/edit`：壳传当前缓冲区、UTF-16 选区与指令，Core 只返回选区替换文本；参数校验选区非空/不越界、指令 1–2,000 字、文档 ≤1,000,000 字；取消复用 `model/cancel`（传 `requestId`）
- Core `packages/core/src/inline-edit.ts`：提示词把选中代码与前后各至多 12,000 字符上下文当数据（选区上限 60,000 字符），清洗模型输出的一层 markdown 围栏、统一 LF、去首尾空行并保留首行缩进；`inline/edit` 不建会话、不调工具、不碰文件系统/存储，模型截断或空输出明确报错，不返回可应用文本
- VS Code 壳：新增命令 `vibecoding.inlineEdit`（编辑器右键、命令面板与 `Cmd/Ctrl+I`，仅在可写编辑器有选区时可用）；输入指令 → Core 改写 → 原生 `vscode.diff` 预览 → 模态确认 → 再次校验文档版本 → `WorkspaceEdit` 应用；应用前按当前文档 EOL 转换替换文本
- JetBrains 壳：新增 `Vibecoding.InlineEdit`（编辑器右键、Tools 菜单与 `Ctrl+I`/`Cmd+I`）；独立 Core 连接调 `inline/edit`、进度可取消并发 `model/cancel`；模态预览框确认后再次校验版本与 Document 身份，再经 `WriteCommandAction` + `Document.replaceString` 应用并进 undo 栈
- 测试：Core 提示词/清洗 5 项单测 + 2 项假模型 e2e（成功改写、非法选区/截断/空输出）；VS Code `inlineEdit.test.mjs` 5 项；JetBrains `InlineEditCheck.kt` 5 项（`pnpm check:inline-edit`，并入 `pnpm check:jb`）
- 文档同步：README、AGENTS、架构、协议参考、仓库地图、测试策略、工具与权限、路线图
- **验证边界**：Core 只用本地假 SSE 模型验证；两端壳只有请求构造/EOL/版本保护纯逻辑断言与编译，**没有在真 VS Code / IDEA 里点过，也没有真模型改写质量与撤销实测**；应用前只校验文档版本，预览期间改选区不做额外锁定
- 全量本地验证：`pnpm verify` 通过（protocol 41 / Core 236 / MCP 9 / VS Code 71 + 冒烟）；`pnpm check:jb` 通过（Kotlin 编译 87 个 class + 既有检查 + InlineEdit 5 项）

### 新增（L2 语义索引与混合检索）

- 新增 `packages/core/src/index/embedding.ts`：可配置的 embedding provider 抽象与 OpenAI 兼容 HTTP 客户端
  （`/embeddings`、可选 Bearer 鉴权、批量数量/索引/维度/有限值校验、默认 30 秒超时）；网络/HTTP 错误中的
  API key 会先擦除再报告；provider id 含 baseUrl 指纹，避免换端点后误复用旧向量
- 新增 `packages/core/src/index/vector-cache.ts`：独立向量存档 `index_l2_v1`（v1），严格校验 provider/端点指纹/
  模型/维度、文件版本、文件/向量数量上限与 id 唯一性，Float32 小端 base64 编解码；非法存档整体拒绝
- `CodeIndex` 在 L1 之上支持 L2：配置 embedding 后按文件版本增量补算符号向量（默认每批 32、单次最多 2000 个，
  单块最多 8000 字符），刷新/删除淘汰对应向量，provider/模型/端点/维度变化丢弃旧向量；
  向量缓存与 L1 缓存分开落盘，均只在壳声明 `capabilities.storage` 时启用，失败只记 stderr 不阻断索引与对话
- `find_symbol` 配置后使用 BM25 + 余弦混合排序（`0.6*lexical/(1+lexical) + 0.4*max(0,cosine)`），可召回词法零命中的候选，
  结果返回 `mode: keyword|hybrid`、`semantic` 统计与两路原始分；未配置、配置错误、无向量或查询向量失败时降级 L1，
  运行错误只记到 `semantic.error`，不抛给 Agent。`find_symbol` 工具说明如实标注默认 L1
- 协议 `provider/configure` 新增可选 `embeddingModel`（省略保持、空白清除）；复用同一提供方 baseUrl/apiKey。
  两端壳新增设置：VS Code `vibecoding.embeddingModel`、JetBrains「语义索引模型」，均始终下发（留空清除旧值）
- 能力位 `semanticIndex` 改为 `true`，表示 Core 支持该能力；**未配置 embeddingModel 时不会发起任何 embedding 请求**
- 测试：新增 `packages/core/test/index-semantic.test.ts` 14 项；e2e 新增假 embedding 端点的混合检索全链路；
  provider 注册表补 embedding 路由/清除/缺 key 降级；JetBrains `ProviderConfigCheck` 扩到 17 项
- 文档同步：README、AGENTS、架构/协议/工具/测试/仓库地图与路线图说明 L1/L2 边界
- **验证边界**：所有 embedding 用例只用本地假 `/embeddings` 端点；**没有真实 embedding 服务的效果、延迟、限流或计费数据**；
  JetBrains 新设置只通过 Kotlin 编译与配置校验，未在真 IDEA 手测；Anthropic 原生端点没有 `/embeddings`，会失败并降级
- 全量本地验证：`pnpm verify` 通过（Core 229 / protocol 41 / MCP 9 / VS Code 66 + 冒烟），
  `pnpm check:jb` 通过（Kotlin 编译 + ProviderConfig 17 + 其余既有检查）

### 加固（L1 索引工程边界）

- Core 源码枚举从“每个扩展名各扫一遍”合并为一次花括号 `fs/glob`，减少大仓库重复遍历；对应假壳与
  协议用例同步支持 `{a,b}` 扩展名
- 两端壳的 `fs/glob` 与 `fs/search` 在壳侧遍历阶段应用根/嵌套 `.gitignore`（支持 `!`、目录规则、
  锚定、`**`/`*`/`?` 与花括号）并跳过常见依赖/构建目录，过滤发生在 glob 上限之前；明确不支持全局
  gitignore、`.git/info/exclude` 与 IDE exclusion，VS Code 侧不再沿用 `files.exclude`/`search.exclude`
- 索引缓存写入改为 1 秒合并延迟：连续编辑只落盘一次，`build` 与 shutdown 立即 flush；
  新增多窗口单测验证旧窗口后写整份存档后，新窗口仍按文件版本校准收敛
- 测试：Core 索引 32 项、e2e 40 项；JetBrains `FileOps` 23 项、VS Code `file-ops` 16 项（均覆盖
  glob 与检索的 `.gitignore`）；`pnpm verify`（protocol 41 + core 212 + MCP 9 + VS Code 66 + 冒烟）通过
- VS Code 冒烟的缓存落盘断言改为轮询等待编辑后的合并写，不再只看旧缓存文件是否已存在
- **验证边界**：没有跨进程锁；未在真双窗口/真 IDE 中做并发写压力测试，JetBrains 编辑刷新仍仅编译验证

### 新增（L1 索引落盘缓存与编辑后刷新）

- 新增 `packages/core/src/index/cache.ts`：L1 索引存档 `IndexArchive v1` 严格校验
  （版本、长度、符号类型/行号、路径唯一性、数量上限），损坏或旧版本一律拒绝并回退重建
- `CodeIndex` 在壳声明 `capabilities.storage: true` 时通过 `storage/read` / `storage/write` 读写 key `index_l1_v1`：
  启动先恢复缓存并用 `fs/stat.version` 逐文件校准（版本未变的文件不再由 Core `fs/read` 和重新切块，变更补读，删除移除；壳计算版本时仍可能读取内容）；
  写入排队合并、失败只记 stderr、shutdown 前 flush，不阻断索引与对话
- `fs/stat` 增加可选 `version`（VS Code 打开缓冲区 `doc:<version>` / 磁盘 `sha1:<hash>`；
  JetBrains 用可见文本的 `WritePlan.version`），供缓存校准时避免读取全文
- 协议新增壳 → Core 的无响应通知 `editor/changed`（`EditorChangedParams{path}`），Core 忽略越界与非法路径并刷新相对工作区文件；
  两端壳都在文档编辑后 300ms 防抖发送（VS Code `onDidChangeTextDocument`；JetBrains `DocumentListener`）
- 测试：protocol 41、Core 210（新增 6 项缓存/校准/降级单测与 1 项跨重启 e2e）；
  VS Code 冒烟新增未保存 buffer 编辑通知刷新与 `index_l1_v1` 落盘断言（22 项断言）
- **验证边界**：Core 跨重启复用/校准与 VS Code 冒烟已覆盖；JetBrains 编辑监听仅通过编译与既有纯逻辑检查，
  **真 IDEA 中编辑后的索引刷新未人工验证**；多窗口同仓库缓存无跨进程锁
- 顺手修正文档中的过时信息（L1 不再宣称只内存/不落盘，测试数量与协议字段与代码对齐）

### 新增（跨进程会话恢复）

- 协议新增 `session/load`（`SessionLoadParams` / `SessionLoadResult`）与 `SessionArchive v1`，
  `request/editor` 新增 `storage/read` / `storage/write`，让 Core 通过壳读写会话存档而不直接碰文件系统
- Core 新增 `session-archive.ts`：每次会话创建、用户消息、压缩、助手回复与工具轮后按会话串行落盘；
  `session/load` 可恢复历史并继续对话；缺失/损坏/版本不兼容存档都明确报错，不静默新建空会话；
  即使加载失败也会保留该 `sess_N` 序号，避免新会话覆盖用户仍保存的存档
- 两端壳接入持久化并声明 `capabilities.storage: true`：VS Code 用 `workspaceState` 记录会话 id、`globalStorage/sessions/<工作区哈希>/` 存存档；
  JetBrains 用 `PropertiesComponent` 记录会话 id、IDE 系统目录 `vibecoding/sessions/<工作区哈希>/` 存存档；
  均使用临时文件 + 原子重命名，并按工作区隔离不同项目的 `sess_1`
- 壳声明 `capabilities.storage: true` 后才启用手动/自动存档；未声明的老壳或最小宿主不会收到存档反向请求
- 壳首次发消息时自动尝试恢复上次会话并把历史回显到面板；只有明确“没有存档”才新建，
  损坏或读取失败直接显示错误并保留会话 id
- 测试：protocol 40、Core 202（新增跨进程恢复、缺失/损坏/版本错误、id 不复用与未声明 storage 能力断言）、
  VS Code 冒烟新增“关面板重启 Core 后恢复同一会话与历史”；JetBrains 新增 `SessionStorageCheck.kt` 5 项
  纯逻辑断言并接入 `pnpm check:jb`
- **验证边界**：Core 跨进程恢复与 VS Code 壳重启恢复已由测试覆盖；JetBrains 侧仅覆盖存档纯逻辑与全量编译，
  **尚未在真 IDEA 中人工验证重启恢复与历史渲染**；真实外部模型端点未验证

### 新增（JetBrains Checkpoint & Rollback，补齐 M1 回滚点）

- JetBrains 壳新增回滚点：`CheckpointStore.kt` 镜像 VS Code 的影子 git 仓库语义
  （`before`/`after` refs、固定身份、排除用户 `.git`、merge 冲突保护、`hard` 覆盖、新建文件回滚删除），
  仓库放在 IDE 系统目录 `<system>/vibecoding/checkpoints/<sha256 前16位>`；`IdeCheckpointHost.kt`
  负责真实 git 与 IDE 文件操作
- JetBrains 快照覆盖未保存缓冲区（`FileDocumentManager.unsavedDocuments`），不会替用户保存；
  回滚已打开文件走 `Document.setText`（进 undo 栈），未打开文件走 VFS；二进制文件两端都不直接恢复
- `CoreConnection` 处理 `checkpoint/create|settle|list|restore` 并声明 `capabilities.checkpoint = true`；
  新增「回滚到某个版本…」Tools/Project 菜单动作（`CheckpointRestoreAction`）
- 测试：新增 `tools/CheckpointCheck.kt` 14 例真 git 断言与 `scripts/check-checkpoints.sh`（并入 `pnpm check:jb`）
- 真实验证（2026-12-31）：在隔离配置的 IDEA 2026.1.4 中加载当前 `buildPlugin` 产物，
  用临时 StartupActivity 驱动生产类完成 14 项（含未保存缓冲区、merge/hard、冲突保护、删除新建文件、
  undo 栈、真实 Core 握手与 `checkpoint/list` 转发），全部通过；详见
  `docs/verification/jetbrains-checkpoint-2026-12-31.md`
- **未验证**：尚未在真 IDE 中人工点击审批弹窗或回滚菜单；临时验证插件不随产品发布
- 文档同步：回滚点现状、能力协商、JetBrains 已有写入/终端/回滚的边界说明；协议注释更新；
  根 `engines.node` 提升到 `>=22.12`（与 CI Node 22 对齐）

### 新增（MCP server / VS Code LanguageModelChatProvider 接入）

- 新增独立包 `packages/mcp`：`vibecoding-mcp --workspace <dir> [--allow-write]`，基于 stdio
  换行分隔 JSON-RPC 的 MCP server；默认只读工具 `read_file`/`list_dir`/`search_files`，
  `--allow-write` 才暴露 `write_file`（已存在文件必须带 `read_file` 返回的 `baseVersion`
  乐观锁）；所有路径限制在工作区内并检查符号链接逃逸；不提供终端（无审批通道 → fail closed）
- 协议新增 `model/complete`、`model/cancel` 方法与 `event.type='modelDelta'`；Core 复用现有
  provider 层完成流式补全、工具调用分片拼接与取消，消息支持 system/user/assistant/tool 历史
- VS Code 壳新增 `LanguageModelChatProvider`（`vendor: vibecoding`）及
  `languageModelChatProviders` 贡献点：把已配置且可用的模型暴露给 VS Code 原生 Chat，
  文本增量经 `modelDelta` 转发到 `progress`，工具调用通过 `LanguageModelToolCallPart`
  交回 VS Code 执行；旧版 VS Code 无该 API 时跳过注册、不影响主面板
- VS Code 壳新增 6 个只读 `LanguageModelTool` 注册（`vibecoding_read_file` / `list_dir` /
  `search_files` / `find_symbol` / `file_outline` / `get_diagnostics`），触发 VS Code 原生 Chat 的工具调用；
  新增 `tool/invoke` 只为这组只读工具开放，`write_file`/`run_terminal` 在 Core 侧直接以
  `unsupportedOp` 拒绝；写入与终端继续走 VS Code 原生 Chat 自身路径，避免第二条写/执行通道
- Core 启动改为懒启动且幂等：`LanguageModelChatProvider` 列模型、只读 `LanguageModelTool` 调用与面板
  首次发送都会按需启动并握手 Core；设置变化仍刷新 Chat 模型列表
- 验证：protocol 37、core 199（e2e 36，新增 3 项 `tool/invoke` 真实子进程测试）、MCP 9、VS Code 66；
  VS Code 冒烟新增 LM Provider 列模型与只读工具经 Core 读真文件/越界拒绝
- 真实宿主/客户端验证（2026-12-31）：MCP server 用官方 `@modelcontextprotocol/sdk` 的 `Client` +
  `StdioClientTransport` 真实启动 `packages/mcp/dist/index.js`，走通 `initialize` → `tools/list` →
  `tools/call`，并验证 `--allow-write` 的 `baseVersion` 缺失/错误/正确三种结果；VS Code 1.116.0
  隔离 profile 安装本地 VSIX 后，真实扩展宿主验证模型列表、`model.sendRequest` 流式文本、工具定义、
  `LanguageModelToolCallPart`、`vscode.lm.invokeTool` 经 Core 读文件与越界拒绝
  **未验证：Cursor/Claude Code 客户端内配置；原生 Chat 界面由 Chat Agent 自动编排并回灌工具结果
  （测试宿主未提供 Chat Agent）；真实外部模型端点往返**
### 新增（M2 · 小上下文降级与模型路由）

- `provider/configure` 新增可选 `summaryModel`（省略保持不变、空字符串清除），`provider/list` 返回
  `summaryModel`；VS Code 壳新增 `vibecoding.summaryModel` 设置项并随配置下发（JetBrains 暂未提供设置入口）
- 历史压缩触发时若 `summaryModel` 可解析（已配置提供方且就绪），用该模型（不带工具、摘要专用系统提示）
  重新浓缩压缩摘要；调用失败/返回空/模型未配置时回退确定性摘要，不影响本轮；摘要请求用量**暂不计入本轮 token/成本汇总**
- 小上下文模型（`maxContext ≤ 32768` token，典型为本地 Ollama/LM Studio）：
  - 历史预算从窗口 65%（夹 8k–160k 字符）改为 35%（夹 4k–16k 字符），更早压缩、最近轮次规则不变
  - 发送前把历史工具结果截到 500 字符并明确标注原长（不拆 `assistant(tool_calls)`/`tool` 配对）
  - 系统提示追加「上下文窗口较小，请小步推进」的行为约束
- `provider/configure` 另新增可选 `planModel`（省略保持、空串清除），`provider/list` 返回 `planModel`；
  新建 `mode:'plan'` 且未显式指定模型时优先使用可解析的 `planModel`，否则回退默认模型
  （plan 会话整轮走该模型，未做会话内步骤级切换）；VS Code 新增 `vibecoding.planModel` 设置项；
  JetBrains 暂未提供 `summaryModel`/`planModel` 设置入口
- 验证：core 测试 186 → 193（compaction +2、provider registry +2、e2e +3，共 30 项 e2e）。
  仅用本地假模型端点验证路由与降级行为；**未在真小模型/真摘要模型上验证摘要质量；planModel 只做会话级路由，更细粒度 planning 步骤未做**

### 新增（M2 · Anthropic 原生 Provider 适配）

- 新增 `packages/core/src/provider/anthropic.ts`：Anthropic Messages API 流式客户端
  （`/v1/messages`、`x-api-key` + `anthropic-version: 2023-06-01`、system 提取为顶层字段、
  `tool_use`/`tool_result` 双向翻译并合并连续 user、`input_schema` 工具定义、
  `text_delta`/`thinking_delta`/`input_json_delta` 增量解析、message_delta 输出 usage 与 stop_reason、
  错误事件与 HTTP 状态映射到统一 `ProviderError` 错误码）
- 目录新增 Anthropic 目录项 `claude-sonnet-4-5`（能力按官方口径标注 `source:'builtin'`，未探测）
- `session/prompt` 与 `provider/probe` 按 `resolved.provider === 'anthropic'` 路由到原生适配器；
  Ollama / LM Studio 继续走既有的 OpenAI 兼容路径（本地端点未启动时无法验证）
- 验证：core 测试 180 → 186（5 项 adapter 单测 + 1 项真实二进制 e2e：配置 Anthropic 后完成
  read_file 工具循环并断言 `/v1/messages` 请求头、system 顶层字段、tool_use/tool_result 翻译）。
  **没有真 Anthropic API Key，未做真密钥往返；工具调用/流式分片只在本地假端点验证过**

### 新增（M2 · 多轮历史压缩 compaction）

- Core 新增 `packages/core/src/compaction.ts`：历史字符数超过模型窗口 65%（夹在 8k–160k 字符）时，
  从最老的**完整轮次**（user + 其后的 assistant/tool 消息）开始压成确定性摘要，最近 2 个单元原样保留；
  绝不拆开 `assistant(tool_calls)` 与它的 `tool` 结果；摘要合并后上限 6000 字符，超限保留最新并写明省略。
  摘要以 system 消息插在系统提示之后发送（不额外调模型、不花钱）
- 新增 `event.type = 'compaction'`（`beforeChars` `afterChars` `summarizedMessages` `summaryChars`）；
  两端壳面板渲染中文状态行
- 验证：core 测试 172 → 180（新增 7 项 compaction 单测 + 1 项真实二进制 e2e：连续 6 轮 30k 字符后触发压缩，
  断言模型请求含摘要 system 消息且原始长文本不再发送）；**未在真模型上验证压缩质量**

### 新增（M2 · 上下文构建器：选区 / 当前文件 / @文件 / @文件夹 / 诊断，预算化注入）

- Core 新增 `packages/core/src/context.ts`：`session/prompt` 的 `context` 与提示词里的
  `@文件` / `@文件夹/`（支持 `@"带空格路径"`，忽略代码块与邮箱）都由它统一展开和预算裁剪；
  优先级为 选区 → 诊断 → 当前文件 → `@文件` → `@文件夹` → 终端输出 → 备注；
  预算 = 模型 `caps.maxContext` 的 25% 窗口（夹在 4k–48k 字符），单项超限保留头尾并写明省略字符数，
  重复路径/预算不足/读不到文件都记进 `context` 事件的 `skipped`，不静默丢弃
- 新增 `event.type = 'context'`（`budgetChars` `usedChars` `items` `skipped` `references`）
- VS Code 壳：`src/context.ts` + `chatPanel` 采集活动编辑器选区、当前文件、当前文件诊断
  （error/warning，最多 20 条；>200k 字符的巨文件不整份传）；单测 62 → 66
- JetBrains 壳：`PromptContext.kt` 采集 selectedTextEditor 的选区、当前文件、诊断（最多 20 条）；
  `check:kotlin` 编译通过（60 个 class）；**未在真机 IDEA 里跑过**
- 验证：core 测试 163 → 172（含 context 单测与真实二进制 e2e：`@文件` 经壳 `fs/read` 展开并断言模型收到的提示词）；
  `pnpm preflight` 全绿；golden replay 30/30

### 新增（M2 · 黄金任务集扩到 30 个 + 判分器加可见测试门禁）

- 任务 12 → **30**：新增 5 个模块（`objects` `math` `url` `text` `collections`）与 2 个跨模块组合
  （`report` `userQuery`）；18 个新任务覆盖缺失键挑选、深合并、omit、sum/median/roundTo、
  parseQuery/buildQuery/joinPath、escapeHtml/camelCase/wrapText、chunk/zip/partition/compact，
  以及 2 个多文件联动任务。隐藏测试 67 → **172 个用例 / 338 条断言**；可见测试仍 24 条
- `scripts/golden.mjs`：新增**可见测试门禁**——可见测试被改动/删除即判分无效，可见测试跑红即任务失败；
  报告新增「可见测试」列与 `visible` 字段；已做两条变异验证（改考卷、改坏 strings.js 均判 0/1）
- 验证：replay **30/30**（单文件 1 步、多文件 3 步）；`pnpm preflight` 全绿

### 修复（provider 路由与黄金任务 live 报错）

- `ProviderRegistry.resolve`：同名模型出现在多个提供方时（例如目录里的 `deepseek-chat` 与用户自建
  `openai-compatible` 端点上的同名模型），按「已配 key / 本地可用 > 显式配置过 > 目录顺序」挑，
  不再把请求发给没配 key 的目录项并误报「还没有 API Key」；新增单测（core 162 → 163）
- `scripts/golden.mjs`：live 模式下 `turnEnd.stopReason === 'error'` 会把 `error` 事件的 code/detail
  写进报告 `error` 字段（之前报告里只有「隐藏测试未通过」，看不到失败原因）
- 如实说明（截至该版本）：live 模式仍未产出任何分数——2026-12-31 用本机 key 试跑，真端点鉴权通过但账户余额为 0（HTTP 402）

### 新增（M2 · 黄金任务集 v1：给 Agent 效果一个可重复的分数）

- **夹具** `golden/workspace/`：零依赖 ESM JS 小库（`strings`/`arrays`/`validate`/`csv`/`retry`/`date`），
  JSDoc 写期望契约，代码故意留 12 处缺陷/缺失；可见测试 24 条只覆盖正常路径
- **12 个任务** `golden/tasks/<id>/`：`task.json`（prompt）+ 隐藏测试（共 67 用例 / 155 断言）+
  `solution.json`（replay 神谕写入）；每个任务三关真跑过：修复前隐藏测试红 → 应用解后绿 → 可见测试仍全绿
- **跑分器** `scripts/golden.mjs`：起真 Core 二进制，脚本扮演评测壳（真 fs、乐观锁、真 spawn、
  `diagnostics/get` 如实 `analyzed:0`），每任务先做负向对照（隐藏测试必须在干净工程上失败），
  再等 `turnEnd`，判分并出 `golden/reports/<mode>-<时间戳>.json|.md`
  - `pnpm golden:replay`：脚本化假模型按 `solution.json` 调 `write_file`——**只验证链路与判分器，不衡量模型能力**；已接入 CI 与 `pnpm preflight`
  - `pnpm golden:live`：真 provider（`GOLDEN_BASE_URL`/`GOLDEN_API_KEY`/`GOLDEN_MODEL`）——**一次没跑过，无基线数据**
- 验证：replay 12/12、每任务 1 步；变异验证（把 `paginate-last-page` 的解改回缺陷版本 → 0/1、退出码 1）；还原后 12/12
- 文档：[`docs/as-built/golden-tasks.md`](docs/as-built/golden-tasks.md)（含诚实清单：无真模型基线、12/30 规模、
  评测壳不走真 IDE 壳、诊断路径未评估）
- 如实说明：**还没有任何真模型成功率/步数/成本数字**；任务全是单函数修补，不含多文件重构

### 新增（M1 · 1.2 终端执行：让 Agent 自己跑命令验证改动）

- **协议**：`EditorOp` 新增 `terminal/run`（`command`、`cwd?`、`timeoutMs` 默认 120000、`maxOutputBytes` 默认 65536）；
  `ToolName` 新增 `run_terminal` 与 `RunTerminalArgs`；`TerminalResult` 的
  `exitCode`（信号/超时终止为 `null`，绝不编造 0）与 `interactiveDetected`（**启发式**）写明语义
- **Core**：`EditorGateway.runTerminal()`；`PermissionEngine` 新增规则 ①'——`cwd` 逃出工作区根
  **deny** `cwd-escape`（deny 时不发任何 IPC）；`run_terminal` risk 为 `execute`
  （`act` 模式问人、`plan` 拒绝、`yolo` 放行）；命中命令黑名单直接拒绝
- **展示级截断只在 Core**：新增 `packages/core/src/terminal-output.ts`——
  头 25% + 尾 75%，中间插 `… [输出被截断，中间省略 N 字节] …`；
  标记自身计入预算，输出永不超 `maxOutputBytes`；按 UTF-8 字节切，不留 `U+FFFD`
- **两端壳实现 `terminal/run`**：VS Code（`src/terminal.ts`：posix `/bin/sh -c` / win32 `cmd.exe /d /s /c`，
  `stdio: ['ignore','pipe','pipe']`，`close` 收尾，每流上限 `maxOutputBytes*4`，超时 SIGTERM→2s→SIGKILL）；
  JetBrains（`Terminal.kt` + `TerminalGateway.kt`：`ProcessBuilder` + 两个 daemon 读线程 +
  `BoundedSink`、stdin 立即 close、`destroy()`→2s→`destroyForcibly()`、`resolveCwd` 拒越界/不存在目录）
- 测试：Core `terminal-output.test.ts` 10 例 + `tools.test.ts` 终端 9 例 + e2e 1 例（审批后跑命令、退出码回灌）；
  VS Code `terminal.test.mjs` 16 例（假进程 + 假时钟）；JetBrains `TerminalCheck.kt` 19 项
  （`scripts/check-terminal.sh`，并入 `pnpm check:jb`）
- 如实说明：**没在真 IDE/真项目里跑过**；无 TTY（stdin 立即关闭），交互式命令需非交互参数；
  `interactiveDetected` 会漏报/误报；命令不进用户的集成终端；JetBrains 侧长命令占住读帧线程；
  Windows `cmd` 转义只在单测覆盖

### 新增（M1 · 1.6 诊断回灌：让 Agent 改完自己看编译错误）

- **协议**：`EditorOp` 的 `diagnostics/get` 收紧为 `paths` 必填（1–50 个，相对工作区）；
  新增 `DiagnosticsResult{items[], truncated, analyzed}` 与 `DiagnosticItem`
  （`path`/`line`/`column` 1-based、`severity: error|warning|info|hint`、`message`、`source?`、`code?`）；
  `ToolName` 新增 `get_diagnostics` 与 `GetDiagnosticsArgs`
  （`paths` 必填、`minSeverity` 默认 `error`、`limit` 默认 50，上限 200）
- **Core**：`EditorGateway.diagnostics()`；`ToolLayer` 里 `get_diagnostics`（risk `read`）——
  `severityRank` 在 Core 统一做级别过滤/排序/截断，`truncated` 如实标记；
  `analyzed === 0` 时结果里写明"IDE 没能分析这些文件，不要据此认为没有错误"
- **写完自动回灌**：壳声明 `capabilities.diagnostics` 时，`write_file` 成功后 Core 立刻对
  **刚写的那个文件**补一次 `diagnostics/get`，把 `errors/warnings/items(≤5)/analyzed` 挂进写入结果；
  壳没声明则**完全不发**这次 IPC；诊断查询抛错只是 `{unavailable}`，不影响写入成功的结论
- **两端壳实现 `diagnostics/get`**：VS Code 用 `languages.getDiagnostics`
  （打开文档后最多 3×150ms 轮询给语言服务时间，打不开的文件跳过且不计入 `analyzed`）；
  JetBrains 用 `DaemonCodeAnalyzerImpl.getHighlights`（读不到时**最多** `restart` 一次再读，不 sleep），
  未分析到的文件写日志而不是假装 0 问题
- 测试：Core 新增 `tools.test.ts` 诊断 7 例 + e2e 2 例（`get_diagnostics` 往返、写完自动补查）；
  VS Code 12 例 `diagnostics.test.mjs`；JetBrains `DiagnosticsCheck.kt` 11 项
  （`scripts/check-diagnostics.sh`，只用 kotlinc，不需要 IDEA jar）

### 新增（M2 第一刀：Core 侧代码索引 L1）

- **协议**：`EditorOp` 新增 `fs/glob`（`pattern` + `limit`，返回工作区相对路径的
  `FsGlobResult{files, truncated}`）；`ToolName` 新增 `find_symbol` / `file_outline`
  与 `FindSymbolArgs` / `FileOutlineArgs`；`capabilities` 新增可选 `codeIndex`
- **Core 索引**（`packages/core/src/index/`，四块纯逻辑、零原生依赖）：
  - `tokenize.ts`：标识符切分（camelCase / 缩写 / snake / 点号 / 路径），英文停用词丢弃，中文整段保留
  - `bm25.ts`：倒排 + df 的 BM25（k1=1.2, b=0.75），支持按 id 替换、`removeByPrefix` 摘掉整个文件
  - `chunker.ts`：13 种扩展名的声明正则 + 花括号配对（Python 走缩进）切出符号块，
    父块延伸到自己的右花括号、子成员单独再出一份；**没有真解析器**，注释/字符串里的花括号会带偏，
    一个符号一条声明行，已在代码注释里写明
  - `code-index.ts`：按扩展名逐个 `fs/glob` 枚举（去重排序、`maxFiles=400`、`maxFileBytes=200KB`、
    并发 8 个读），内存里建符号表；`refresh(path)` 单文件增量、`findSymbols` 带名称加权
    （全等 +6 / 前缀 +3 / 包含 +1.5 / 全部词都在名字里 +2），无声明文件退化成文件级块
- **Core 接线**：`index/build`（`force` 可重建，默认复用）、`indexStatus` 进度事件、
  `capabilities.codeIndex = true`；`find_symbol` / `file_outline` 走 `ToolLayer`（risk 均为 `read`），
  索引被 `maxFiles` 截断时在工具结果里如实报 `truncated`
- **两端壳实现 `fs/glob`**：VS Code 走 `workspace.findFiles`（因此尊重 ignore 规则），
  JetBrains 自写遍历（`**`/`*`/`?`，跳过 `node_modules`/`build`/`.gradle` 等，**仍不读** `.gitignore`）
- 测试：Core 新增 `test/index.test.ts` 23 例（切分/BM25/切块/增量刷新/截断/进度）+
  e2e「按符号检索」1 例（假壳回 `fs/glob`/`fs/read`，验证进度事件与回灌内容）；
  VS Code 侧 4 例 glob 单测；JetBrains 侧 `FileOpsCheck.kt` 新增 8 项断言（共 20 项）

### 新增（M1 第一刀：只读工具层 + 权限引擎）

- **协议**：`EditorOp` 新增 `fs/list`、`fs/search`；新增 `FsListResult` / `FsSearchResult`、
  `ToolName` / `ToolSpec`、`ReadFileArgs` / `ListDirArgs` / `SearchFilesArgs`
- **Core 权限引擎**（`packages/core/src/permission.ts`）：路径逃逸、`.git` 写入、
  终端命令黑名单、敏感文件询问、`destructive` 必问、`plan|act|yolo` 模式、本轮批量放行
- **Core 工具层**（`packages/core/src/tools.ts`）：`read_file` / `list_dir` / `search_files`
  经 `request/editor` 执行；判定为 deny 时**不发任何 IPC**；无审批通道时**失败关闭**
- **两端壳实现 `fs/list` / `fs/search`**：VS Code 侧（`fileOps.ts`）用 `workspace.fs` +
  `workspace.findFiles`（因此尊重 `.gitignore` / IDE 排除规则），JetBrains 侧（`FileOps.kt`）
  用 `java.io.File` 自写递归（**不读** ignore 规则，已记为已知缺口）；
  列目录目录在前、`.git` 永不展开、隐藏项计数；检索跳过二进制、行/列号从 1 起、
  正则写错明确报错；两端行为上限常量一致
- 修正：JetBrains 壳握手里的 `clientVersion` 一直硬编码为 `0.0.1`（产品版本已是 0.1.0），
  改成 `CLIENT_VERSION` 常量并纳入 `pnpm check:version`
- 测试：权限 30 例 + 工具 11 例（假壳，无需模型）；壳侧列目录/检索各 12 例，
  用**真实临时目录**跑真逻辑（`pnpm --filter vibecoding-vscode test`、`scripts/check-file-ops.sh`）

> 同一批提交里紧接着落地了下面的"Agent 循环"，因此这条链路现在**通了**（Core 侧）。

### 新增（M1 第二刀：Agent 循环 + 审批通道）

- **Agent 循环**（`packages/core/src/server.ts`）：模型带 `tools` 请求；
  收到 `tool_calls` 就经 `ToolLayer` 执行、把结果以 `role: 'tool'` 回灌，再问模型，最多 12 步。
  `assistant` 只调工具时 `content` 是 `null`；带 `tool_calls` 的消息原样进历史
- **三道刹车**：步数上限（`turnEnd(maxSteps)`）、同名同参重复 3 次（`LOOP_DETECTED` →
  `turnEnd(loopDetected)`）、用户取消（`turnEnd(cancelled)`）
- **Provider 客户端**（`provider/openai.ts`）：请求体支持 `tools` / `tool_choice`，
  流式解析 `delta.tool_calls`（按 index 拼 name 与 arguments 分片）
- **`PermissionBroker`**（`packages/core/src/permission-broker.ts`）：`request/permission`
  往返，5 分钟超时（等真人，不套用 RPC 默认 60s）；超时 / 抛错 / 返回结构不合法 /
  `requestId` 不匹配**一律拒绝**。`Peer.call` 因此支持按调用覆盖超时
- **`toolCall` 事件**：`pending →（需问人时）awaitingApproval → running → done|denied|failed`，
  带 `argsPreview` / `resultPreview` / `durationMs`；未知工具名不执行、不发 IPC
- **修复**：`normalizePath('.')` 曾折成 `/`，于是 `list_dir` 的默认路径 `.`
  被判成"逃出工作区"（真实 bug，已加回归测试）
- **端点拒收 `tools` 时降级**：`ProviderError` 现在带 HTTP `status`；
  400/422 且错误信息与 tool/function 相关时，关掉工具重问一次并明确告知"本轮已降级为纯对话"
  （不降级 500 / 超时 / 限流——那些是真故障，藏起来只会更难查）
- 测试：Core 89 例（新增 e2e 4 例工具循环 + `PermissionBroker` 6 例 + 路径回归 2 例）

### 新增（M1 第三刀：VS Code 审批 UI + `write_file`）

- **`write_file` 工具**（`packages/core/src/tools.ts`，risk `write`）：整文件覆盖，不接受补丁。
  执行前必然走 `fs/stat` → `fs/read` → 算 diff → 审批 → `fs/write`（带 `baseVersion`）；
  模型自带过期 `baseVersion` 时**直接失败**让它重读，不弹审批；写入期间文件被改则
  `conflict` → 失败并提示重读；换行风格沿用原文件
- **审批请求带 diff**（协议 `PermissionRequest.diff` 终于有人填）：`before`/`after` 全文 +
  增删行数（`diffStats` 只裁公共前后缀，不做 LCS，权威表示是全文）+ `baseVersion`
- **VS Code 审批 UI**（`extensions/vscode/src/chatPanel.ts`）：面板内审批卡片——风险徽章、
  diff 摘要、参数 JSON、规则命中与强制询问原因；四个动作
  （允许一次 / 本轮同类都允许 / 改参数 / 拒绝）；`destructive` 与强制询问不提供批量放行；
  改参数必须是 JSON 对象否则按拒绝处理；面板不可见时回落原生 modal；面板关闭则作废所有待批
- **`toolCall` 事件渲染**（同上）：按 `callId` 复用同一行，展示工具名、参数预览、
  状态（准备中 / 等待你批准… / 执行中… / 完成 / 失败 / 已拒绝）与结果预览
- **修正状态机时序**（`packages/core/src/server.ts`）：`running` 曾经在审批之前就发出去，
  UI 会显示"执行中"再跳回"等你批准"。现在由工具层的 `onStart` / `onApproved` 回调驱动，
  顺序固定为 `pending → [awaitingApproval → approved] → running → done|denied|failed`
- **壳侧 diff 视图优先**：有 diff 时先开原生 diff 视图（`vscode.diff`），再问用户；
  它打不开只记日志，不阻断审批
- 测试：Core 100 例（新增 `write_file` 7 例护栏 + e2e 审批往返 2 例，其中拒绝那例断言
  **全程没有一次 `fs/write`**）；VS Code 侧新增审批纯逻辑 7 例；
  冒烟续写两轮——写并被批准（断言真实 diff、真实落盘内容、完整状态机）、
  写并被拒绝（断言零落盘、停在 `denied`）

> 注意：写下这条时 JetBrains 侧**还没有**审批 UI 与 `fs/write`，IDEA 里 `write_file` 会被
> 壳自己拒掉（fail closed）——这一点已由下方的「第五刀」补上。回滚仍只在 VS Code 侧可用，边界见
> [`docs/as-built/tools-and-permissions.md`](docs/as-built/tools-and-permissions.md) §5。

### 新增（M1 第五刀：JetBrains 审批弹窗与 fs/write）

- **JetBrains 审批 UI**（`ApprovalDialog.kt`）：原生 `DialogWrapper`，四种结论——允许一次 /
  本轮同类都允许 / 改参数 / 拒绝。默认按钮是**拒绝**（不经意的回车不该变成"同意改我的文件"）；
  `destructive` 或带了强制询问原因时不提供"本轮同类都允许"；有 diff 就在弹窗里逐行预览
  （这才撑得住握手时声明的 `diffPreview: true`）；改参数必须是 **JSON 对象**，`doValidate()`
  当场拦下非法输入；弹窗起不来就 fail closed（按拒绝处理，而不是默认放行）
- **`fs/write`（`EditorGateway.kt`）**：`Document.setText` + `WriteCommandAction`，
  **写入进 IDEA 的 undo 栈**，用户 Ctrl+Z 撤得回来（这正是此前它一直拒绝实现写的原因）；
  `appliedVia: "psi"`，写完后文件是"未保存的脏缓冲区"，落盘时机留给用户
- **乐观锁**：版本口径 `sha256:<hex>`（与 `fs/read` 完全一致），文件不存在是 `sha256:missing`；
  `baseVersion` 对不上就返回 `ok:false, conflict:true` 加当前版本，**绝不覆盖**；
  内容没变时返回 `noChange` 且不动 undo 栈。**新建文件的坑**单独处理：原文件不存在时
  版本按 `missing` 算，否则"新建一个空文件"会被误判成冲突
- **相对路径解析**：协议里的 `path` 可能是相对的，一律按工作区根解析——
  直接 `File("src/a.ts")` 会相对 IDE 进程的 CWD，真机上表现为"文件明明存在却报不存在"
- **换行归一**（`WritePlan.normalizeEol`）：先折成 LF 再按文件原换行重放，
  避免 LF→CRLF 时叠出 `\r\r\n`；混合换行与孤立 CR 都归一
- **`toolCall` 渲染（JetBrains）**：JCEF 面板里按状态输出中文行
  （准备中 / 等待你批准 / 已批准 / 执行中 / 完成 / 已拒绝 / 失败），完成与失败附带结果预览
- **测试**：新增 `extensions/jetbrains/tools/WritePlanCheck.kt`（17 例断言：版本口径、
  missing 语义、乐观锁放行/冲突/新建、noChange、LF↔CRLF 与混合换行不产生 `\r\r`、
  diff 预览的有改动/无改动/截断/新建，以及审批策略：只有 `read` 自动放行、
  `destructive` 不给批量、选择到决策名的映射），由
  `bash scripts/check-write-plan.sh` 执行，已接进 `pnpm check:jb` 与 CI 的 `jetbrains` job
- **验证到哪一步**：对真实 IDEA jar 全量 Kotlin 编译通过（37 个 class）、
  `gradle --offline buildPlugin` 打包成功、17 例断言全绿；
  **没有**在真实 IDE 里手点弹窗、也没在真工程里确认过 Ctrl+Z 的实际表现——
  这条缺口写在 `AGENTS.md` §10 与 `docs/as-built/tools-and-permissions.md` §5
- **仍然是缺口**：JetBrains 侧没有回滚点（如实声明 `checkpoint: false`），
  写入只改缓冲区不替用户保存；`fs/previewDiff`、`open/show` 在 IDEA 侧仍返回 `-32001`

### 新增（M1 第四刀：checkpoint 与回滚）

- **影子 git 仓库**（`extensions/vscode/src/checkpoints.ts`）：`gitDir` 落在扩展的
  globalStorage 里，每次操作显式 `--git-dir … --work-tree <工作区根>`，
  **不建分支、不改 HEAD、不读用户 git 身份**（`commit-tree` + 固定 identity 环境变量）；
  测试断言用户自己的 `.git` HEAD 与 reflog 全程不变
- **一轮两次提交**：`refs/vibecoding/before/<turnId>-<毫秒>`（动手之前）与
  `refs/vibecoding/after/…`（`settle` 补记）。只有 before 不够——回滚要判断
  "现在的文件还是 Agent 写完时的样子吗"，没有 after 就分不清谁改的
- **`TurnCheckpoint`**（`packages/core/src/checkpoint.ts`）：本轮第一次**会改文件**的工具
  （`ToolSpec.mutates`）调用前建快照；同一轮复用一份（并发写入共享同一个 promise）；
  **建不出快照就放弃这次写入**（fail closed，不发 `fs/write`，模型收到"已阻止本轮写入"）；
  本轮结束（含被取消）补 settle，settle 失败只回报原因、不把已写好的文件判为失败
- **回滚**（`checkpoint/restore`，默认 `merge`）：只处理这份快照涉及的文件；
  当前内容 == "写完之后"的快照内容才恢复，用户手改过或快照未 settle 一律进
  `conflicts` 且**不覆盖**；`hard` 才无条件覆盖；Agent 新建的文件回滚时删除（走回收站）
- **命令「Vibecoding: 回滚到某个版本」**（VS Code）：QuickPick 列出可回滚的版本，
  回滚后用提示说明恢复了几个文件、哪些因手改被跳过
- 协议：`checkpoint/create|settle|list|restore` 四个 op、`CheckpointInfo`（新增
  `settled` / `before`）、`checkpoint` 事件、`ClientCapabilities.checkpoint`、
  `ToolSpec.mutates`；Core 新增 `checkpoint/list` / `checkpoint/restore` 两个方法
- **修掉两个真 bug**（都被这次的真文件冒烟暴露出来）：
  ① 协议里的**相对路径**曾被直接丢给 `vscode.Uri.file`，真机上会变成 `file:src/x.ts`，
  读写全部 ENOENT——现在统一按工作区根解析；
  ② 影子仓库若被配到工作区内（globalStorage 在仓库里时），`git add` 会把自己吞进快照并
  报 `invalid object …hooks/applypatch-msg.sample`——现在显式排除自身
- 测试：Core 110 例（新增 `TurnCheckpoint` 8 例 + e2e 2 例：写前建快照/写完 settle/推事件、
  建不出快照时零 `fs/write`）；VS Code 30 例（新增真 git 11 例）；冒烟新增一轮**真回滚**
  （真临时工作区 + 真文件 + 真 git，断言文件内容真的回到 Agent 动手前）

> 边界：回滚**只回滚 Agent 这一轮动过的文件**，不是整仓时间旅行；冲突目前只报告、
> 没有逐文件挑拣 UI；**JetBrains 侧没有回滚点**（握手如实声明 `checkpoint: false`）；
> 回滚命令还没在真机 IDE 里人手点过。

### 计划中（M1 剩余）

- JetBrains 审批 UI（单次 / 本轮批量 / 改参数）+ `toolCall` 渲染 + `fs/write`（PSI + `WriteCommandAction`）
- JetBrains 侧 checkpoint 与回滚
- 诊断反馈闭环

## [0.1.0] - 2026-12-29 **未发布**

第一个版本，包含 M0「骨架与地基」与 provider 接入。M0 的交付物不是功能，
而是**一条真实的、两端都能跑的链路**；provider 接入让它从"链路能通"变成"能真的问模型"。

> 尚未发布到任何渠道（无 git tag、无市场发布）。版本号此前在四处漂移
> （根 `0.0.1`、JetBrains `0.0.3`、CHANGELOG `0.1.0`），本次统一为 **0.1.0**，
> 并加了 `pnpm check:version` 自动校验，避免再靠人记。

### 新增

- **协议 `vibe-agent` v0.1**（`packages/protocol`）：`Content-Length` 帧编解码、zod schema、
  方法表、错误码、风险等级与模式、能力协商
- **Core**（`packages/core`）：stdio JSON-RPC 服务端、方法分发、会话记账、
  编辑器反向调用网关（`request/editor`）、`--version` / `--stdio` 入口
- **VS Code 扩展**（`extensions/vscode`）：启动 Core、握手、Webview 面板、
  `fs/read` `fs/write` `fs/stat` `fs/previewDiff` `open/show` 实现（写入带乐观锁）
- **JetBrains 插件**（`extensions/jetbrains`）：JCEF 面板、启动 Core、握手、
  `fs/stat` `fs/read` 实现；`fs/write`/`terminal/run` 明确返回 `-32001`
- **模型接入**（provider 层）：OpenAI 兼容协议真流式调用，覆盖 DeepSeek / Ollama /
  LM Studio / 自建网关；`provider/configure` `list` `probe`；SSE 增量解析器；
  真取消（`session/cancel` 会中断网络流）；按"用户下一步该干什么"分类的错误码
  （`PROVIDER_AUTH` / `RATE_LIMIT` / `QUOTA` / `CONTEXT_OVERFLOW` / `UNAVAILABLE` / `CANCELLED`）
- **密钥纪律**：API Key 只经壳下发、只存在于 Core 内存，不落盘、不打日志；
  VS Code 用 SecretStorage，JetBrains 用 PasswordSafe，两端都不写配置文件
- **JetBrains 侧 provider 配置**：Settings > Tools > Vibecoding（端点/模型）+ 钥匙串
  （API Key）+ 握手后下发；密钥框不回显已存值，留空表示不修改
- **验证工具**：`pnpm provider:live` 打真端点（鉴权 → probe → prompt → 用量），
  输出里的密钥一律打码
- **分发**：Bun 交叉编译 5 平台单二进制（133–155MB/个）
- **CI**：4 个 job（verify 三平台矩阵、binaries、smoke-binary 三平台矩阵、jetbrains）

### 变更

- 采用 **Apache-2.0** 许可证（含专利授权条款）
- JetBrains 侧改用 IntelliJ Platform Gradle Plugin **2.20.1** + Gradle **9.9.4** +
  `intellijIdea(2026.1)`（2025.3 起 IC 包不再单独发布）

### 修复

- CI `concurrency` 无条件取消旧运行，`main` 上连推两次会让前一个提交的结论变成
  `cancelled`（`08a96bd` 的 macOS verify 就这样丢了）；改为只在 PR 上取消
- 本地 `pnpm verify` 缺少「探测宿主机二进制」这一步（CI 有），导致平台名回归在本地是绿的；
  新增 `pnpm preflight` 对齐覆盖面，`pnpm ci:status` 直接查当前 HEAD 的 CI 真实结论
- 探测脚本 `probe-binary.mjs` 把「文件名」当成平台名（`vibecoding-core-darwin-arm64`），
  被协议枚举拒绝（`-32602`）——真实的交叉编译产物探测因此全线失败；
  改为按已知平台后缀匹配（这次是本地跑一遍才发现的，CI 上它一直红）
- 402 余额不足原本被归为 `PROVIDER_UNAVAILABLE`（"服务挂了，重试"），
  实际是"要充值，重试无用"；新增 `PROVIDER_QUOTA` 单列，并写出 hint
- CI：构建顺序导致 `Cannot find module '@vibecoding/protocol'`
- CI：`gradle.properties` 空值属性让 Gradle 在解析阶段崩溃
- CI：`settings.gradle.kts` 误声明 `intellij.platform.settings` 导致插件类路径冲突
- CI：`smoke-binary` job 缺少 checkout 导致探测脚本不存在
- CI：Windows 产物名硬编码不一致（`windows-x64` vs `win32-x64`），改为按平台前缀匹配

### 已知限制

- 真端点验证**只到鉴权/配额这一步**：当前 key 余额不足（HTTP 402），
  尚未看到真实模型回包；期间确认了 402 必须与 `PROVIDER_UNAVAILABLE` 分开
- JetBrains 侧 provider 配置**未在真机 IDEA 上验证**：设置页渲染、钥匙串读写、
  配置是否真的下发到 Core，都还只有编译与打包层面的证据
- 模型能力的上下文/工具调用限制取自静态目录（`caps.source` 标明来源），
  `provider/probe` 只做可用性探测，不测量能力上限
- 没有 Agent 循环、没有工具层、没有 checkpoint/回滚、没有代码索引
- JetBrains 插件只在真机上验证过**加载与面板渲染**；provider 配置链路未验证（见上）
- 协议尚未做 TS ↔ Kotlin 的 fixture 双向校验
- 未做二进制签名、未发布到任何市场

### 验证

- 协议帧格式测试 7 项、SSE 解析测试 7 项、provider 错误映射测试 17 项、
  Core 端到端测试 13 项、协议 schema 测试 34 项
- VS Code 冒烟测试（spawn → 握手 → 下发配置 → prompt → 真流式 SSE → 事件转 webview）
- JetBrains：帧契约 fixture 校验、Kotlin 编译校验、provider 配置逻辑 14 项断言、
  `buildPlugin` + `verifyPluginStructure`
- 三平台二进制真实握手探测 —— 全部通过
- **未通过**：真端点全链路（余额不足，只验证到 402），JetBrains provider 配置真机验证
