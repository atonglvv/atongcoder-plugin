# 参与开发

先读 [`docs/handbook/onboarding.md`](docs/handbook/onboarding.md)（新人第一天），
本文只列**动手时的硬要求**。

## 三步开始

```bash
pnpm install
pnpm verify     # 必须全绿再开始改代码
```

## 提交前

```bash
pnpm verify     # typecheck + build + plain:check + 全部测试 + 冒烟
```

CI 与本命令等价。**本地没跑过就推的 PR 会被打回**，这不是流程洁癖——CI 要排队几分钟，
本地 1 分钟能发现的问题不该占用所有人的等待时间。

## 硬约束（违反会被拒）

| 约束 | 原因 |
|---|---|
| 不往 stdout 打日志 | stdout 只承载 JSON-RPC 帧，一行日志就能让协议流崩 |
| Core 里不出现 `fs` / `child_process` / IDE API | 五平台单二进制分发的前提，`plain:check` 会拦 |
| 不直接改 `packages/protocol/src/index.ts` 的既有语义 | 协议是两端契约，改语义必须换方法名 + bump 主版本 |
| 不覆盖用户文件（写必须带 `baseVersion`） | 用户可能在 Agent 思考时手改了同一个文件 |
| `destructive` 操作永远询问用户 | 见 [ADR-0003](docs/adr/0003-permission-and-rollback-are-m1-gate.md)，任何模式都不例外 |
| 不提交 `dist/` `node_modules/` token `.env` | —— |

## 提交信息

Conventional Commits，正文写**为什么**：

```
fix(ci): smoke-binary 补上 checkout，否则探测脚本不存在
```

细则见 [`docs/process/git-workflow.md`](docs/process/git-workflow.md)。

## PR

- 填完模板（会自动出现）
- 普通代码 ≥ 1 review；协议/架构/权限相关 ≥ 2 review
- 合并方式：squash merge

## 完成的定义

不是"代码写完"就算完成。看 [`docs/process/definition-of-done.md`](docs/process/definition-of-done.md)，
其中一条最实用：**如果你休假一周，别人能否仅凭仓库里的东西接手？**

## 文档

同一事实只写一处，其余用链接。放哪见
[`docs/process/git-workflow.md`](docs/process/git-workflow.md) §6。

## 遇到问题

- 环境： [`docs/env/local-setup.md`](docs/env/local-setup.md)
- 踩过的坑： [`docs/process/known-pitfalls.md`](docs/process/known-pitfalls.md)
- 安全漏洞：**不要开公开 issue**，见 [SECURITY.md](SECURITY.md)
