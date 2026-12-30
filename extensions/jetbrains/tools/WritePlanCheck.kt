package dev.vibecoding.jetbrains

/**
 * WritePlan 的验收：不需要 IDE，用真实字符串跑断言。
 *
 * 为什么必须有这个：写文件出错是**不可逆**的（覆盖用户的改动），
 * 而这几条逻辑（版本号口径、换行归一、乐观锁、diff 预览）写错了都不会抛异常。
 * 由 `scripts/check-write-plan.sh` 在 CI 与本机执行，失败即非零退出。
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
    check("版本号是稳定的 sha256:<hex>，同内容必须同版本") {
        val v1 = WritePlan.version("const a = 1\n")
        val v2 = WritePlan.version("const a = 1\n")
        assertEquals(v1, v2, "同内容版本")
        assertTrue(v1.startsWith("sha256:"), "版本前缀必须与 fs/read 一致：$v1")
        assertEquals(71, v1.length, "sha256: + 64 位十六进制")
        assertTrue(v1 != WritePlan.version("const a = 2\n"), "内容不同版本必须不同")
    }

    check("文件不存在时的版本是 sha256:missing") {
        assertEquals("sha256:missing", WritePlan.MISSING_VERSION, "missing 版本")
    }

    check("baseVersion 与当前内容一致 → 放行") {
        val current = "line1\n"
        val d = WritePlan.decide(current, WritePlan.version(current), "line1\nline2\n", "\n")
        assertTrue(d is WriteDecision.Ok, "应当是 Ok，实际 $d")
        assertEquals("line1\nline2\n", (d as WriteDecision.Ok).text, "写入文本")
        assertEquals(WritePlan.version("line1\nline2\n"), d.newVersion, "新版本")
    }

    check("baseVersion 过期 → 冲突，且给出当前版本（绝不覆盖）") {
        val current = "用户刚改的内容\n"
        val stale = WritePlan.version("Agent 读到的旧内容\n")
        val d = WritePlan.decide(current, stale, "Agent 要写的内容\n", "\n")
        assertTrue(d is WriteDecision.Conflict, "应当是 Conflict，实际 $d")
        assertEquals(WritePlan.version(current), (d as WriteDecision.Conflict).currentVersion, "冲突时上报当前版本")
    }

    check("新建文件：baseVersion 必须是 missing，否则冲突") {
        val ok = WritePlan.decide(null, WritePlan.MISSING_VERSION, "new\n", "\n")
        assertTrue(ok is WriteDecision.Ok, "missing 应放行，实际 $ok")
        val bad = WritePlan.decide(null, WritePlan.version("x"), "new\n", "\n")
        assertTrue(bad is WriteDecision.Conflict, "非 missing 应冲突，实际 $bad")
    }

    check("内容没变 → NoChange，不写、不动 undo 栈") {
        val current = "same\n"
        val d = WritePlan.decide(current, WritePlan.version(current), "same\n", "\n")
        assertTrue(d is WriteDecision.NoChange, "应当是 NoChange，实际 $d")
    }

    check("LF → CRLF 归一（不能出现 \\r\\r\\n）") {
        assertEquals("a\r\nb\r\n", WritePlan.normalizeEol("a\nb\n", "\r\n"), "LF→CRLF")
        assertEquals("a\r\nb\r\n", WritePlan.normalizeEol("a\r\nb\r\n", "\r\n"), "已是 CRLF 不应重复加 \\r")
        assertEquals("a\nb\n", WritePlan.normalizeEol("a\r\nb\n", "\n"), "混合换行折成 LF")
        assertEquals("a\nb\n", WritePlan.normalizeEol("a\rb\r", "\n"), "孤立 CR 也折成 LF")
    }

    check("沿用文件原换行：CRLF 文件写回仍是 CRLF") {
        val current = "x\r\ny\r\n"
        val d = WritePlan.decide(current, WritePlan.version(current), "x\r\ny\r\nz\r\n", "\r\n")
        assertTrue(d is WriteDecision.Ok, "应当 Ok，实际 $d")
        val text = (d as WriteDecision.Ok).text
        assertTrue(!text.contains("\r\r"), "不允许出现 \\r\\r：${text.replace("\r", "\\r")}")
        assertTrue(text.contains("z\r\n"), "新行必须用 CRLF")
    }

    check("diff 预览：标出改动行并说明未变部分") {
        val before = "a\nb\nc\nd\n"
        val after = "a\nB\nc\nd\n"
        val lines = WritePlan.previewLines(before, after)
        assertTrue(lines.any { it == "- b" }, "缺少删除行：$lines")
        assertTrue(lines.any { it == "+ B" }, "缺少新增行：$lines")
        assertTrue(lines.any { it.contains("前 1 行未变") }, "缺少前缀说明：$lines")
        // 结尾换行会切出一个空行，所以这里是 3（c / d / 空行），不是 2
        assertTrue(lines.any { it.contains("后 3 行未变") }, "缺少后缀说明：$lines")
    }

    check("diff 预览：内容相同也要给出可读结果（不能说谎）") {
        val lines = WritePlan.previewLines("a\n", "a\n")
        assertTrue(lines.isNotEmpty(), "预览不能为空")
        assertTrue(lines.none { it.startsWith("- ") || it.startsWith("+ ") }, "无改动就不该有 -/+ 行：$lines")
    }

    check("diff 预览：超出上限时明确写省略多少行") {
        val before = (1..50).joinToString("\n") { "old$it" }
        val after = (1..50).joinToString("\n") { "new$it" }
        val lines = WritePlan.previewLines(before, after, maxLines = 10)
        assertEquals(11, lines.size, "10 行 + 一行省略说明")
        assertTrue(lines.last().contains("没显示"), "最后一行必须说明省略：${lines.last()}")
    }

    check("diff 预览：新建文件（before 为空）全部算新增") {
        val lines = WritePlan.previewLines("", "a\nb\n")
        assertEquals(2, lines.count { it.startsWith("+ ") }, "两行新增：$lines")
    }

    check("审批策略：只有 read 且无强制询问才自动放行") {
        assertTrue(ApprovalPolicy.autoApprove("read", null), "read 应自动放行")
        assertTrue(!ApprovalPolicy.autoApprove("read", "命中规则 x"), "强制询问的 read 必须问")
        listOf("write", "execute", "network", "destructive").forEach { risk ->
            assertTrue(!ApprovalPolicy.autoApprove(risk, null), "$risk 绝不能被自动放行")
        }
    }

    check("审批策略：destructive 与强制询问不提供「本轮同类都允许」") {
        assertTrue(ApprovalPolicy.offersApproveTurn("write", null), "普通 write 可以提供")
        assertTrue(!ApprovalPolicy.offersApproveTurn("destructive", null), "destructive 不能提供")
        assertTrue(!ApprovalPolicy.offersApproveTurn("write", "核心硬规则"), "强制询问时不能提供")
    }

    check("审批策略：选择翻译成协议决策名") {
        assertEquals("approve", ApprovalPolicy.decisionName(ApprovalChoice.ApproveOne), "允许一次")
        assertEquals("approveTurn", ApprovalPolicy.decisionName(ApprovalChoice.ApproveTurn), "本轮同类")
        assertEquals("edit", ApprovalPolicy.decisionName(ApprovalChoice.Edit("{}")), "改参数")
        assertEquals("deny", ApprovalPolicy.decisionName(ApprovalChoice.Deny("no")), "拒绝")
    }

    check("审批摘要：有 diff 说改什么，没有就说调什么工具") {
        assertEquals("将修改 src/a.ts（+2 −1）", ApprovalPolicy.summary("write_file", "src/a.ts", 2, 1), "diff 摘要")
        assertEquals("将执行 read_file", ApprovalPolicy.summary("read_file", null, 0, 0), "无 diff 摘要")
    }

    if (failures > 0) {
        println("❌ WritePlan 有 $failures 项断言失败")
        kotlin.system.exitProcess(1)
    }
    println("✅ WritePlan 全部断言通过")
}