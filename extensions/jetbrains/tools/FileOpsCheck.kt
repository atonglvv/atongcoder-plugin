package dev.vibecoding.jetbrains

import java.io.File
import java.nio.file.Files

/**
 * FileOps 的验收：用真实临时目录跑，不 mock。
 * 断言失败即非零退出，由 scripts/check-file-ops.sh 在 CI 与本机执行。
 */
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

fun main() {
    val root = Files.createTempDirectory("vibecoding-fileops").toFile()
    try {
        File(root, "src/deep").mkdirs()
        File(root, ".git/objects").mkdirs()
        File(root, ".hidden").mkdirs()
        File(root, "src/a.ts").writeText("const alpha = 1\n// TODO: beta\nconst gamma = 2\n")
        File(root, "src/deep/b.ts").writeText("TODO: deep\n")
        File(root, "README.md").writeText("# readme TODO\n")
        File(root, ".git/objects/blob").writeText("TODO: never\n")
        File(root, ".hidden/secret.txt").writeText("TODO: hidden\n")
        File(root, "src/logo.bin").writeBytes(byteArrayOf(0, 1, 0x54, 0x4f, 0x44, 0x4f))

        check("列目录：一层不含孙辈，目录在前") {
            val r = FileOps.list(root, "src", 1, 100, false)
            assertEquals(listOf("src/deep", "src/a.ts", "src/logo.bin"), r.entries.map { it.path }, "条目")
            assertEquals(false, r.truncated, "truncated")
        }

        check("列目录：depth=2 展开子目录") {
            val r = FileOps.list(root, "src", 2, 100, false)
            assertTrue(r.entries.any { it.path == "src/deep/b.ts" }, "应包含 src/deep/b.ts")
        }

        check("列目录：隐藏项计数，.git 永不展开") {
            val r = FileOps.list(root, "", 1, 100, false)
            assertEquals(1, r.hiddenSkipped, "hiddenSkipped")
            assertTrue(r.entries.none { it.path == ".git" }, ".git 不应出现")
            assertTrue(r.entries.none { it.path == ".hidden" }, ".hidden 默认不出现")

            val shown = FileOps.list(root, "", 1, 100, true)
            assertTrue(shown.entries.any { it.path == ".hidden" }, "includeHidden 时应出现 .hidden")
            assertTrue(shown.entries.none { it.path == ".git" }, ".git 仍不应出现")
        }

        check("列目录：达到 limit 截断") {
            val r = FileOps.list(root, "", 3, 2, false)
            assertEquals(2, r.entries.size, "条目数")
            assertEquals(true, r.truncated, "truncated")
        }

        check("列目录：路径不存在返回空") {
            val r = FileOps.list(root, "nope", 1, 10, false)
            assertEquals(0, r.entries.size, "条目数")
        }

        check("检索：行号与列号、每行多处命中") {
            val r = FileOps.search(root, "TODO", false, false, null, 100)
            val hits = r.matches.map { "${it.path}:${it.line}:${it.column}" }
            // 检索按 grep 语义会命中隐藏文件（.env / .github 之类恰恰是常搜目标）；
            // 列目录默认不展开隐藏项——两者刻意不同
            assertEquals(
                listOf(".hidden/secret.txt:1:1", "README.md:1:10", "src/a.ts:2:4", "src/deep/b.ts:1:1"),
                hits,
                "命中",
            )
            val aTs = r.matches.first { it.path == "src/a.ts" }
            assertEquals("// TODO: beta", aTs.preview, "preview")
        }

        check("检索：区分大小写") {
            val r = FileOps.search(root, "todo", false, true, null, 100)
            assertEquals(0, r.matches.size, "命中数")
        }

        check("检索：跳过二进制") {
            val r = FileOps.search(root, "TODO", false, false, null, 100)
            assertTrue(r.matches.none { it.path.endsWith(".bin") }, ".bin 不应命中")
        }

        check("检索：上限截断") {
            val r = FileOps.search(root, "TODO", false, false, null, 2)
            assertEquals(2, r.matches.size, "命中数")
            assertEquals(true, r.truncated, "truncated")
        }

        check("检索：glob 过滤") {
            val r = FileOps.search(root, "TODO", false, false, "src/**/*.ts", 100)
            assertEquals(listOf("src/a.ts", "src/deep/b.ts"), r.matches.map { it.path }, "命中文件")
        }

        check("检索：正则非法要报错") {
            try {
                FileOps.search(root, "(", true, false, null, 10)
                throw AssertionError("应当抛异常")
            } catch (e: IllegalArgumentException) {
                assertTrue(e.message!!.contains("正则不合法"), "错误信息应说明正则不合法")
            }
        }

        check("检索：零宽正则不死循环") {
            val r = FileOps.search(root, "x*", true, false, "README.md", 5)
            assertTrue(r.matches.size <= 5, "命中数应有上限")
        }
    } finally {
        root.deleteRecursively()
    }

    if (failures > 0) {
        println("❌ FileOps 校验失败：$failures 项")
        kotlin.system.exitProcess(1)
    }
    println("✅ FileOps 校验通过（12 项）")
}
