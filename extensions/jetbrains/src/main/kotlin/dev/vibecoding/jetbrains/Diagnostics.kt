package dev.vibecoding.jetbrains

/**
 * `diagnostics/get` 的纯逻辑（严重级映射 / offset 换行列 / 排序 / 截断 / 组装返回项）。
 *
 * 为什么这些逻辑要独立出来：Kotlin 侧没有单测框架，只有把逻辑写成不碰 IDE API 的纯函数，
 * 才能用 tools/DiagnosticsCheck.kt 真跑一遍（见 scripts/check-diagnostics.sh）。
 * 取高亮的那部分必须依赖 IDE 运行时，才留在 DiagnosticsGateway 里。
 *
 * 一条诊断最容易错的地方恰恰不是"取"，而是：
 *   - IDEA 的 offset 是 0-based，协议行号列号是 1-based，差一位 Agent 就会改错行；
 *   - IDEA 的严重级可以是 SeverityRegistrar 注册的自定义级别，字符串硬比会把
 *     「自定义 ERROR 级」当 hint 悄悄丢掉，Agent 于是以为改好了。
 */
object Diagnostics {
    /**
     * 协议严重级。顺序就是重要性顺序（rank 越大越严重），
     * 过滤与排序都靠它，不要再另写一套比较。
     */
    enum class Severity(val wire: String, val rank: Int) {
        HINT("hint", 0),
        INFO("info", 1),
        WARNING("warning", 2),
        ERROR("error", 3),
    }

    /**
     * 严重级映射的输入。
     *
     * 三个布尔量由 DiagnosticsGateway 用 `compareTo(HighlightSeverity.…)` 算出来，
     * 因为 IDEA 的自定义级别只保证「可比较」，不保证名字等于内置常量名；
     * 名字只作为兜底信号。分支逻辑留在这里，才能单测。
     */
    data class SeverityInput(
        val name: String,
        val atLeastError: Boolean,
        val atLeastWarning: Boolean,
        val atLeastInfo: Boolean,
    )

    fun mapSeverity(input: SeverityInput): Severity {
        if (input.atLeastError) return Severity.ERROR
        if (input.atLeastWarning) return Severity.WARNING
        if (input.atLeastInfo) return Severity.INFO
        // 兜底：级别数值落在 INFORMATION 之下（或平台没给可比值）时按名字猜。
        // 顺序有意义：WEAK_WARNING 含 WARNING，但它本来就不该走到这里（上面已按 compareTo 归类）。
        val name = input.name.uppercase()
        return when {
            name.contains("ERROR") -> Severity.ERROR
            name.contains("WARNING") -> Severity.WARNING
            name.contains("WEAK") -> Severity.INFO
            name.contains("INFO") -> Severity.INFO
            else -> Severity.HINT
        }
    }

    /** 解析协议严重级名；不认识的一律按最宽松的 hint（宁可多返回，不要静默丢诊断）。 */
    fun severityFromWire(raw: String?): Severity = when (raw?.trim()?.lowercase()) {
        "error" -> Severity.ERROR
        "warning" -> Severity.WARNING
        "info" -> Severity.INFO
        else -> Severity.HINT
    }

    data class Position(val line: Int, val column: Int)

    /**
     * 把 0-based 的文档 offset 换成协议要求的 1-based 行列。
     *
     * 越界一律钳进 `[0, documentLength - 1]`：高亮区间有时会落在文档末尾之后
     * （例如文件刚被写短、高亮还没重算），此时若老实换算会得到不存在的行号。
     */
    fun position(
        offset: Int,
        documentLength: Int,
        lineOfOffset: (Int) -> Int,
        lineStartOffset: (Int) -> Int,
    ): Position {
        val clamped = offset.coerceIn(0, maxOf(0, documentLength - 1))
        val lineIndex = lineOfOffset(clamped)
        val column = clamped - lineStartOffset(lineIndex) + 1
        return Position(lineIndex + 1, maxOf(1, column))
    }

    /** 已经换算好行列的一条诊断：再往下就不需要文档了，可以纯函数处理 */
    data class Point(
        val path: String,
        val line: Int,
        val column: Int,
        val severity: Severity,
        val message: String,
        val source: String? = null,
        val code: String? = null,
    )

    data class Built(val items: List<Map<String, Any>>, val truncated: Boolean)

    /** 单次返回的条数上限：诊断可能是成百上千条，全量塞给模型只会烧 token */
    const val MAX_ITEMS = 200

    /**
     * 过滤 → 排序 → 截断 → 组装成可以直接写进 JSON 的行。
     *
     * 排序把严重级放在第一位：模型最关心的是 error，先看到它才能先修它；
     * 同一严重级内按路径/行/列稳定排列，这样同一份代码反复读取的返回顺序一致。
     *
     * 组装时不写空值：协议里 source/code 是可选字段，
     * 输出 `null` 会让 Core 侧的 zod 校验直接失败（optional 不等于 nullable）。
     */
    fun build(
        points: List<Point>,
        minSeverity: Severity = Severity.HINT,
        limit: Int = MAX_ITEMS,
    ): Built {
        val kept = points.filter { it.severity.rank >= minSeverity.rank }
        val sorted = kept.sortedWith(
            compareByDescending<Point> { it.severity.rank }
                .thenBy { it.path }
                .thenBy { it.line }
                .thenBy { it.column }
                .thenBy { it.message },
        )
        val capped = if (limit <= 0) emptyList() else sorted.take(limit)
        val truncated = sorted.size > capped.size
        return Built(capped.map { row(it) }, truncated)
    }

    private fun row(p: Point): Map<String, Any> {
        val row = LinkedHashMap<String, Any>()
        row["path"] = p.path
        row["line"] = p.line
        row["column"] = p.column
        row["severity"] = p.severity.wire
        row["message"] = p.message
        // 空字符串也当缺失：IDEA 的 getInspectionToolId 可能返回 ""，写进去等于噪声
        p.source?.takeIf { it.isNotBlank() }?.let { row["source"] = it }
        p.code?.takeIf { it.isNotBlank() }?.let { row["code"] = it }
        return row
    }
}