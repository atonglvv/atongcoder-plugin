package dev.vibecoding.jetbrains

import java.io.File
import kotlin.io.path.createTempDirectory

/**
 * SessionFiles 的验收：不需要 IDE，用真实临时目录检查会话存档的底线规则。
 * 由 `scripts/check-session-storage.sh` 执行。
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

private fun assertThrows(label: String, block: () -> Unit) {
    try {
        block()
    } catch (_: Throwable) {
        return
    }
    throw AssertionError("$label 期望抛异常，但没有")
}

fun main() {
    val base = createTempDirectory("vibecoding-session-check").toFile()
    try {
        check("工作区作用域稳定且不受根顺序影响") {
            val a = SessionFiles.scopeId(listOf("/work/a", "/work/b"))
            val b = SessionFiles.scopeId(listOf("/work/b", "/work/a"))
            val c = SessionFiles.scopeId(listOf("/work/c"))
            assertEquals(a, b, "根顺序不应改变作用域")
            if (a == c) throw AssertionError("不同工作区不应该是同一作用域")
        }

        check("不同工作区即使 key 相同也落在不同文件") {
            val one = SessionFiles.file(base, listOf("/work/a"), "session_sess_1")
            val two = SessionFiles.file(base, listOf("/work/b"), "session_sess_1")
            if (one.path == two.path) throw AssertionError("不同工作区的会话不能共用文件")
        }

        check("非法 key 不能逃出存储目录") {
            for (key in listOf("", "../x", "a/b", "a\\b", "with space", "x" + "a".repeat(200))) {
                assertThrows("非法 key: $key") {
                    SessionFiles.file(base, listOf("/work/a"), key)
                }
            }
        }

        check("没有工作区根时拒绝定位存档") {
            assertThrows("空工作区列表") {
                SessionFiles.scopeId(emptyList())
            }
        }

        check("写入后可读，覆盖后读到新内容，不留临时文件") {
            val file = SessionFiles.file(base, listOf("/work/a"), "session_sess_1")
            assertEquals(null, SessionFiles.read(file), "缺失文件读结果")
            SessionFiles.write(file, "第一版\n中文")
            assertEquals("第一版\n中文", SessionFiles.read(file), "首次读取")
            SessionFiles.write(file, "第二版")
            assertEquals("第二版", SessionFiles.read(file), "覆盖后读取")
            val leftovers = file.parentFile.listFiles()?.filter { it.name.endsWith(".tmp") } ?: emptyList()
            if (leftovers.isNotEmpty()) throw AssertionError("留下了临时文件：${leftovers.map { it.name }}")
        }
    } finally {
        base.deleteRecursively()
    }

    if (failures > 0) {
        println("会话存储校验失败：$failures 项")
        kotlin.system.exitProcess(1)
    }
    println("会话存储校验全部通过")
}
