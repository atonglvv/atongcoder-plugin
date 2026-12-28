# Vibecoding IDE 插件 · 启动包

> VS Code + JetBrains 双端 Agent 插件，Windows / macOS / Linux 三平台分发。
> 定位：团队项目、正式产品；模型 = 第三方 API + 本地（Ollama / LM Studio）；首发能力 = Agent 自主改代码。

## 阅读顺序

| 文件 | 内容 | 什么时候看 |
|---|---|---|
| **[01-架构设计.md](01-架构设计.md)** | 分层架构、Core 选型、`vibe-agent` 协议、权限与回滚、Provider 抽象、索引、分发签名、测试策略 | **先读，尤其 §1 三条原则、§5 权限回滚、§12 五个必答题** |
| **[02-路线图.md](02-路线图.md)** | M0–M4 里程碑与验收标准、4 人分工、差异化定位、开源策略、前 30 天任务表、度量指标 | 排期与招人时看 |
| **[03-风险清单.md](03-风险清单.md)** | 50+ 条真实坑，按"什么时候咬你"排序，🔴 = 会损坏数据或装不上 | 每个里程碑开始前对照一遍 |
| **[protocol-draft.ts](protocol-draft.ts)** | 协议 v0.1 的 zod 草案，可直接作为 `packages/protocol` 起点 | 动手第一天就建这个包 |

## 一句话架构

```
VS Code 壳 (TS)  ┐                      ┌─ Core: Agent Runtime + Tool(risk 分级)
                 ├─ stdio JSON-RPC ────┤          + Provider(API/Ollama) + Index
JetBrains 壳(Kt) ┘   vibe-agent 协议     └─ 附带 chat-ui 静态资源供两端 Webview 复用
```

三条不可动摇的原则：
1. **协议优先于功能** —— 先冻结协议 + 版本协商，再写功能
2. **Core 不依赖任何 IDE** —— 出现 `vscode` / `com.intellij` 概念就是架构失败
3. **所有副作用集中在 Tool Layer** —— 模型永不直接持有 fs / shell；读写一律经壳（未保存 buffer、IDE undo 栈、终端可见性都要求如此）

## 三个最容易被忽视、但决定成败的点

1. **不要用 VS Code Chat Participant API** —— 官方已废弃且不被 Copilot harness 支持（[已核实](https://code.visualstudio.com/api/extension-guides/ai/chat)，2026-12 版文档）。主路径是自建 Webview + 自建 Runtime；LM Tool / LM Provider 只作可选分发适配。
2. **Core 禁用原生模块**（tree-sitter / sqlite / keyring 都不行）—— 否则 macOS 公证、Windows 签名、Linux glibc 三个问题同时爆发。用纯 JS 替代方案，原生能力做成可选插件包。
3. **权限 + 回滚是 M1 的准入条件，不是功能** —— 首发就是 Agent，意味着第一天就会改用户代码。没有 checkpoint 就上线，一次误删就是产品终点。

## 动手第一步

先确认本机依赖齐全（通用要求见 [../env/local-setup.md](../env/local-setup.md)）：
**Node ≥ 22、pnpm、Bun、JDK 21、Gradle 9.0+**。

> 本机环境的具体版本、安装位置与踩坑记录已移到
> [../env/local-setup.md](../env/local-setup.md)，那是一台机器的实测记录，不要当规范读。

第 1 周的落地动作（详见 `02-路线图.md` §5）：

```bash
# 1. monorepo
mkdir vibecoding && cd vibecoding
pnpm init && printf 'packages:\n  - "packages/*"\n  - "extensions/*"\n' > pnpm-workspace.yaml

# 2. 协议包先建（唯一事实来源）
mkdir -p packages/protocol/src

# 3. VS Code 壳脚手架
pnpm dlx --package=yo --package=generator-code yo code

# 4. JetBrains 壳脚手架
#    https://github.com/JetBrains/intellij-platform-plugin-template → Use this template
#    必须用 org.jetbrains.intellij.platform 2.x + Gradle 9.0+，别抄 1.x 老教程
```

## 参考实现（带着具体问题去读，别通读）

- [Continue](https://github.com/continuedev/continue) — Apache-2.0，**最贴合本方案**：TS core + VSCode + JetBrains 双端 + Webview 复用
- [Cline](https://github.com/cline/cline) — Apache-2.0，Agent 状态机、审批流、checkpoints 实现
- [aider](https://github.com/Aider-AI/aider) — Apache-2.0，edit format 与弱模型适配（本地模型效果的关键经验）
- [Tabby](https://github.com/TabbyML/tabby) — Apache-2.0，跨平台分发与企业私有部署形态
- [OpenHands](https://github.com/All-Hands-AI/OpenHands) — MIT，沙箱与事件流/回放设计
- [vscode-extension-samples](https://github.com/microsoft/vscode-extension-samples) — webview / inline-completions / mcp-extension-sample
