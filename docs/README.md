# docs

项目文档总入口。**想改架构先看这里，别直接翻 400 行的设计稿。**

## 按"我是谁"选入口

| 你是 | 从这里开始 |
|---|---|
| 新来的同事 | [`handbook/onboarding.md`](handbook/onboarding.md) → [`handbook/glossary.md`](handbook/glossary.md) |
| 接手的 AI agent / LLM | 根目录 [`../AGENTS.md`](../AGENTS.md) |
| 要改代码，想知道该动哪个文件 | [`as-built/repo-map.md`](as-built/repo-map.md) |
| 要改协议 | [`as-built/protocol-reference.md`](as-built/protocol-reference.md) |
| 想知道现在到底做到哪了 | [`vibecoding-plan/02-路线图.md`](vibecoding-plan/02-路线图.md) 的「实际进度」表 |
| 想推翻某个架构决策 | [`adr/`](adr/) —— **先读，再说话** |
| CI 红了 / 环境装不上 | [`process/known-pitfalls.md`](process/known-pitfalls.md)、[`env/local-setup.md`](env/local-setup.md) |
| 要发版 | [`process/release.md`](process/release.md) |

## 完整目录

### `as-built/` —— 代码现在长什么样（从代码可验证的事实）

| 文件 | 内容 | 状态 |
|---|---|---|
| [`as-built/architecture.md`](as-built/architecture.md) | 进程模型、启动时序、双向通道、能力协商、职责边界、生命周期、**当前不存在的部分** | 现行 |
| [`as-built/protocol-reference.md`](as-built/protocol-reference.md) | 帧格式、方法表（含实现状态）、字段、错误码、风险与模式、**两端实现矩阵**、改协议规则 | 现行 |
| [`as-built/repo-map.md`](as-built/repo-map.md) | 逐文件说明 + "我想改 X 该动哪里" + 读代码顺序 + 不要做的事 | 现行 |
| [`as-built/testing.md`](as-built/testing.md) | 五层测试、CI 四 job、本地工具链特殊情况、**目前证明不了的缺口** | 现行 |
| [`verification/jetbrains-checkpoint-2026-12-31.md`](verification/jetbrains-checkpoint-2026-12-31.md) | JetBrains 回滚点在隔离 IDEA 中的真实链路验证记录 | 一次性记录 |

### `handbook/` —— 学习和查阅

| 文件 | 内容 |
|---|---|
| [`handbook/onboarding.md`](handbook/onboarding.md) | 第一天到第一周、第一个 PR 建议、六个必知坑 |
| [`handbook/glossary.md`](handbook/glossary.md) | 内部术语表 + 三组最容易混的词 |

### `process/` —— 团队怎么干活

| 文件 | 内容 |
|---|---|
| [`process/git-workflow.md`](process/git-workflow.md) | 分支模型、提交规范、PR 与 review 门槛、文档放哪 |
| [`process/definition-of-done.md`](process/definition-of-done.md) | 什么才算"做完"，含"不算完成的常见自我欺骗" |
| [`process/release.md`](process/release.md) | 三个版本号、三渠道打包、发布步骤、回滚预案、**现在缺什么** |
| [`process/known-pitfalls.md`](process/known-pitfalls.md) | 已踩过的坑：症状 / 根因 / 解法 / 教训（持续追加） |

### `vibecoding-plan/` —— 设计意图（历史文档，不是当前事实）

| 文件 | 内容 | 状态 |
|---|---|---|
| [`vibecoding-plan/01-架构设计.md`](vibecoding-plan/01-架构设计.md) | 分层架构、Core 选型、协议、权限与回滚、Provider、索引、分发、测试策略 | 已冻结（M0 依此实现） |
| [`vibecoding-plan/02-路线图.md`](vibecoding-plan/02-路线图.md) | M0–M4 里程碑与验收标准、分工、开源策略 + **实际进度表** | 现行 |
| [`vibecoding-plan/03-风险清单.md`](vibecoding-plan/03-风险清单.md) | 50+ 条真实坑，按"什么时候咬你"排序，🔴 = 会损坏数据或装不上 | 现行，持续追加 |
| [`vibecoding-plan/protocol-draft.ts`](vibecoding-plan/protocol-draft.ts) | 协议 v0.1 的早期 zod 草案 | ⚠️ 已被代码取代，只读归档 |

### `adr/` —— 架构决策记录（追加式）

| 编号 | 决策 |
|---|---|
| [0001](adr/0001-protocol-first.md) | 协议优先：先定契约再写两端 |
| [0002](adr/0002-no-native-modules-in-core.md) | Core 零原生模块 |
| [0003](adr/0003-permission-and-rollback-are-m1-gate.md) | 权限与回滚是 M1 的准入门槛 |

### `env/`

| 文件 | 内容 |
|---|---|
| [`env/local-setup.md`](env/local-setup.md) | 某台 macOS arm64 的实测记录。**一次性记录，不要当规范** |

## 事实来源优先级（重要）

同一件事有多种描述时，按这个顺序信：

1. **代码** —— `packages/protocol/src/index.ts` 是协议唯一事实来源；文档只描述意图
2. **`as-built/`** —— 从代码抽取、可被代码验证的描述
3. **`adr/`** —— 架构决策的现行结论
4. **`vibecoding-plan/`** —— 设计意图与背景（可能已经和代码不一致）
5. **`env/`** —— 一次性记录，随时会过期

发现文档与代码冲突时：**改文档**，并在提交信息里说明改了什么。

## 文档约定

- 每份文档顶部写状态行：`状态 / 最后更新 / 适用范围`
- 文件名用 `NN-中文标题.md`，编号一旦定下不再变动
- 决策变更不要直接改旧文档：**新开一份 ADR 说明为什么推翻**，旧文档标 `已被 ADR-000X 取代`
- **同一个事实只写一处**，其余地方用链接（文档重复必然导致漂移）
- 写"已实现/已验证"之前请真的验证过——这是本仓库最被看重的诚信底线

## 待补

- `docs/adr/` 后续按需追加：「Provider 抽象」「索引方案」「二进制签名与分发」
- JetBrains 其余真机验证记录（完整人工交互、审批弹窗、回滚菜单、终端）——回滚底层已有一份隔离自动记录，见 `verification/`
- 协议 fixture 双向校验的设计说明（M1 前必须补）