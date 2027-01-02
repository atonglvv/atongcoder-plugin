# 工具层与权限引擎（as-built）

> 记录**代码里已经存在并能被测试证明**的部分，以及**还没接通**的部分。
> 按仓库的文档诚实规则（见 [`AGENTS.md`](../../AGENTS.md) §5）：没验证过的不写"已实现"。

## 1. 一句话现状

**"Agent 自己读代码、并在你批准后改代码"这条链在 VS Code 侧已端到端跑通**：
模型要工具 → 权限判定 →（写类）算 diff → 面板审批卡片 → 反向调用壳执行 → 结果回灌 → 最终回答。
证据是三处真跑出来的测试：Core 的 e2e（真子进程 + 真 SSE）、VS Code 壳的冒烟
（真扩展 + 真 Core 二进制 + 假模型端点 + 真临时工作区，五轮：纯对话 / 读 /
写并被批准 / 回滚 / 写并被拒绝）、以及 Core 的工具层单测。

**"改错了能撤回"也接上了**：每轮第一次写入之前，壳侧用**独立影子 git 仓库**
（真 git，不碰用户 `.git`）记一份快照，本轮结束再记"写完之后"；
命令 `Vibecoding: 回滚到某个版本` 能把 Agent 动过的文件恢复回去，
用户手改过的文件只报冲突、不覆盖。证据是 12 例真 git 单测 + 冒烟里的真回滚。

JetBrains 侧现在也有写能力了：`request/permission` 弹原生审批框（允许一次 / 本轮同类都允许 /
改参数 / 拒绝，带 diff 预览），`fs/write` 走 `Document.setText` + `WriteCommandAction`，
**写入进 IDEA 的 undo 栈**，用户 Ctrl+Z 撤得回来。JetBrains 也已经补齐回滚点：影子仓库在 IDE 系统目录，
快照把未保存缓冲区内容覆盖进 index，回滚已打开文件走 `Document.setText` 进 undo 栈、未打开文件走 VFS。
两端都声明 `capabilities.checkpoint = true`。证据：15 例真 git 断言 + 隔离 IDEA 自动链路 14 项通过；
**尚未在真 IDE 里人工点审批弹窗或回滚菜单**。

## 2. 已经存在的代码

| 位置 | 内容 |
|---|---|
| `packages/protocol/src/sensitive-paths.ts` | 敏感路径统一策略：目录段、精确文件名、后缀与模式（大小写不敏感、归一化分隔符与 `..`）；导出 checkpoint 用 glob |
| `packages/protocol/src/index.ts` | `EditorOp`：`fs/list`、`fs/search`、`fs/glob`、`terminal/run`、`diagnostics/get`、`checkpoint/create\|settle\|list\|restore`；`CheckpointInfo`（含 `settled`）/ `CheckpointRestoreResult`；`TerminalResult`；`ToolName` / `ToolSpec.mutates`；八个工具的参数 schema（含 `RunTerminalArgs`）；事件 `checkpoint` / `indexStatus`；方法 `index/build` |
| `packages/protocol/src/sensitive-paths.test.ts` | 33 项规则断言：应拒绝的常见秘密文件/目录、不应误杀普通文件、大小写/分隔符/`..` 归一 |
| `packages/core/src/permission.ts` | `PermissionEngine`（纯函数式判定）、`normalizePath`、`resolveWorkspacePath` |
| `packages/core/src/tools.ts` | `TOOL_CATALOG`（8 个工具，risk 唯一来源）、`ToolLayer`、`gateToolCall`（审批循环）、`prepareWrite`（读现状算 diff + 乐观锁）、`diffStats`、`severityRank`（诊断排序/过滤）、`describe()`（一行摘要） |
| `packages/core/src/editor-gateway.ts` | `fsList()` / `fsSearch()` / `fsGlob()` / `diagnostics()` / `runTerminal()` 反向调用封装 |
| `packages/protocol/src/terminal-safety.ts` | 凭据类环境变量名策略、环境变量清洗、`sensitiveEnvironmentValues()`、终端命令静态敏感路径扫描 |
| `packages/protocol/src/terminal-redaction.ts` | `redactTerminalOutput()`：对终端输出做常见凭据形态脱敏，并替换调用方提供的已知凭据值（长度 ≥ 8）；`[REDACTED]` / `[REDACTED PRIVATE KEY]` |
| `packages/core/src/terminal-output.ts` | `truncateOutput()` / `sliceHeadBytes()` / `sliceTailBytes()`：终端输出的**展示级**截断（头 25% + 尾 75%，按 UTF-8 字节，永远不超上限） |
| `packages/core/src/index/tokenize.ts` | 标识符切分（camelCase/缩写/snake/点号/路径）、停用词、中文整段保留 |
| `packages/core/src/index/bm25.ts` | BM25 倒排表（k1=1.2, b=0.75）、按 id 替换、`removeByPrefix` 摘文件 |
| `packages/core/src/index/chunker.ts` | 声明正则 + 花括号配对（Python 走缩进）切符号块；13 种扩展名 |
| `packages/core/src/index/code-index.ts` | `CodeIndex`：并发枚举/读取、符号表、`refresh`、`findSymbols`、`outlineOf`、进度回调 |
| `packages/core/src/permission-broker.ts` | `PermissionBroker`：`request/permission` 往返，把壳的答复变成 `PermissionDecision` |
| `packages/core/src/checkpoint.ts` | `TurnCheckpoint`：一轮一份快照、首次写入前建、建不出来就阻断写入、结束补 settle |
| `extensions/vscode/src/checkpoints.ts` | `CheckpointStore`：影子仓库的 `create` / `settle` / `list` / `restore`（只调 git CLI） |
| `extensions/jetbrains/src/main/kotlin/.../CheckpointStore.kt` | JetBrains `CheckpointStore` + `CheckpointHost`：影子仓库、未保存缓冲区覆盖、冲突保护、hard、二进制文件报告冲突 |
| `extensions/jetbrains/src/main/kotlin/.../IdeCheckpointHost.kt` | 生产宿主：影子仓库 `PathManager.getSystemPath()/vibecoding/checkpoints/<sha256 前16位>`，git 子进程，读写委托 `EditorGateway` |
| `packages/core/src/server.ts` | turn 循环（工具调用、刹车、事件发射）、`request/permission` 接线、`checkpoint/*` 转发 |

八个工具：`read_file`（带行号切片、优先读未保存 buffer）、`list_dir`（默认跳过隐藏项与 VCS 目录）、
`search_files`（字面量/正则 + glob 过滤）、`find_symbol`（按符号名/关键词定位）、
`file_outline`（列文件符号大纲）、`get_diagnostics`（读 IDE 对指定文件的编译诊断）——
六个 risk 为 `read`；`write_file`（整文件覆盖）risk 为 `write`，做事方式见 §4.2；
`run_terminal`（跑一条命令）risk 为 `execute`，做事方式见 §4.7。
两个符号工具依赖 L1 代码索引，见 §4.5；
`get_diagnostics` 依赖壳实现 `diagnostics/get`，见 §4.6。

`write_file` 只接受**整文件内容**，不接受补丁：整文件才可能算出可信 diff、
才可能回滚、才能和 `baseVersion` 对上。

## 3. 判定顺序（`PermissionEngine.evaluate`）

顺序即优先级，改动顺序等于改动安全语义：

| # | 条件 | 结果 |
|---|---|---|
| ⓪ | 企业策略禁用该工具、禁用当前模式，或 `allowTerminal=false` 时调用 `run_terminal` | **deny** `policy:tool` / `policy:mode`（策略只收紧，不能放宽后续硬规则） |
| ① | 路径逃逸工作区根（`..`、绝对路径越界、`/repo-evil` 这类前缀陷阱） | **deny** `path-escape` |
| ①′ | 敏感路径：`.env*`、私钥、凭据目录、`.git`/`.ssh` 等（见 §3.1） | **deny** `sensitive:*`（yolo 与审批都不能放行） |
| ①″ | `paths` 数组中任一诊断路径逃出工作区 | **deny** `path-escape` |
| ①‴ | 终端 `cwd` 逃出工作区根（含相对/绝对写法、符号链接逃逸、目录不存在） | **deny** `cwd-escape` |
| ② | 终端命令命中黑名单（`rm -rf /`、`git reset --hard`、`curl … \| sh` …），或静态扫描直接引用敏感路径（含引号/转义/大括号/隐藏 glob 变体） | **deny** `command:*` / `command:sensitive-path` |
| ③ | 写入 `.git/` 内任何位置 | **deny** `write:git-internals`（敏感路径规则已更早拦截） |
| ③′ | Agent 写入工作区 `.vibecoding/policy.json` 或壳传入的实际策略文件路径 | **deny** `policy:file-write`（用户/管理员仍可编辑） |
| ④ | `destructive` | **ask**（`forceAskReason`，mode 不参与判断） |
| ⑤ | 仍需询问的目标：`.github/workflows/*`、lockfile | **ask**（yolo 也要问） |
| ⑥ | `plan` 模式下非只读操作 | **deny** `plan-mode` |
| ⑥′ | `run_terminal`（risk `execute`）：即使 `yolo` 或本轮已放行，也逐条询问 | **ask**（`forceAskReason`） |
| ⑦ | 本轮已"同类放行"（`approveTurn`，键为 `tool:risk`；终端不参与） | **allow** |
| ⑧ | 只读 / `yolo` 下非 destructive | **allow**；其余 **ask** |

两条不可绕过的性质：

- `destructive` 的询问**不受 `approveTurn` 影响**（`approveForTurn` 里直接 return）
- 终端 `execute` 的询问**不受 `yolo` 与 `approveTurn` 影响**：终端能读写任意文件，
  批一次只能用于这一条命令；没有审批通道时拒绝执行
- 换轮**立即**清空上一轮的批量放行——`evaluate` 里比较 `turnId`，而不是等到下次放行才清。
  这个 bug 是测试先抓到的：旧的实现里上一轮的放行会悄悄延续到下一轮

### 3.1 敏感路径硬拒绝（在所有审批与 mode 之前）

策略在 `packages/protocol/src/sensitive-paths.ts` 里集中定义，Core、MCP、VS Code 壳、JetBrains 壳共用
同一组规则（Kotlin 逐条镜像，双方测试用同一组代表性路径防漂移）。**默认拒绝**，只看路径、不嗅探内容：

- 目录段：`.git`、`.hg`、`.svn`、`.ssh`、`.aws`、`.azure`、`.gnupg`、`.kube`、`.docker`、`.terraform`、
  `.1password`、`.bitwarden`、`.password-store`、`.config/gcloud`、`.config/gh`
- 精确文件名：`.env`、`.envrc`、`.npmrc`、`.pypirc`、`.netrc`、`.git-credentials`、`.htpasswd`、`.pgpass`、
  `.my.cnf`、`credentials.json`、`secrets.json`、`auth.json`、`token.json`
- 后缀：`.pem`、`.key`、`.p12`、`.pfx`、`.jks`、`.keystore`、`.p8`、`.ppk`、`.kdbx`
- 模式（大小写不敏感）：`.env.*`、`id_rsa`/`id_dsa`/`id_ecdsa`/`id_ed25519`（含 `.pub`）、`service-account*.json`

覆盖范围：

- Core 权限引擎：`args.path`、`args.cwd`、`args.paths` 统一判 `deny`；`ToolLayer` 在生成写入 diff **之前**
  先做权限预检，因此拒绝时不会先 `fs/stat`/`fs/read` 敏感文件；终端命令用共享的静态扫描器识别直接敏感路径
  （引号/转义/相邻引号拼接、`=` 右侧、简单大括号展开、隐藏 glob、`id_*`），命中即拒绝
- Core 编辑器网关：`stat/read/write/list/glob/search` 输入与 `diagnostics` 路径拒绝；列表/检索结果再过滤
- Core 上下文：活动文件/选区、`@` 引用与 `@folder` 不采集敏感路径；索引：发现阶段过滤、单文件读写拒绝、
  旧缓存/存档中的敏感条目在刷新/恢复时清除且不读内容
- MCP server：路径词法校验 + realpath/最近父目录 realpath 校验，读取/列目录/检索/写入与符号链接均拒绝
- VS Code 壳：`coreClient.ts` 对每个 `request/editor` 操作做词法路径 + realpath/最近父目录 realpath 检查，
  `fileOps.ts` 在隐藏/忽略/条数计数前过滤，自动上下文遇到敏感活动文件返回空
- JetBrains 壳：`EditorGateway` 按工作区根规范化并检查真实路径；`FileOps` 过滤并跳过符号链接；
  `PromptContext` 不采集敏感活动文件
- 回滚点：两端快照都带敏感 glob exclude，未保存缓冲区与旧快照回滚路径再按规则过滤，
  防止 `git add -A` 把未忽略的 `.env`/私钥复制进 globalStorage，或旧快照把敏感文件写回

**终端加固边界必须说清**：终端仍不是沙箱。静态扫描能拦住直接引用与常见字面变体，但不支持变量拼接、
base64/编码、别名、shell 函数、脚本或外部程序间接读取；子进程环境会按变量名去掉 token/secret/password
等凭据变量（不检查值，也不能阻止命令读取磁盘上的凭据文件）；输出先做常见凭据模式与已知敏感值脱敏，再做有界/展示截断；
脱敏不是 DLP，不覆盖任意编码、自定义格式或分片输出，也不保证识别磁盘文件里的所有秘密；
`cwd` 在词法检查后解析 realpath/规范路径，拒绝软链接逃逸和不存在目录，但检查与启动之间仍有 TOCTOU 窗口。
路径规则是保守黑名单，不是内容扫描器，也不覆盖任意自定义凭据目录；`.env.example` 也会被一并拒绝。
用户在 IDE 里手动打开/编辑这些文件不受限制——限制的是 Agent/MCP 的访问面。

### 3.2 企业集中策略文件（M3）

策略模型、严格 schema 与工具/模式过滤函数在 `packages/protocol/src/index.ts`（`Policy`、`effectivePolicyModes`、
`effectivePolicyTools`、`policyAllowsTool`、`summarizePolicy`），壳负责读文件并把已校验的策略传给 Core；
**Core 不访问文件系统**，只做裁决。

- **定位**：`VIBECODING_POLICY_FILE` 优先（绝对路径，或相对第一个工作区根），否则第一个工作区的
  `.vibecoding/policy.json`。只应用一份文件，不合并。显式文件缺失/非法/超过 1 MiB、默认文件非法时都报错并阻止启动（fail closed），不回退到"无策略"。
- **可限制项**：`allowedModes`、`allowedTools`、`allowTerminal`、`sensitivePaths`（路径段匹配，大小写与分隔符不敏感，叠加内置规则）；`version` 必须显式写 `1`，未知字段直接拒绝。
- **Core 裁决**：`session/create` 与 `session/load` 拒绝未授权模式；发给模型的工具定义按 `allowedTools`/`allowTerminal` 过滤；`PermissionEngine` 在路径/敏感/终端规则之前再次拒绝未授权工具与模式；策略敏感路径进入权限引擎、编辑器网关结果过滤、上下文构建、L1 索引枚举与终端命令静态扫描。
- **双端壳**：VS Code（`extensions/vscode/src/policy.ts`）与 JetBrains（`Policy.kt`）都按同样规则读取/校验，在 `initialize` 传 `policy`、`policySource` 与 `policyPath`；会话默认模式取策略允许的 `act` 或第一档。握手回显 `policy` 摘要。
- **策略文件保护**：权限引擎拒绝 Agent 写入 `.vibecoding/policy.json` 或壳传入的 `policyPath`；策略文件不在工作区内时还受路径围栏保护。
- **热更新**：VS Code（`watchPolicyFile`）、JetBrains（握手后定时任务）与 MCP server 轮询当前策略位置（500ms），文件变化后通过 `policy/update`（MCP 为 `McpServer.setPolicy`）立即替换 Core/服务内策略；后续模式校验、工具调用与工具定义使用新策略。非法更新保留上一份有效策略并输出明确错误；此前没有有效策略时降级为 `safeFallbackPolicy()`（`plan` + 读取类工具，禁终端）；默认策略文件被删除时取消策略，显式环境变量文件缺失属于错误。Core 仍不读文件。
- **MCP server**：独立进程也读取同一份策略（`packages/mcp/src/policy.ts`，定位/校验规则与双端壳一致）。`tools/list` 只暴露策略允许的工具；`allowedModes` 仅含 `plan` 时即使 `--allow-write` 也不暴露 `write_file`；策略敏感路径进入读取/列目录/检索/写入检查与遍历过滤（策略追加路径只按工作区相对路径匹配，避免 macOS `/private/var` 等宿主机绝对路径误伤；内置硬规则仍检查绝对路径）；Agent 同样不能写入策略文件。加载失败时进程退出（fail closed）。MCP 无会话模式与终端，因此这两项按无操作处理。
- **VS Code 原生 Chat**：策略生效时 `VibecodingLanguageModelProvider` 不再列出 Vibecoding 模型，`provideLanguageModelChatResponse` 也直接拒绝，防止模型调用 VS Code 自己执行的写入/终端工具绕过 Core 裁决。其他模型若调用 `vibecoding_*` 只读工具，仍由 Core 按策略拒绝或允许。
- **验证边界**：热更新为 500ms 文件轮询而非文件系统事件推送，已有 Core e2e、VS Code 加载器与 MCP 真实子进程测试，JetBrains 仅有编译与既有纯逻辑检查；**没有在真 IDE 界面里手测热更新或错误提示**。VS Code 原生 Chat 隐藏逻辑只有纯函数断言与构建验证，没有在真 IDE 界面里确认；JetBrains/MCP 的真机手测未做。没有策略文件时行为与之前完全一致。

## 4. 失败关闭（fail closed）

`gateToolCall` 需要审批但**没有审批通道**（壳还没实现 `request/permission`）时，
直接 `deny`，理由写明"没有审批通道，已拒绝执行"。
宁可 Agent 卡住，也不能因为 UI 没接上就默默放行——那等于权限系统只存在于文档里。

`ToolLayer` 在判定为 deny 时**一次 IPC 都不发**（测试用假壳记账断言 `calls.length === 0`）；
权限预检先于写入 diff 准备，避免为了算 diff 先读敏感文件。
权限不是 UI 装饰，它是物理闸门。

用户审批选择 `edit`（改参数再执行）时，改后的参数**重新过一遍 `evaluate`**：
人点了同意也不跳过路径检查。连续改 3 次仍不通过则放弃（`approval-loop`）。

## 4.1 turn 循环（Agent 循环）怎么跑

```
用户消息 → 模型（带 tools） → 有 tool_calls 吗？
   ├─ 没有 → 这条回答就是最终答复，进历史，结束
   └─ 有   → 逐个执行（先过权限引擎）→ 结果回灌 → 再问模型 …（最多 12 步）
```

- 工具目录只从 `TOOL_CATALOG` 生成（`risk` 也只在那一处定义），
  Core 不做第二份"有哪些工具"的清单
- 带 `tool_calls` 的 assistant 消息与 `role: 'tool'` 的结果**都进会话历史**：
  少写一条，模型下一轮就看不到自己调过什么
- 请求体里 `assistant` 只调工具时 `content` 是 `null` 而不是 `''`（空串会改变部分端点的行为）
- 失败 / 被拒的结果也回灌给模型，并明确写成 `{error: 'denied', reason, ruleHits}`：
  模型看到"被拒绝"才会换做法，看到空字符串只会沉默地再试一次
- 未知工具名不执行、不发 IPC，直接回 `未知工具: xxx`
- **端点拒收 `tools` 时降级**：不少"OpenAI 兼容"端点收到 `tools` 直接回 400。
  这时不把整轮对话判死，而是关掉工具重问一次，并发一条 `error(INTERNAL)` 说明
  "本轮已降级为纯对话"。只在 400/422 且错误信息与 tool/function 相关时降级——
  500、超时、限流一律不降级，那些是真故障，降级只会把问题藏起来

三道刹车（缺一条就可能无限烧 token）：

| 刹车 | 位置 | 表现 |
|---|---|---|
| 步数上限 12 | `MAX_TOOL_STEPS` | `error(INTERNAL)` + `turnEnd(maxSteps)` |
| 同名同参重复 3 次 | `LOOP_REPEAT_LIMIT` | `error(LOOP_DETECTED)` + `turnEnd(loopDetected)` |
| 用户取消 | `session/cancel` | `turnEnd(cancelled)`，正在跑的流被 abort |

事件流：每次调用依次发 `toolCall` 的

```
pending → [awaitingApproval → approved] → running → done / denied / failed
```

方括号里那两步只在**真要问人**时出现。这个顺序是冒烟测试抓出来的真实 bug：
最早的实现先把 `running` 发出去、再发 `awaitingApproval`，UI 上会显示"执行中"
然后又跳回"等你批准"——状态机骗人，比不讲状态的 UI 更糟。
现在 `running` 由工具层在**真正开始执行**的那一刻回调（`onStart`），
`approved` 由审批判决返回后的回调（`onApproved`）触发，`pending` 才是最早的一帧。

## 4.2 写文件（`write_file`）怎么保证不毁你的代码

一次写入的顺序是写死的，跳步就等于少了护栏：

1. **`fs/stat`**：文件不存在是正常场景（新建），是目录则直接失败（`write_file` 只写文件）
2. **`fs/read`**：读不到现状就没法算 diff，也就没法让人判断"这次改动对不对"
3. **乐观锁校验**：模型若自己带了 `baseVersion` 且与磁盘/缓冲区版本不符 → **直接失败**，
   提示"请重新读取后再写"，不弹审批。让模型拿旧版本猜新内容，只会生成一份谁也没看过的 diff
4. **算 diff**：`before` / `after` 全文 + 行数统计，随审批请求一起发出
5. **审批**（`risk: write`，`act` 模式必问）：UI 里 diff 是审批卡片的正文，
   同时壳会开一个原生的 diff 视图（`fs/previewDiff` 同一条路径）
6. **`fs/write` 带 `baseVersion` 落盘**：壳在落盘前**重新**校验版本，
   期间被人改过就返回 `conflict: true`，Core 转成失败并让模型重读
7. 沿用原文件的换行风格（`eol`），不把 CRLF 仓库改脏

几处刻意的取舍：

- `diffStats` **不做 LCS**：只裁公共前后缀数增删行，用于让人一眼看出改动规模。
  权威表示是 `before`/`after` 全文，壳拿它们渲染真正的 diff——不做半调子的"行级 diff"
- 审批里用户改参数（`decision: 'edit'`）后**重新过一遍** `evaluate`：
  允许改内容，但不允许借"改参数"把路径改到工作区外
- 落盘走 `WorkspaceEdit`（文件已在编辑器里打开时）或 `workspace.fs.writeFile`，
  前者进 IDE undo 栈，用户一次 Ctrl+Z 就能回滚

## 4.3 回滚点（checkpoint）

**谁做**：Core 决策"什么时候该记"，壳做"怎么记"（VS Code `extensions/vscode/src/checkpoints.ts`，
JetBrains `CheckpointStore.kt` + `IdeCheckpointHost.kt`）。Core 不碰文件系统，git 只在壳里跑。

**影子仓库**：`gitDir = <globalStorage>/checkpoints/<sha256(工作区根) 前16位>`，
每次操作都显式 `--git-dir ... --work-tree <工作区根>`。因此：

- **影子仓库位置**：VS Code 在 `<globalStorage>/checkpoints/<sha256 前16位>`；JetBrains 在 IDE 系统目录
  `<system>/vibecoding/checkpoints/<sha256 前16位>`。
- **不碰用户的 `.git`**：不建分支、不改 HEAD、不依赖用户 git 身份（用固定
  `identity` 环境变量 + `git commit-tree`）；测试里断言了用户仓库的 HEAD 与 reflog 不变
- 影子仓库若被配到工作区内部（`globalStorage` 在仓库里就会这样），`git add` 会显式
  排除它自己，否则 `write-tree` 会报 `invalid object ...hooks/applypatch-msg.sample`
- 关掉 `core.autocrlf`：否则内容比对被换行转换弄脏
- **敏感文件不进快照**：`git add -A` 带 `:(exclude,glob)...` 排除敏感目录/文件；未保存缓冲区与旧快照回滚也按同一规则过滤，绝不把 `.env`/私钥复制进 globalStorage 或写回工作区

**两次提交**：`refs/vibecoding/before/<turnId>-<毫秒>`（动手之前）与
`refs/vibecoding/after/<同一 id>`（`settle` 时补记）。只有 before 一份是不够的：
回滚时要判断"现在的文件内容还是 Agent 写完时的样子吗"，没有 after 就无法判断。

**时序**（Core 侧 `TurnCheckpoint`）：

| 时刻 | 行为 |
|---|---|
| 本轮第一次**会改文件**的工具（`ToolSpec.mutates`）调用前 | `checkpoint/create`，并推 `checkpoint` 事件 |
| 建快照失败 | **整次写入被放弃**，模型收到"无法建立回滚点，已阻止本轮写入"（fail closed），不发 `fs/write` |
| 同一轮后续写 | 复用同一份快照（并发写入共享同一个 promise，不会各建一份） |
| 本轮结束（含被取消） | `checkpoint/settle`；失败只回报一句原因，不把已经写好的文件判为失败 |

**回滚**（`checkpoint/restore`，默认 `strategy: 'merge'`）：

1. 只处理这份快照 `before → after` 涉及的文件——Agent 没碰过的文件谁也无权替用户改
2. 当前内容 == `after` 的快照内容 ⇒ 视为"没人动过"，直接恢复成 `before`
3. 当前内容 ≠ `after`（用户手改过），或快照没 `settle` ⇒ 进 `conflicts`，**不覆盖**
4. `strategy: 'hard'` 才无条件覆盖；VS Code 面板的命令只用 `merge`
5. `before` 里不存在的文件（Agent 新建的）→ 回滚时删除；VS Code 删除走回收站，JetBrains 走 VFS/IDE 删除
6. 二进制文件不通过文本通道恢复：即使 `hard` 也只报冲突（`<二进制文件>` / `<回滚点不直接恢复二进制文件>`）
7. JetBrains 快照额外把 `FileDocumentManager.unsavedDocuments` 的内容覆盖进影子 index，**不会替用户保存**；
   回滚已打开文件进 undo 栈，未打开文件经 VFS 写回

## 4.5 代码索引与 `find_symbol` / `file_outline`

索引分两层：**L1 始终可用（词法切块 + BM25）**；**L2 可选（embedding + 向量余弦）**，只有显式配置
`embeddingModel` 才启用。`capabilities.semanticIndex=true` 只表示 Core 支持 L2，不代表已配置或已有向量；
未配置时不会发起任何 embedding 请求，行为与 L1 相同。

L1 链路：`find_symbol` → 索引没建就先建（有 `storage` 能力时先读 `index_l1_v1` 并逐文件用 `fs/stat.version` 校准）
→ 需要重建时 `fs/glob` 用一次花括号枚举源码扩展名（`**/*.{ts,tsx,...,scala}`）
→ 并发 `fs/read`（8 路，单文件 >200KB 跳过，最多 400 个文件）→ `chunker` 切符号块
→ `tokenize` + BM25 建倒排 → 名称加权排序（全等 +6 / 前缀 +3 / 包含 +1.5 / 全部查询词都在名字里 +2）。
`write_file` 成功后刷新该文件；两端壳在用户编辑文档后经 `editor/changed`（300ms 防抖）通知 Core 刷新，
VS Code 的 `fs/read`/`fs/stat` 优先使用打开缓冲区（含未保存内容）。

L2 链路：在提供方设置里填 embedding 模型（VS Code `vibecoding.embeddingModel`，JetBrains「语义索引模型」；
留空清除并关闭 L2）。Core 复用该提供方的 baseUrl/apiKey 调 OpenAI 兼容 `/embeddings`，不新增独立密钥；
云提供方缺 key 会在配置状态里报错并降级，本地/自建端点允许无 key。首次检索/构建时按缺失符号补算向量
（每批 32 个、单次最多 2000 个符号，单块输入最多 8000 字符），按文件版本存入独立存档 `index_l2_v1`
（provider、端点指纹、模型、维度、文件版本；base64 小端 Float32）。检索时 BM25 与余弦相似度混合排序，
`find_symbol` 返回 `mode: keyword|hybrid`、`semantic` 统计和两路原始分；向量可以召回词法零命中的候选。
查询向量失败、无向量、未配置或配置错误都退回 L1（`mode: keyword`），错误只记 `semantic.error`，不抛给 Agent。
provider/模型/端点变化、向量维度变化或文件刷新/删除会淘汰旧向量；损坏、旧版或元数据不符的向量存档整体丢弃重建。
缓存读写失败只记 stderr，不阻断索引与对话；未声明 `storage` 的壳只把向量放内存。

必须诚实说明的边界：

1. **没有真解析器**：用正则认声明，花括号配对算块结尾。字符串/注释里的 `{` `}` 会把块切歪；
   一行写多个声明只会认出第一个；`export default () => {}` 这类匿名导出认不出名字。
2. **可能不全**：`fs/glob` 被 `limit` 截断或文件数超 `maxFiles` 时，
   工具结果里 `index.truncated` 为 `true`（不假装搜过全仓）；单文件超 `maxFileBytes` 计入 `skippedLarge`。
   语义向量也只覆盖已索引且未超过 `maxEmbeddingChunks` 的符号，未生成向量计入 `semantic.pending`。
3. **缓存会落盘，但只是加速**：壳声明 `capabilities.storage: true` 时，L1 存档为版本化 JSON `index_l1_v1`（v1）
   经 `storage/write` 写入；启动/首次使用时恢复，用 `fs/stat.version` 逐文件校准（版本未变的文件不再由 Core `fs/read` 和重新切块，
   变更的补读，消失的移除；壳计算版本时仍可能读取内容——VS Code 磁盘文件算 sha1，JetBrains 对可见文本算哈希）。
   缺失、损坏或版本不符的缓存被丢弃并重建；缓存读写失败只记 stderr，不阻断索引与对话。
   没有声明 storage 的壳仍只在内存里建索引。向量存档 `index_l2_v1` 同样只经壳存储，单独落盘，
   不会因更换 embedding 配置而连同 L1 缓存一起作废。
4. **L2 已完成本地真实模型端到端实测，但未测云端服务**：单测/e2e 仍连本地假 `/embeddings` 端点保证 CI 独立；
   另用本地 fastembed `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2`（384 维）经真实 HTTP `/embeddings`
   跑通 Core：171 文件/1250 符号冷建 22.6s、重启复用 0.11s、断连时构建成功并降级 L1；10 条中文语义查询
   top1 2、top5 3、MRR 0.22（L1 为 0/0），效果有限，不能当作通用语义检索质量保证。没有云端 embedding 服务的
   计费/限流数据，也没有大仓库实测。Anthropic 原生端点不提供 `/embeddings`，配置后会失败并降级 L1；需要提供方
   或自建网关真正兼容 OpenAI embeddings 接口。**API key 不会进入 L1/L2 存档，网络/HTTP 错误中的 key 会被擦除后再报告**。

壳侧的 `fs/glob` / `fs/search` 都先在自己的遍历阶段应用 `.gitignore`，再应用 glob 上限（见 §5.1）：
两端都读根与嵌套 `.gitignore`，支持 `!`、目录规则、锚定、`**`/`*`/`?` 与常见字符类，并跳过
`.git` 及常见依赖/构建目录。明确不支持全局 gitignore、`.git/info/exclude` 与 IDE exclusion；
被忽略目录不再下钻，所以不能把忽略目录里的单个文件用 `!` 捞回来。VS Code 侧不再沿用
`files.exclude` / `search.exclude` 语义，改用与 JetBrains 一致、可测试的规则。

## 4.6 诊断回灌（`get_diagnostics` / 写完自动查一次）

Agent 最大的失败模式不是"不会改"，而是**改完不验证**：模型写完一段自认为对的代码就宣布完成，
而 IDE 那边早就标红了。这一节就是补这个洞。

两条入口，都是 read 风险（不弹审批）：

1. **工具** `get_diagnostics{paths[], minSeverity='error', limit=50}`：
   模型自己想查时用。`paths` 必填（1–50 个），**故意不提供"全工作区诊断"**——
   IDEA 的全量高亮代价高、两个 IDE 的"全仓有多少警告"口径也不一致，
   而这对自纠没有价值：模型只该关心自己刚动过的那几个文件。
2. **写完自动回灌**：壳在握手时声明 `capabilities.diagnostics: true` 时，
   `write_file` 成功后 Core 会立刻对**刚写的那个文件**发一次 `diagnostics/get`，
   把 `errors / warnings / items(≤5) / analyzed / truncated` 挂在写入结果里。
   壳没声明这个能力时**根本不发**这次 IPC（`ToolLayer` 的 `autoDiagnostics` 选项）。
   查诊断失败**不会**让写入变成失败——结果是 `{unavailable: '...'}`，写还是写成了。

过滤与截断都在 Core 做（`severityRank`：error>warning>info>hint），
壳只负责"如实交出它看到的全部诊断"，两端不各写一份排序规则。
严重级排序 + 路径 + 行号排序，`limit` 截断时 `truncated: true`。

**一条不能含糊的语义**：`analyzed` 是壳真正分析成功的文件数。
`analyzed === 0` 时工具结果里带明确提示"IDE 没能分析这些文件，不要据此认为没有错误"，
而不是给模型一个空数组让它以为万事大吉。两个壳的行为：
- VS Code：`openTextDocument` 打不开就跳过且不计入 `analyzed`；打开后最多 3×150ms 轮询
  `languages.getDiagnostics` 等服务出结果（有界等待，不 sleep 到天荒地老）
- JetBrains：`DaemonCodeAnalyzerImpl.getHighlights`，拿不到高亮时**最多** `restart(vf)` 一次再读一次，
  不等待；未分析到的文件走日志 notes

已知边界（别当成已解决）：
- 刚写完立刻查，可能拿到**旧的高亮**（后台 daemon 还没重跑）。有界等待是有意的取舍：
  宁可返回"这次没看到错误"加上时间语义，也不阻塞 Agent 10 秒
- 协议只有单点 `line/column`：多行问题只报起始位置，没有区间长度
- `source`/`code` 是尽力而为：VS Code 给扩展名/工具 id，JetBrains 的 `code` 取 `getInspectionToolId()`，
  非 Java/Kotlin 语言可能为空

## 4.7 跑命令（`run_terminal`）

Agent 要能自己跑测试/构建/类型检查，否则"我改完了"永远只是自称。这一节是 1.2 的最后一块。

**契约**：`run_terminal{command, cwd?, timeoutMs?, maxOutputBytes?}`，risk `execute`。
Core 只发 `terminal/run`，进程起在壳那边（Core 不许 `child_process`，`pnpm plain:check` 拦着）。
`cwd` 默认工作区根；词法越界在**权限引擎**里就 deny `cwd-escape`，一条 IPC 都不发；
壳侧还会解析 realpath/规范路径，软链接逃逸或目录不存在同样拒绝。

**审批**：`run_terminal` 在任何模式下都逐条询问（`yolo` 与本轮批量放行都不能跳过），
批一次只给这一条命令。`plan` 模式直接 deny。命中命令黑名单（`rm -rf /`、
`git reset --hard`、`curl | sh` …）或静态扫描到敏感路径是直接**拒绝**而不是询问——这类没有
"再想想"的正当场景。没有审批通道时失败关闭。

**两个壳的进程管理**（各自一套，纯逻辑都拆出来单测）：

| | VS Code（`src/terminal.ts`） | JetBrains（`Terminal.kt` + `TerminalGateway.kt`） |
|---|---|---|
| shell | posix `/bin/sh -c`；win32 `ComSpec`/`cmd.exe /d /s /c` | 同左 |
| 环境变量 | 清洗掉凭据类变量后再交给子进程 | 清空继承环境后放入同一套清洗结果 |
| `cwd` | 词法 + realpath 边界检查，拒绝软链逃逸/不存在目录 | canonical path 边界检查，拒绝软链逃逸/不存在目录 |
| 命令预检 | Core 权限引擎 + 壳侧 `runTerminal` 各做一次静态敏感路径扫描 | Core 权限引擎 + `TerminalGateway` 各做一次 |
| stdin | `ignore`（没有 TTY，也不许挂等输入） | `PIPE` 后立刻 close |
| 读流 | `stdout`/`stderr` 分流，`close` 才收尾（尾行不丢） | 分流，各一个 daemon 线程（避免管道写满死锁） |
| 有界累积 | 每流上限 `maxOutputBytes*4`，超出停累积并 `truncated=true` | 同左（`BoundedSink`） |
| 超时 | 先 SIGTERM，宽限 2s 再 SIGKILL；`timedOut=true` | `destroy()` → 2s → `destroyForcibly()`；`timedOut=true` |
| 退出码 | 正常退出原样传；信号/超时/取消退出 `null` | 正常退出 `exitValue()`；超时/取消路径 `null` |
| 回合取消 | `terminal/cancel` 在请求注册表找到控制器，先 SIGTERM，宽限 2s 再 SIGKILL；已取消请求不 spawn | 读帧线程把 `terminal/cancel` 登记到对应 `terminalId`；worker 启动前已取消则不 spawn，运行中 `destroy()` 后宽限强杀 |
| `interactiveDetected` | **启发式**：超时且输出末尾像提示符，或命令是裸交互程序 | 同左（各自实现，断言各自钉住） |

**输出脱敏先于截断**：壳侧在返回 `terminal/run` 前，用原始环境里敏感变量（按变量名识别）的非空值作为已知秘密，对
stdout/stderr 做字面替换；Core 收到后再按常见凭据形态脱敏（Private Key 块、URL 密码、`Authorization`/`Proxy-Authorization`、
`Bearer`、`password=`/`api_key=`/`token=` 等键值、JWT、`sk-`/`ghp_`/`xoxb-` 等常见 token 前缀），并把当前配置的模型服务商
API key 加入已知秘密；壳侧只有在能拿到原始环境值时才做值替换，Core 侧负责模式与模型密钥兜底。先脱敏再截断，
避免截断边界把凭据模式切成半截；命中时结果带 `redacted: true` 与说明，不命中不误标。脱敏**不是 DLP**：只覆盖列出的常见形态，
不解析/解码任意格式，不检测编码、分片或磁盘文件内容；已知值长度不足 8 的不参与替换，避免误伤普通短文本。

**展示级截断在 Core 做**（`terminal-output.ts`）：头 25% + 尾 75%，中间插一行
`… [输出被截断，中间省略 N 字节] …`。理由是两个壳各写一份截断迟早会截出不同内容；
而只留头会丢掉报错（都在尾部），只留尾会丢掉"我在跑什么"。
截断标记自身也计进预算，所以输出**永远不超 `maxOutputBytes`**；
多字节字符按字节切且不留 `U+FFFD`。

**结果里的诚实字段**（会写进回灌给模型的结果）：
`exitCode`（`null` 就是拿不到，不是 0）、`ok`（仅当 `exitCode === 0` 且未取消）、
`timedOut`、`cancelled`、`interactiveDetected`、`truncated`、`redacted`、`stdoutBytes/stderrBytes`、`notes[]`——
超时会写"输出可能不完整"，信号终止会写"不要当成成功"，
取消会写"用户取消了这一轮，命令已被终止；输出可能不完整"，
看起来在等输入会写"改用非交互参数（-y/--yes/--no-pager）"，
发生脱敏会写"输出中的常见凭据/已知敏感值已脱敏；无法保证覆盖任意编码或自定义格式"。

已知边界（别当成已解决）：
- **没在真 IDE / 真项目里跑过**：只有纯逻辑单测 + 编译/打包证据
- 回合取消联动（`terminal/cancel` + 子进程终止）已在协议/Core/两端纯逻辑单测与 Kotlin 编译中覆盖，但**没在真 IDE 里点过取消按钮**；Windows 上取消的强杀行为也无真机数据
- `interactiveDetected` 是启发式，会漏报也会误报；不是 TTY 检测
- 命令**不进** IDE 的集成终端：用户看不到历史、拿不到集成终端的环境差异；
  JetBrains 侧终端命令在专用的单线程 worker 上执行，读帧循环不再被长命令占住；
  终端命令之间仍串行，避免并发堆积子进程
- JetBrains 输出按 UTF-8 解码，Windows 的 GBK 控制台输出会乱码；
  截断尾部可能落在多字节序列中间（此时 `truncated=true`，展示级截断在 Core 再做一次）
- Windows 的 `cmd` 转义只在单测里覆盖了形态，没在 Windows 真跑
- `cwd` 边界检查后到进程启动之间仍有 TOCTOU 窗口（软链接可在期间被替换），不是内核级隔离
- 静态命令扫描不支持变量拼接、编码、别名、shell 函数或外部程序间接读取；环境变量清洗只看名字；
  输出脱敏只覆盖常见凭据形态与已知敏感值，不是 DLP，无法保证覆盖任意编码/自定义格式；终端仍不是沙箱

## 4.4 审批往返的超时

`PermissionBroker` 给 `request/permission` 单独设了 5 分钟超时（`APPROVAL_TIMEOUT_MS`），
不套用 RPC 默认的 60s：这是等一个真人看代码。超时、壳崩、返回结构不合法、
`requestId` 对不上——**四种情况一律拒绝**。最后一条尤其重要：
把"另一个请求的同意"当成本次同意，等于没有审批。

## 5. 还没做的事（不要当成已完成）

- ❌ **JetBrains 侧的审批弹窗与写入没有在真实 IDE 里人手点击过**：
  能证明的是 ① 全量 Kotlin 编译通过（对真实 IDEA jar）② `gradle buildPlugin` 打包成功
  ③ 版本号口径 / 换行归一 / 乐观锁 / diff 预览 / 审批策略都有断言（17 例）。
  **不能**证明的是弹窗在真机上布局好看、`WriteCommandAction` 在真工程里确实进了 undo 栈
- ❌ **JetBrains 侧写入只改缓冲区，不替你保存**：写完后文件在 IDEA 里是脏的，
  什么时候落盘由用户决定（这是刻意的——IDE 里替用户保存等于抢方向盘）
- ❌ **VS Code 审批卡片没做真机交互验证**：卡片渲染、按钮、改参数的 JSON 编辑框
  都是 webview 里的 DOM，冒烟测试只能验证"消息收发 + 决策结果"，
  不能验证"按钮点下去真的好看好用"
- ⚠️ **回滚双端都有，但仍有明确边界**：
  ① 只回滚 Agent 这一轮动过的文件，不是"整仓时间旅行"（不做 git reset，也不碰未跟踪文件之外的改动）；
  ② 冲突目前只能"报告出来让你自己处理"，没有逐文件挑拣的 UI；
  ③ 二进制文件不直接恢复，即使 `hard` 也只报冲突；
  ④ VS Code 回滚在冒烟里用真 git 验证；JetBrains 底层经 15 项真 git 断言 + 隔离 IDEA 自动链路 14 项验证，
     但**回滚命令/菜单没有真机 IDE 里的人手点击验证**
- ⚠️ `approveTurn`（本轮同类都放行）在 VS Code 面板里可用，但**没有测试覆盖它的持续效果**：
  测试只证明"这条决策被正确转成 `PermissionDecision`"，
  "下一次同类调用真的不再问人"由 Core 侧 `permission.test.ts` 覆盖
- ⚠️ **内联指令（M3）没有真 IDE/真模型手测**：Core `inline/edit` 用假模型 e2e 验证“只返回选区替换文本、不建会话、不调工具”，两端壳只有请求构造/EOL/版本保护纯逻辑断言；VS Code diff 确认框与 JetBrains 模态预览框未人工点击，预览期间用户改选区不做额外锁定（文档未变时仍替换原选区）
- ⚠️ e2e 只覆盖 Core ↔ 假壳 ↔ 假模型；**真 IDE + 真模型下的写文件尚未验证**
- ⚠️ **诊断回灌没有真机验证**：两端壳的取数都只验证了"纯逻辑单测 + 编译/打包通过"，
  没有在真项目里跑过一次真实的 `diagnostics/get`。轮询窗口（VS Code 3×150ms）、
  IDEA 的 daemon 时序是否够用**没有任何真实数据**；刚写完立刻查可能拿到旧高亮（见 §4.6）
- ⚠️ **敏感路径拒绝不是终端沙箱**：Core 只对命令行中直接出现的敏感路径 token 做尽力扫描；脚本、变量展开、
  别名或外部程序间接读取不会被拦截。规则是保守路径黑名单，不做内容嗅探，也不覆盖任意自定义凭据路径；
  用户在 IDE 里手动打开/编辑敏感文件仍不受限制（见 §3.1）
- ⚠️ 两端 `.gitignore` 只是工作区最小实现：不支持全局 gitignore、`.git/info/exclude`、IDE exclusion，也不支持在被忽略目录内用 `!` 捞回文件（见 §5.1）
- ⚠️ **代码索引默认是词法层，L2 语义检索需要额外配置且效果有限**：未配置 embedding 模型时
  同义词、自然语言问句（"哪里在扣款"）命中率靠关键词；配置后也要提供方端点真的兼容
  OpenAI `/embeddings`，失败时降级 L1。已用本地真实模型实测（1250 符号冷建 22.6s、重启 0.11s、断连降级 L1），
  但 10 条中文语义查询仅 top1 2、top5 3；没有云端计费/限流数据，也没有真解析器，注释/字符串里的花括号会切歪（见 §4.5）
- ⚠️ 索引缓存按工作区经壳存储隔离，但没有跨进程锁：多窗口同仓库会各建一份内存索引，
  缓存为整份存档、后写者覆盖先写者；编辑后的写入延后 1 秒合并，构建与 shutdown 会 flush。
  下次加载会按 `fs/stat.version` 校准，因此旧窗口的陈旧存档不会永久覆盖新内容；但窗口同时打开时
  没有跨窗口实时失效，仍靠各自壳的 `editor/changed` 刷新，没有文件系统 watcher。未声明 storage 的壳
  不落盘；JetBrains 的编辑监听目前只有编译验证，**未在真 IDEA 中人工验证编辑后的自动刷新**
  （VS Code 冒烟已覆盖未保存 buffer 场景）
- ⚠️ `indexStatus` 覆盖扫描与向量生成阶段（scanning/embedding/ready/failed），没有百分比与剩余时间；`index/status` 方法仍未注册
- ⚠️ 索引的真实工程压力（几十万行、几万文件）**没有实测**：`maxFiles=400` 是保守默认值

## 5.1 壳侧实现（`fs/list` / `fs/search` / `request/permission`）

| | VS Code | JetBrains |
|---|---|---|
| 列目录 | `workspace.fs.readDirectory` + 自写递归 | `java.io.File.listFiles` + 自写递归 |
| 检索候选 | 自写递归，读根/嵌套 `.gitignore` + 内置跳过目录；敏感路径在隐藏/忽略/计数前排除，普通隐藏文件仍可搜 | 自写递归，读根/嵌套 `.gitignore` + 内置跳过目录；敏感路径在隐藏/忽略/计数前排除，普通隐藏文件仍可搜；跳过符号链接 |
| 文件枚举 `fs/glob` | 自写遍历，读根/嵌套 `.gitignore` + 内置跳过目录，支持 `**`/`*`/`?`/花括号；`\` 归一成 `/`，去重排序；大小写敏感 | 自写 glob（`**`/`*`/`?`/花括号，大小写不敏感，跳过 `node_modules`/`build`/`dist`/`.gradle`/`.idea`/`vendor`/`target` 与点开头目录）；**截断时返回的是遍历序前缀，不是全局字典序前 N** |
| `request/permission` | 面板审批卡片（允许一次 / 本轮同类都允许 / 改参数 / 拒绝），面板不可见时回落原生 modal；`read` 自动放行 | 原生 `DialogWrapper` 弹窗（同上四选一，带 diff 预览）；`read` 自动放行，弹窗起不来时 fail closed |
| `fs/write` | ✅ `WorkspaceEdit` 或 `writeFile` + `baseVersion` 校验 + `conflict` | ✅ `Document.setText` + `WriteCommandAction`（进 undo 栈），`appliedVia: "psi"`，版本口径 `sha256:<hex>` |
| `checkpoint/*` | ✅ 影子 git 仓库：`create` / `settle` / `list` / `restore`（命令「回滚到某个版本」） | ✅ 影子仓库在 IDE 系统目录；快照覆盖未保存缓冲区，回滚已打开文件进 undo 栈、未打开走 VFS；菜单「回滚到某个版本…」；二进制文件只报冲突 |
| 逻辑单测 | `extensions/vscode/test/file-ops.test.mjs`（17 例，真实临时目录宿主；`pnpm --filter vibecoding-vscode test` 共 74 例） | `extensions/jetbrains/tools/FileOpsCheck.kt`（27 项，真实临时目录，含敏感路径与符号链接） |
| 写/审批逻辑单测 | `extensions/vscode/test/*.test.mjs`（含乐观锁与冲突） | `extensions/jetbrains/tools/WritePlanCheck.kt`（17 例：版本口径、换行归一、乐观锁、diff 预览、审批策略）；`tools/CheckpointCheck.kt`（15 例真 git 回滚点断言，含敏感文件排除与旧快照过滤） |
| 命令 | `pnpm --filter vibecoding-vscode test` | `bash scripts/check-file-ops.sh`、`bash scripts/check-write-plan.sh`、`bash scripts/check-checkpoints.sh`（`pnpm check:jb` 内含） |

两端刻意保持的行为约定：

- 列目录/检索/glob：敏感路径永不返回（`includeHidden` 也不）；普通隐藏文件在 `includeHidden`/grep 语义下仍可见；
- 列目录：目录排在文件前；`.git` / `.hg` / `.svn` **永不展开**（`includeHidden` 也不）；
  隐藏项默认跳过但计入 `hiddenSkipped`；到 `limit` 截断并置 `truncated`
- 检索：按 grep 语义**会**命中普通隐藏文件（如 `.github`），但敏感路径（含 `.env`）一律排除；
  跳过二进制（头部含 NUL）、单文件 >2MB 跳过、最多扫 2000 个文件；
  行号与列号从 1 开始；正则写错直接报错，不静默返回空
- 上限写死在同一组常量里（VS Code 侧 `fileOps.ts`，JetBrains 侧 `FileOps.kt`），
  协议里的 `limit` / `maxResults` 只在这组上限**之内**生效

## 6. 测试

- `packages/core/test/checkpoint.test.ts`（8 例）：一轮只建一份快照（并发也只建一份）、
  建不出来抛 `CheckpointError` 且允许重试、壳没声明能力时什么都不做、没建过快照不 settle、
  settle 失败只回报原因不抛
- `extensions/vscode/test/checkpoints.test.mjs`（11 例，真 git + 真临时目录）：
  Agent 写完能回滚、用户手改后只报冲突不覆盖、`hard` 才覆盖、只动快照涉及的文件、
  新建/删除文件的回滚、`list` 顺序与 `settled` 标记、未 settle 时一切当冲突、
  **用户自己的 `.git` 完全不受影响**、`.vibecoding` 与影子仓库自己被排除、空工作区不报错
- `packages/core/test/index.test.ts`（23 例）：标识符切分、BM25 排序与增量删除不发散、
  切块行号与嵌套花括号、Python 缩进、Kotlin/TS 多声明、`CodeIndex` 构建/名称加权/kind 与 path 过滤/
  `ensureBuilt` 只建一次/单文件增量刷新/文件被删/`maxFiles` 截断标记/进度阶段/未索引文件现读/读失败跳过
- `packages/core/test/e2e.test.ts`（23 例，真子进程 + 真 SSE + 假壳）：其中 10 例专测工具与索引——
  成功往返（含 `tools` 下发、`tool_calls` 分片拼接、`role:tool` 回灌、三态事件）、
  未知工具不执行也不发 IPC、原地打转触发 `loopDetected`、端点拒收 `tools` 时降级为纯对话、
  **写文件走完整审批往返**（`fs/stat` → `fs/read` → `request/permission`（带 diff）→
  `fs/write`（带 `baseVersion`）→ 结果回灌）、**用户拒绝时全程没有一次 `fs/write`**、
  **写之前先 `checkpoint/create`、写完 `checkpoint/settle`、并推 `checkpoint` 事件**、
  **建不出快照时连 `fs/write` 都不发**（模型收到"已阻止本轮写入"）、
  **`find_symbol` 先发 `fs/glob`+`fs/read` 建索引、推 `indexStatus`（scanning→ready）、
  再把带文件与行号的命中回灌给模型**、
  **`get_diagnostics` 把 IDE 的错误带回模型，`minSeverity` 过滤生效（hint 不出现）、
  写完之后自动补一次 `diagnostics/get`（只查刚写的那个文件）**
- `packages/core/test/permission-broker.test.ts`（6 例）：approve/approveTurn/edit 透传、
  超时/抛错拒绝、结构不合法拒绝、`requestId` 不匹配拒绝、5 分钟超时真的传下去
- `packages/core/test/permission.test.ts`（31 例）：路径逃逸、`.git` 写入、
  黑名单命令、destructive 硬约束、plan 模式、批量放行的作用域与失效
- `packages/core/test/terminal-output.test.ts`（10 例）：截断的头尾预算、永不超上限、
  多字节边界（中文/emoji 不留 `U+FFFD`）、正好等于上限不算截断、预算小于标记时退化只留尾
- `packages/core/test/tools.test.ts`（36 例）：只读三件套经壳执行、参数非法不发 IPC、
  deny 时不发 IPC、无审批通道失败关闭、approve/deny/approveTurn/edit 四种决策、审批循环上限；
  以及 `write_file` 的护栏：审批请求里必须带 diff、拒绝时零落盘、
  审批期间被改则失败并让模型重读、模型自带的过期 `baseVersion` 直接失败、
  新建文件的 `sha1:missing` 开锁、目标是目录则不进审批、`plan` 模式不问人直接拒、`.git/` 硬拒；
  诊断相关 7 例：默认只要 error 并按严重级排序、`minSeverity` 放行警告、
  `limit` 截断如实置 `truncated`、`analyzed=0` 明确提示"别当成没有错误"、
  `paths` 为空直接失败且不发 IPC、写完自动回灌带上 errors/warnings、
  未声明能力时完全不发 `diagnostics/get`、诊断查询抛错不影响写入成功
- `packages/protocol/src/framing.test.ts`：新 op 的默认值与边界、工具入参 schema
- `extensions/vscode/test/file-ops.test.mjs`（17 例）与
  `extensions/jetbrains/tools/FileOpsCheck.kt`（23 例）：两端列目录/检索/glob 的真逻辑，含 `.gitignore` 与花括号
- `extensions/vscode/test/diagnostics.test.mjs`（12 例，假 host）与
  `extensions/jetbrains/tools/DiagnosticsCheck.kt`（11 例，纯 kotlinc 编译运行）：
  严重级映射、1-based 行列换算、`code` 三种形态归一、按严重级排序、超限截断与边界、
  打不开的文件跳过且不计入 `analyzed`、全失败返回空结果
- `extensions/vscode/test/approval.test.mjs`（7 例）：审批决策的纯逻辑——
  approve/approveTurn/deny/edit 转换、畸形 `edit.args`（数组/null/字符串/缺字段）一律落到 deny、
  `destructive` 与 `forceAskReason` 不提供批量放行、面板超时早于 broker 的 5 分钟
- `extensions/vscode/test/smoke.mjs`（冒烟，五轮真实链路，工作区是真临时目录、文件真落盘）：
  ①纯对话 ②读 ③写并被批准（断言审批卡片带真实 diff、落盘内容与路径、
  状态机 `pending → awaitingApproval → approved → running → done`、写之前建了回滚点）
  ④回滚命令（断言文件真的回到 Agent 动手前的内容）⑤写并被拒绝
  （断言零落盘、状态机停在 `denied`、没有 `running`）

Core 侧的测试只依赖假壳（`Peer` 桩），不需要真模型、不需要真 API key；
壳侧的两个单测用真实临时目录，不需要启动 IDE。
冒烟测试连的是**真的 Core 二进制**，但没有真 IDE 宿主、也没有真模型——
它证明"协议与接线"，不证明"按钮好看、真实模型听话"。
