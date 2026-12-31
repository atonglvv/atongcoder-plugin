# as-built · 架构（已实现形态）

> 状态：现行，随代码更新 · 最后更新 2026-12-29 · 对应代码版本 0.1.0（M0）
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

版本不兼容时的行为是刻意设计的：`compatible=false` + 一句人话。宁可让用户看到
"插件 0.3 与 Core 0.1 不匹配，请升级"，也不要带着半工作状态跑出奇怪的错误。

## 3. 双向通道：为什么 Core 需要反向调用壳

Core 里**没有 fs、没有 child_process**（`plain:check` 强制）。它要读文件、写文件、
弹审批框，只能反过来请求壳：

| 方向 | 方法 | 用途 |
|---|---|---|
| 壳 → Core | `initialize` `shutdown` `session/create` `session/prompt` `session/cancel` | 已实现 |
| 壳 → Core | `session/load` `permission/respond` `provider/*` `index/*` `checkpoint/*` | 协议已定义，Core 未注册（调用会得到 `methodNotFound`） |
| Core → 壳 | `request/editor` | 读写文件、跑终端、取诊断（唯一副作用出口） |
| Core → 壳 | `request/permission` | 审批（`destructive` 硬编码必问） |
| Core → 壳 | `event`（通知，无 id，不需应答） | 流式文本、工具调用状态、错误、turn 结束 |

`request/editor` 的设计要点：Core 发的是**语义操作**（`fs/read`、`fs/write`、`terminal/run`），
不是"给我一个 fs 模块"。这样壳才能用 IDE 自己的能力实现——VS Code 用 `workspace.fs`
（含未保存的 buffer），JetBrains 将来用 PSI + `WriteCommandAction`（进 undo 栈）。

## 4. 能力协商：说不到的不许假装做到

`initialize` 双向交换能力位，**每一端都必须如实声明**：

| 侧 | 字段 | M0 真实值 |
|---|---|---|
| Core → 壳 | `streaming` / `checkpoint` / `mcpServer` / `semanticIndex` | 全部 `false`（M0 没有 provider、没有 checkpoint） |
| 壳 → Core | `diffPreview` / `terminal` / `diagnostics` / `psiAwareEdit?` | VS Code：`diffPreview`/`terminal`/`diagnostics` 均 `true`；JetBrains：`diagnostics` 已 `true`，`diffPreview`/`terminal` 仍为 `false`。`diagnostics` 决定 Core 写完之后要不要自动回灌一次诊断 |

为什么较真：能力位一旦说谎，上层就会去调用不存在的功能，最后表现为"某个按钮偶尔没反应"。
测试里专门有一条断言"未实现的能力必须如实为 false"（`packages/core/test/e2e.test.ts`）。

## 5. 各组件当前职责边界

| 组件 | 有 | 明确没有 |
|---|---|---|
| `packages/protocol` | 帧编解码、zod schema、枚举、方法名、错误码 | 任何 I/O、任何业务逻辑（纯数据） |
| `packages/core` | 帧收发、方法分发、会话记账、能力声明、编辑器网关、**provider 抽象与 OpenAI 兼容流式客户端**（增量 SSE 解析、错误码映射、取消） | 密钥持久化（无 fs 权限，刻意做不到）、工具执行、索引、checkpoint |
| `extensions/vscode` | 启动 Core、握手、`fs/*` 与 `open/show` 实现、Webview 面板、冒烟测试、**从设置 + SecretStorage 取 provider 配置并下发** | Agent 逻辑（不放在壳里）、密钥落盘到设置文件（只进钥匙串） |
| `extensions/jetbrains` | JCEF 面板、启动 Core、握手、`fs/stat`、`fs/read`、**设置页 + 钥匙串 + provider 配置下发** | `fs/write`（返回 `-32001`）、`terminal/run`（同上） |

JetBrains 侧故意不实现写入：写入必须走 PSI + `WriteCommandAction` 才能进 undo 栈，
偷偷落盘会毁掉用户的撤销历史。宁可明确报错，也不做半吊子实现。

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
| `prompt.ts` | 系统提示、上下文项渲染、成本估算 | 上下文怎么变成文本是我们的产品决定，不该散落在两端 UI |
| `context.ts` | 上下文构建器：`@文件`/`@文件夹` 展开、优先级排序、按模型窗口预算裁剪、统计 | 预算与优先级必须两端一致，且只有 Core 知道模型上下文窗口 |
| `compaction.ts` | 多轮历史压缩：按模型窗口预算把最老完整轮次压成摘要、保留最近单元；小上下文模型更早压缩并截短历史工具结果；返回被压消息供可选 `summaryModel` 路由 | 必须成组处理 assistant(tool_calls)+tool，不能拆散；小窗口阈值 ≤32k token；摘要模型失败回退确定性摘要；纯函数可测试 |

刻意押注：用**运行时内建 `fetch`** 而不是引入 HTTP 库（Core 禁止 `node:net`，也避免依赖体积）。
代价是代理/TLS 行为由 Bun 决定——这条已用 `scripts/probe-binary.mjs` 在 darwin-arm64/x64
两枚**编译后二进制**上实测（真发 HTTP、真解 SSE、真拿 usage），但 Windows/Linux 与
企业代理环境仍未验证。别把它当成"已经跨平台可用"。

## 8. 当前不存在的部分（避免误以为有）

- **没有工具调用**：`session/prompt` 已经真的调模型并流式回显，但不解析 tool_calls（模型不会改文件）
- **没有 Agent 循环**：一次 prompt = 一次补全 = 一个 turn，没有"看结果→再决定"的多轮决策
- **没有工具层**：`read_file` / `write_file` / `run_command` 等工具尚未实现
- **没有 checkpoint / 回滚**：协议里的 `checkpoint/*` 未注册
- **索引只有 L1 词法层**：`index/build` 已注册，`find_symbol`/`file_outline` 走 `CodeIndex`（内存、不落盘、无向量）；`index/status` 仍未注册
- **没有共享 UI**：两端各自写了最小面板，没有共用组件

这份清单是有意维护的：新人和 AI agent 最容易的错误就是**假设某个能力已经存在**并据此写代码。