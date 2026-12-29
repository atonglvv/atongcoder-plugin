// JetBrains 插件构建：IntelliJ Platform Gradle Plugin 2.x
//
// 注意几个 2.x 与 1.x 的破坏性差异（网上大量教程还是 1.x，照抄会失败）：
//   1. 插件 id 从 org.jetbrains.intellij 变成 org.jetbrains.intellij.platform
//   2. intellij { } 块改为 intellijPlatform { }，依赖用 intellijPlatform { create(...) }
//   3. patchPluginXml / buildSearchableOptions 等任务的配置位置移动
//
// 构建前置：JDK 21（本机若只有 17，需要先装 21）

import org.gradle.api.tasks.bundling.Zip
import org.jetbrains.intellij.platform.gradle.tasks.InitializeIntelliJPlatformPluginTask

plugins {
    id("java")
    // Kotlin 版本必须 ≥ 目标平台 jar 的编译版本，否则会报
    // "class was compiled with an incompatible version of Kotlin"。
    // 用 kotlinc 直编时也复现过这个问题（见 scripts/check-kotlin.sh 里的说明）：
    // IDEA 2026.1 的平台 jar 比 2.1 新，所以这里不取 2.1。
    id("org.jetbrains.kotlin.jvm") version "2.2.20"
    id("org.jetbrains.intellij.platform") version "2.20.1"
}

group = providers.gradleProperty("pluginGroup").get()
version = providers.gradleProperty("pluginVersion").get()

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    // 用 IDEA Community 作为编译目标；Ultimate 的 API 是超集，
    // 只要不碰 Ultimate 专有 API，同一份产物在两者都能跑。
    intellijPlatform {
        // 2025.3 起 JetBrains 不再单独发布 Community 包（IC），
        // 改用统一的 intellijIdea(...)；仍用 create("IC", ...) 会报
        // "IntelliJ IDEA Community (IC) is no longer published since 2025.3"。
        intellijIdea(providers.gradleProperty("platformVersion").get())
        // JCEF 是可选模块，必须显式声明，否则 JBCefBrowser 编译不过
        bundledPlugin("com.intellij.java")
    }
}

kotlin {
    jvmToolchain(21)
}

intellijPlatform {
    pluginConfiguration {
        name = providers.gradleProperty("pluginName").get()
        version = providers.gradleProperty("pluginVersion").get()

        ideaVersion {
            // 与 IDEA 2026.1（build 261.x）对齐
            sinceBuild = "261"
            untilBuild = "262.*"
        }
    }

    // 插件签名：Marketplace 从 2021 起要求上传的 zip 带签名。
    // 证书链与私钥**只从环境变量读**，任何情况下都不落仓库（私钥进 git 等于公开）。
    // 未配置时这里只是注册空值，`buildPlugin` 照常产出未签名 zip（本地开发不受影响）；
    // 发布机器上配好后跑 `gradle signPlugin` 产出带 .sig 的 zip。
    signing {
        certificateChain = providers.environmentVariable("CERTIFICATE_CHAIN")
        privateKey = providers.environmentVariable("PRIVATE_KEY")
        password = providers.environmentVariable("PRIVATE_KEY_PASSWORD")
    }

    buildSearchableOptions = false   // 会启动 IDE，CI 上很慢，按需开启
    instrumentCode = false           // M0 不需要 java 字节码插桩，关掉省时间
}

tasks {
    // initializeIntelliJPlatformPlugin 会无条件去 Marketplace 查「本插件的最新版本」，
    // 用于在版本号落后时打印提醒。这个查询在 2.20.1 里**没有开关能关掉**：
    // selfUpdateCheck / offline 只影响后续的更新提示，管不到这次网络请求本身
    // （见 InitializeIntelliJPlatformPluginTask.initialize() → checkPluginVersion()）。
    //
    // 后果：干净构建强依赖 plugins.jetbrains.com。国内网络或代理抖动时直接
    // "java.net.SocketTimeoutException: Connect timed out"，整个 buildPlugin 失败。
    // 而我们的插件还没发布，这个查询对我们永远没有实际价值。
    //
    // 直接把 latestPluginVersion 属性显式赋值：Gradle 属性一旦有显式值就不再回落到
    // 背后的 ValueSource，网络查询因此完全不会发生。
    withType<InitializeIntelliJPlatformPluginTask>().configureEach {
        latestPluginVersion.set(providers.gradleProperty("pluginVersion").get())
        selfUpdateCheck.set(false)
    }

    compileKotlin {
        compilerOptions {
            // 显式声明，避免与 IDE 平台自带的 Kotlin stdlib 版本冲突
            freeCompilerArgs.add("-Xjvm-default=all")
        }
    }
}

// ---- Core 二进制打包（必须放在 tasks{} 之外：TaskContainerScope 里的 named<T>
//      解析不到 bundling.Zip，会报 receiver type mismatch）----
// 把 Core 二进制塞进插件 zip 的 bin/。
//
// 为什么必须这么做：插件装到 <plugins>/<目录>/ 之后，`CoreConnection` 里那条
// 「monorepo dist/core/ 回退」路径**永远不可能命中**（插件在
// ~/Library/Application Support/JetBrains/…，仓库在别处）。不打包二进制，
// 用户装完必然看到「找不到 Core 可执行文件」，只能手配 -Dvibecoding.corePath
// ——那不是可发布形态。
//
// 一个 zip 只装**一个平台**的 Core（内含整份运行时，体积 130MB+，塞不下第二份）。
// 默认跟构建主机一致；发布时用 -PcorePlatform=<平台> 各打一次，产物名自带平台后缀。
val hostCorePlatform = run {
    val os = System.getProperty("os.name").lowercase()
    val arch = System.getProperty("os.arch").lowercase()
    when {
        os.contains("mac") && arch.contains("aarch64") -> "darwin-arm64"
        os.contains("mac") -> "darwin-x64"
        os.contains("windows") -> "win32-x64"
        arch.contains("aarch64") -> "linux-arm64"
        else -> "linux-x64"
    }
}

/**
 * 要在 zip 里放哪个平台的 Core。
 *
 * 默认跟构建主机一致（本机自测无需任何参数）；发布时按平台显式传入，一台 mac 就能
 * 产出五个平台的包（Core 侧 `pack.ts` 用 Bun 交叉编译，不依赖目标平台）：
 *
 *   ./gradlew buildPlugin -PcorePlatform=win32-x64
 */
val corePlatform: String = providers.gradleProperty("corePlatform").getOrElse(hostCorePlatform)

val coreBinaryName = "vibecoding-core-$corePlatform" +
    if (corePlatform.startsWith("win32")) ".exe" else ""
val coreBinary = layout.projectDirectory.dir("../../dist/core").file(coreBinaryName)

tasks.named<Zip>("buildPlugin") {
    if (!coreBinary.asFile.isFile) {
        val available = layout.projectDirectory.dir("../../dist/core").asFile
            .listFiles()
            ?.filter { it.isFile && it.name.startsWith("vibecoding-core-") }
            ?.map { it.name }
            ?: emptyList()
        throw GradleException(
            "缺少 Core 二进制：${coreBinary.asFile.absolutePath}\n" +
                "  先编译该平台：pnpm core:pack $corePlatform\n" +
                "  （或全平台：pnpm core:pack）\n" +
                "  dist/core 里现有：${if (available.isEmpty()) "（空）" else available.joinToString(", ")}"
        )
    }
    // 让文件名带上平台：否则五个平台的包都叫 vibecoding-jetbrains-<ver>.zip，
    // 后打的会静默覆盖前一个，看起来"打了五个"实际只剩一个。
    archiveFileName.set("vibecoding-jetbrains-${project.version}-$corePlatform.zip")
    from(coreBinary) {
        // buildPlugin 的 zip 根目录**已经**是插件目录（jar 就在 xxx/lib/），
        // 所以这里只写 bin/；写成 "${'$'}{project.name}/bin" 会套成 xxx/xxx/bin。
        into("bin")
        filePermissions { unix("755") }
    }
}
