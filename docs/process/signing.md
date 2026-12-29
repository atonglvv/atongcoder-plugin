# 签名与完整性

> 状态（2026-12-29）：**链路全部打通并做了真实验证；真实证书一个都没配。**
> 下面每条都标了「已验证 / 未验证」，别把骨架当成品。

## 1. 要解决什么

三个渠道各有一道平台级的"不受信任"拦截，它们检查的东西不一样：

| 渠道 | 用户看到的现象 | 平台检查的是 | 我们怎么解 |
|---|---|---|---|
| macOS Core 二进制 | 双击没反应 / "无法验证开发者" | Gatekeeper：codesign 签名 + 公证票据 | Developer ID 签名 + `notarytool` 公证 |
| Windows Core 二进制 | 蓝底"Windows 已保护你的电脑" | SmartScreen：Authenticode 签名 + 信誉 | Authenticode（EV 证书更快） |
| IDEA 插件 zip | Marketplace 拒收 / IDE 装完警告 | 插件签名（Marketplace ZIP Signer） | `signPlugin` 产出签名 zip |

外加一件跨渠道的事：**完整性**。产物要经过 CDN、网盘、邮件、企业代理，被截断或
换掉的现象和"软件有 bug"一模一样。所以每个产物登记 SHA256，用户在装之前能自己验。

## 2. 完整性（已验证）

```bash
pnpm release:manifest      # 扫描 dist/core、*.vsix、插件 zip → dist/release/
pnpm release:verify        # 重算并逐项比对，任何不一致退出码 1
```

- `dist/release/SHA256SUMS` —— 标准 `<sha256>  <路径>` 格式，**用户可以用系统工具验**：
  `shasum -a 256 -c dist/release/SHA256SUMS`（macOS）/ `sha256sum -c`（Linux）
- `dist/release/release-manifest.json` —— 结构化清单：版本、git commit、每个产物的
  size/sha256/**签名状态与签名人**。工作区有未提交改动时会显式警告（那种产物对应
  的不是干净提交，不该发布）

已验证：8+ 个真实产物（5 个 Core 二进制 + 2 个 vsix + 插件 zip）全部登记并复验一致；
`shasum -c` 通过。反向也验过：缺失文件、清单外的多余行、改一个字节，三种情况都退出码 1。

**清单会如实暴露签名状态**，这是它的第二个价值——它把"哪些二进制还没签"变成发布前
必须面对的一行列出来，而不是靠人记得。

## 3. macOS：codesign + 公证

```bash
export VIBECODING_MACOS_IDENTITY="Developer ID Application: 你的名字 (TEAMID)"
export VIBECODING_NOTARY_APPLE_ID=...   VIBECODING_NOTARY_TEAM_ID=...   VIBECODING_NOTARY_PASSWORD=...

pnpm sign:artifacts -- --require-signature          # 只签名
pnpm sign:artifacts -- --require-signature --notarize
```

脚本做四件事：`codesign --options runtime --timestamp` → `codesign --verify --strict`
→ **跑一次 `--version`** → （可选）`notarytool submit --wait`。

第三条是关键：签名会改写二进制，而 hardened runtime 会禁止 JIT。
**缺 entitlements 时的症状是"签名成功、公证也过，但一启动就崩"**，而且只在签名之后
才出现——本地跑得好好的。所以 `config/macos-entitlements.plist` 里给了
`allow-jit` / `allow-unsigned-executable-memory` / `disable-library-validation`，
并且脚本必须真把二进制拉起来一次才算过。

已验证（adhoc，即 `--adhoc` 用 `-` 身份）：
- 签名后 `codesign -dv` 显示 `flags=0x10002(adhoc,runtime)`，entitlements 确实嵌进去了
- 签名后二进制 `--version` 正常输出（当时为 `0.0.1`）（说明 JIT 豁免够用，没被 hardened runtime 打死）
- 未签名时脚本不会假装成功：没有 `VIBECODING_MACOS_IDENTITY` 就明确打印"跳过"

未验证：**真实 Developer ID 签名**、**公证**（没有账号，`--notarize` 分支从未执行过）。
另外裸二进制公证后**不能 staple**（只有 .app/.dmg 可以），票据只存在 Apple 服务器，
用户首次联网运行时由 Gatekeeper 在线校验——这条是设计约束，不是我们没做。

### 顺便发现：Bun 产物的签名身份不是我们

```
vibecoding-core-darwin-arm64  flags=0x20002(adhoc,linker-signed)   仅 linker adhoc
vibecoding-core-darwin-x64    Authority=Developer ID Application: Jarred Sumner (7FRXF46ZSN)
```

`bun build --compile` 出来的 macOS 产物**自带 Bun 作者团队的签名**（x64）或只有
linker 的 adhoc 签名（arm64）。所以"这个文件有签名"绝不等于"这是我们发的"。
manifest 因此把 `signed-by-other` 和 `signed` 分开报，避免拿别人的证书冒充我们的。
用真证书签名时 `codesign --force` 会覆盖掉 Bun 的签名，这是预期行为。

## 4. Windows：Authenticode（未验证）

```bash
export VIBECODING_WINDOWS_PFX=/secure/cert.pfx   VIBECODING_WINDOWS_PFX_PASSWORD=...
pnpm sign:artifacts -- --require-signature
```

用 `osslsigncode sign -pkcs12 ... -ts http://timestamp.digicert.com`。

**完全没验证过**：本机没有 osslsigncode、没有证书，这段代码一次都没执行。
本机能确认的只有：`release-manifest.mjs` 直接读 PE 头判断有没有 Authenticode 块
（Certificate Table 非空），当前 `vibecoding-core-win32-x64.exe` 判定为未签名。

## 5. IDEA 插件签名（已验证，自签证书）

Marketplace 2021 年起要求上传签名的 zip。`build.gradle.kts` 里已接线：

```kotlin
intellijPlatform {
    signing {
        certificateChain = providers.environmentVariable("CERTIFICATE_CHAIN")
        privateKey = providers.environmentVariable("PRIVATE_KEY")
        password = providers.environmentVariable("PRIVATE_KEY_PASSWORD")
    }
}
```

证书**只从环境变量读**，任何时候都不落仓库（私钥进 git 等于把发布权公开）。
`pnpm jetbrains:package <平台>` 检测到这两个变量就自动多跑 `signPlugin` 并用
官方 signer CLI 验签，产物是 `<名字>-signed.zip`；没配证书时明确打印"未签名"。

已验证（自签证书，`openssl req -x509` 现场生成的临时证书）：
- 配了证书 → Gradle 产出 `*-signed.zip`；配垃圾证书 → 任务失败（证明变量真的被读取）
- 官方 CLI 验签：签名 zip 退出码 0，未签名 zip 退出码 255，**篡改一个字节后
  "Signature of zip archive is invalid" 退出码 255** —— 说明验签是真在算，不是走过场
- 临时证书产物用完立即删除，绝不留在待发布目录

未验证：真实证书签名、Marketplace 实际接收。

### 两个坑（都踩过）

1. **`verifyPluginSignature` 恒为 `NO-SOURCE`**：它需要额外配置待验证的归档，没配时
   **什么也不做却 BUILD SUCCESSFUL**。把 NO-SOURCE 当"验签通过"是自我欺骗，所以
   `package-jetbrains.mjs` 直接调 signer CLI（可判定的退出码）。
2. **签名不是 `.sig` 文件**：Marketplace ZIP Signer 0.1.45 把签名写成一个追加在
   "最后文件数据之后、中央目录之前"的存储块，`unzip -l` 里**看不到任何 `.sig` 条目**。
   第一版检测按 `.sig` 找，于是把签名成功的包判成"未签"——差点得出"签名无效"的错误结论。
   现在按中央目录偏移与条目总长的差值判断（带长度头校验），结构不符时报 `unknown`
   而不是武断说 `unsigned`。

## 6. 证书运维（风险清单 F6）

- 三平台证书 + 公证账号是有过期周期的**运维资产**，不要挂在个人账号下
- 全部进 secret store（CI secrets / 密码管理器），仓库里只留变量名
- 到期日历提醒：macOS Developer ID 一年、Windows 证书看购买周期
- 换证书后历史版本的签名不受影响（有安全时间戳），但 **adhoc 签名没有时间戳**

## 7. 现在缺什么（诚实清单）

- ❌ 没有真实 Developer ID / Authenticode 证书，也没有公证账号
- ❌ 公证流程从未执行（`--notarize` 分支 0 次运行）
- ❌ Windows 签名路径 0 次运行
- ❌ CI 里没有签名步骤：`jetbrains` / `vscode-package` 两个 job 目前只产未签名包 +
  清单；接 secrets 后才会有签名产物
- ❌ `.vsix` / 插件 zip 内部**再往里**的 Core 二进制签名没有串起来——
  现在是对 `dist/core` 的二进制签名，打进 vsix 的是同一些文件，但"先签后打包"
  的固定流程还没写死（打包脚本不会替你签名）