# ADR-0002：Core 禁用原生模块，副作用一律经壳

**状态**：已采纳 · **日期**：2026-12 · **影响范围**：`packages/core`

## 背景

Core 要被编译成单二进制分发到 5 个平台（win32-x64 / darwin-arm64 / darwin-x64 / linux-x64 / linux-arm64）。
一旦引入原生模块（tree-sitter、better-sqlite3、keyring 之类），会同时引爆三个问题：

1. macOS 公证（notarization）需要每个原生二进制都签名
2. Windows 需要 Authenticode 签名与 VC++ 运行库
3. Linux 需要匹配 glibc 版本，否则老发行版直接 cannot open shared object

## 决策

- Core **只用纯 JS**，不引入任何原生模块，不做 fs / child_process 调用
- 所有副作用（读写文件、跑终端、弹审批框）都通过协议反向请求壳：`request/editor`、`request/permission`
- 原生能力将来若需要，做成**可选插件包**，不进 Core 主二进制
- CI 用 `plain:check` 强制检查：Core 源码出现 `fs` / `child_process` / `vscode` / `com.intellij` 符号即失败

## 否掉的方案

- **Core 里直接用 fs**（Cline 的形态）：实现简单，但拿不到 IDE 的未保存 buffer、绕过 undo 栈
- **用 sqlite 做索引**：查询强，但要交叉编译 5 份原生库
- **Electron/Node 运行时随包分发**：体积与签名成本高于收益

## 后果

- 好处：五平台二进制可信分发（133–155MB，纯 JS 编译）；IDE 语义能力（undo、未保存内容、终端可见性）天然正确
- 代价：每个副作用都要设计一次“协议往返”，延迟与错误路径变复杂
- 已知缺口：Core 内无法做重 CPU 的解析，索引方案必须选纯 JS 实现（见 01-架构设计 §7）
