package dev.vibecoding.jetbrains

/**
 * Diagnostics 纯逻辑的验收：不启动 IDE、不碰平台 jar，只跑 kotlin-stdlib。
 * 断言失败即非零退出，由 scripts/check-diagnostics.sh 在 CI 与本机执行。
 *
 * 重点在「差一位/差一个级别」这类不会报错、只会让 Agent 改错地方的问题：
 * offset 换行列、自定义严重级、过滤与截断。
 */
private var failures = 0
private var passed = 0

private fun check(name: String, block: () -> Unit) {
    try {
        block()
        passed += 1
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

/** 伪造一份三行文档的行索引，等价于 IDEA 的 getLineNumber/getLineStartOffset */
private class FakeDoc(val text: String) {
    val lineStarts: IntArray = buildList {
        add(0)
        text.forEachIndexed { i, c -> if (c == '\n' && i + 1 <= text.length) add(i + 1) }
    }.toIntArray()

    val length: Int get() = text.length

    fun lineOf(offset: Int): Int {
        var lo = 0
        var hi = lineStarts.size - 1
        while (lo < hi) {
            val mid = (lo + hi + 1) / 2
            if (lineStarts[mid] <= offset) lo = mid else hi = mid - 1
        }
        return lo
    }

    fun lineStart(line: Int): Int = lineStarts[line]

    fun position(offset: Int): Diagnostics.Position =
        Diagnostics.position(offset, length, ::lineOf, ::lineStart)
}

fun main() {
    check("严重级映射：四种内置级别") {
        fun input(name: String, err: Boolean, warn: Boolean, info: Boolean) =
            Diagnostics.SeverityInput(name, err, warn, info)
        assertEquals(Diagnostics.Severity.ERROR, Diagnostics.mapSeverity(input("ERROR", true, true, true)), "ERROR")
        assertEquals(
            Diagnostics.Severity.WARNING,
            Diagnostics.mapSeverity(input("WARNING", false, true, true)),
            "WARNING",
        )
        // WEAK_WARNING 低于 WARNING、不低于 INFORMATION：按 info 归，别混进 warning 让用户紧张
        assertEquals(
            Diagnostics.Severity.INFO,
            Diagnostics.mapSeverity(input("WEAK_WARNING", false, false, true)),
            "WEAK_WARNING",
        )
        assertEquals(
            Diagnostics.Severity.INFO,
            Diagnostics.mapSeverity(input("INFORMATION", false, false, true)),
            "INFORMATION",
        )
    }

    check("严重级映射：自定义级别按 compareTo，不按名字") {
        // 用户在 SeverityRegistrar 里注册的级别名字随意，但数值高于 ERROR
        val custom = Diagnostics.SeverityInput("BLOCKER", true, true, true)
        assertEquals(Diagnostics.Severity.ERROR, Diagnostics.mapSeverity(custom), "自定义高级别")
        // 名字里带 ERROR 但数值低于 INFORMATION、也拿不到可比值时的兜底
        val lowNamed = Diagnostics.SeverityInput("minor_error", false, false, false)
        assertEquals(Diagnostics.Severity.ERROR, Diagnostics.mapSeverity(lowNamed), "名字兜底")
        val unknown = Diagnostics.SeverityInput("SMTH", false, false, false)
        assertEquals(Diagnostics.Severity.HINT, Diagnostics.mapSeverity(unknown), "未知级别按 hint")
    }

    check("严重级映射：协议名解析大小写与未知值") {
        assertEquals(Diagnostics.Severity.ERROR, Diagnostics.severityFromWire("ERROR"), "大写")
        assertEquals(Diagnostics.Severity.WARNING, Diagnostics.severityFromWire(" warning "), "带空格")
        assertEquals(Diagnostics.Severity.HINT, Diagnostics.severityFromWire(null), "null")
        assertEquals(Diagnostics.Severity.HINT, Diagnostics.severityFromWire("fatal"), "未知值不放宽成 error")
    }

    check("行列换算：1-based，第一行第一列是 1:1") {
        val doc = FakeDoc("abc\ndef\nghi")
        val p = doc.position(0)
        assertEquals(1, p.line, "行号")
        assertEquals(1, p.column, "列号")
    }

    check("行列换算：跨行 offset") {
        val doc = FakeDoc("abc\ndef\nghi")
        // "abc\n" 后第二行"def": d=4,e=5,f=6
        assertEquals(Diagnostics.Position(2, 1), doc.position(4), "第二行行首")
        assertEquals(Diagnostics.Position(2, 3), doc.position(6), "第二行第三列")
        assertEquals(Diagnostics.Position(3, 1), doc.position(8), "第三行行首")
    }

    check("行列换算：越界钳到文档末尾，不产生不存在的行") {
        val doc = FakeDoc("abc\ndef")
        val p = doc.position(9999)
        assertEquals(2, p.line, "行号")
        assertEquals(3, p.column, "列号")
        val negative = doc.position(-5)
        assertEquals(1, negative.line, "负 offset 钳到开头")
        assertEquals(1, negative.column, "负 offset 钳到开头")
        val empty = FakeDoc("").position(0)
        assertEquals(1, empty.line, "空文档的行号")
        assertEquals(1, empty.column, "空文档的列号")
    }

    check("排序：error 在前，同级按路径/行/列稳定") {
        val points = listOf(
            Diagnostics.Point("b.ts", 3, 1, Diagnostics.Severity.WARNING, "w1"),
            Diagnostics.Point("a.ts", 9, 5, Diagnostics.Severity.ERROR, "e2"),
            Diagnostics.Point("a.ts", 2, 1, Diagnostics.Severity.ERROR, "e1"),
            Diagnostics.Point("a.ts", 1, 1, Diagnostics.Severity.HINT, "h1"),
            Diagnostics.Point("a.ts", 4, 2, Diagnostics.Severity.INFO, "i1"),
        )
        val got = Diagnostics.build(points).items.map { "${it["path"]}:${it["line"]}:${it["severity"]}" }
        assertEquals(
            listOf("a.ts:2:error", "a.ts:9:error", "b.ts:3:warning", "a.ts:4:info", "a.ts:1:hint"),
            got,
            "顺序",
        )
    }

    check("过滤：minSeverity 只留同等及以上") {
        val points = listOf(
            Diagnostics.Point("a.kt", 1, 1, Diagnostics.Severity.ERROR, "e"),
            Diagnostics.Point("a.kt", 2, 1, Diagnostics.Severity.WARNING, "w"),
            Diagnostics.Point("a.kt", 3, 1, Diagnostics.Severity.INFO, "i"),
            Diagnostics.Point("a.kt", 4, 1, Diagnostics.Severity.HINT, "h"),
        )
        fun kept(min: Diagnostics.Severity) =
            Diagnostics.build(points, minSeverity = min).items.map { it["severity"] }
        assertEquals(listOf("error"), kept(Diagnostics.Severity.ERROR), "minSeverity=error")
        assertEquals(listOf("error", "warning"), kept(Diagnostics.Severity.WARNING), "minSeverity=warning")
        assertEquals(listOf("error", "warning", "info"), kept(Diagnostics.Severity.INFO), "minSeverity=info")
        assertEquals(4, kept(Diagnostics.Severity.HINT).size, "minSeverity=hint")
    }

    check("截断：超上限收起并把 truncated 置 true") {
        val many = (1..5).map { Diagnostics.Point("a.kt", it, 1, Diagnostics.Severity.ERROR, "e$it") }
        val cut = Diagnostics.build(many, limit = 3)
        assertEquals(3, cut.items.size, "条数")
        assertEquals(true, cut.truncated, "truncated")
        // 正好等于上限不算截断：否则 Core 会一直以为还有更多
        val exact = Diagnostics.build(many, limit = 5)
        assertEquals(5, exact.items.size, "条数")
        assertEquals(false, exact.truncated, "truncated")
        val none = Diagnostics.build(many, limit = 0)
        assertEquals(0, none.items.size, "limit=0 条数")
        assertEquals(true, none.truncated, "limit=0 时确实丢掉了内容")
    }

    check("组装：可选字段缺失时不输出 null") {
        val only = Diagnostics.build(
            listOf(Diagnostics.Point("a.kt", 1, 2, Diagnostics.Severity.ERROR, "boom")),
        ).items.single()
        assertTrue(!only.containsKey("source"), "没有 source 时不该有该键")
        assertTrue(!only.containsKey("code"), "没有 code 时不该有该键")
        // 序列化形式里出现 =null 就说明写了空值（Map 里放 null 会输出 "k=null"）
        assertTrue(!only.toString().contains("=null"), "不允许出现 null 值")
        assertEquals("error", only["severity"], "严重级是小写协议名")
        assertEquals(1, only["line"], "line")
        assertEquals(2, only["column"], "column")

        // 空字符串也当缺失：getInspectionToolId 返回 "" 时写进去就是噪声
        val blank = Diagnostics.build(
            listOf(Diagnostics.Point("a.kt", 1, 1, Diagnostics.Severity.WARNING, "m", source = "", code = "  ")),
        ).items.single()
        assertTrue(!blank.containsKey("source"), "空 source 不该有键")
        assertTrue(!blank.containsKey("code"), "空 code 不该有键")
    }

    check("组装：可选字段存在时如实带上") {
        val item = Diagnostics.build(
            listOf(
                Diagnostics.Point(
                    "src/a.kt",
                    7,
                    3,
                    Diagnostics.Severity.INFO,
                    "unused import",
                    source = "kt",
                    code = "UNUSED_IMPORT",
                ),
            ),
        ).items.single()
        assertEquals("kt", item["source"], "source")
        assertEquals("UNUSED_IMPORT", item["code"], "code")
        assertEquals("src/a.kt", item["path"], "path")
    }

    if (failures > 0) {
        println("❌ Diagnostics 校验失败：$failures 项")
        kotlin.system.exitProcess(1)
    }
    println("✅ Diagnostics 校验通过（$passed 项）")
}