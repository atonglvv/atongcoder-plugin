# Vibecoding

代码 vibecoding 助手的 IDE 插件，同时支持 **IDEA** 与 **VS Code**，覆盖 Windows / macOS / Linux。

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

当前状态：**M1 可用 + M2 部分完成 + M3 内联指令与企业集中策略已接入**（协议、Core、两个壳、Agent 工具循环、回滚点、L1 索引、可配置的 L2 语义索引、多提供方接入均已落地；M3 内联改写已接入 VS Code 与 JetBrains 壳，Core 用假模型测试，真 IDE 手测仍待补；MCP server 已用官方 MCP SDK 客户端走通真实 stdio 调用，VS Code 原生 Chat Provider 与只读 `LanguageModelTool` 已在真实 VS Code 扩展宿主验证；真实 Cursor/Claude Code 配置与原生 Chat 界面的 Agent 编排仍未手测；L2 已用本地真实 embedding 模型走通 Core 端到端（真实 HTTP `/embeddings`、1250 向量落盘/重启复用、断连降级 L1），中文语义查询质量有限（10 条 top1 2、top5 3）；黄金任务集已有首次真模型基线 30/30（deepseek-chat，小库评测壳）；`.env`、私钥、云凭据目录与 VCS 元数据等敏感路径已在 Core / MCP / 双端壳统一硬拒绝，yolo 与审批都不能放行；企业可通过 `.vibecoding/policy.json` 或 `VIBECODING_POLICY_FILE` 集中限制模式、工具、终端与追加敏感目录，Core、双端壳与 MCP server 都已接通并支持策略热更新；策略生效时 VS Code 原生 Chat 的 Vibecoding 模型通道会 fail closed 隐藏，避免其自有写入/终端工具绕过策略）。

设计文档、路线图、风险清单、架构决策记录都在 [`docs/`](docs/README.md)，本文件只讲**怎么跑起来**。

---

## 为什么是这个结构

核心决策只有一条：**一个 Core，两套壳**。

```
┌─────────────────┐         ┌─────────────────┐
│  VS Code 扩展    │         │  JetBrains 插件  │   ← 壳：只负责 UI 与 IDE 能力
│  (TypeScript)    │         │  (Kotlin/JVM)    │
└────────┬────────┘         └────────┬────────┘
         │   stdio JSON-RPC v0.1      │
         └───────────┬────────────────┘
                     ▼
          ┌────────────────────┐
          │  Core（纯 JS 单二进制）│        ← 大脑：Agent 循环、模型调用、工具编排
          │  Bun 交叉编译四平台    │
          └────────────────────┘
```

三条不可协商的约束，写完骨架就已经用测试和脚本锁住了：

1. **Core 里不出现原生模块**（无 tree-sitter / sqlite / keyring）。
   一旦引入，macOS 公证、Windows 签名、Linux glibc 三线同时爆炸。
   → `packages/core/scripts/check-plain.ts` 在 CI 里强制这条。

2. **Core 不直接碰 fs 和终端**。读写文件、跑命令一律通过壳的 `request/editor`。
   因为只有壳知道：用户有未保存的 buffer、写入要进 undo 栈、终端要用户看得见能中断。
   → `packages/core/test/e2e.test.ts` 里有专门的断言：Core 必须反向调用壳去 stat 文件。

3. **协议只加字段不改语义**。改语义就换方法名并 bump 主版本。
   两端各自手写编解码（TS / Kotlin），靠同一份帧格式和契约测试防漂移。

## 目录

```
packages/protocol/    协议：zod schema + Content-Length 帧格式（两端唯一契约）
packages/core/        Core：stdio JSON-RPC 服务端 + 会话 + 工具编排
packages/mcp/         独立 MCP server：stdio 暴露工作区读写工具（默认只读）
extensions/vscode/    VS Code 壳：Webview 面板 + Core 客户端 + editor 能力实现 + LanguageModelChatProvider
extensions/jetbrains/ JetBrains 壳：JCEF 面板 + Kotlin 版 Core 客户端
dist/core/            Core 编译产物（每平台 133–155MB，不进 git）
```

## 跑起来

前置：Node ≥ 20、pnpm、Bun。JetBrains 侧另需 **JDK 21**（IDEA 2024.2+ 的编译目标就是 21，17 会直接编译失败）。

```bash
pnpm install
pnpm verify          # 全量：类型检查 + 构建 + 护栏 + 测试 + 冒烟
```

分步：

```bash
pnpm build                    # protocol → core → mcp → vscode 扩展
pnpm test                     # 先构建再跑测试（Core 是子进程测试，需要 dist）
pnpm plain:check              # 确认 Core 仍然是纯 JS、零副作用
pnpm core:pack                # 交叉编译四平台二进制到 dist/core/
pnpm smoke                    # 无头驱动 VS Code 扩展跑完整链路
```

### MCP server（外部 Agent 接入）

```bash
pnpm build
node packages/mcp/dist/index.js --workspace /path/to/workspace            # 默认只读
node packages/mcp/dist/index.js --workspace /path/to/workspace --allow-write
```

MCP 客户端配置里用 `command: "node"`、`args: ["<仓库绝对路径>/packages/mcp/dist/index.js", "--workspace", "<工作区绝对路径>"]`。
默认只读工具：`read_file` / `list_dir` / `search_files`；`--allow-write` 才暴露 `write_file`，
覆写已存在文件必须带 `read_file` 返回的 `baseVersion` 乐观锁。**不提供终端执行**（MCP 没有审批通道，
按 fail-closed 不暴露），也不读取 IDE 未保存 buffer。
**已验证**：用官方 `@modelcontextprotocol/sdk` 的 `Client` + `StdioClientTransport` 连接真实启动的
`packages/mcp/dist/index.js`，走通 `initialize` → `tools/list` → `tools/call`（只读三工具、越界拒绝）
以及 `--allow-write` 下缺 `baseVersion` 拒绝、错版本冲突、正确版本写入；敏感路径的读/列/搜/写与符号链接绕过均被拒绝。
**尚未验证**：Cursor / Claude Code 等客户端里的实际配置与交互（本机未安装对应客户端）。

### 企业集中策略（policy 文件）

企业/团队可以放一份策略文件来收紧 Agent 权限（只会收紧，不会放宽任何内置硬规则）：

```json
{
  "version": 1,
  "allowedModes": ["plan", "act"],
  "allowedTools": ["read_file", "list_dir", "search_files", "write_file", "find_symbol", "file_outline", "get_diagnostics"],
  "allowTerminal": false,
  "sensitivePaths": ["private-zone", "finance/secrets"]
}
```

- **读取位置**：优先 `VIBECODING_POLICY_FILE`（绝对路径，或相对第一个工作区根）；未设置时读第一个工作区的 `.vibecoding/policy.json`。只应用一份文件，不合并。环境变量指向的文件缺失/损坏时直接报错、不回退；默认文件损坏也 fail closed。
- **生效范围**：`allowedModes` 限制新建/恢复会话与工具调用的模式；`allowedTools` 过滤发给模型的工具定义，Core 权限引擎再独立拒绝（`allowTerminal=false` 总是不允许 `run_terminal`）；`sensitivePaths` 与内置敏感路径叠加，命中即拒绝，yolo 与审批都不能豁免。读取/写入/列目录/检索/索引/上下文都过滤策略敏感路径。
- **策略文件保护**：Agent 的 `write_file` 不能改写工作区默认 `.vibecoding/policy.json` 或壳传入的实际策略文件路径；用户/管理员仍可编辑。
- **热更新**：VS Code、JetBrains 与 MCP server 每 500ms 轮询当前策略文件，检测到变化后立即应用，无需重启会话/扩展宿主/MCP 进程（Core 通过 `policy/update` 替换内存中的策略，仍不读文件）。合法更新替换生效；非法更新保留上一份有效策略并输出明确错误；此前没有有效策略时降级为只读安全兜底（仅 `plan` + 读取类工具，禁终端）；默认策略文件被删除时取消策略，显式 `VIBECODING_POLICY_FILE` 文件缺失属于错误，同样保留上一份有效策略或兜底。
- **验证边界**：策略约束经 Core 的会话工具循环、`tool/invoke` 与独立 MCP server（MCP 只应用工具/敏感路径/写保护，`allowedModes` 对 `write_file` 按 plan-only 收紧）。策略生效时，VS Code 原生 Chat 不再列出 Vibecoding 模型（其写入/终端由 VS Code 自己执行，无法由 Core 裁决，因此 fail closed）；其他 Chat 模型仍可调用经 Core 做策略裁决的 `vibecoding_*` 只读工具。热更新已有 Core/MCP/VS Code 纯逻辑与真实子进程测试、JetBrains 编译验证，但**未在真 IDE 界面手工验证**。详见 [`docs/as-built/tools-and-permissions.md`](docs/as-built/tools-and-permissions.md) §3.2。

### 企业代理与自签 CA

模型与 embedding 请求可以在企业网络里走 HTTP/HTTPS 代理，并信任额外的自签 CA：

- **VS Code**：设置 `vibecoding.proxy`、`vibecoding.noProxy`（字符串数组）、`vibecoding.extraCaFile`（PEM 绝对路径）、`vibecoding.strictSSL`。
- **JetBrains**：设置页新增「代理」「不走代理」「额外 CA 文件」「校验 TLS 证书」。
- **环境变量兜底**：未在壳里显式配置时，Core 读取 `VIBECODING_PROXY` / `HTTPS_PROXY` / `HTTP_PROXY`、`NO_PROXY`，以及 `VIBECODING_PROXY_STRICT_SSL`。不会为了自签环境自动忽略 `NODE_TLS_REJECT_UNAUTHORIZED=0`；需要关闭严格校验时必须显式配置。
- **生效方式**：网络配置属于 Core 进程级 `initialize.network`，修改后需重启 Core（VS Code 重载窗口 / JetBrains 重新打开面板）。只支持 `http://` / `https://` 代理，**不支持 SOCKS**；额外 CA 只接收 PEM 内容（由壳读文件，Core 不访问 fs）。
- **安全边界**：代理 URL 中的账号密码不会出现在日志或错误文案里；日志只输出是否配置、协议与主机摘要。
- **真机验收**：运行 `pnpm network:lab` 会启动本地自签 HTTPS 假模型和 CONNECT 代理，并打印要填的 Base URL、Proxy、Extra CA File 等值；在 IDE 设置页填入后重启 Core，发一条消息，终端出现 `[proxy] CONNECT` 与 `[model] POST` 即说明整条链路通。它不是生产代理，只用于验收设置页与证书配置。

**已验证**：本地真实 HTTPS 端点 + 自签证书 + 真实 CONNECT 代理，覆盖严格校验、显式关闭校验、`NO_PROXY` 绕过、代理鉴权与错误脱敏、OpenAI/Anthropic 流式请求、embedding 请求，以及 `initialize.network` → 配置 provider → probe 的真实子进程 e2e；VS Code 无头冒烟也已走「壳设置 → `initialize.network` → CONNECT 代理 → 自签 HTTPS 模型」。**未验证**：真实企业代理设备、真实企业 CA 在 Windows/Linux 上的证书链差异、真 IDE 设置界面手工操作；本地代理/自签证书网络测试已进入三平台 CI verify 矩阵。

### VS Code 原生 Chat 模型接入

在面板里配置好 provider 后，VS Code Chat 的模型选择器会出现 `Vibecoding` 下的模型（`contributes.languageModelChatProviders`，
`vendor: vibecoding`），文本增量经 Core 的 `model/complete` + `modelDelta` 流式回传，模型发起的工具调用以
`LanguageModelToolCallPart` 交回 VS Code 执行。

扩展同时注册 6 个只读 `LanguageModelTool`（`vibecoding_read_file` / `vibecoding_list_dir` /
`vibecoding_search_files` / `vibecoding_find_symbol` / `vibecoding_file_outline` /
`vibecoding_get_diagnostics`），经 Core 新方法 `tool/invoke` 调用工作区能力；写入与终端仍由 VS Code
原生 Chat 自己处理，不开放第二条写/执行路径。模型列表、只读工具调用和 Provider 都支持懒启动 Core，
不要求先打开面板或发送一次 prompt。

**已验证**（VS Code 1.116.0 扩展宿主 + 隔离 profile 安装本地 VSIX）：`selectChatModels` 列出
`vibecoding:openai-compatible:real-vscode-model`；`model.sendRequest` 流式收到文本；请求里带 6 个工具定义；
模型返回 `read_file` 工具调用时，Provider 发出对应的 `LanguageModelToolCallPart`；`vscode.lm.tools` 能看到
6 个只读工具、`vscode.lm.invokeTool('vibecoding_read_file', ...)` 真正经 Core 读到文件，越界路径被拒。
**未验证**：真实 Chat 界面里由 Chat Agent 自动编排并回灌工具结果（测试宿主没有可用的 Chat Agent，
干净 profile 下 `workbench.action.chat.open` 不会发起模型请求），以及真实外部模型端点的效果。

### 内联指令（Cmd/Ctrl+I）

选中一段代码后按 `Cmd+I`（macOS）/ `Ctrl+I`，或在右键菜单与命令面板执行「Vibecoding 内联改写」：

1. 输入改写指令（例如「改成空值检查」「保持风格，拆成两个函数」）。
2. Core 一次性调用当前模型，只把选中区和少量前后上下文送给模型，返回**选区替换文本**；不建会话、不走工具循环、不碰文件系统。
3. 壳先展示 diff 预览：VS Code 用原生 `vscode.diff`，JetBrains 用模态预览框；确认后才写入。
4. 应用前会再次校验文档版本；期间文档被改则拒绝应用，避免覆盖用户刚编辑的内容。替换沿用原文件换行风格，写入走各自 IDE 的 undo 通道。

Core 新增能力位 `capabilities.inlineEdit` 与方法 `inline/edit`；单次选区上限 60,000 字符，选区前后各带至多 12,000 字符上下文。模型输出被截断或为空时明确报错，不返回可应用文本。**未在真实模型与真 IDE 里手工验证**。

### 在 VS Code 里手测

```bash
pnpm build && pnpm core:pack darwin-arm64
# 用 VS Code 打开本仓库，F5 启动扩展开发宿主（需要 .vscode/launch.json，见下）
```

或在扩展开发宿主里打开命令面板 → `Vibecoding: 打开 Vibecoding 面板`，输入任意文字发送。
预期看到：工具调用 `editor.fsStat(...)`，以及 Core 返回的
「✅ 反向调用链路可用」——那说明壳 → Core → 壳 → Core 整条链通了。

`.vscode/launch.json` 最小配置：

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "name": "Run Extension",
      "type": "extensionHost",
      "request": "launch",
      "args": ["--extensionDevelopmentPath=${workspaceFolder}/extensions/vscode"],
      "outFiles": ["${workspaceFolder}/extensions/vscode/out/**/*.cjs"]
    }
  ]
}
```

### 在 IDEA 里手测

**注意：本仓库还没有生成 Gradle wrapper**，所以下面的 `./gradlew` 需要先生成一次。
完整构建需要 **JDK 21**（字节码目标）和 **Gradle 9.0+**——IntelliJ Platform Gradle Plugin 2.20.1
低于 9.0 会直接拒绝应用（`requires Gradle 9.0.0 and higher`）。

> **JDK 21 通过 `JAVA_HOME` 传入，不要写进 `gradle.properties` 的 `org.gradle.java.home`。**
> 该属性一旦写成空值，Gradle 会在**解析参数阶段**就失败
> （`Value '' given for org.gradle.java.home Gradle property is invalid`），
> 连构建脚本都进不去，报错也不指向这个文件。CI 里由 `actions/setup-java` 设好环境，
> 并有一道 preflight 检查挡住空值属性。

```bash
# 1) 装 JDK 21（没有 Homebrew bottle，用 Temurin 官方 pkg 最省事）
#    https://adoptium.net/temurin/releases/?version=21
export JAVA_HOME=$(/usr/libexec/java_home -v 21)   # macOS；Linux 指向 JDK 21 目录
# 2) 生成 wrapper（需要一次本机 gradle；brew install gradle 即可）
cd extensions/jetbrains
gradle wrapper --gradle-version 9.9.4
# 3) 跑起来（首次下载 IDE 平台 1GB+，之后走缓存）
./gradlew runIde
```

启动后右侧工具栏出现 **Vibecoding** 窗口。Core 路径解析顺序：
`-Dvibecoding.corePath` 系统属性 → `VIBECODING_CORE_PATH` 环境变量 → 插件内 `bin/` → monorepo `dist/core/`。

不想下载平台、只想知道「改完的 Kotlin 还能不能编过」：

```bash
./scripts/check-kotlin.sh    # 用本机 IDEA 的 jar 直接编译，5 秒出结果
```

## 自动验证（GitHub Actions）

`.github/workflows/ci.yml` 四个 job，不是为了好看，是补本机做不到的验证：

| job | 在哪些平台 | 证明什么 |
|---|---|---|
| `verify` | ubuntu / windows / macos | 三个平台上构建、测试、编译二进制、跑真实壳冒烟 |
| `binaries` | ubuntu | 四个（+linux-arm64 共五个）交叉编译产物都非空且体积正常 |
| `smoke-binary` | ubuntu / windows / macos | 下载产物后**真的启动并握手**——交叉编译成功 ≠ 目标机能运行 |
| `jetbrains` | ubuntu + JDK 21 | Gradle 打包 JetBrains 插件（本机缺 JDK 21，只能靠 CI） |

本地等价复跑：

```bash
pnpm run plain:check && pnpm run build && pnpm -r --if-present run test
pnpm run core:pack:host && pnpm run smoke
pnpm run probe dist/core/vibecoding-core-darwin-arm64
```

## M0 已验证到什么程度

| 项目 | 状态 | 证据 |
|---|---|---|
| 帧格式（含逐字节半包、多字节字符、超长帧防护） | ✅ 14 项测试通过 | `packages/protocol/src/framing.test.ts` |
| 协议契约 fixture | ✅ 27 项测试通过 | `packages/protocol/src/fixtures.test.ts` |
| 企业集中策略 + 热更新 | ✅ protocol 7 项 + Core 权限/上下文/索引/e2e + VS Code 8 项 + JetBrains 5 项 + MCP 7 项（含真实子进程热更新）；**真 IDE 手工验证未做** | `packages/protocol/src/policy.test.ts`、`packages/core/test/{permission,context,index,e2e}.test.ts`、`extensions/vscode/test/policy.test.mjs`、`extensions/jetbrains/tools/PolicyCheck.kt` |
| 敏感路径规则 | ✅ protocol 33 项规则单测 + Core/MCP/双端壳拒绝用例（含真实路径解析与符号链接） | `packages/protocol/src/sensitive-paths.test.ts`、`packages/core/test/{permission,tools,context,index}.test.ts`、`packages/mcp/test/client.test.mjs`、双端壳测试 |
| Core 端到端（握手 / 会话 / 反向调用 / 工具循环 / 错误路径 / 退出） | ✅ 49 项测试通过 | `packages/core/test/e2e.test.ts` |
| 代码索引 L1（切分 / BM25 / 符号表 / 增量 / 截断 / 缓存 / 编辑校准 / 多窗口收敛） | ✅ 34 项测试通过 | `packages/core/test/index.test.ts` |
| L2 语义索引（embedding 客户端 / 向量缓存校验 / 混合检索 / 配置与失败降级） | ✅ Core 15 项单测 + 1 项假 embedding 端点 e2e + 17 项 JetBrains 配置校验；**已用本地真实 embedding 模型完成端到端实测**（10 条中文查询 top1 2、top5 3；详见 `docs/as-built/testing.md` §5.2.1） | `packages/core/test/index-semantic.test.ts`、`packages/core/test/e2e.test.ts`、`extensions/jetbrains/tools/ProviderConfigCheck.kt` |
| L1 索引落盘与编辑刷新 | ✅ Core 9 项缓存/校准单测 + 1 项跨进程 e2e + VS Code 冒烟；JetBrains 仅编译 | `packages/core/test/index.test.ts`、`packages/core/test/e2e.test.ts`、`extensions/vscode/test/smoke.mjs` |
| 跑命令（`run_terminal` + `terminal/run`） | ✅ Core 17 例 + e2e 2 例 + 两端壳各 25/28 项逻辑测试；支持回合取消联动终止子进程（单测覆盖）；**真 IDE 未验证，无 TTY，仍非沙箱** | `packages/core/test/{tools,terminal-output}.test.ts`、`extensions/vscode/test/terminal.test.mjs`、`extensions/jetbrains/tools/TerminalCheck.kt` |
| 诊断回灌（`get_diagnostics` + 写完自动补查） | ✅ Core 7 例 + 两端壳 12/11 例逻辑测试；**真 IDE 未验证** | `packages/core/test/tools.test.ts`、`extensions/vscode/test/diagnostics.test.mjs`、`extensions/jetbrains/tools/DiagnosticsCheck.kt` |
| 内联指令（M3） | ✅ Core 假模型 e2e + 5 项提示词单测 + 两端壳各 5 项纯逻辑测试；**真 IDE 交互与真模型未验证** | `packages/core/test/{inline-edit,e2e}.test.ts`、`extensions/vscode/test/inlineEdit.test.mjs`、`extensions/jetbrains/tools/InlineEditCheck.kt` |
| Core 二进制自检 | ✅ `--version` 正常，Mach-O arm64，133MB | `dist/core/vibecoding-core-darwin-arm64` |
| 跨进程会话恢复 | ✅ Core e2e 跨进程 + VS Code 壳冒烟重启恢复；JetBrains 仅纯逻辑/编译 | `packages/core/test/e2e.test.ts`、`extensions/vscode/test/smoke.mjs`、`extensions/jetbrains/tools/SessionStorageCheck.kt` |
| VS Code 壳全链路 | ✅ 无头冒烟 23 项断言全部通过，退出码 0，无孤儿进程；模型请求经真实 CONNECT 代理与自签 HTTPS | `extensions/vscode/test/smoke.mjs` |
| Core 零原生模块护栏 | ✅ 通过 | `pnpm plain:check` |
| 协议/核心单测总数 | ✅ protocol 143 / Core 287 / MCP 18 / VS Code 91 / JetBrains 配置检查 24 | `pnpm verify`、`pnpm check:jb` |
| 五平台交叉编译 | ✅ 产物均能生成（含 linux-arm64，133–155MB/个） | `pnpm core:pack` |
| JetBrains 壳 | ✅ CI 打包通过（`kotlinc` 对真实 IDEA jar 全量编译 + `buildPlugin`），产物 `jetbrains-plugin` 可下载；本地 `pnpm check:jb` 通过 | CI `jetbrains` job + `scripts/check-kotlin.sh`、`check-file-ops.sh`（27 项，含敏感路径与符号链接）、`check-checkpoints.sh`（15 项，含敏感文件不进快照/旧快照不回滚）、`check-write-plan.sh` |
| Windows / Linux 运行 | ✅ 真机跑通 `--version` + 握手 | CI `smoke-binary` job（三平台矩阵） |

## 已知缺口（都记录在案，不是遗漏）

1. **JetBrains 插件已能在真机加载并渲染面板**（2026-12-29 在 IDEA 2026.1.4 上手工装
   `buildPlugin` 产物验证过双向链路）；**审批弹窗与回滚菜单仍没在真机上人工点过**。
   写入/回滚底层另有编译、打包、17 例写入策略断言、14 例回滚点真 git 断言，
   以及 2026-12-31 隔离 IDEA 自动链路 14 项通过（含未保存缓冲区快照、冲突保护、undo 栈、真实 Core 转发）。
   另外记一个坑：网上的 IntelliJ 插件教程大多是 Gradle 插件 **1.x**，照抄必失败——
   插件 id 已是 `org.jetbrains.intellij.platform`（2.20.1）、需要 Gradle 9.0+、
   依赖写法是 `intellijPlatform { intellijIdea(version) }`；2025.3 起 JetBrains
   不再单独发布 Community(IC) 包，`create("IC", ...)` 会报 "no longer published"。
2. **Windows / macOS 上的「真机运行」仍只覆盖到 Core 二进制**：CI 的 `smoke-binary`
   已在三平台跑通 `--version` + 协议握手，但两端壳（VS Code 扩展 / IDEA 插件）
   在这些平台上的**交互行为**没有自动化验证。扩展与插件的 GUI 冒烟需要真机或带显示的环境。
3. **JetBrains 侧 `fs/write` 与回滚只改缓冲区、不替你保存**：写入与回滚已打开文件都走
   `Document.setText` + `WriteCommandAction`（进 undo 栈，Ctrl+Z 能撤回），写完后文件在 IDEA 里是脏的，
   落盘时机由用户决定。回滚点已实现（影子仓库在 IDE 系统目录，快照覆盖未保存缓冲区，
   回滚未打开文件走 VFS）；二进制文件两端都不直接恢复；回滚菜单仍缺真机人工点击。
4. **`terminal/run` 两端都实现了，但没在真 IDE/真项目里跑过**（M1 · 1.2）：
   命令走子进程（posix `/bin/sh -c`、Windows `cmd.exe /d /s /c`），**没有 TTY**——stdin 立即关闭，
   交互式程序需要自己加非交互参数（`-y/--yes/--no-pager`）；
   `exitCode: null` 表示被信号/超时终止（不会编造 0）；`interactiveDetected` 只是启发式；
   长输出由 Core 按头 25% + 尾 75% 截断（两端壳只做有界累积）。
   命令**不进**用户的集成终端；回合被取消时 Core 会发 `terminal/cancel`，两个壳会中断并在宽限后强杀当前子进程、结果标 `cancelled`（只有单测/编译证据，未在真 IDE 手测）；
   子进程环境会清掉凭据类变量后继承其余变量，但命令仍可读取磁盘上的凭据文件；
   每条终端命令都必须单独人工确认，`yolo` 与本轮批量放行不能跳过；静态敏感路径扫描只覆盖直接/常见字面变体，
   不是沙箱（变量拼接、编码、别名、脚本/外部程序仍可能绕过）。终端输出会先脱敏、再截断：壳侧抹掉已知敏感环境变量的值，
   Core 再按常见凭据形态（认证头、URL 密码、`password=`/`api_key=`、私钥块、JWT、常见 token 前缀）替换为 `[REDACTED]`；
   已知模型服务商 API key 也作为字面值参与脱敏。脱敏不是 DLP，不保证覆盖任意编码或自定义格式，命令仍可能通过磁盘文件
   泄露未识别的秘密。JetBrains 侧终端命令在专用 worker 上执行，不占住读帧循环，但命令之间仍串行；取消通知在读帧线程只登记状态，进程终止同样在 worker/辅助线程完成。
   Windows 分支只在单测里覆盖，没在 Windows 真跑。
5. **JetBrains 侧 `fs/previewDiff` / `open/show` 未实现**（返回 `-32001`）：
   改动不另开窗口，直接在审批弹窗里给逐行 diff 预览。
6. **黄金任务集已有首次真模型基线，但仍是小库评测**（M2）：
   `pnpm golden:replay` 在 CI 里跑（30/30），它用的是**脚本化假模型**（按 `solution.json` 写入），
   只证明链路与判分器不坏，**不代表 Agent 效果**。首次 `pnpm golden:live`（2027-01-02，DeepSeek `deepseek-chat`）
   为 **30/30（100%）**：203 次工具调用（平均 6.8 步/任务，最多 14 步），输入 667,524 tokens
   （缓存命中 526,336）/ 输出 50,537 tokens，总耗时 235.8 秒；负向对照 30/30 如期失败，可见测试未被篡改。
   但任务都在一个故意带缺陷的小 JS 库上，评测壳自实现 fs/terminal、不走真 IDE 壳，`diagnostics/get` 恒为
   `analyzed:0`、审批一律自动放行，**不能代表真实项目、真实 IDE 或真实审批路径的效果**。
   详见 [`docs/as-built/golden-tasks.md`](docs/as-built/golden-tasks.md)。
7. **代码索引默认是词法层（L1），配置 embedding 后才启用 L2 混合检索**：L1 用正则切符号 + BM25，
   没有真解析器（注释/字符串里的花括号会切歪）。配置 `embeddingModel` 后，Core 复用该提供方的
   baseUrl/apiKey 调 OpenAI 兼容的 `/embeddings`（VS Code 设置 `vibecoding.embeddingModel`、JetBrains
   设置「语义索引模型」；留空清除）；**未配置时不会发起任何 embedding 请求**。`capabilities.semanticIndex=true`
   只表示 Core 支持该能力，不代表已配置或已产生向量。当前提供方端点必须真的提供 `/embeddings`；
   Anthropic 原生端点没有该接口，缺 key 或请求失败时如实记到 `semantic.error` 并退回 L1。
   向量走独立的版本化存档 `index_l2_v1`（provider/端点指纹/模型/维度/文件版本），与 L1 缓存互不连坐；
   缺失、损坏或配置变化会丢弃重建，缓存失败不阻断索引与对话。混合检索按 BM25 + 余弦相似度排序，
   工具结果返回 `mode: keyword|hybrid` 与语义统计。**验证边界**：单测/e2e 仍用本地假 embedding 端点保证 CI 独立；
   另用本地 fastembed `paraphrase-multilingual-MiniLM-L12-v2`（384 维）经真实 HTTP `/embeddings` 实测 Core：
   171 文件/1250 符号冷建 22.6s、重启复用 0.11s；断连时构建仍成功并降级 L1。**没有云端 embedding 服务的
   计费/限流/大规模数据**，10 条中文语义查询 top1 2、top5 3，效果有限；JetBrains 设置项只过编译与配置校验。
   源码枚举合并成一次花括号 `fs/glob`（不再按扩展名扫全树）；两端壳都在自己的遍历阶段读根/嵌套
   `.gitignore` 并跳过常见依赖/构建目录，再应用 glob 上限。明确不支持全局 gitignore、`.git/info/exclude`
   与 IDE exclusion；VS Code 侧 `files.exclude` / `search.exclude` 不再参与索引/检索枚举。
   L1 以版本化 JSON（`index_l1_v1`，v1）经壳 `storage/write` 落盘、重启先用 `fs/stat.version` 校准，
   Core 不再对版本未变的文件发起 `fs/read` 与重新切块；损坏/旧版本缓存自动丢弃并重建。
   `write_file`、两端壳的 `editor/changed` 通知（300ms 防抖）会刷新索引；缓存写入合并为 1 秒延后写，
   构建与 shutdown 会立即 flush。VS Code 冒烟覆盖未保存 buffer 编辑通知，JetBrains 的编辑监听目前只有
   编译验证，**真 IDEA 中的编辑刷新未人工验证**。多窗口同仓库仍各自维护内存索引、没有跨进程锁；
   缓存是整份存档、后写者覆盖先写者，但下次加载会按文件版本校准。只在几百个文件的规模上验证过，
   `maxFiles` 默认 400。

8. **会话恢复仍有未验证边界**：Core 跨进程恢复（e2e）与 VS Code 壳重启恢复（无头冒烟）已通过；
   JetBrains 侧只有 `SessionFiles` 的 5 项纯逻辑断言与全量编译，**没有在真 IDEA 中验证重启后的历史渲染与续聊**；
   会话恢复测试均用本地假模型端点，真实外部模型端点未验证。

9. **内联指令（M3）已接入两端壳，但还没在真 IDE 里点过**：Core 的 `inline/edit`、提示词与输出清洗有假模型单测/e2e，VS Code 与 JetBrains 的请求构造、选区偏移、EOL 还原和版本保护有纯逻辑断言；VS Code 的原生 diff 确认框、JetBrains 的模态预览框以及真模型下的改写质量**未人工验证**。应用前只校验文档版本，不阻止用户在预览期间改选区（文档没变时仍按原选区替换）。

## 下一步（M1 收尾 → M2 → M3）

0. 在真实 IDE 里手点 M3 内联改写：选中 → 输入指令 → 确认 diff → 应用 → Ctrl+Z 撤回，并补一次真模型改写验证。
1. 在真实 IDE 里手点一遍 JetBrains 的审批弹窗、写入（含 Ctrl+Z 是否真能撤回）、终端、诊断与回滚菜单——
   这些底层已有断言或隔离 IDE 自动验证，但交互本身还没人工看过效果（见 §已知限制 1、3、4）。
2. 代码索引：L1（纯 JS 切分 + BM25 + 符号表）✅，`find_symbol` / `file_outline`、`index/build`、进度事件、
   `index_l1_v1` 磁盘缓存与 `editor/changed` 编辑刷新均已接入；L2 语义索引 ✅（可选 OpenAI 兼容 embedding、
   `index_l2_v1` 向量缓存、BM25 + 余弦混合检索、能力门控与失败降级）。**L2 已用本地真实 embedding 模型
   完成端到端实测**（效果/延迟见 `docs/as-built/testing.md` §5.2.1；云端服务未测），下一步补真 IDEA 编辑刷新手验。
3. ~~`terminal/run` 与诊断回灌~~ ✅ 两端都有实现与测试（**都还没在真 IDE 里手验**，见 §已知限制 1 与 4）。
4. ~~JetBrains 侧回滚点~~ ✅ 双端已实现：影子 git 仓库在 IDE 系统目录，快照覆盖未保存缓冲区，
   回滚未打开文件走 VFS；回滚底层经隔离 IDEA 自动链路验证，回滚菜单仍缺真机人工点击（见 §已知限制 3）。
5. ~~黄金任务集：跑出第一次 `pnpm golden:live` 真模型基线~~ ✅ 2027-01-02：`deepseek-chat` 30/30（100%），203 步、718,061 tokens；下一步补更难任务、多模型对比与成本口径
   （成功率 / 步数 / token 成本），再把 live 报告纳入发布对比。

## 与其他文档的关系

本 README 只讲**怎么跑起来**。其余按用途分流，总入口是 [`docs/README.md`](docs/README.md)。

**先看代码现在长什么样**（从代码可验证的事实）：

- [`docs/as-built/architecture.md`](docs/as-built/architecture.md) — 进程模型、启动时序、职责边界、当前**不存在**的部分
- [`docs/as-built/protocol-reference.md`](docs/as-built/protocol-reference.md) — 协议完整参考，含两端实现矩阵
- [`docs/as-built/repo-map.md`](docs/as-built/repo-map.md) — 逐文件说明 + 「想改 X 该动哪里」
- [`docs/as-built/testing.md`](docs/as-built/testing.md) — 测试分层、CI 结构、**目前证明不了的缺口**

**人和 agent 怎么上手**：

- [`docs/handbook/onboarding.md`](docs/handbook/onboarding.md) — 新人第一天到第一周
- [`docs/handbook/glossary.md`](docs/handbook/glossary.md) — 内部术语表
- [`AGENTS.md`](AGENTS.md) — 交给 AI 编码代理的交接说明（约束、验证命令、禁区）
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — 提交前要求与硬约束

**为什么这么设计**（历史意图，可能与代码不一致）：

- [`docs/vibecoding-plan/01-架构设计.md`](docs/vibecoding-plan/01-架构设计.md) — 为什么是「一个 Core 两套壳」
- [`docs/vibecoding-plan/02-路线图.md`](docs/vibecoding-plan/02-路线图.md) — M0–M4、分工与「实际进度」表
- [`docs/vibecoding-plan/03-风险清单.md`](docs/vibecoding-plan/03-风险清单.md) — 会咬人的坑
- [`docs/adr/`](docs/adr/) — 已定型的架构决策及其否决方案

**团队怎么干活**：

- [`docs/process/git-workflow.md`](docs/process/git-workflow.md) — 分支、提交、review 门槛、文档放哪
- [`docs/process/definition-of-done.md`](docs/process/definition-of-done.md) — 什么才算做完
- [`docs/process/release.md`](docs/process/release.md) — 版本号、打包、发布与回滚
- [`docs/process/known-pitfalls.md`](docs/process/known-pitfalls.md) — 已踩过的坑与解法
- [`SECURITY.md`](SECURITY.md) — 漏洞上报（别开公开 issue）与风险类别
- [`CHANGELOG.md`](CHANGELOG.md) — 每个版本变了什么

冲突时的事实来源顺序：**代码 > as-built > ADR > 设计稿 > 环境记录**。

## 许可证

[Apache License 2.0](LICENSE)，含明确的专利授权与专利报复条款；商标权不随许可授予。
引用或分发时请保留 [`NOTICE`](NOTICE)。

这意味着你可以自由商用、修改、闭源再分发，但**修改过的文件需保留原声明并注明改动**
（Apache-2.0 §4(b)）。贡献者提交代码即表示同意以同一许可授权（§5）。