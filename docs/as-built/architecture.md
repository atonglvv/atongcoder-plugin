# as-built · 架构（已实现形态）

> 状态：现行，随代码更新 · 最后更新 2026-12-31 · 对应代码版本 0.1.0
>
> **本文只描述代码里真实存在的东西。** 设计意图、为什么这么选、未来要怎么长，
> 在 [`../vibecoding-plan/01-架构设计.md`](../vibecoding-plan/01-架构设计.md)。
> 两者冲突时以本文（即代码）为准，并请顺手修正本文。

## 1. 一个进程，两种角色

```
IDE 进程（VS Code 扩展宿主 / IDEA 的 JVM）
  └── 壳（thin shell）
        │  ① spawn 子进程
        │  ② stdin/stdout 走 JSON-RPC 帧
        ▼
  Core 子进程（Node 开发态 / Bun 编译出的单文件二进制）
```

壳和 Core 是**两个进程**，没有共享内存、没有 RPC 框架依赖，只有一个 stdin/stdout 管道。
这不是为了"解耦好看"，是因为：Core 要能用 Bun 交叉编译成 5 平台单文件二进制，
一旦它依赖 IDE 的 API 或原生模块，这条路就断了（见 [ADR-0002](../adr/0002-no-native-modules-in-core.md)）。

## 2. 启动时序（M0 真实行为）

```
壳启动
  ├─ 读配置：Core 二进制路径（vibecoding.corePath）或开发态 tsx 命令
  ├─ spawn Core，stdout/stderr 分开接（stderr 是日志，绝不能混进协议流）
  ├─ 壳 → Core：initialize
  │     ├─ 带 protocolVersion / client{name,ideVersion,platform,workspaceRoots} / capabilities
  │     └─ Core 回 InitializeResult{compatible, coreVersion, capabilities, message?}
  ├─ compatible=false → 界面原样显示 message 并停止，**不静默降级**
  └─ 就绪：用户输入 → session/prompt → Core 推 event 流 → 壳渲染
```

Core 启动是**懒启动且幂等**：面板首次发送、VS Code `LanguageModelChatProvider` 列模型、
只读 `LanguageModelTool` 调用都会调用 `ensureStarted()`；没有工作区时直接报可执行错误，不拉起进程。

版本不兼容时的行为是刻意设计的：`compatible=false` + 一句人话。宁可让用户看到
"插件 0.3 与 Core 0.1 不匹配，请升级"，也不要带着半工作状态跑出奇怪的错误。

## 3. 双向通道：为什么 Core 需要反向调用壳

Core 里**没有 fs、没有 child_process**（`plain:check` 强制）。它要读文件、写文件、
弹审批框，只能反过来请求壳：

| 方向 | 方法 | 用途 |
|---|---|---|
| 壳 → Core | `initialize` `shutdown` `session/create` `session/prompt` `session/cancel` `session/load` `provider/*` `index/build` `checkpoint/list` `checkpoint/restore` | 已实现（`session/load`、会话自动持久化与索引缓存需壳声明 `storage: true`） |
| 壳 → Core | `editor/changed`（通知，无 id） | 已实现：两端壳在用户编辑文档后 300ms 防抖通知相对工作区路径，Core 忽略越界路径并刷新该文件的 L1 索引 |
| 壳 → Core | `permission/respond` `index/status` | 协议已定义，Core 未注册（调用会得到 `methodNotFound`） |
| 壳 → Core | `model/complete` `model/cancel` | 已实现：给 VS Code `LanguageModelChatProvider` 等壳侧入口做一次模型补全，可用 `modelDelta` 事件流式取文本；工具调用在 result 中返回，由壳执行 |
| 壳 → Core | `inline/edit` | 已实现（M3）：选中代码 → 指令 → 一次性无工具改写，只返回 LF 替换文本；不建会话、不调工具、不落盘。模型输出清洗/截断/空结果报错；`model/cancel` 可按壳传入的 `requestId` 取消。diff 预览、确认、版本校验、EOL 转换和 undoable 写入全在壳侧 |
| 壳 → Core | `tool/invoke` | 已实现：VS Code 原生 Chat 只读 `LanguageModelTool` 的独立调用入口；仅允许 6 个只读工具，写入/终端在 Core 侧以 `unsupportedOp` 拒绝；仍经过企业策略与权限判定 |
| Core → 壳 | `request/editor` | 读写文件、跑终端、取诊断、读写会话存档（唯一副作用出口） |
| Core → 壳 | `request/permission` | 审批（`destructive` 硬编码必问） |
| Core → 壳 | `event`（通知，无 id，不需应答） | 流式文本、工具调用状态、错误、turn 结束、`modelDelta` 补全增量 |

`request/editor` 的设计要点：Core 发的是**语义操作**（`fs/read`、`fs/write`、`terminal/run`），
不是"给我一个 fs 模块"。这样壳才能用 IDE 自己的能力实现——VS Code 用 `workspace.fs`
（含未保存的 buffer），JetBrains 将来用 PSI + `WriteCommandAction`（进 undo 栈）。

企业集中策略（`Policy`，壳读取 `.vibecoding/policy.json` 或 `VIBECODING_POLICY_FILE` 后经 `initialize` 传入，并可经 `policy/update` 热更新）在 Core 权限引擎最前面限制模式、工具和终端，并把策略 `sensitivePaths` 追加到下列敏感路径检查；策略只收紧，不能放宽硬规则。策略文件本身禁止 Agent 写入。独立 MCP server 也读取同一份策略（工具过滤、敏感路径、写保护，fail closed）；策略生效时 VS Code 原生 Chat 隐藏 Vibecoding 模型，避免其自有写入/终端绕过 Core。详见 [`tools-and-permissions.md`](tools-and-permissions.md) §3.2。

敏感路径策略（`packages/protocol/src/sensitive-paths.ts`）是这套语义操作之上的统一硬闸门：Core 权限预检、
编辑器网关、上下文/索引、MCP server、双端壳的 `request/editor` 实现与回滚点都使用同一组规则；
壳在检查词法路径之外还解析 realpath/最近父目录（VS Code）或 canonical path（JetBrains），防止符号链接绕过。
该规则不依赖审批或 `yolo` 模式。终端在此之上另有三道壳/Core 防线：每子进程只拿清洗掉凭据名后的环境变量；
`cwd` 经 realpath/规范路径检查拒绝软链接逃逸；命令先过静态敏感路径扫描，且 `run_terminal` 每条都必须人工确认
（`yolo` 与本轮批量放行不能跳过）。终端输出还会先脱敏再截断：壳侧替换已知敏感环境变量值，Core 再替换常见凭据形态
与当前模型服务商 API key；这不是 DLP，不能阻止变量拼接、脚本/外部程序读取磁盘凭据，也不保证识别任意编码/自定义格式。
终端仍不是 shell 沙箱。

## 4. 能力协商：说不到的不许假装做到

`initialize` 双向交换能力位，**每一端都必须如实声明**：

| 侧 | 字段 | 当前真实值 |
|---|---|---|
| Core → 壳 | `streaming` / `checkpoint` / `mcpServer` / `semanticIndex` / `codeIndex` / `inlineEdit` | `streaming=true`；`checkpoint` 跟随壳能力（两端壳均可建回滚点，因此为 `true`）；`mcpServer=false`（MCP 是独立包 `packages/mcp`，不随 Core 进程启动）；`semanticIndex=true`（Core 支持 L2 混合检索；未配置 embeddingModel 时仍是纯 L1，不发 embedding 请求）；`codeIndex=true`（L1 词法索引始终可用）；`inlineEdit=true`（M3 内联改写可用） |
| 壳 → Core | `diffPreview` / `terminal` / `diagnostics` / `psiAwareEdit?` / `checkpoint?` / `storage?` | VS Code：`diffPreview`/`terminal`/`diagnostics`/`checkpoint`/`storage` 均 `true`；JetBrains：`terminal`/`diagnostics`/`psiAwareEdit`/`checkpoint`/`storage` 为 `true`，`diffPreview` 仍为 `false`。`diagnostics` 决定 Core 写完之后要不要自动回灌一次诊断，`checkpoint` 决定写入前是否建回滚点，`storage` 决定是否启用会话存档与索引缓存 |

为什么较真：能力位一旦说谎，上层就会去调用不存在的功能，最后表现为"某个按钮偶尔没反应"。
测试里专门有一条断言"未实现的能力必须如实为 false"（`packages/core/test/e2e.test.ts`）。

## 5. 各组件当前职责边界

| 组件 | 有 | 明确没有 |
|---|---|---|
| `packages/protocol` | 帧编解码、zod schema、枚举、方法名、错误码、敏感路径纯策略、企业 `Policy` schema/过滤函数与其 checkpoint glob | 任何 I/O、任何业务逻辑（纯数据） |
| `packages/core` | 帧收发、方法分发、会话记账与存档、能力声明、企业策略裁决与工具过滤、编辑器网关、**provider 抽象与 OpenAI 兼容/Anthropic 原生流式客户端**、Agent 工具循环、上下文/压缩、L1 词法索引（含缓存校验与落盘队列）、checkpoint 转发、`model/complete`/`model/cancel`、`inline/edit`（提示词裁剪与输出清洗） | 密钥持久化（无 fs 权限，刻意做不到）、工具执行、checkpoint/会话/索引存档实际落盘（只能经壳 `storage/*`） |
| `packages/mcp` | 独立 MCP server：只读/可选写工具、路径围栏、符号链接与敏感路径检查、`--allow-write` 乐观锁、**读取企业策略并过滤工具/路径/写保护** | Agent 逻辑、终端执行（无审批通道，fail closed）、IDE 未保存 buffer |
| `extensions/vscode` | 按需启动 Core（懒启动且幂等）、握手、`fs/*` 与 `open/show` 实现（入口先做敏感路径词法/realpath 检查）、`fs/stat` 版本与打开缓冲区一致、`editor/changed` 300ms 防抖通知、Webview 面板、冒烟测试、**从设置 + SecretStorage 取 provider 配置并下发**、**`LanguageModelChatProvider`（把 Core 模型暴露给 VS Code 原生 Chat）**、**6 个只读 `LanguageModelTool`（经 `tool/invoke` 调到工作区）**、**内联指令 `vibecoding.inlineEdit`（`vscode.diff` 预览 + 确认后 `WorkspaceEdit` 应用）**、**企业策略文件加载并传入 Core** | Agent 逻辑（不放在壳里）、密钥落盘到设置文件（只进钥匙串）、写入/终端工具注册（写与执行仍走 VS Code 原生 Chat 自己的路径） |
| `extensions/jetbrains` | JCEF 面板、启动 Core、握手、敏感路径 canonical 检查、`fs/stat` 版本与可见缓冲区一致、`editor/changed` 300ms 防抖通知、`fs/read`、`fs/write`（`WriteCommandAction` + `Document.setText`，进 undo 栈、乐观锁）、`fs/list`、`fs/search`、`fs/glob`、`terminal/run`、`diagnostics/get`、`request/permission` 原生审批框、`checkpoint/*`（影子 git 仓库，覆盖未保存缓冲区）、**设置页 + 钥匙串 + provider 配置下发**、**内联指令 `Vibecoding.InlineEdit`（模态预览框确认 + `WriteCommandAction` 替换）**、**企业策略文件加载并传入 Core** | `fs/previewDiff`、`open/show`；二进制文件不直接回滚 |

JetBrains 的写入与回滚都走 IDE API：写入和回滚已打开文件用 `WriteCommandAction` + `Document.setText`
保住 undo 栈，回滚未打开文件走 VFS；不会绕过 IDE 直接覆盖用户文件。

## 6. 生命周期与"不留孤儿进程"

这是插件类产品最容易犯的错，M0 就把四件事做进了测试：

| 场景 | 期望行为 | 覆盖测试 |
|---|---|---|
| 用户关 IDE | 壳断开 stdin → Core 读到 EOF 自行退出 | `壳断开 stdin 时 Core 自行退出` |
| 用户点关闭会话 | `shutdown` → Core 正常退出码 0 | `shutdown 后进程正常退出` |
| Core 崩溃 | 壳侧收到退出码，本轮以 error 收场，不挂死 | `壳断开 stdin 时…`、`没配模型时给出可执行的错误` |
| 壳拒答反向调用 | Core 不无限等，转成错误带上原文 | 同上 |

## 7. 日志与 stdout 的纪律

**stdout 只能出现协议帧。** 所有日志走 stderr（壳可以开关 `vibecoding.logCoreStderr`）。
这条有专门测试守着（`stdout 只承载协议帧，日志必须全在 stderr`），
因为它是自定义协议最常见、也最难查的 bug：一行 `console.log` 就能让整条流解析失败。

`--version` 是唯一允许直接写 stdout 的例外，壳用它探测二进制是否可执行。

## 7.5 模型调用层（M1 起存在）

```
壳 --provider/configure--> ProviderRegistry（内存） --resolve()--> streamChat()/streamAnthropicChat() --fetch--> 远端 SSE
                            ↑ 密钥只在这里，进程退出即消失
```

| 文件 | 职责 | 为什么单独拆出来 |
|---|---|---|
| `provider/sse.ts` | 增量 SSE 解析（`\r\n`/`\n`/`\r`、注释行、多行 data、无尾空行） | 网络会把一个事件切成任意两段；解析器必须是纯函数才能穷举测试 |
| `provider/catalog.ts` | 各提供方的默认端点、模型、能力与价格 | 这些是**会过期的静态事实**，集中一处才能标 `source` 并在过期时快速改 |
| `provider/openai.ts` | `/chat/completions` 流式客户端 + HTTP→`ErrorCode` 映射 | 换 provider 只换这一层；上层只认 `StreamChunk` 与 `ProviderError` |
| `provider/anthropic.ts` | Anthropic 原生 `/v1/messages` 流式客户端：消息/工具翻译与 SSE 事件解析 | 非 OpenAI 兼容协议；输出与 openai 适配层同形，按 `resolved.provider` 路由 |
| `provider/registry.ts` | 谁配了 key、默认用哪个模型、自建端点任意模型名 | 内存态，无 I/O，可单元测试 |
| `server.ts` 的 `model/complete` | 壳侧一次性模型补全：消息/工具翻译、`modelDelta` 流式事件、工具调用拼接、取消 | 复用同一套 provider 与错误映射，避免 VS Code LM Provider 另写一份协议 |
| `inline-edit.ts` | 内联改写提示词：只带选区与少量前后上下文（选区上限 60k 字符、前后各 12k），把代码/注释当数据；清洗模型输出（围栏、EOL、空行、保留缩进） | 同一段提示词不能两端各写一份；上下文裁剪与输出清洗是纯函数，可单测 |
| `prompt.ts` | 系统提示、上下文项渲染、成本估算 | 上下文怎么变成文本是我们的产品决定，不该散落在两端 UI |
| `context.ts` | 上下文构建器：`@文件`/`@文件夹` 展开、优先级排序、按模型窗口预算裁剪、统计 | 预算与优先级必须两端一致，且只有 Core 知道模型上下文窗口 |
| `compaction.ts` | 多轮历史压缩：按模型窗口预算把最老完整轮次压成摘要、保留最近单元；小上下文模型更早压缩并截短历史工具结果；返回被压消息供可选 `summaryModel` 路由 | 必须成组处理 assistant(tool_calls)+tool，不能拆散；小窗口阈值 ≤32k token；摘要模型失败回退确定性摘要；纯函数可测试 |

网络层不再依赖运行时 `fetch` 的隐式代理行为：Core 用允许的 `node:http` / `node:https` / `node:tls`
实现 `NetworkTransport`，统一处理 HTTP 代理、HTTPS CONNECT 隧道、额外 CA、严格 TLS 开关与取消传播；
壳只读取 CA 文件并把 PEM 内容随 `initialize.network` 下发。编译后二进制的普通 HTTP/SSE 已在
darwin-arm64/x64 上实测，本地真实 HTTPS + CONNECT 代理 + 自签证书链路已有单测与子进程 e2e；
但 Windows/Linux、真实企业代理设备和真 IDE 设置界面仍未验证。别把它当成"已经跨平台可用"。

## 8. 当前不存在的部分（避免误以为有）

- **索引有 L1 + 可选的 L2，但 L2 不是默认开启**：`index/build` 已注册，`find_symbol`/`file_outline` 走 `CodeIndex`；L1 是正则切块 + BM25，源码枚举用一次花括号 glob，两端壳在遍历阶段应用工作区 `.gitignore`，有 `storage` 能力时以 `index_l1_v1` 落盘，编辑后合并写（默认 1 秒），靠 `fs/stat.version` 校验和 `editor/changed` 刷新；L2 只在配置 `embeddingModel` 后启用，复用提供方端点调用 OpenAI 兼容 `/embeddings`，向量存独立的 `index_l2_v1`，与 BM25 做混合排序并在失败时降级 L1。符号块还会带上紧邻声明上方的注释作为检索线索（不改变行号）。缺失/损坏/配置不符缓存重建，多窗口无跨进程锁但旧存档下次加载会按版本校验收敛；`index/status` 仍未注册；**L2 已用本地真实 embedding 模型完成端到端实测（171 文件/1250 符号，冷建 22.6s、重启复用 0.11s，断连降级 L1；本地模型与 10 条中文查询 top1 2/top5 3，云端与更大规模未测）**
- **`permission/respond` 未注册**：外部应答审批仍未接；`session/load` 已由 Core 与两端壳接入（存档经壳 `storage/*` 落盘）
- **JetBrains 写、终端、回滚点、内联改写已实现但未人工点过**：`fs/write`、`terminal/run`、`checkpoint/*`、`inline/edit` 都有实现与断言，回滚点另经隔离 IDEA 自动链路验证；审批弹窗、终端、回滚菜单与内联改写预览尚未在真 IDE 里人工操作 |
- **VS Code 内联改写同样未在真 IDE/真模型手测**：`vibecoding.inlineEdit` 的 `vscode.diff` 预览、确认框与 `WorkspaceEdit` 应用只有请求构造/EOL/版本保护纯逻辑测试，需真扩展宿主手测
- **MCP 只有 server，没有 client**：独立包 `packages/mcp` 让外部 MCP 客户端读写工作区；Core 不会消费外部 MCP 工具
- **MCP server 未提供终端**：MCP 链路没有人类审批通道，按 fail-closed 不暴露 `run_terminal`
- **VS Code 只注册了只读 `LanguageModelTool`**：`vibecoding_write_file` / `vibecoding_run_terminal` 不存在；原生 Chat 的工具调用组件已可产出、`vscode.lm.invokeTool` 能经 Core 读文件，但**真实 Chat 界面内 Chat Agent 自动编排并回灌工具结果尚未验证**（测试宿主没有可用 Chat Agent）
- **MCP server 已用官方 SDK Client 验证真实 stdio 协议链路**，但**Cursor / Claude Code 等客户端内配置与交互未手测**；Core 仍不会消费外部 MCP 工具
- **没有共享 UI**：两端各自写了最小面板，没有共用组件

这份清单是有意维护的：新人和 AI agent 最容易的错误就是**假设某个能力已经存在**并据此写代码。