pluginManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
        maven("https://cache-redirector.jetbrains.com/intellij-dependencies")
    }
}

rootProject.name = "vibecoding-jetbrains"

// 注意：这里**不要**声明 org.jetbrains.intellij.platform.settings。
//
// 早期版本在此处写过：
//   plugins { id("org.jetbrains.intellij.platform.settings") version "2.1.0" }
// 它会把 IntelliJ Platform 插件以「无版本」方式带入 build script classpath，
// 于是 build.gradle.kts 里的 id("org.jetbrains.intellij.platform") version "2.1.0"
// 直接被拒绝，报错：
//   Error resolving plugin [id: 'org.jetbrains.intellij.platform', version: '2.1.0']
//   > ... the plugin is already on the classpath with an unknown version ...
// 版本只在 build.gradle.kts 的 plugins 块里声明一次即可，实测这样能正常应用并注册
// buildPlugin / runIde / verifyPlugin 等任务。
