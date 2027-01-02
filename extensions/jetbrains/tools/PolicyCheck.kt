package dev.vibecoding.jetbrains

import java.io.File
import java.nio.file.Files
import java.nio.file.Paths

private var failures = 0

private fun check(name: String, block: () -> Unit) {
    try {
        block()
        println("  ✓ $name")
    } catch (e: Throwable) {
        failures += 1
        println("  ✗ $name：${e.message}")
    }
}

private fun assertEquals(expected: Any?, actual: Any?, label: String) {
    if (expected != actual) throw AssertionError("$label 期望 $expected，实际 $actual")
}

private fun assertTrue(condition: Boolean, label: String) {
    if (!condition) throw AssertionError(label)
}

private fun expectPolicyError(label: String, block: () -> Unit) {
    try {
        block()
    } catch (_: PolicyException) {
        return
    }
    throw AssertionError("$label：应抛出 PolicyException")
}

fun main() {
    check("解析完整策略并裁剪 sensitivePaths 空白") {
        val spec = PolicyParser.parse(
            linkedMapOf(
                "version" to 1,
                "allowedModes" to listOf("plan", "act"),
                "allowedTools" to listOf("read_file", "run_terminal"),
                "allowTerminal" to false,
                "sensitivePaths" to listOf("  private-zone  "),
            ),
        )
        assertEquals(listOf("plan", "act"), spec.allowedModes, "allowedModes")
        assertEquals(listOf("read_file", "run_terminal"), spec.allowedTools, "allowedTools")
        assertEquals(false, spec.allowTerminal, "allowTerminal")
        assertEquals(listOf("private-zone"), spec.sensitivePaths, "sensitivePaths")
        assertEquals(
            linkedMapOf(
                "version" to 1,
                "allowedModes" to listOf("plan", "act"),
                "allowedTools" to listOf("read_file", "run_terminal"),
                "allowTerminal" to false,
                "sensitivePaths" to listOf("private-zone"),
            ),
            PolicyParser.toMap(spec),
            "toMap",
        )
    }

    check("省略字段不产生额外限制") {
        val spec = PolicyParser.parse(mapOf("version" to 1))
        assertEquals(null, spec.allowedModes, "allowedModes")
        assertEquals(null, spec.allowedTools, "allowedTools")
        assertEquals(null, spec.allowTerminal, "allowTerminal")
        assertEquals(null, spec.sensitivePaths, "sensitivePaths")
        assertEquals(mapOf("version" to 1), PolicyParser.toMap(spec), "toMap")
    }

    check("非法策略全部 fail closed") {
        expectPolicyError("缺 version") { PolicyParser.parse(emptyMap<String, Any?>()) }
        expectPolicyError("version 错") { PolicyParser.parse(mapOf("version" to 2)) }
        expectPolicyError("未知字段") { PolicyParser.parse(mapOf("version" to 1, "extra" to true)) }
        expectPolicyError("模式为空") { PolicyParser.parse(mapOf("version" to 1, "allowedModes" to emptyList<String>())) }
        expectPolicyError("未知模式") { PolicyParser.parse(mapOf("version" to 1, "allowedModes" to listOf("admin"))) }
        expectPolicyError("工具为空") { PolicyParser.parse(mapOf("version" to 1, "allowedTools" to emptyList<String>())) }
        expectPolicyError("未知工具") { PolicyParser.parse(mapOf("version" to 1, "allowedTools" to listOf("rm_rf"))) }
        expectPolicyError("工具非字符串") { PolicyParser.parse(mapOf("version" to 1, "allowedTools" to listOf(1))) }
        expectPolicyError("allowTerminal 类型错") { PolicyParser.parse(mapOf("version" to 1, "allowTerminal" to "false")) }
        expectPolicyError("敏感路径过空") { PolicyParser.parse(mapOf("version" to 1, "sensitivePaths" to listOf("   "))) }
        expectPolicyError("敏感路径超长") {
            PolicyParser.parse(mapOf("version" to 1, "sensitivePaths" to listOf("x".repeat(513))))
        }
        expectPolicyError("敏感路径超过 200 项") {
            PolicyParser.parse(mapOf("version" to 1, "sensitivePaths" to List(201) { "x" }))
        }
    }

    check("定位规则：环境变量覆盖工作区默认，相对路径基于第一个工作区") {
        val root = Files.createTempDirectory("vibecoding-policy-locate").toFile().absolutePath
        try {
            val default = PolicyFile.locate(listOf(root), emptyMap())
            assertEquals(
                Paths.get(root, ".vibecoding/policy.json").toAbsolutePath().normalize().toString(),
                default?.path,
                "默认路径",
            )
            assertEquals("workspace:.vibecoding/policy.json", default?.source, "默认 source")
            assertEquals(false, default?.explicit, "默认 explicit")

            val relative = PolicyFile.locate(listOf(root), mapOf("VIBECODING_POLICY_FILE" to "config/enterprise.json"))
            assertEquals(
                Paths.get(root, "config/enterprise.json").toAbsolutePath().normalize().toString(),
                relative?.path,
                "相对路径",
            )
            assertEquals("env:VIBECODING_POLICY_FILE", relative?.source, "相对 source")
            assertEquals(true, relative?.explicit, "相对 explicit")

            val absolutePath = File(root, "absolute.json").absolutePath
            val absolute = PolicyFile.locate(listOf(root), mapOf("VIBECODING_POLICY_FILE" to absolutePath))
            assertEquals(absolutePath, absolute?.path, "绝对路径")
            assertEquals(null, PolicyFile.locate(emptyList(), emptyMap()), "没有工作区根")
        } finally {
            File(root).deleteRecursively()
        }
    }

    check("文件读取：默认缺失返回 null，显式缺失/目录/超大文件报错") {
        val root = Files.createTempDirectory("vibecoding-policy-read").toFile()
        try {
            val defaultLocation = PolicyFile.locate(listOf(root.absolutePath), emptyMap())!!
            assertEquals(null, PolicyFile.read(defaultLocation), "默认缺失")
            val explicitMissing = PolicyLocation(File(root, "missing.json").absolutePath, "env:VIBECODING_POLICY_FILE", true)
            expectPolicyError("显式缺失") { PolicyFile.read(explicitMissing) }

            val valid = File(root, "policy.json").apply { writeText("{\"version\":1}") }
            val read = PolicyFile.read(PolicyLocation(valid.absolutePath, "env:VIBECODING_POLICY_FILE", true))
            assertEquals("{\"version\":1}", read?.text, "读取内容")
            assertEquals("env:VIBECODING_POLICY_FILE", read?.source, "读取 source")
            assertEquals(valid.absolutePath, read?.path, "读取 path")

            val directory = File(root, "dir").apply { mkdirs() }
            expectPolicyError("目录") { PolicyFile.read(PolicyLocation(directory.absolutePath, "env:VIBECODING_POLICY_FILE", true)) }

            val large = File(root, "large.json").apply { writeText(" ".repeat(1024 * 1024 + 1)) }
            expectPolicyError("超大文件") { PolicyFile.read(PolicyLocation(large.absolutePath, "env:VIBECODING_POLICY_FILE", true)) }
        } finally {
            root.deleteRecursively()
        }
    }

    if (failures > 0) {
        println("❌ 企业策略检查失败：$failures 项")
        kotlin.system.exitProcess(1)
    }
    println("✅ 企业策略检查通过")
}
