# 工具层与权限引擎（as-built）

> 记录**代码里已经存在并能被测试证明**的部分，以及**还没接通**的部分。
> 按仓库的文档诚实规则（见 [`AGENTS.md`](../../AGENTS.md) §5）：没验证过的不写"已实现"。

## 1. 一句话现状

Core 里已经有一份**可测试的只读工具层 + 权限判定引擎**；
但它们**还没接进 turn 循环**，两端壳也**还没实现** `fs/list` / `fs/search`，
所以现在跑不起来"Agent 自己读代码"——这是下一步（M1 1.2–1.5）的事。

## 2. 已经存在的代码

| 位置 | 内容 |
|---|---|
| `packages/protocol/src/index.ts` | `EditorOp` 新增 `fs/list`、`fs/search`；`FsListResult` / `FsSearchResult`；`ToolName` / `ToolSpec`；`ReadFileArgs` / `ListDirArgs` / `SearchFilesArgs` |
| `packages/core/src/permission.ts` | `PermissionEngine`（纯函数式判定）、`normalizePath`、`resolveWorkspacePath` |
| `packages/core/src/tools.ts` | `TOOL_CATALOG`（3 个只读工具，risk 唯一来源）、`ToolLayer`、`gateToolCall`（审批循环） |
| `packages/core/src/editor-gateway.ts` | `fsList()` / `fsSearch()` 两个反向调用封装 |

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

## 5. 还没做的事（不要当成已完成）

- ❌ `ToolLayer` / `TOOL_CATALOG` **没有接进** `server.ts` 的 turn 循环，模型看不到这些工具
- ❌ 没有 `PermissionBroker`：`request/permission` 往返（Core → 壳 → 用户）未实现
- ⚠️ 两端壳已实现 `fs/list`、`fs/search`，但还没人调用它们：`ToolLayer` 未接进 turn 循环，
  所以 end-to-end 不通（实现见 §2.4、§6）
- ❌ 审批 UI（单次 / 本轮批量 / 改参数）两端都没有
- ❌ 写类工具（`write_file`）、checkpoint、回滚都还没有

## 5.1 壳侧实现（`fs/list` / `fs/search`）

| | VS Code | JetBrains |
|---|---|---|
| 列目录 | `workspace.fs.readDirectory` + 自写递归 | `java.io.File.listFiles` + 自写递归 |
| 检索候选 | `workspace.findFiles`（**尊重** `.gitignore` / `files.exclude` / `search.exclude`） | 自写递归（**不读** ignore 规则，这是已知缺口） |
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

- `packages/core/test/permission.test.ts`（30 例）：路径逃逸、`.git` 写入、
  黑名单命令、destructive 硬约束、plan 模式、批量放行的作用域与失效
- `packages/core/test/tools.test.ts`（11 例）：只读三件套经壳执行、参数非法不发 IPC、
  deny 时不发 IPC、无审批通道失败关闭、approve/deny/approveTurn/edit 四种决策、审批循环上限
- `packages/protocol/src/framing.test.ts`：新 op 的默认值与边界、工具入参 schema
- `extensions/vscode/test/file-ops.test.mjs`（12 例）与
  `extensions/jetbrains/tools/FileOpsCheck.kt`（12 例）：两端列目录/检索的真逻辑

Core 侧的测试只依赖假壳（`Peer` 桩），不需要真模型、不需要真 API key；
壳侧的两个测试用真实临时目录，不需要启动 IDE。
