# 本机环境记录（macOS arm64）

> **状态：一次性记录，随时会过期。** 最后更新 2026-12-28（某台 Apple Silicon Mac 实测）。
> 这不是项目要求，只是“当时这台机器怎么配的、踩过哪些坑”。其他机器请按通用要求自行安装。

## 通用要求（所有机器）

| 依赖 | 版本要求 | 用途 |
|---|---|---|
| Node.js | ≥ 22（本项目在 26 上验证） | 全部 TypeScript 构建 |
| pnpm | ≥ 9（本项目在 12 上验证） | monorepo |
| Bun | ≥ 1.1 | Core 单二进制交叉编译 |
| JDK | **21** | JetBrains 插件工具链 |
| Gradle | **9.0+** | 插件 2.20.1 硬性要求（低于 9 直接拒绝应用） |

## 这台机器当时的状态

| 项目 | 版本 | 位置 |
|---|---|---|
| Node | v26.15.1 LTS（原生 arm64） | `~/.local/node-v26.15.1-darwin-arm64`，经 `~/.local/bin` 软链 |
| npm / npx | 11.21.3 | 同上 |
| pnpm | 12.31.0 | npm 全局安装 |
| JDK | 17.0.12 | 系统已有（**不满足插件要求的 21**） |
| IDEA | 2026.1.4 | `/Applications` |

PATH 已在 `~/.zshrc` 与 `~/.bash_profile` 顶部前置 `$HOME/.local/bin`
（必须，否则会命中 `/etc/paths` 里排第一的 `/usr/local/bin`）。旧 Node v14（x86_64，Rosetta）已移除。

## ⚠️ 这台机器上 Homebrew 装不了 Node

实测 `brew info node` / `node@24` / `node@22` 三个公式的 `bottle.stable.files` **全为空**
（0 个预编译平台），brew 只能从源码编译，而 node 的构建依赖含 llvm + rust，是数小时量级。
已改用官方 arm64 二进制包（SHA256 与 `SHASUMS256.txt` 核对一致）。

判断方法（换机器时先跑这个）：

```bash
brew info --json=v2 node | python3 -c "import json,sys; print(len(json.load(sys.stdin)['formulae'][0]['bottle']['stable']['files']))"
# 0 → 会走源码编译，别用；>0 → 可以用
```

## 升级 Node 时踩过的点

1. **Node 26 不再捆绑 corepack**（官方已移除）→ pnpm 用 `npm install -g pnpm`，不要 `corepack enable`
2. **npm 11 默认拦截安装脚本**（新安全策略）→ 装带 install script 的包要加 `--allow-scripts=<包名>`，
   否则软链不生成、命令不可用
3. 新 Node 装在用户目录、不经 sudo → 升级/回退只需替换 `~/.local/node-v*` 目录并重指软链，不动系统

## Gradle 相关（2026-12-28 更新）

- 插件 2.20.1 要求 Gradle ≥ 9.0，CI 用 9.9.4；仓库当前还没有 wrapper，本地用一次
  `gradle wrapper --gradle-version 9.9.4` 生成，之后一律 `./gradlew`
- 首次 `buildPlugin` 要下载 1.6GB 平台包，慢网络下 20 分钟以上属正常
- 本机 JDK 只有 17：可以完成依赖解析与配置阶段（用 `JAVA_HOME` 指向 17 启动 Gradle），
  但 `jvmToolchain(21)` 的编译任务需要真 JDK 21，否则报 “No matching toolchains”
