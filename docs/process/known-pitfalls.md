# 已踩过的坑与解法（实战记录）

> 状态：现行，持续追加 · 最后更新 2026-12-29
>
> 与 [`../vibecoding-plan/03-风险清单.md`](../vibecoding-plan/03-风险清单.md) 的分工：
> 那份写**将来可能咬你**的风险；这份写**已经咬过我们**的具体故障、症状与解法。
> 遇到新坑请追加到这里，别只留在聊天记录里。

## 1. 构建与依赖

### 1.1 `Cannot find module '@vibecoding/protocol'`

**症状**：CI 的 `verify` job 在 ubuntu 上红，本地却正常。
**原因**：构建顺序。`core` 消费 `protocol/dist`，但根脚本没有先构建 protocol。
**解法**：根 `build` 脚本显式串行：`protocol → core → vscode`。
**教训**：monorepo 里"能并行"不等于"可以并行"，先确认依赖方向。

### 1.2 `corepack` 找不到

**症状**：Node 26 上 `corepack enable` 报 command not found。
**原因**：Node 26 起官方不再捆绑 corepack。
**解法**：`npm install -g pnpm`。
**教训**：别照抄旧教程里的 corepack 流程。

### 1.3 npm 装了包但命令不可用

**症状**：`npm i -g xxx` 成功，`xxx` 却不存在。
**原因**：npm 11 默认拦截安装脚本（新的安全策略），软链没生成。
**解法**：`npm i -g xxx --allow-scripts=xxx`。
**教训**：npm 的默认行为在变，遇到"装好了但用不了"先怀疑安装脚本被拦。

## 2. JetBrains / Gradle（最容易陷进去的一块）

### 2.1 `Error resolving plugin [id: 'org.jetbrains.intellij.platform', version: '2.1.0']` / "the plugin is already on the classpath with an unknown version"

**症状**：Gradle 连构建脚本都进不去。
**原因**：`settings.gradle.kts` 里用 `plugins { id("org.jetbrains.intellij.platform.settings") version "2.1.0" }`
声明了 settings 插件——它把插件塞进 classpath，但没声明版本，于是构建脚本里的 `id(...) version "..."` 冲突。
**解法**：删掉该声明，只用 `pluginManagement { repositories { ... } }`。
**教训**：`**.settings` 系列的 Gradle 插件与普通 `plugins {}` 用法不同，别混着写。

### 2.2 `Could not find idea:ideaIC:2026.1`

**症状**：依赖解析失败，且 group 变成了 `idea`。
**原因**：IntelliJ Platform Gradle Plugin 版本太老（2.1.0，2024 年的），不认识新坐标。
**解法**：升到 **2.20.1**。

### 2.3 `IntelliJ Platform Gradle Plugin requires Gradle 9.0.0 and higher`

**症状**：插件应用后立刻报版本不足。
**原因**：插件 2.20.1 的硬性要求；仓库当时用 Gradle 8.14。
**解法**：Gradle **9.9.4**（CI 的 `gradle-version` 与本地 wrapper 都要改）。

### 2.4 `IntelliJ IDEA Community (IC) is no longer published since 2025.3 (253)`

**症状**：`create("IC", ...)` 或 `IntelliJPlatformType.IntellijIdeaCommunity` 解析失败。
**原因**：2025.3 起 JetBrains 不再单独发布 IC 包。
**解法**：改用统一的 `intellijIdea(providers.gradleProperty("platformVersion").get())`，
实际解析为 `idea:idea:2026.1`。
**教训**：网上 90% 的 IntelliJ 插件教程（含官方模板的旧分支）都是 `create(...)` 写法，直接抄会失败。

### 2.5 空值 `gradle.properties` 让 Gradle 直接崩

**症状**：报错信息与配置文件无关，看起来像环境问题。
**原因**：类似 `org.gradle.java.home=` 这样的空值属性会让 Gradle 在解析参数阶段就崩。
**解法**：删掉空值属性，改由 `JAVA_HOME` 提供 JDK。CI 里加了 preflight 检查（正则扫空值行）。
**教训**：Gradle 的早期失败往往报错不指向真凶，preflight 检查值得写。

### 2.6 `Failed to load native library 'libnative-platform.dylib'`

**症状**：本地 Gradle 起不来。
**原因**：沙箱环境禁止写 `~`，Gradle 无法初始化 native services。
**解法**：`GRADLE_USER_HOME=<repo>/.cache/gradle-home`、`TMPDIR=<repo>/.cache/tmp`。
**教训**：受限环境跑 Gradle，先把可写目录指到仓库内。

### 2.7 Gradle 不接受 IDEA 自带的 JDK 25

**症状**：用 JBR 25 跑 Gradle 8.14 失败。
**解法**：显式 `JAVA_HOME` 指向 JDK 21（`jvmToolchain(21)` 与 IntelliJ Platform 2026.1
最低要求都是 21）。本机 2026-12-29 起已装 JDK 21（`/Library/Java/JavaVirtualMachines/jdk-21.jdk`），
IDEA 侧还要在 `Settings → Gradle → Gradle JVM` 选它，否则会用自带的 JBR。

### 2.8 `brew install gradle` 静默什么都没装

**症状**：命令退出码 0，`brew list` 里没有。
**解法**：从 services.gradle.org 下 zip 解包。
**教训**：在判断"装没装上"时别只看退出码，要验证 `which`/`list`。

### 2.9 `initializeIntelliJPlatformPlugin` 在断网/代理抖动时超时，整个打包失败

**症状**：

```
> Task :initializeIntellijPlatformPlugin
Failed to query the value of task ':initializeIntellijPlatformPlugin' property 'latestPluginVersion'.
Caused by: java.net.SocketTimeoutException: Connect timed out
```

命令行 `curl https://plugins.jetbrains.com` 却是 200，系统代理也是关闭的。

**原因**：IntelliJ Platform Gradle Plugin 2.20.1 的 `initializeIntelliJPlatformPlugin`
会**无条件**查 Marketplace 上「本插件的最新版本」，用来在版本号落后时打印提醒
（`InitializeIntelliJPlatformPluginTask.initialize()` 第一句就是 `checkPluginVersion()`）。
2.20.1 里 **没有开关能关掉这次查询**——`selfUpdateCheck` 与 `--offline` 只影响之后的
更新提示逻辑，管不到 `checkPluginVersion()` 自己。于是干净构建强依赖外网，
而我们的插件还没发布，这个查询永远没有实际价值。

**解法**：在 `extensions/jetbrains/build.gradle.kts` 里显式给该属性赋值，
Gradle 属性一旦有显式值就不再回落到背后的 `ValueSource`，网络请求因此不会发生：

```kotlin
withType<InitializeIntelliJPlatformPluginTask>().configureEach {
    latestPluginVersion.set(providers.gradleProperty("pluginVersion").get())
    selfUpdateCheck.set(false)
}
```

验证方式：用死代理把网络掐掉再跑，任务仍 `BUILD SUCCESSFUL`
（`GRADLE_OPTS="-Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=9" ... --rerun-tasks`）。

**教训**：**构建不应该依赖"查最新版本"这类非必要网络请求**。看到
`Failed to query the value of ... property` 这种报错，先怀疑该属性背后挂了远端
`ValueSource`，而不是去查网络或代理——根源在构建脚本对外网的隐式依赖。

### 2.10 面板报「找不到 Core 可执行文件」，但二进制就在旁边

**症状**：插件装进真 IDEA 后面板报
「找不到 Core 可执行文件。请在 Help > Edit Custom Properties 中设置 `-Dvibecoding.corePath=...`」，
而 `dist/core/vibecoding-core-darwin-arm64` 明明存在。

**原因**：`CoreConnection.pluginRoot()` 写死了 `<plugins>/vibecoding`。但 `buildPlugin`
的产物顶层目录取的是**工程目录名** → 实际安装成 `<plugins>/vibecoding-jetbrains/`。
于是「插件自带 `bin/`」与「monorepo `dist/core/` 回退」两条路径同时落空。

**解法**：不猜目录名，从**自身 jar 的位置**反推：`…/<任意目录名>/lib/x.jar` → 上两级即插件根。
另加一层兜底：遍历 plugins 目录找含同名 jar 的那一层。见
`extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/CoreConnection.kt` 的 `pluginRoot()`。

**教训**：
1. **任何"按目录名找自己"的逻辑都会在打包时失效**——目录名来自构建系统，不是你起的名字。
   凡是要定位自身安装路径，都用 code source location，不要用约定字符串。
2. 安装形态下「monorepo 回退路径」**永远不可能命中**（插件在 `~/Library/.../plugins/`，
   仓库在别处）。发布形态必须是**二进制随插件打包进 `bin/`**，不能指望回退。

### 2.10b 兜底路径「猜一个合理路径」比直接失败更糟

`pluginRoot()` 原先最后一步是 `return File(pluginsDir, "vibecoding")`——按
`pluginName` 猜目录名。当四条定位路线全失败时，它返回了一个**根本不存在的目录**，
于是面板报出：

```
插件根目录 = .../plugins/vibecoding
  bin/ = .../plugins/vibecoding/bin/vibecoding-core-darwin-arm64（不存在）
```

这看起来像"目录名不对"，实际是"一条定位路线都没走通"。用户为此多装了两轮插件。

**规则：定位失败就返回 null，并在错误信息里列出每条路线各自的失败原因。**
现在的实现是 `locatePluginRoot(): Pair<File?, List<String>>`，四条路线依次：
系统属性 → `PluginManagerCore`（官方入口）→ 自身 jar 反推 → 扫 `<plugins>` 认自家包。

还有一个容易忽略的点：这些反射都要用 `runCatching` 包住。
`PluginManagerCore.getPlugin(PluginId)` 在新版本 IDE 里可能已移除，
必须再退到 `getLoadedPlugins()` 按 id 过滤，否则整条路线静默失败。

### 2.11 `buildPlugin` 里加自定义文件的两种踩法

**踩法一：`tasks.named<Zip>("buildPlugin")` 写在 `tasks { }` 块里编译不过。**

```
Line 115: tasks.named<Zip>("buildPlugin") {
          ^ None of the following candidates is applicable: ...
```

`tasks { }` 的接收者是 `TaskContainerScope`，其中 `named` 的签名与
`TaskContainer.named<T>` 不同，传 `Zip` 类型参数会撞上 receiver type mismatch。
**把这段配置放到 `tasks { }` 块之外**（顶层 `tasks.named<Zip>(...)`）即可。

**踩法二：`into("${project.name}/bin")` 会让 zip 里套两层目录。**

`buildPlugin` 的 zip 根目录**已经**是插件目录（jar 就在 `<名字>/lib/`），
再写一遍 `${project.name}` 会得到 `<名字>/<名字>/bin/`。
**只写 `into("bin")`。**

验证必须用 `unzip -l` 看真实层级，别只看 `BUILD SUCCESSFUL`——
这两种错误都不影响构建通过，只会让插件装完找不到二进制。

### 2.12 gradle wrapper 生成的是 IDEA 自带版本（9.3.0），会联网下载

`gradle wrapper` 写的是当前 Gradle 版本对应的 `distributionUrl`，
首次 `./gradlew` 会去 `services.gradle.org` 下载 **整个发行包**，
弱网下直接 `Downloading ... failed: timeout (10000ms)`。

**解法**：优先用本地已解压的 Gradle（本机 `/tmp/gradle-9.9.4/bin/gradle`），
或用 `--gradle-user-home` 指到已有缓存的目录；确定要发 wrapper 时把
`distributionUrl` 改成团队约定的版本并保证有人能下到。
注意 `/tmp` 会被系统清空，长期方案仍是把 wrapper 提交进仓库并缓存发行包。

### 2.13 升级插件后 IDEA 只是「热加载」，旧面板还在跑旧代码

装新版 zip 后 idea.log 里是：

```
INFO - #c.i.i.p.DynamicPlugins - Plugin dev.vibecoding loaded without restart in 25 ms
```

**这不等于升级生效**。Tool Window 里已经创建好的面板对象挂在旧 classloader 上，
用户点「发送」仍走旧代码，于是看到的还是升级前那条报错——而且面板里
**上一次的对话内容还在**，这就是判断依据：新创建的 Tool Window 应该是空白。

判断办法：
1. 面板里是否还留着升级前的消息 → 是，就是旧实例；
2. `idea.log` 里有没有本次启动的 `启动 Core: …` 日志 → 没有，说明新代码根本没跑。

**结论：验证升级必须 `Cmd+Q` 完全退出再开，不能依赖热加载。**

### 2.14 同版本号的插件包会被 IDEA「静默跳过」安装

重打包同一个版本号的 zip 去 Install Plugin from Disk，IDE 可能直接判定
"已安装同版本"，什么提示都没有，磁盘上的 jar **还是旧的**。用户以为装过了，
于是反复看到一模一样的报错，白白怀疑代码。

判断很简单，比时间戳就行：

```bash
md5 -q "$HOME/Library/Application Support/JetBrains/IntelliJIdea2026.1/plugins/vibecoding-jetbrains/lib/"*.jar \
        extensions/jetbrains/build/libs/*.jar
```

**处置**：每次重新分发都把 `pluginVersion`（`gradle.properties`）升一格。
壳的构建号与 Core 版本解耦——跨壳不兼容由 `PROTOCOL_VERSION` 协商，
所以壳可以独立升号。

## 3. CI

### 3.1 `smoke-binary` 报 `Cannot find module '.../scripts/probe-binary.mjs'`

**症状**：二进制能跑（`--version` 输出正常），但探测脚本找不到。
**原因**：该 job **漏了 `actions/checkout`**，runner 上只有 artifact，没有源码。
**解法**：加 `actions/checkout@v4`。
**教训**：只下载 artifact 的 job 也需要 checkout——脚本、配置都在仓库里。

### 3.2 Windows job：`chmod: cannot access 'dist/core/vibecoding-core-windows-x64.exe'`

**症状**：`exit 127`，看起来像 Windows 特有问题。
**原因**：产物名是 `vibecoding-core-win32-x64.exe`（与 `Platform` 枚举同名），CI 写的是 `windows-x64`。
**解法**：不再硬编码文件名，改成按平台前缀匹配：`ls dist/core | grep -E "^vibecoding-core-${{ matrix.target }}"`。
**教训**：同一份命名在两处维护必然漂移。**命名的唯一来源必须是代码**（`pack.ts` 的 `TARGETS`）。

## 4. 运行时与协议

### 4.1 界面"点了没反应"，日志一切正常

**原因**：某处往 stdout 打了日志，污染了协议流，帧解析失败后静默丢弃。
**解法**：所有日志走 stderr；`main.ts` 里只有 `--version` 允许写 stdout。测试专门守这条。
**教训**：自定义 stdio 协议的第一条纪律就是 stdout 纪律。

### 4.2 关掉 IDE 后后台还留着 Core 进程

**原因**：壳没有在 `deactivate` 时断开 stdin / 发 `shutdown`。
**解法**：两条路都做——壳主动 `shutdown`，Core 读 stdin EOF 也自行退出。
**验证**：e2e 测试「shutdown 后进程正常退出」「壳断开 stdin 时 Core 自行退出」。

### 4.3 JetBrains 侧操作报 `-32001`

**这不是 bug**，是设计：JetBrains 的写入必须走 PSI + `WriteCommandAction` 才能进 undo 栈，
直接落盘会毁掉用户的撤销历史。未实现的操作明确拒绝，比偷偷做到一半安全。

## 5. 本机环境（macOS arm64 实测）

- Homebrew 上 `node` / `node@24` / `node@22` 的 bottle 为空 → 会走源码编译（数小时），改用官方 arm64 包
- `/etc/paths` 里 `/usr/local/bin` 排第一，会命中旧的 x86 Node → PATH 必须前置 `~/.local/bin`
- `ps` 命令在沙箱里被拒；`timeout` 命令在 macOS 上不存在（用 `gtimeout` 或自己写）

详见 [`../env/local-setup.md`](../env/local-setup.md)。

## 6. 记录新坑的格式

追加时请写清四段，否则半年后没人看得懂：

```
### 编号 一句话症状

**症状**：用户/CI 看到什么
**原因**：真正的根因（不是表象）
**解法**：改了什么
**教训**：下次怎么提前避免（这一条最重要）
```

## 2.15 契约测试必须自己先"红"一次，否则可能在空转

写完 TS ↔ Kotlin 的帧 fixture，全绿。但"全绿"有两种可能：真一致，或者根本没在比较
（路径写错、用例没读到、断言写成了恒真）。这次验证办法：把 `Framing.kt` 的
`payload.size` 改成字符数 `body.length`，重跑——`06-unicode-and-escapes` 立刻报错，
其余七条照旧通过。改回即恢复全绿。

**规矩**：新增"两端一致性"类测试，必须做一次变异验证（故意破坏一端，确认只有该抓的
用例失败）。另外 fixture 目录为空时要显式报错，否则路径写错 = 零用例通过 = 假绿。

附带一个 Kotlin 小坑：字符串里写中文引号 `"零用例通过"` 会被 kotlinc 当成嵌套字面量报
`unresolved reference`，用 `「」` 或转义。

## 2.16 签名验证的三次"看起来成功"

给 IDEA 插件接签名时，连续遇到三个都能骗过人的"成功"：

1. **`verifyPluginSignature` 恒为 `NO-SOURCE`**。它需要额外配置待验证的归档，没配时
   **什么也不做，却 `BUILD SUCCESSFUL`**。如果把它当验收标准，等于永远通过。
   改用官方 signer CLI：未签名 zip 退出码 255，签名 zip 0，**篡改一个字节后
   "Signature of zip archive is invalid" 也是 255**——这才可判定。
2. **签名不在 `.sig` 文件里**。Marketplace ZIP Signer 0.1.45 把签名写成追加在
   "最后文件数据之后、中央目录之前"的存储块，`unzip -l` 里看不到任何 `.sig` 条目。
   按 `.sig` 检测会把签名成功的包判成未签名，差点得出"签名没生效"的错误结论。
   现在按中央目录偏移 − 条目总长判断，并对长度头做校验，结构不符就报 `unknown`
   而不是武断说 `unsigned`。
3. **Gradle 构建缓存会让签名任务"从缓存恢复"**。第二次跑 `signPlugin` 直接
   `FROM-CACHE`，输出是上一次的（未签名）结果，看起来"跑过了"。验证签名链路时必须
   `--no-build-cache --rerun-tasks`，否则在验证一个根本没执行的任务。

另外一个反直觉事实：`bun build --compile` 的 macOS 产物**自带 Bun 作者团队的
Developer ID 签名**（x64），arm64 则是 linker 的 adhoc 签名。所以"文件有签名"
不等于"这是我们签的"——检测时必须把 `signed-by-other` 和 `signed` 分开报。

## 2.17 用「假端点」证明流式链路，而不是 mock 掉 fetch

想测"流式",最省事的写法是把 `fetch` mock 成返回一串 SSE 字符串。这样测出来的
只是「我以为网络会怎么表现」，而不是「网络会怎么表现」。真实世界里至少三件事
mock 不会告诉你：一个事件被 TCP 切成两段、代理插一行心跳注释、连接不打招呼就断。

所以 provider 层的测试全部起**真 HTTP 服务**（`node:http` 监听 127.0.0.1，真 SSE 帧），
客户端走真 `fetch`。代价是测试里多了端口与收尾，收益是「SSE 解析 + 取消 + 错误映射」
这三块最脆弱的地方跑的是真链路。

更进一步：`scripts/probe-binary.mjs` 现在会让**编译后的单二进制**跑同一件事
（真发请求、真解流、真拿 usage）。因为 Node 里跑通 ≠ Bun 编译产物里跑通，
这个差别正好是我们在路线图里标记的风险点。2026-12-29 实测 darwin-arm64 与
darwin-x64 通过；Windows/Linux 仍未验证过，别当成已支持。

## 2.18 密钥不要经过「顺手可写文件」的地方

Core 被 `plain:check` 禁止 import `node:fs`，所以它连把 key 写进磁盘的能力都没有——
这不是洁癖，是让"泄露密钥"这件事在架构上难以发生。壳负责持久化（SecretStorage），
Core 只在内存里存，进程退出即消失。

有两个容易破坏它的地方：
1. 给 `provider/configure` 加"顺便把配置存一份"的实现（"下次启动就不用配了"）——禁止。
2. 把 key 打进日志/错误信息便于排查——禁止。日志只允许出现 `hasApiKey=true/false`。
   错误体里如果服务端回显了 key（有些网关会），我们截断 600 字符也只是减少扩散，不能当安全。

## 2.19 真端点第一次调用就教了一课：402 不是 503

本地假端点永远只回我们**想到**的状态码。真 DeepSeek 端点在余额为 0 时回的是
HTTP **402** + `insufficient_balance_error`——这个码我们没写映射，于是落到兜底的
`PROVIDER_UNAVAILABLE`（"服务不可用，可重试"）。用户按这个提示会一直重试，而问题在钱上。

结论：错误码映射必须按**用户下一步该做什么**分类，而不是按"是不是 2xx"分类。
现在的分法是：鉴权(换 key) / 限流(等) / 额度(充钱) / 上下文(缩) / 故障(重试)。
再加新 provider 时，先查它的错误码文档，把"钱"和"权限"分清楚。

顺带一个诊断技巧：**402 本身是好消息**。它证明鉴权头被接受、请求体格式合法、网络可达——
只是账户没钱。所以"真 key 验证"失败时不要直接判死刑，要读出让错误到底在链路的哪一段。
`scripts/verify-live-provider.mjs` 对 402 单独返回退出码 3（环境/账户问题），与代码问题区分。

`.cache/deepseek.key` 是本机放 key 的约定位置（`.cache/` 与 `*.key` 都在 .gitignore 里），
脚本优先读 `DEEPSEEK_API_KEY`。这两个来源都不会进仓库，也不会出现在脚本输出里——
脚本对它的所有输出都过一遍字符串替换。

## 2.20 JetBrains 插件开发里两个反复出现的自欺

**其一：`compileKotlin UP-TO-DATE`。** 加完新文件跑 `gradlew buildPlugin`，任务是
`UP-TO-DATE`、`BUILD SUCCESSFUL`，看起来"改完了"——但如果源文件时间戳没变（或上一次
构建中途被打断），编译产物可能就是旧的。验证办法是直接查产物：
`find build/classes -name 'Xxx.class'` 与 `unzip -l …zip | grep bin/`。
**看任务状态不算验证，看产物才算。**

**其二：`kotlinc` 编译通过 ≠ 独立 java 能跑。** `ProviderConfigCheck` 第一次运行抛
`NoClassDefFoundError: kotlin/collections/CollectionsKt`——kotlinc 编译时自带 stdlib，
裸 `java -cp` 不带。运行时要把 `kotlinc/lib/kotlin-stdlib.jar` 也放进 classpath。

另外，`gradle --offline` 能跑 `buildPlugin` / `verifyPluginStructure`（会校验 plugin.xml
里的 service/configurable 声明与类是否真的在产物里），这两条是"没网也能做的部分验证"。
但它们**不启动 IDE**，所以钥匙串读写、设置页渲染、配置是否真的下发到 Core，仍然是
未验证状态——不要拿"BUILD SUCCESSFUL"当"插件能用"。

## 2.21 平台名不能从文件名里"猜"

`probe-binary.mjs` 一度写成 `file.split('/').pop()` 当 `client.platform`，
于是协议收到的是 `vibecoding-core-darwin-arm64`，被枚举当场拒绝（`-32602`），
三平台二进制探测全部失败。**这类脚本最容易出的错不是逻辑，而是"取了个看起来像的值"**：
平台名是协议枚举，只能按已知后缀匹配（或由调用方显式传入），不能靠文件名凑。
另外它还说明一件事：**改了脚本要在本地真跑一遍**，别指望"CI 会告诉我"——
CI 红了也可能没人看，而本地一次 `node scripts/probe-binary.mjs dist/core/...` 只要 5 秒。

## 2.22 本地绿 ≠ CI 绿：先对齐"覆盖面"，再刷绿

`pnpm verify` 曾经**不含**「探测宿主机二进制」这一步，而 CI 的 verify job 含。
于是把 probe 的平台名改坏之后：本地一路绿，CI 三个平台的 verify 加 smoke-binary 全红。
这类问题的根不是某个 bug，而是**两套流水线的覆盖面对不齐**，绿了也没意义。

现在的约定：

- `pnpm preflight` = 本地能做的全套（verify + 按宿主机打包 + 探测二进制）
- `pnpm ci:status` = 用公开 REST API 查**当前 HEAD** 的真实结论（无需 `gh`、无需 token）
- 推送后跑一次 `pnpm ci:status`。它退出码 2 表示"还在跑"，**不能当成通过**；
  这个脚本刻意把 queued 和 success 分开，就是为了不让"看起来绿"混过去

## 2.23 `cancel-in-progress: true` 会让前一个提交永远没有结论

原先 CI 的 `concurrency` 是无条件 `cancel-in-progress: true`。效果看着很合理
（推得快就取消旧的、省 runner），但它有个代价：`main` 上一连推两个提交时，
前一个 run 会被取消，**conclusion = cancelled**。那个提交就没有完整结论了——
如果它本来只在 macOS 上红（macOS runner 排队最慢），这条信息会被永久吞掉。

实例：`08a96bd` 的 `verify (macos-latest)` 还在排队时被 `32333ee` 取消。

改法：只在 PR 上取消，`main` 上不取消：

```yaml
concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
```

代价是 `main` 上的 run 会串行排队（每个约 5–10 分钟）。换来的是"每个提交都有结论"，
这对一个**把 CI 当唯一多平台证据**的项目是划算的：结论不全，等于没测。

## 2.24 块注释里写 `**/*.ts` 会把注释提前结束

在 `/** ... */` 文档注释里描述 glob 模式，写成 `形如 `**/*.ts`` 时，
`*/` 出现在 `**/` 的尾部，TypeScript 认为注释到此结束，后面半句变成代码：

```
src/index.ts(250,17): error TS1003: Identifier expected.
src/index.ts(676,23): error TS1160: Unterminated template literal.
```

报错位置（676 行、模板字符串未闭合）离真正原因（250 行的注释）很远，
第一反应很容易怀疑是 zod schema 或模板字符串写坏了。

规避：注释里提到 glob 时写成 `形如 **/*.ts 的 glob`（用行注释 `//`），
或用反斜杠转义掉中间那个 `*/`。CI 里 `pnpm typecheck` 会挡住，但别浪费十分钟找它。

