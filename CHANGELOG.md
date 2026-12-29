# 变更日志

本文件记录所有值得用户/协作方知道的变化。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

注意：**产品版本与协议版本是两套独立版本号**（见 [`docs/process/release.md`](docs/process/release.md) §1）。

## [Unreleased]

### 计划中（M1）

- Core 接入第一个模型 provider（OpenAI 兼容协议，覆盖 DeepSeek / Ollama / LM Studio）
- 工具层：`read_file` / `write_file` / `list_dir` / `run_command`，全部经 `request/editor`
- 权限审批 UI 两端落地（`destructive` 必问已在协议层硬编码）
- Checkpoint 与回滚（shadow git dir）

## [0.1.0] - 2026-12-29

M0「骨架与地基」。这一版的交付物不是功能，而是**一条真实的、两端都能跑的链路**。

### 新增

- **协议 `vibe-agent` v0.1**（`packages/protocol`）：`Content-Length` 帧编解码、zod schema、
  方法表、错误码、风险等级与模式、能力协商
- **Core**（`packages/core`）：stdio JSON-RPC 服务端、方法分发、会话记账、
  编辑器反向调用网关（`request/editor`）、`--version` / `--stdio` 入口
- **VS Code 扩展**（`extensions/vscode`）：启动 Core、握手、Webview 面板、
  `fs/read` `fs/write` `fs/stat` `fs/previewDiff` `open/show` 实现（写入带乐观锁）
- **JetBrains 插件**（`extensions/jetbrains`）：JCEF 面板、启动 Core、握手、
  `fs/stat` `fs/read` 实现；`fs/write`/`terminal/run` 明确返回 `-32001`
- **分发**：Bun 交叉编译 5 平台单二进制（133–155MB/个）
- **CI**：4 个 job（verify 三平台矩阵、binaries、smoke-binary 三平台矩阵、jetbrains）

### 变更

- 采用 **Apache-2.0** 许可证（含专利授权条款）
- JetBrains 侧改用 IntelliJ Platform Gradle Plugin **2.20.1** + Gradle **9.9.4** +
  `intellijIdea(2026.1)`（2025.3 起 IC 包不再单独发布）

### 修复

- CI：构建顺序导致 `Cannot find module '@vibecoding/protocol'`
- CI：`gradle.properties` 空值属性让 Gradle 在解析阶段崩溃
- CI：`settings.gradle.kts` 误声明 `intellij.platform.settings` 导致插件类路径冲突
- CI：`smoke-binary` job 缺少 checkout 导致探测脚本不存在
- CI：Windows 产物名硬编码不一致（`windows-x64` vs `win32-x64`），改为按平台前缀匹配

### 已知限制

- **没有任何模型接入**，`provider/*` 只有协议定义
- 没有 Agent 循环、没有工具层、没有 checkpoint/回滚、没有代码索引
- JetBrains 插件尚未在真机 IDEA 中验证加载与渲染（CI 只证明能打包）
- 协议尚未做 TS ↔ Kotlin 的 fixture 双向校验
- 未做二进制签名、未发布到任何市场

### 验证

- 协议帧格式测试 7 项、Core 端到端测试 12 项、VS Code 冒烟测试、
  三平台二进制真实握手探测——全部通过
