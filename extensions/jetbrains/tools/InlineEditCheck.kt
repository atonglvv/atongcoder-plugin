package dev.vibecoding.jetbrains

/**
 * InlineEdit 纯逻辑的无头验收（不需要 IDE）。
 * 写错会把模型输出写进错误范围或覆盖用户刚改的代码，因此由 check-inline-edit.sh 强制检查。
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

private val snapshot = InlineEditSnapshot(
    path = "src\\math.kt",
    documentText = "if (x) {\r\n  return 1\r\n}\r\n",
    selectionStart = "if (x) {\r\n".length,
    selectionEnd = "if (x) {\r\n  return 1".length,
    eol = "\r\n",
    version = 7,
    languageId = "Kotlin",
)

fun main() {
    check("构造请求：路径统一斜杠、指令 trim、保留选区下标") {
        val req = InlineEdit.buildRequest(snapshot, "  改成空值检查  ", "inline-1")
        assertEquals("src/math.kt", req.path, "路径")
        assertEquals("改成空值检查", req.instruction, "指令")
        assertEquals(10, req.selectionStart, "起始偏移")
        assertEquals(20, req.selectionEnd, "结束偏移")
        assertEquals("Kotlin", req.languageId, "语言")
        assertEquals("inline-1", req.requestId, "请求号")
    }

    check("空选区、越界选区、空指令、过长指令与超大选区都拒绝") {
        var threw = false
        try {
            InlineEdit.buildRequest(snapshot.copy(selectionEnd = snapshot.selectionStart), "改", "id")
        } catch (_: IllegalArgumentException) {
            threw = true
        }
        assertTrue(threw, "空选区必须拒绝")
        threw = false
        try {
            InlineEdit.buildRequest(snapshot.copy(selectionEnd = 999), "改", "id")
        } catch (_: IllegalArgumentException) {
            threw = true
        }
        assertTrue(threw, "越界选区必须拒绝")
        threw = false
        try {
            InlineEdit.normalizeInstruction("   ")
        } catch (_: IllegalArgumentException) {
            threw = true
        }
        assertTrue(threw, "空指令必须拒绝")
        threw = false
        try {
            InlineEdit.normalizeInstruction("x".repeat(2001))
        } catch (_: IllegalArgumentException) {
            threw = true
        }
        assertTrue(threw, "过长指令必须拒绝")
        threw = false
        try {
            InlineEdit.buildRequest(
                snapshot.copy(selectionEnd = snapshot.selectionStart + InlineEdit.MAX_SELECTION_CHARS + 1),
                "改",
                "id",
            )
        } catch (_: IllegalArgumentException) {
            threw = true
        }
        assertTrue(threw, "超大选区必须拒绝")
    }

    check("替换选区按文档 EOL 还原，CRLF 文档不乱换行") {
        val replacement = InlineEdit.normalizeReplacement("if (x == null) {\n  return 0\n}", "\r\n")
        assertEquals("if (x == null) {\r\n  return 0\r\n}", replacement, "规范化替换")
        val out = InlineEdit.replaceSelection(
            snapshot.documentText,
            snapshot.selectionStart,
            snapshot.selectionEnd,
            replacement,
            "\r\n",
        )
        assertEquals(
            "if (x) {\r\nif (x == null) {\r\n  return 0\r\n}\r\n}\r\n",
            out,
            "替换结果",
        )
    }

    check("LF 文档直接使用 LF，孤立 CR 也折成 LF") {
        assertEquals("a\nb\nc", InlineEdit.normalizeReplacement("a\r\nb\rc", "\n"), "LF 规范化")
    }

    check("版本或 Document 身份变化时拒绝应用") {
        assertTrue(InlineEdit.canApply(7, 7, true), "版本未变应放行")
        assertTrue(!InlineEdit.canApply(7, 8, true), "版本变了必须拒绝")
        assertTrue(!InlineEdit.canApply(7, 7, false), "不是同一个 Document 必须拒绝")
    }

    if (failures > 0) {
        println("InlineEdit 检查失败：$failures 项")
        kotlin.system.exitProcess(1)
    }
    println("InlineEdit 检查通过")
}
