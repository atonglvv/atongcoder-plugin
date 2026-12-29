// JetBrains 插件构建：IntelliJ Platform Gradle Plugin 2.x
//
// 注意几个 2.x 与 1.x 的破坏性差异（网上大量教程还是 1.x，照抄会失败）：
//   1. 插件 id 从 org.jetbrains.intellij 变成 org.jetbrains.intellij.platform
//   2. intellij { } 块改为 intellijPlatform { }，依赖用 intellijPlatform { create(...) }
//   3. patchPluginXml / buildSearchableOptions 等任务的配置位置移动
//
// 构建前置：JDK 21（本机若只有 17，需要先装 21）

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