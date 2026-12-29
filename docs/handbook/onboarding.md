# 新人上手（第一天到第一周）

> 状态：现行 · 最后更新 2026-12-29
>
> 目标读者：刚加入项目、能写 TS 或 Kotlin、但**不知道我们为什么长这样**的人。
> 读完这篇 + 跑起来，你就能开始改代码。

## 0. 先理解三句话

如果只记三件事：

1. **一个 Core，两套壳。** 所有智能逻辑在 Core（纯 JS 单二进制），IDE 那侧只负责"画界面 + 提供编辑器能力"。
2. **壳和 Core 之间只有一条 stdio 管道。** 协议是唯一契约，改协议要慎重。
3. **Core 里不许碰文件系统。** 它想读写文件，必须反过来请求壳（因为在 IDE 里，未保存的内容只在壳那边）。

这三句背后各有一个不可逆的决策记录：[ADR-0001](../adr/0001-protocol-first.md)、
[ADR-0002](../adr/0002-no-native-modules-in-core.md)、[ADR-0003](../adr/0003-permission-and-rollback-are-m1-gate.md)。

## 1. 环境准备（约 20 分钟）

| 依赖 | 版本 | 检查 |
|---|---|---|
| Node.js | ≥ 22 | `node -v` |
| pnpm | ≥ 9 | `pnpm -v` |
| Bun | ≥ 1.1 | `bun -v`（**只在打二进制时需要**，日常开发不用） |
| JDK | 21 | `java -version`（只在改 IDEA 插件时需要） |
| Gradle | 9.0+ | 插件打包需要；仓库暂无 wrapper |

具体安装与踩坑（含 macOS 上 Homebrew 装不了 Node 的情况）见
[`../env/local-setup.md`](../env/local-setup.md)。

## 2. 跑起来（约 10 分钟）

```bash
git clone git@github.com:atonglvv/atongcoder-plugin.git
cd atongcoder-plugin
pnpm install
pnpm verify          # 全部检查；第一次约 1-2 分钟
```

看到全绿就说明环境和代码都 OK。**如果 `pnpm verify` 红了，先别改代码**——
先确定是环境问题还是代码问题，把报错发到群里。

### 在 VS Code 里看到界面

```bash
code .
# 按 F5（或 Run → Start Debugging）→ 会启动一个"扩展开发宿主"窗口
# 在宿主窗口里 Ctrl/Cmd+Shift+P → 输入 "Vibecoding: Open"
```

应该在侧边看到一个聊天面板，并能和 Core 握手成功（面板会显示 Core 版本）。

### 在 IDEA 里看到界面

```bash
cd extensions/jetbrains
gradle wrapper --gradle-version 9.9.4   # 首次，生成 wrapper
./gradlew runIde                        # 首次要下约 1.6GB 平台包，慢
```

> ⚠️ 这一条**目前还没有人成功跑通过**（见 [testing.md](../as-built/testing.md) §5）。
> 如果你想做这件事，这正好是一个高价值任务——做完请更新文档。

## 3. 第一周建议路线

| 时间 | 做什么 | 产出 |
|---|---|---|
| 第 1 天 | 跑起 `pnpm verify` + VS Code 面板 | 环境通了 |
| 第 1 天 | 读 [repo-map.md](../as-built/repo-map.md) 的"读代码建议顺序" | 知道代码在哪 |
| 第 2 天 | 读 `packages/core/test/e2e.test.ts` | 理解协议全链路（这是最快的路径） |
| 第 3 天 | 改一个小的、安全的改动（见下面"第一个 PR 建议"） | 第一个 PR |
| 第 4-5 天 | 读 [`../vibecoding-plan/01-架构设计.md`](../vibecoding-plan/01-架构设计.md) §5 权限与回滚 | 理解 M1 最重要的部分 |

### 第一个 PR 建议（按难度排序）

1. **补文档里写着"待补"的地方**——最安全，且真有价值
2. **`extensions/vscode/package.json` 的 `package` 脚本**目前写死了 `--target darwin-arm64`，换平台就错
3. **给 `scripts/probe-binary.mjs` 加一条断言**：握手失败时也验证进程能正常退出
4. **补 `fs/stat` 在 JetBrains 侧的边界测试**（路径不存在、目录、超大文件）

## 4. 必须知道的六个坑

| 坑 | 表现 | 原因 |
|---|---|---|
| 往 stdout 打日志 | 协议流解析失败，界面"没反应" | stdout 只承载协议帧，日志必须走 stderr |
| 构建顺序反了 | `Cannot find module '@vibecoding/protocol'` | 必须先 build protocol 再 build core |
| 在 Core 里 `import fs` | `plain:check` 失败 | 破坏五平台二进制分发（ADR-0002） |
| 在 `settings.gradle.kts` 声明 `intellij.platform.settings` | 插件已在 classpath、版本未知 | 那会把插件塞进 classpath 而不是声明版本 |
| 抄网上 IntelliJ 教程 | 各种解析失败 | 网上多为 Gradle 插件 1.x；我们必须用 2.x + Gradle 9+ |
| 在 CI 硬编码二进制名 | Windows job 挂 | 命名唯一来源是 `pack.ts` 的 `TARGETS` |

完整清单见 [`../process/known-pitfalls.md`](../process/known-pitfalls.md)。

## 5. 团队协作的最小约定

- 分支：`main` 保护，功能走 `feat/xxx`、修复走 `fix/xxx`
- 提交：Conventional Commits，中文描述可以（`feat(core): 支持取消进行中的 turn`）
- PR：必须 `pnpm verify` 通过 + 一个 review；协议/架构改动需要第二个人同意
- 不提交：`dist/`、`node_modules/`、任何 token、任何 `.env`

细节见根目录 [`../../CONTRIBUTING.md`](../../CONTRIBUTING.md)。

## 6. 找谁问什么

| 问题 | 找 |
|---|---|
| 协议/架构为什么这么设计 | 看 `docs/adr/` 与 `01-架构设计.md`；仍有疑问再问架构负责人 |
| CI 红了 | 先看 [`../process/known-pitfalls.md`](../process/known-pitfalls.md)，再贴日志到群里 |
| 环境装不上 | [`../env/local-setup.md`](../env/local-setup.md) |
| 不知道某个词什么意思 | [`glossary.md`](glossary.md) |

## 7. 一个提醒

这个项目现在处于 **M0 骨架完成、M1 未开始**的状态。
代码量不大（约 4000 行），但**约束很多**——每一条约束都不是洁癖，是被真实问题逼出来的。
前三天最容易犯的错不是写错代码，而是**推翻一个你以为多余的约束**。
改架构约束之前，先读对应的 ADR 和 [`../vibecoding-plan/03-风险清单.md`](../vibecoding-plan/03-风险清单.md)。