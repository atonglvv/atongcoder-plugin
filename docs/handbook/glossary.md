# 术语表

> 状态：现行 · 最后更新 2026-12-29
>
> 新人最容易被内部黑话卡住。这里只收**在本项目里有特定含义**的词，
> 通用编程概念不重复解释。

## 架构相关

| 术语 | 含义 | 别搞混 |
|---|---|---|
| **Core** | 跑在独立子进程里的"大脑"：Agent 循环、模型调用、工具编排。编译成单文件二进制，5 个平台 | 不是"后端服务"，它是本地进程，没有网络端口 |
| **壳（shell / 薄壳）** | IDE 侧的插件代码（VS Code 扩展 / IDEA 插件）。只负责 UI 与编辑器能力 | 壳里**不放 Agent 逻辑**；但它要负责启动和管理 Core 进程 |
| **协议 / vibe-agent** | 壳与 Core 之间的 stdio JSON-RPC 契约，版本 0.1.0 | 不是 HTTP API，没有端口，没有 REST |
| **帧（frame）** | 一次消息的线格式：`Content-Length: N\r\n\r\n<JSON>` | 类似 LSP，但我们是自己的 v0.1 |
| **反向调用** | Core → 壳 的请求（`request/editor`、`request/permission`）。因为 Core 没有 fs 权限 | 不是"回调"，它是一次完整的 JSON-RPC 请求-响应 |
| **能力协商** | `initialize` 时双方声明自己支持什么（`streaming`、`diffPreview`…） | 必须如实声明；说谎会导致上层调不存在的功能 |
| **as-built** | 描述"代码现在长什么样"的文档 | 与"设计稿"（plan）区分，两者冲突以 as-built 为准 |

## 安全与权限

| 术语 | 含义 |
|---|---|
| **risk / 风险等级** | `read` `write` `execute` `network` `destructive` 五档 |
| **ALWAYS_ASK** | 永远必须询问用户的风险等级集合，目前只有 `destructive`。代码里被 `Object.freeze`，任何模式都不能绕过 |
| **mode / 模式** | `plan`（只出计划）/ `act`（逐步确认）/ `yolo`（全自动）。**都不能绕过 ALWAYS_ASK** |
| **checkpoint** | 一轮改动前的快照，可回滚。M1 目标：shadow git dir（`GIT_DIR` + `GIT_WORKSPACE`） |
| **baseVersion / 乐观锁** | 写文件时必须带"我读到的版本"，不匹配就冲突，绝不覆盖用户手动改动 |
| **TOOL_PATH_ESCAPED** | 工具试图访问工作区之外的路径，直接拒绝 |

## Agent 行为

| 术语 | 含义 |
|---|---|
| **turn** | 一次"用户说一句 → Agent 干完一轮"的完整过程，有 `turnId` |
| **part / partId** | 流式输出的分片单元，正文与推理过程分开编号 |
| **toolCall** | 一次工具调用，有 7 个状态：`pending` → `awaitingApproval` → `approved` → `running` → `done`/`failed`/`denied` |
| **stopReason** | 一轮怎么结束的：`endTurn` `cancelled` `budgetExceeded` `loopDetected` `maxSteps` `error` |
| **熔断（budget / loop）** | 防止 Agent 无限循环或烧钱：超步数、超预算、重复相同动作即终止 |
| **provider** | 模型供应商抽象：OpenAI 兼容 API（覆盖 DeepSeek / Ollama / LM Studio）优先 |

## 平台与分发

| 术语 | 含义 |
|---|---|
| **Platform 枚举** | 固定 5 值：`win32-x64` `darwin-arm64` `darwin-x64` `linux-x64` `linux-arm64`。二进制产物名与它同名 |
| **交叉编译** | 在 macOS 上用 Bun 的 `--target` 直接产出 Linux/Windows 二进制 |
| **单二进制** | Bun `--compile` 产物，~133–155MB/个，含运行时，无需用户装 Node |
| **JCEF** | JetBrains 内嵌的 Chromium（JetBrains 的 Electron 等价物），我们的 IDEA 面板靠它渲染 HTML |
| **PSI** | IntelliJ 的程序结构接口。**写入必须走 PSI + `WriteCommandAction` 才能进 undo 栈** |
| **actionId / -32001** | JetBrains 侧未实现的编辑器操作的返回码，含义是"明确拒绝"，不是崩溃 |
| **Remote-SSH / Dev Containers** | 远程开发模式。此时 `platform` 必须报**远端**平台，不是本地 |

## 工程质量

| 术语 | 含义 |
|---|---|
| **plain:check** | 检查 Core 里没有原生模块与 IDE API 的护栏脚本 |
| **契约测试（fixture）** | 用同一组报文同时校验 TS 与 Kotlin 的实现，防止两端漂移。**目前尚未实现，是已知缺口** |
| **冒烟（smoke）** | 不开完整 IDE、直接跑关键链路的最小验证 |
| **probe** | 对编译产物做真实握手探测，证明它在目标平台能跑 |
| **DoD** | Definition of Done，一个任务算"完成"的标准，见 [`../process/definition-of-done.md`](../process/definition-of-done.md) |

## 容易混的三组词

1. **设计稿 vs as-built**：`vibecoding-plan/` 是"当初打算怎么建"，`as-built/` 是"现在实际长什么样"。冲突时以代码为准。
2. **壳的能力 vs Core 的能力**：`diffPreview`/`terminal`/`diagnostics` 是壳声明的；`streaming`/`checkpoint` 是 Core 声明的。两边都可能是 `false`，UI 必须按声明降级。
3. **`cancelled` vs `denied`**：`cancelled` 是用户主动中止整轮；`denied` 是用户否决某一次工具调用（整轮可能继续）。