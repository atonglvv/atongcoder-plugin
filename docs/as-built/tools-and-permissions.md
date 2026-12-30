# 工具层与权限引擎（as-built）

> 记录**代码里已经存在并能被测试证明**的部分，以及**还没接通**的部分。
> 按仓库的文档诚实规则（见 [`AGENTS.md`](../../AGENTS.md) §5）：没验证过的不写"已实现"。

## 1. 一句话现状

**"Agent 自己读代码"这条链在 Core 侧已经接通并被 e2e 证明**：
模型要工具 → 权限判定 → 反向调用壳执行 → 结果回灌 → 模型给最终回答，
两端壳也都实现了 `fs/list` / `fs/search` 与 `request/permission` 的最小版本。

还没通的是**人看得到的那部分**：两端壳都还没有审批 UI（单次 / 本轮批量 / 改参数），
也还没有渲染 `toolCall` 事件；写类工具（`write_file`）、checkpoint、回滚全部未做。

## 2. 已经存在的代码

| 位置 | 内容 |
|---|---|
| `packages/protocol/src/index.ts` | `EditorOp` 新增 `fs/list`、`fs/search`；`FsListResult` / `FsSearchResult`；`ToolName` / `ToolSpec`；`ReadFileArgs` / `ListDirArgs` / `SearchFilesArgs` |
| `packages/core/src/permission.ts` | `PermissionEngine`（纯函数式判定）、`normalizePath`、`resolveWorkspacePath` |
| `packages/core/src/tools.ts` | `TOOL_CATALOG`（3 个只读工具，risk 唯一来源）、`ToolLayer`、`gateToolCall`（审批循环） |
| `packages/core/src/editor-gateway.ts` | `fsList()` / `fsSearch()` 两个反向调用封装 |
| `packages/core/src/permission-broker.ts` | `PermissionBroker`：`request/permission` 往返，把壳的答复变成 `PermissionDecision` |
| `packages/core/src/server.ts` | turn 循环（工具调用、刹车、事件发射）、`request/permission` 接线 |

三个工具：`read_file`（带行号切片、优先读未保存 buffer）、`list_dir`（尊重 IDE 忽略规则）、
`search_files`（字面量/正则 + glob 过滤）。三者 risk 均为 `read`。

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

事件流：每次调用依次发 `toolCall` 的 `pending` → （需要问人时）`awaitingApproval` →
`running` → `done` / `denied` / `failed`。`awaitingApproval` 只在**真要问人**时发——
只读工具在 `act` 模式下直接放行，不会假装弹窗。

## 4.2 审批往返的超时

`PermissionBroker` 给 `request/permission` 单独设了 5 分钟超时（`APPROVAL_TIMEOUT_MS`），
不套用 RPC 默认的 60s：这是等一个真人看代码。超时、壳崩、返回结构不合法、
`requestId` 对不上——**四种情况一律拒绝**。最后一条尤其重要：
把"另一个请求的同意"当成本次同意，等于没有审批。

## 5. 还没做的事（不要当成已完成）

- ❌ **审批 UI 两端都没有**：VS Code 侧只有原生 modal 的 approve/deny（无"本轮都放行"、
  无改参数），JetBrains 侧 `request/permission` 目前对只读操作自动放行、其余直接拒绝——
  也就是说**写类工具一旦接上，JetBrains 侧会被自己挡死**
- ❌ 两端壳都**没有渲染 `toolCall` 事件**：事件已经发出来了，UI 里看不到"Agent 在调什么工具"
- ❌ 写类工具（`write_file`）、diff 预览、`baseVersion` 乐观锁、checkpoint、回滚都还没有
- ⚠️ e2e 只覆盖 Core ↔ 假壳 ↔ 假模型；**真 IDE + 真模型下的工具调用尚未验证**
- ⚠️ JetBrains 侧检索仍不读 ignore 规则（见 §5.1）

## 5.1 壳侧实现（`fs/list` / `fs/search` / `request/permission`）

| | VS Code | JetBrains |
|---|---|---|
| 列目录 | `workspace.fs.readDirectory` + 自写递归 | `java.io.File.listFiles` + 自写递归 |
| 检索候选 | `workspace.findFiles`（**尊重** `.gitignore` / `files.exclude` / `search.exclude`） | 自写递归（**不读** ignore 规则，这是已知缺口） |
| `request/permission` | 原生 modal，approve/deny；`read` 风险自动放行 | 只读自动放行，其余直接 deny（无 UI） |
| 逻辑单测 | `extensions/vscode/test/file-ops.test.mjs`（12 例，真实临时目录） | `extensions/jetbrains/tools/FileOpsCheck.kt`（12 例，真实临时目录） |
| 命令 | `pnpm --filter vibecoding-vscode test` | `bash scripts/check-file-ops.sh`（`pnpm check:jb` 内含） |

两端刻意保持的行为约定：

- 列目录：目录排在文件前；`.git` / `.hg` / `.svn` **永不展开**（`includeHidden` 也不）；
  隐藏项默认跳过但计入 `hiddenSkipped`；到 `limit` 截断并置 `truncated`
- 检索：按 grep 语义**会**命中隐藏文件（搜 `.env`、`.github` 是常态）；
  跳过二进制（头部含 NUL）、单文件 >2MB 跳过、最多扫 2000 个文件；
  行号与列号从 1 开始；正则写错直接报错，不静默返回空
- 上限写死在同一组常量里（VS Code 侧 `fileOps.ts`，JetBrains 侧 `FileOps.kt`），
  协议里的 `limit` / `maxResults` 只在这组上限**之内**生效

## 6. 测试

- `packages/core/test/e2e.test.ts`（17 例，真子进程 + 真 SSE + 假壳）：其中 4 例专测工具循环——
  成功往返（含 `tools` 下发、`tool_calls` 分片拼接、`role:tool` 回灌、三态事件）、
  未知工具不执行也不发 IPC、原地打转触发 `loopDetected`、端点拒收 `tools` 时降级为纯对话
- `packages/core/test/permission-broker.test.ts`（6 例）：approve/approveTurn/edit 透传、
  超时/抛错拒绝、结构不合法拒绝、`requestId` 不匹配拒绝、5 分钟超时真的传下去
- `packages/core/test/permission.test.ts`（31 例）：路径逃逸、`.git` 写入、
  黑名单命令、destructive 硬约束、plan 模式、批量放行的作用域与失效
- `packages/core/test/tools.test.ts`（11 例）：只读三件套经壳执行、参数非法不发 IPC、
  deny 时不发 IPC、无审批通道失败关闭、approve/deny/approveTurn/edit 四种决策、审批循环上限
- `packages/protocol/src/framing.test.ts`：新 op 的默认值与边界、工具入参 schema
- `extensions/vscode/test/file-ops.test.mjs`（12 例）与
  `extensions/jetbrains/tools/FileOpsCheck.kt`（12 例）：两端列目录/检索的真逻辑

Core 侧的测试只依赖假壳（`Peer` 桩），不需要真模型、不需要真 API key；
壳侧的两个测试用真实临时目录，不需要启动 IDE。
