# 发布流程

> 状态：现行（**尚未发布过任何版本**，这是首次发布前的预案） · 最后更新 2026-12-29
>
> 本文描述"怎么把一个版本发出去"。当前实际情况：三个分发渠道都还没有首次发布，
> 签名/公证/市场发布全部未验证。写得早是因为**发布流程必须在上线前定型**，
> 临时抱佛脚一定会出事（尤其是签名和回滚）。

## 1. 版本号规则

三个版本号**互相独立**，不要混：

| 版本 | 位置 | 含义 |
|---|---|---|
| 产品版本 | 各 `package.json` 的 `version`、`packages/core/src/version.ts`、`extensions/jetbrains/gradle.properties` 的 `pluginVersion`、`CHANGELOG.md` 的小节标题 | 用户看到的插件版本，SemVer；由 `pnpm check:version` 强制一致 |
| 协议版本 | `packages/protocol/src/index.ts` 的 `PROTOCOL_VERSION` | 壳与 Core 的契约版本，**只在协议不兼容时 bump 主版本** |
| 平台版本 | `extensions/jetbrains/gradle.properties` 的 `platformVersion` | 编译所用 IDEA 版本，跟产品发布无关 |

关键约束：**壳与 Core 可以分别升级**。因此：

- 插件新版本必须能拉起旧 Core（反之亦然），靠 `initialize` 的 `compatible` 协商
- 协议主版本变化 = 必须同时发壳与 Core，并在 UI 里给出明确的升级提示
- 插件 `sinceBuild`/`untilBuild`（当前 `261` / `262.*`）决定用户能看到插件的最低/最高 IDEA 版本

## 2. 发布前检查清单

- [ ] `main` 上 CI 四个 job 全绿
- [ ] `pnpm verify` 本地全绿
- [ ] 5 平台二进制全部产出且 `probe-binary.mjs` 在**每个目标平台**通过
      （交叉编译只能证明产物生成，运行验证必须在目标系统上做）
- [ ] JetBrains zip 在真 IDEA 里装一次，确认面板能显示、能握手
- [ ] VSIX 在干净 VS Code 里装一次（`code --install-extension xxx.vsix`）
- [ ] `CHANGELOG.md` 已更新，说明不兼容变更
- [ ] `pnpm check:version` 通过（根、各 `package.json`、`version.ts`、JetBrains
      `pluginVersion`、CHANGELOG 小节必须一致；协议版本独立校验）
      —— 这条曾经只是清单里的一行字，于是真的漏过一次（0.0.1 / 0.0.3 / 0.1.0 三套并存）
- [ ] 文档里所有"未实现"仍然属实（不能写着未实现其实已实现，反之更糟）

## 3. 三个分发渠道

### 3.1 VS Code 扩展（`.vsix`）

```bash
pnpm vscode:package                 # 当前宿主机的平台
pnpm vscode:package linux-x64       # 指定平台
pnpm vscode:package --all           # 五个平台全打
# 产物：extensions/vscode/vibecoding-vscode-<version>-<平台>.vsix
```

脚本（`scripts/package-vscode.mjs`）做三件手工容易漏的事：

1. 确认 `dist/core/` 里有对应平台的二进制，缺了自动 `pnpm core:pack <平台>` 交叉编译；
2. 把它复制进 `extension/bin/`，**并清掉其它平台的二进制**（否则 vsix 里会塞进多份 130MB 运行时）；
3. 用 `vsce package --target <平台>` 打包，产物名带平台后缀。结束后删除中间目录 `bin/`。

这样 Windows/Linux 用户装到的是**带对应二进制**的包，不会出现"装上了但跑不起来"。

发布到 Marketplace 需要：Azure DevOps PAT、publisher 账号、`vsce publish`。
**尚未做过，首次发布前需验证一遍权限与包体积限制**（单包 68–80MB，接近部分渠道的上限）。

### 3.2 IDEA 插件（`.zip`）

```bash
pnpm jetbrains:package                # 当前宿主机的平台
pnpm jetbrains:package win32-x64      # 指定平台
pnpm jetbrains:package --all          # 五个平台全打
# 产物：extensions/jetbrains/build/distributions/vibecoding-jetbrains-<version>-<平台>.zip
```

`-PcorePlatform=<平台>` 决定 zip 里放哪个平台的 Core，所以**一台 mac 能出五个平台的包**
（Core 侧靠 Bun 交叉编译）。产物名必须带平台后缀：否则五个包同名，后打的会静默覆盖前一个，
看起来"打了五个"其实只剩一个。

Gradle 选取顺序（脚本内置）：`$GRADLE_CMD` → PATH 里的 `gradle` → `./gradlew`。
CI 的 `jetbrains` job 目前仍只打**宿主平台**，可先手动下载 artifact 试用。

发布到 JetBrains Marketplace：需要账号 + 插件签名（`signPlugin` 任务，需证书与私钥）。
**尚未做**。注意：带原生二进制的插件必须声明 `com.intellij.modules.platform` 之外的依赖要谨慎，
我们目前只依赖平台模块，保证 Community 版可用。

### 3.3 Core 二进制

产物命名固定（`pack.ts` 的 `TARGETS` 是唯一来源）：

```
vibecoding-core-darwin-arm64
vibecoding-core-darwin-x64
vibecoding-core-linux-x64
vibecoding-core-linux-arm64
vibecoding-core-win32-x64.exe
```

每个约 133–155MB。发布前必须解决的三件事：

1. **签名**：macOS 公证（notarization）、Windows Authenticode。未签名的二进制会被
   Gatekeeper/SmartScreen 拦。🟡 **骨架已通、真证书没配**，见
   [`signing.md`](signing.md)
2. **完整性**：`pnpm release:manifest` 出 `SHA256SUMS` + 清单，`pnpm release:verify`
   复算比对；用户侧 `shasum -a 256 -c`。✅ 已实现并实测
3. **下载与更新**：谁来下载、下载到哪、失败怎么重试、怎么增量更新 ❌ 未做

### 3.4 完整性清单（每次发布必做）

```bash
pnpm release:manifest      # 登记所有产物 → dist/release/{SHA256SUMS,release-manifest.json}
pnpm release:verify        # 复算比对；任何不一致退出码 1
pnpm sign:artifacts -- --require-signature   # 有证书时签名（无证书会直接失败）
```

清单里每个原生二进制都带签名状态（`signed` / `signed-by-other` / `adhoc` / `unsigned`）。
**发布前必须没有 `adhoc` 和 `unsigned`**——尤其注意 Bun 交叉编译出来的
darwin-x64 自带 Bun 作者团队的签名，manifest 会把它标成 `signed-by-other`（不是我们签的）。

## 4. 发布步骤（人工，暂不自动化）

```bash
# 1. 从 main 拉发布分支（或直接在 main 上打 tag）
git checkout main && git pull

# 2. 改版本号（三处）
#    package.json / packages/*/package.json / extensions/vscode/package.json
#    packages/core/src/version.ts
#    必要时 bump PROTOCOL_VERSION

# 3. 更新 CHANGELOG.md（把 [Unreleased] 变成正式版本）

# 4. 全量验证
pnpm verify
pnpm core:pack && for f in dist/core/*; do pnpm probe "$f"; done

# 5. 提交 + 打 tag + 推送
git commit -am "chore(release): v0.2.0"
git tag -a v0.2.0 -m "v0.2.0"
git push && git push --tags
```

Tag 之后由 CI 构建产物（**当前还没配置 tag 触发的发布 job，需要补**）。

## 5. 回滚预案

| 情况 | 动作 |
|---|---|
| 插件有严重 bug | Marketplace 下架该版本；Core 侧保留旧版本二进制可用（保证降级能跑） |
| Core 二进制有问题 | 因为壳可以独立升级，优先发新 Core；不行再回退插件版本 |
| 协议不兼容导致完全不可用 | **必须同时回滚壳与 Core**，这是最坏情况，也是为什么协议变更要慎重 |

原则：**任何一次发布都要能回到上一版**。这也意味着发布前必须验证"新版壳 + 旧版 Core"能跑，
否则回滚只是一句空话。

## 6. 现在缺什么（诚实清单）

- ❌ 没有 tag 触发自动发布
- ⚠️ CI 有 `jetbrains` / `vscode-package` 两个打包 job，但**只打 linux-x64**；
  Windows/macOS 的包仍需本地打或扩展 matrix（未做）
- 🟡 签名/公证：链路已通并做过真实验证（自签证书 + adhoc），**但没有真实证书**，
  见 [`signing.md`](signing.md)；Windows 签名路径一次都没跑过
- ✅ 有 `SHA256SUMS` + `release-manifest.json`（`pnpm release:manifest` / `release:verify`）；
  ❌ **安装期的自动校验还没做**（现在是用户手动 `shasum -c`，插件不验）
- ❌ 没有自动更新通道
- ~~❌ VSIX 打包脚本只支持单平台~~ ✅ 两个壳都按平台出包（`scripts/package-*`），实测
  darwin-arm64 与 win32-x64 两个平台各有产物
- ❌ Windows/Linux 的包**没在真机装过**——能不能跑仍是未知，别当成已支持
- ❌ 没有真正发布过（首次发布的所有账号/权限问题都未验证）

这些不影响 M0 的验证（用 artifact 手动装即可），但**上线前必须逐条关闭**。
相关风险见 [`../vibecoding-plan/03-风险清单.md`](../vibecoding-plan/03-风险清单.md) A 组（跨平台分发）。