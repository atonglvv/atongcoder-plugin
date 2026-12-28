pluginManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
        maven("https://cache-redirector.jetbrains.com/intellij-dependencies")
    }
}

plugins {
    // 用于自动下载 IDE 平台（IntelliJ Platform Gradle Plugin 2.x 的官方做法）
    id("org.jetbrains.intellij.platform.settings") version "2.1.0"
}

rootProject.name = "vibecoding-jetbrains"