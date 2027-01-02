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
    src/{strings,arrays,validate,csv,retry,date,objects,math,url,text,collections,report,userQuery}.js
                              # JSDoc 写的是期望契约，代码故意有缺陷
    test/*.test.js            # 可见测试：只覆盖正常路径，全绿不代表任务完成
  tasks/<id>/
    task.json                 # id / title / prompt / hiddenTests
    <id>.test.mjs             # 隐藏测试（判分器复制到 <工作区>/test/hidden/ 后运行）
    solution.json             # {"writes":[{"path","content"}]}：replay 模式的神谕写入
  reports/                    # 跑分产物（gitignore，不进仓库）
scripts/golden.mjs            # 跑分器
```

当前 **30 个任务**（目标已补齐），每个对应夹具里的一个缺陷、缺失函数，或一组跨模块缺陷
（隐藏测试共 **172 个用例 / 338 条断言**）：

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
| `fix-pick-missing-keys` | `objects.pick` 省略缺失键、null/undefined 返回 `{}`、只取自身属性 | 修 bug |
| `fix-deep-merge-nested` | `objects.deepMerge` 递归合并、数组整体替换、不改入参 | 修 bug |
| `add-omit` | 新增 `objects.omit(obj, keys)` | 加功能 |
| `fix-sum-last-element` | `math.sum` 别漏最后一个元素、空数组返回 0 | 修 bug |
| `fix-median-even-and-sort` | `math.median` 数值排序、偶数取均值、空数组返回 null | 修 bug |
| `add-round-to` | 新增 `math.roundTo(value, digits)`（支持负 digits） | 加功能 |
| `add-parse-query` | 新增 `url.parseQuery`（`+`、百分号、同名覆盖、非法编码） | 加功能 |
| `fix-build-query` | `url.buildQuery` 编码、跳过 null/undefined、保留 falsy | 修 bug |
| `add-join-path` | 新增 `url.joinPath`（恰好一个 `/`、保留 `scheme://`） | 加功能 |
| `fix-escape-html` | `text.escapeHtml` 转义 5 个字符且先处理 `&` | 修 bug |
| `add-camel-case` | 新增 `text.camelCase` | 加功能 |
| `fix-wrap-text` | `text.wrapText` 按词换行、超长单词独占行、非法 width 抛错 | 修 bug |
| `fix-chunk-remainder` | `collections.chunk` 保留余数、非法 size 抛错 | 修 bug |
| `add-zip` | 新增 `collections.zip`（按最短对齐） | 加功能 |
| `add-partition` | 新增 `collections.partition(list, predicate)` | 加功能 |
| `fix-compact-null-only` | `collections.compact` 只删 null/undefined，保留 0/false/"" | 修 bug |
| `fix-report-helper-bugs` | **多文件**：修 `objects.pick` + `text.escapeHtml` 使 `report.buildUserRow` 正确 | 多文件修 bug |
| `fix-user-search-multi` | **多文件**：修 `url.buildQuery` + 补 `text.camelCase`/`formatUserLabel` 使 `userQuery.buildUserSearch` 正确 | 多文件加功能 |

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
7. **可见测试门禁**：可见测试文件被改动/删除 → 判分无效；可见测试跑红 → 任务失败
   （`record.visible = {passed, tampered}`；只有隐藏测试与可见测试同时绿才算通过）
8. 写报告 `golden/reports/<mode>-<时间戳>.json|.md` + `<mode>-latest.*`；
   有失败时退出码 1

## 4. 两种模式（分数不能混着看）

| 模式 | 命令 | 模型 | 能说明什么 |
|---|---|---|---|
| replay | `pnpm golden:replay`（CI 里跑） | **脚本化假模型**：按 `solution.json` 下发 `write_file` | 只证明「链路 + 判分器」能跑通、隐藏测试抓得住缺陷。**不衡量模型能力** |
| live | `pnpm golden:live`（本地手动，要密钥） | 真 provider（`GOLDEN_BASE_URL` / `GOLDEN_API_KEY` / `GOLDEN_MODEL`） | 真实成功率 / 步数 / token 用量；**首次基线 2027-01-02：DeepSeek `deepseek-chat` 30/30（100%）**，详见 §5 |

报告顶部会显式写明模式；replay 报告不汇总 token（假模型的数字没有意义）。

## 5. 已经验证过的事（2027-01-02 更新）

- `pnpm golden:replay`：**30/30** 通过，单文件任务 1 步、两个多文件任务 3 步（`write_file` 各写 1–3 个文件），
  `negativeControl` 全为 `failed-as-expected`，`visible` 全为 `{passed: true, tampered: false}`
- **首次真模型 live 基线**（2027-01-02，DeepSeek `deepseek-chat`，`https://api.deepseek.com/v1`）：
  **30/30（100%）**；报告 `golden/reports/live-2027-01-02T07-00-55-885Z.{json,md}`（本地忽略产物）。
  203 次工具调用（平均 6.8 步/任务，最少 4、最多 14），总耗时 235.8 秒（平均 7.9 秒/任务）；
  输入 667,524 tokens（缓存命中 526,336）/ 输出 50,537 tokens（合计 718,061；未做价格换算）。
  步数最高：`add-join-path` 14 步、`fix-user-search-multi` 11 步、`fix-escape-html` 10 步。
  本次 30 个任务 `negativeControl` 全为 `failed-as-expected`，`visible` 全为 `{passed: true, tampered: false}`。
  工具分布：`read_file` 71、`run_terminal` 48、`write_file` 39、`get_diagnostics` 22、`list_dir` 21、`search_files` 2
- `pnpm provider:live` 真 DeepSeek 往返通过（2027-01-02）：握手、provider 配置（`hasApiKey=true`，模型数 2）、
  probe（`deepseek-chat`，270ms）、会话、16 块流式文本、usage（input 1597 / output 16）

- **判分器会失败**（变异验证）：
  - 把 `paginate-last-page/solution.json` 的修复改回缺陷版本，该任务判 0/1、退出码 1；还原后通过
  - 往 solution 里加一次对 `test/arrays.test.js` 的写入（改考卷）→ 判分无效 0/1；去掉后通过
  - 往 solution 里加一次把 `src/strings.js` 改坏的写入 → 隐藏测试通过但可见测试门禁拦下，0/1；去掉后通过
- 30 个任务各自三关均过（逐条真跑）：修复前隐藏测试 FAIL → 应用 `solution.json`
  后 PASS → 可见测试 24/24 仍 PASS

## 6. 现在**不能**说明什么（诚实清单）

1. **基线只有单模型一次运行，不能外推**。2027-01-02 的 30/30 来自 `deepseek-chat` 一次完整运行，
   没有重复运行方差、没有多模型对比，也没有换算费用；2026-12-31 的余额 0（HTTP 402）阻塞已在 2027-01-02 解除，
   但这不改变下面第 2–7 条的评测局限。
   失败原因会被写进报告的 `error`（本轮顺带修了 live 报错看不见原因、以及自建端点同名模型被目录项抢走的问题）。
2. **规模到 30 个但仍是人工小库**：任务都在零依赖 JS 小库上，30 个里有 2 个跨 2–3 个文件的联动修复，
   其余是单函数修补；**没有**大型多文件重构、真实项目依赖、真实 IDE 的 PSI/诊断反馈。
   可见测试仍只有 24 条且只覆盖正常路径；新模块没有可见测试。
3. **壳是评测专用壳，不是真 IDE 壳**。跑分器自己实现了 `request/editor` 的 fs/terminal 子集，
   不走 VS Code / JetBrains 壳代码。所以它**不验证**壳实现，只验证 Core 的循环与协议。
4. `diagnostics/get` 在评测里恒为 `analyzed: 0`（没有语言服务），所以「诊断回灌后 Agent 自纠」
   这条路径在黄金任务集里**没有被评估**。
5. `approvals` 里一律自动放行，不测用户拒绝/编辑审批的路径（那些在单测与 e2e 里）。
6. 隐藏测试只测目标函数的契约，**不检查改动是否最小**（改得更多但契约对也能过）。
   可见测试门禁只保证原有 24 条可见测试不被改动且仍全绿，不保证新增代码没别的问题；
   新加的 7 个模块本身没有可见测试。
7. live 模式目前只能按单个任务/整集手工跑，没有重试、没有多模型对比表、没有成本统计口径说明。
8. 30 个任务的 `solution.json` 只用于 replay 自检，**不是**标准答案的唯一解；live 模式下测的是模型的实际改法。