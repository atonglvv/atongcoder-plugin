# as-built · 黄金任务集（M2 评测）

> 状态：现行 · 最后更新 2026-12-31

这份文档说明「黄金任务集」是什么、怎么跑、分数能说明什么、**以及现在还不能说明什么**。

## 1. 它解决什么问题

在此之前，仓库里的所有 e2e 都是**脚本化假模型**。它们能证明「协议帧通、工具能调、
审批往返能走」，但证明不了「Agent 拿到一句需求能不能把代码改对」。
效果类改动（prompt、上下文注入、edit format）因此只能靠感觉，无法回退。

黄金任务集给出一个**可重复的分数**：在固定的工作区上给 Agent 一句需求，
改完后跑隐藏测试，记录成功/失败、工具调用步数、token 用量。

## 2. 结构

```
golden/
  workspace/                  # 夹具：零依赖纯 ESM JS 小库（Node ≥20，`node --test test/`）
    src/{strings,arrays,validate,csv,retry,date}.js   # JSDoc 写的是期望契约，代码故意有缺陷
    test/*.test.js            # 可见测试：只覆盖正常路径，全绿不代表任务完成
  tasks/<id>/
    task.json                 # id / title / prompt / hiddenTests
    <id>.test.mjs             # 隐藏测试（判分器复制到 <工作区>/test/hidden/ 后运行）
    solution.json             # {"writes":[{"path","content"}]}：replay 模式的神谕写入
  reports/                    # 跑分产物（gitignore，不进仓库）
scripts/golden.mjs            # 跑分器
```

当前 12 个任务，每个对应夹具里的一个缺陷或缺失函数（隐藏测试共 67 个用例 / 155 条断言）：

| 任务 id | 目标 | 类型 |
|---|---|---|
| `slugify-normalize` | `slugify` 转小写、Unicode 分隔符、去首尾 `-` | 修 bug |
| `truncate-respects-max` | `truncate` 长度上限含省略号、多字符省略号 | 修 bug |
| `format-bytes-binary` | `formatBytes` 1024 进制 + 一位小数 | 修 bug |
| `paginate-last-page` | `paginate` 完整切片 + 页码夹取 + `hasNext` | 修 bug |
| `add-group-by` | 新增 `groupBy(list, keyFn)` | 加功能 |
| `add-uniq-by` | 新增 `uniqBy(list, keyFn)` | 加功能 |
| `clamp-range-validation` | `clampRange` 参数校验与抛错类型 | 修 bug |
| `add-parse-port` | 新增 `parsePort(value)`（`TypeError`/`RangeError` 区分） | 加功能 |
| `csv-quoted-fields` | `parseCsvLine` 双引号字段与 `""` 转义 | 修 bug |
| `add-to-csv-line` | 新增 `toCsvLine(fields)` 转义与引号包裹 | 加功能 |
| `retry-attempts-and-rethrow` | `retrySync` 尝试次数、末次重抛、`onError` | 修 bug |
| `add-days-padding-validation` | `addDays` 格式校验、UTC 计算、补零 | 修 bug |

## 3. 跑分器怎么工作

`scripts/golden.mjs` 刻意不抄近路——它把真实架构原样搬进评测：

```
假模型 / 真 provider  ←HTTP→  Core 二进制（真进程、真协议帧）
                                   ↕ stdio JSON-RPC
                        跑分器扮演的「壳」（真 fs、真子进程）
                                   ↓
                  临时工作区（golden/workspace 副本）+ 隐藏测试判分
```

每个任务：

1. 把 `golden/workspace` 复制进临时目录（**不污染仓库里的夹具**）
2. **负向对照**：在另一份干净副本上跑隐藏测试，必须**失败**（`negativeControl:
   "failed-as-expected"`）。在未修改工程上就绿的任务没有区分力，直接判该任务失败
3. 起 `dist/core/vibecoding-core-<平台>`，以 `vscode` 壳身份握手（`terminal: true`），
   配 provider，开 `act` 会话，发 `task.json` 的 prompt
4. 壳侧实现 `request/editor` 的全部相关 op：`fs/stat`、`fs/read`、`fs/write`
   （带 mtime+size 乐观锁）、`fs/list`、`fs/search`、`fs/glob`、`terminal/run`（真 spawn）、
   `diagnostics/get`（返回 `analyzed: 0`，**不假装 0 问题**）、`open/show`；
   `request/permission` 一律 `approve` 但记进 `record.approvals`（走的是真审批往返）
5. 等 `turnEnd`（`stopReason`），统计工具调用数、token 用量
6. 把隐藏测试复制进工作区 `test/hidden/`，真跑 `node --test test/hidden/<id>.test.mjs` 判分
7. 写报告 `golden/reports/<mode>-<时间戳>.json|.md` + `<mode>-latest.*`；
   有失败时退出码 1

## 4. 两种模式（分数不能混着看）

| 模式 | 命令 | 模型 | 能说明什么 |
|---|---|---|---|
| replay | `pnpm golden:replay`（CI 里跑） | **脚本化假模型**：按 `solution.json` 下发 `write_file` | 只证明「链路 + 判分器」能跑通、隐藏测试抓得住缺陷。**不衡量模型能力** |
| live | `pnpm golden:live`（本地手动，要密钥） | 真 provider（`GOLDEN_BASE_URL` / `GOLDEN_API_KEY` / `GOLDEN_MODEL`） | 真实成功率 / 步数 / token 成本；**目前还没有数据**（2026-12-31 试跑：请求到达 DeepSeek 并被鉴权接受，但账户余额为 0，接口返回 HTTP 402 `insufficient_balance_error`，0 步、无分数） |

报告顶部会显式写明模式；replay 报告不汇总 token（假模型的数字没有意义）。

## 5. 已经验证过的事（2026-12-31）

- `pnpm golden:replay`：12/12 通过，每个任务 1 步（`write_file`）、约 0.3s，
  `negativeControl` 全为 `failed-as-expected`
- **判分器会失败**（变异验证）：把 `paginate-last-page/solution.json` 的修复改回缺陷版本
  （`slice(start, start + perPage - 1)`），该任务判 0/1、退出码 1；还原后 12/12
- 12 个任务各自三关均过（子任务逐条真跑）：修复前隐藏测试 FAIL → 应用 `solution.json`
  后 PASS → 可见测试 24/24 仍 PASS

## 6. 现在**不能**说明什么（诚实清单）

1. **没有真模型基线**。live 模式没有产出过任何分数：2026-12-31 用本机 `.cache/deepseek.key` 试跑单任务，
   请求到达 `https://api.deepseek.com/v1` 并被鉴权接受，但账户余额为 0（HTTP 402），在 0 步就失败；
   仓库里没有任何成功率/成本数字。路线图的「M2 黄金任务成功率 ≥60%」目前**无数据**。
   失败原因会被写进报告的 `error`（本轮顺带修了 live 报错看不见原因、以及自建端点同名模型被目录项抢走的问题）。
2. **规模是 v1 起步**：12 个任务，目标是 30 个；任务都在一个人工造的小 JS 库上，
   不涉及多文件重构、不涉及真实 IDE 的 PSI/诊断反馈。难度分布偏「单函数修补」。
3. **壳是评测专用壳，不是真 IDE 壳**。跑分器自己实现了 `request/editor` 的 fs/terminal 子集，
   不走 VS Code / JetBrains 壳代码。所以它**不验证**壳实现，只验证 Core 的循环与协议。
4. `diagnostics/get` 在评测里恒为 `analyzed: 0`（没有语言服务），所以「诊断回灌后 Agent 自纠」
   这条路径在黄金任务集里**没有被评估**。
5. `approvals` 里一律自动放行，不测用户拒绝/编辑审批的路径（那些在单测与 e2e 里）。
6. 隐藏测试只测目标函数的契约，不检查改动是否最小、是否破坏别的模块——虽然每个解都跑过可见测试，
   但跑分器本身**没有**为任务强制「可见测试仍全绿」这一关（只有隐藏测试）。
7. live 模式目前只能按单个任务/整集手工跑，没有重试、没有多模型对比表、没有成本统计口径说明。