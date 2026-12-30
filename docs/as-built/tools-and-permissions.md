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
用户手改过的文件只报冲突、不覆盖。证据是 11 例真 git 单测 + 冒烟里的真回滚。

JetBrains 侧现在也有写能力了：`request/permission` 弹原生审批框（允许一次 / 本轮同类都允许 /
改参数 / 拒绝，带 diff 预览），`fs/write` 走 `Document.setText` + `WriteCommandAction`，
**写入进 IDEA 的 undo 栈**，用户 Ctrl+Z 撤得回来。代价是它没有影子 git 仓库，
所以 JetBrains 如实声明 `capabilities.checkpoint = false`：那边**没有回滚点**，只能靠 undo。

## 2. 已经存在的代码

| 位置 | 内容 |
|---|---|
| `packages/protocol/src/index.ts` | `EditorOp`：`fs/list`、`fs/search`、`checkpoint/create\|settle\|list\|restore`；`CheckpointInfo`（含 `settled`）/ `CheckpointRestoreResult`；`ToolName` / `ToolSpec.mutates`；四个工具的参数 schema；事件 `checkpoint` |
| `packages/core/src/permission.ts` | `PermissionEngine`（纯函数式判定）、`normalizePath`、`resolveWorkspacePath` |
| `packages/core/src/tools.ts` | `TOOL_CATALOG`（4 个工具，risk 唯一来源）、`ToolLayer`、`gateToolCall`（审批循环）、`prepareWrite`（读现状算 diff + 乐观锁）、`diffStats` |
| `packages/core/src/editor-gateway.ts` | `fsList()` / `fsSearch()` 两个反向调用封装 |
| `packages/core/src/permission-broker.ts` | `PermissionBroker`：`request/permission` 往返，把壳的答复变成 `PermissionDecision` |
| `packages/core/src/checkpoint.ts` | `TurnCheckpoint`：一轮一份快照、首次写入前建、建不出来就阻断写入、结束补 settle |
| `extensions/vscode/src/checkpoints.ts` | `CheckpointStore`：影子仓库的 `create` / `settle` / `list` / `restore`（只调 git CLI） |
| `packages/core/src/server.ts` | turn 循环（工具调用、刹车、事件发射）、`request/permission` 接线、`checkpoint/*` 转发 |

四个工具：`read_file`（带行号切片、优先读未保存 buffer）、`list_dir`（尊重 IDE 忽略规则）、
`search_files`（字面量/正则 + glob 过滤）——三者 risk 为 `read`；
`write_file`（整文件覆盖）risk 为 `write`，做事方式见 §4.2。

`write_file` 只接受**整文件内容**，不接受补丁：整文件才可能算出可信 diff、
才可能回滚、才能和 `baseVersion` 对上。

## 3. 判定顺序（`PermissionEngine.evaluate`）

顺序即优先级，改动顺序等于改动安全语义：

| # | 条件 | 结果 |
|---|---|---|
| ① | 路径逃逸工作区根（`..`、绝对路径越界、`/repo-evil` 这类前缀陷阱） | **deny** `path-escape` |
| ② | 终端命令命中黑名单（`rm -rf /`、`git reset --hard`、`curl … \| sh` …） | **deny** `command:*` |
| ③ | 写入 `.git/` 内任何位置 | **deny** `write:git-internals` |
| ④ | `destructive` | **ask**（`forceAskReason`，mode 不参与判断） |
| ⑤ | 敏感目标：`.env*`、私钥、`.github/workflows/*`、lockfile | **ask**（yolo 也要问） |
| ⑥ | `plan` 模式下非只读操作 | **deny** `plan-mode` |
| ⑦ | 本轮已"同类放行"（`approveTurn`，键为 `tool:risk`） | **allow** |
| ⑧ | 只读 / `yolo` 下非 destructive | **allow**；其余 **ask** |

两条不可绕过的性质：

- `destructive` 的询问**不受 `approveTurn` 影响**（`approveForTurn` 里直接 return）
- 换轮**立即**清空上一轮的批量放行——`evaluate` 里比较 `turnId`，而不是等到下次放行才清。
  这个 bug 是测试先抓到的：旧的实现里上一轮的放行会悄悄延续到下一轮

## 4. 失败关闭（fail closed）

`gateToolCall` 需要审批但**没有审批通道**（壳还没实现 `request/permission`）时，
直接 `deny`，理由写明"没有审批通道，已拒绝执行"。
宁可 Agent 卡住，也不能因为 UI 没接上就默默放行——那等于权限系统只存在于文档里。

`ToolLayer` 在判定为 deny 时**一次 IPC 都不发**（测试用假壳记账断言 `calls.length === 0`）。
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

**谁做**：Core 决策"什么时候该记"，壳做"怎么记"（`extensions/vscode/src/checkpoints.ts`）。
Core 不碰文件系统，git 只在壳里跑。

**影子仓库**：`gitDir = <globalStorage>/checkpoints/<sha256(工作区根) 前16位>`，
每次操作都显式 `--git-dir ... --work-tree <工作区根>`。因此：

- **不碰用户的 `.git`**：不建分支、不改 HEAD、不依赖用户 git 身份（用固定
  `identity` 环境变量 + `git commit-tree`）；测试里断言了用户仓库的 HEAD 与 reflog 不变
- 影子仓库若被配到工作区内部（`globalStorage` 在仓库里就会这样），`git add` 会显式
  排除它自己，否则 `write-tree` 会报 `invalid object ...hooks/applypatch-msg.sample`
- 关掉 `core.autocrlf`：否则内容比对被换行转换弄脏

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
5. `before` 里不存在的文件（Agent 新建的）→ 回滚时删除；删除走回收站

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
- ⚠️ **回滚只在 VS Code 侧可用**，且有明确边界：
  ① 只回滚 Agent 这一轮动过的文件，不是"整仓时间旅行"（不做 git reset，也不碰未跟踪文件之外的改动）；
  ② 面板里的冲突目前只能"报告出来让你自己处理"，没有逐文件挑拣的 UI；
  ③ **JetBrains 侧没有回滚点**（如实声明 `checkpoint: false`）；
  ④ 回滚命令是通过真 git 验证的（冒烟里恢复成功），但**没有真机 IDE 里的人手点击验证**
- ⚠️ `approveTurn`（本轮同类都放行）在 VS Code 面板里可用，但**没有测试覆盖它的持续效果**：
  测试只证明"这条决策被正确转成 `PermissionDecision`"，
  "下一次同类调用真的不再问人"由 Core 侧 `permission.test.ts` 覆盖
- ⚠️ e2e 只覆盖 Core ↔ 假壳 ↔ 假模型；**真 IDE + 真模型下的写文件尚未验证**
- ⚠️ JetBrains 侧检索仍不读 ignore 规则（见 §5.1）

## 5.1 壳侧实现（`fs/list` / `fs/search` / `request/permission`）

| | VS Code | JetBrains |
|---|---|---|
| 列目录 | `workspace.fs.readDirectory` + 自写递归 | `java.io.File.listFiles` + 自写递归 |
| 检索候选 | `workspace.findFiles`（**尊重** `.gitignore` / `files.exclude` / `search.exclude`） | 自写递归（**不读** ignore 规则，这是已知缺口） |
| `request/permission` | 面板审批卡片（允许一次 / 本轮同类都允许 / 改参数 / 拒绝），面板不可见时回落原生 modal；`read` 自动放行 | 原生 `DialogWrapper` 弹窗（同上四选一，带 diff 预览）；`read` 自动放行，弹窗起不来时 fail closed |
| `fs/write` | ✅ `WorkspaceEdit` 或 `writeFile` + `baseVersion` 校验 + `conflict` | ✅ `Document.setText` + `WriteCommandAction`（进 undo 栈），`appliedVia: "psi"`，版本口径 `sha256:<hex>` |
| `checkpoint/*` | ✅ 影子 git 仓库：`create` / `settle` / `list` / `restore`（命令「回滚到某个版本」） | ❌ 未实现，握手时如实声明 `checkpoint: false` |
| 逻辑单测 | `extensions/vscode/test/file-ops.test.mjs`（12 例，真实临时目录） | `extensions/jetbrains/tools/FileOpsCheck.kt`（12 例，真实临时目录） |
| 写/审批逻辑单测 | `extensions/vscode/test/*.test.mjs`（含乐观锁与冲突） | `extensions/jetbrains/tools/WritePlanCheck.kt`（17 例：版本口径、换行归一、乐观锁、diff 预览、审批策略） |
| 命令 | `pnpm --filter vibecoding-vscode test` | `bash scripts/check-file-ops.sh`、`bash scripts/check-write-plan.sh`（`pnpm check:jb` 内含） |

两端刻意保持的行为约定：

- 列目录：目录排在文件前；`.git` / `.hg` / `.svn` **永不展开**（`includeHidden` 也不）；
  隐藏项默认跳过但计入 `hiddenSkipped`；到 `limit` 截断并置 `truncated`
- 检索：按 grep 语义**会**命中隐藏文件（搜 `.env`、`.github` 是常态）；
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
- `packages/core/test/e2e.test.ts`（21 例，真子进程 + 真 SSE + 假壳）：其中 8 例专测工具与回滚——
  成功往返（含 `tools` 下发、`tool_calls` 分片拼接、`role:tool` 回灌、三态事件）、
  未知工具不执行也不发 IPC、原地打转触发 `loopDetected`、端点拒收 `tools` 时降级为纯对话、
  **写文件走完整审批往返**（`fs/stat` → `fs/read` → `request/permission`（带 diff）→
  `fs/write`（带 `baseVersion`）→ 结果回灌）、**用户拒绝时全程没有一次 `fs/write`**、
  **写之前先 `checkpoint/create`、写完 `checkpoint/settle`、并推 `checkpoint` 事件**、
  **建不出快照时连 `fs/write` 都不发**（模型收到"已阻止本轮写入"）
- `packages/core/test/permission-broker.test.ts`（6 例）：approve/approveTurn/edit 透传、
  超时/抛错拒绝、结构不合法拒绝、`requestId` 不匹配拒绝、5 分钟超时真的传下去
- `packages/core/test/permission.test.ts`（31 例）：路径逃逸、`.git` 写入、
  黑名单命令、destructive 硬约束、plan 模式、批量放行的作用域与失效
- `packages/core/test/tools.test.ts`（20 例）：只读三件套经壳执行、参数非法不发 IPC、
  deny 时不发 IPC、无审批通道失败关闭、approve/deny/approveTurn/edit 四种决策、审批循环上限；
  以及 `write_file` 的护栏：审批请求里必须带 diff、拒绝时零落盘、
  审批期间被改则失败并让模型重读、模型自带的过期 `baseVersion` 直接失败、
  新建文件的 `sha1:missing` 开锁、目标是目录则不进审批、`plan` 模式不问人直接拒、`.git/` 硬拒
- `packages/protocol/src/framing.test.ts`：新 op 的默认值与边界、工具入参 schema
- `extensions/vscode/test/file-ops.test.mjs`（12 例）与
  `extensions/jetbrains/tools/FileOpsCheck.kt`（12 例）：两端列目录/检索的真逻辑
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
