package dev.vibecoding.jetbrains

/**
 * 内联改写的纯逻辑（不依赖 IDE API，可无头检查）。
 *
 * 和 VS Code 壳同构：Core 只返回 LF 归一后的选区替换文本，
 * 壳负责校验选区、按文档 EOL 还原、以及在版本未变时写回。
 */
data class InlineEditSnapshot(
    val path: String,
    val documentText: String,
    val selectionStart: Int,
    val selectionEnd: Int,
    val eol: String,
    val version: Long,
    val languageId: String?,
)

data class InlineEditRequest(
    val path: String,
    val instruction: String,
    val documentText: String,
    val selectionStart: Int,
    val selectionEnd: Int,
    val languageId: String?,
    val requestId: String,
)

object InlineEdit {
    const val MAX_SELECTION_CHARS = 60_000
    const val MAX_DOCUMENT_CHARS = 1_000_000
    const val MAX_INSTRUCTION_CHARS = 2_000

    fun normalizeInstruction(raw: String): String {
        val instruction = raw.trim()
        require(instruction.isNotEmpty()) { "请输入改写指令" }
        require(instruction.length <= MAX_INSTRUCTION_CHARS) { "改写指令过长（最多 $MAX_INSTRUCTION_CHARS 字）" }
        return instruction
    }

    fun buildRequest(snapshot: InlineEditSnapshot, rawInstruction: String, requestId: String): InlineEditRequest {
        val instruction = normalizeInstruction(rawInstruction)
        require(snapshot.selectionStart >= 0 && snapshot.selectionEnd > snapshot.selectionStart) {
            "请先选中一段非空代码"
        }
        require(snapshot.selectionEnd <= snapshot.documentText.length) {
            "选区超出当前文档范围，请重新选择"
        }
        require(snapshot.documentText.length <= MAX_DOCUMENT_CHARS) {
            "当前文档超过 100 万字符，内联改写暂不支持"
        }
        val selected = snapshot.selectionEnd - snapshot.selectionStart
        require(selected <= MAX_SELECTION_CHARS) {
            "选区过大（$selected 字符），单次最多 $MAX_SELECTION_CHARS 字符"
        }
        return InlineEditRequest(
            path = snapshot.path.replace('\\', '/'),
            instruction = instruction,
            documentText = snapshot.documentText,
            selectionStart = snapshot.selectionStart,
            selectionEnd = snapshot.selectionEnd,
            languageId = snapshot.languageId?.takeIf { it.isNotBlank() },
            requestId = requestId,
        )
    }

    /** 文档本身统一用 LF 时原样返回；CRLF 文档才把换行逐段还原。 */
    fun normalizeReplacement(replacement: String, eol: String): String {
        val lf = replacement.replace("\r\n", "\n").replace('\r', '\n')
        return if (eol == "\r\n") lf.replace("\n", "\r\n") else lf
    }

    fun replaceSelection(
        documentText: String,
        selectionStart: Int,
        selectionEnd: Int,
        replacement: String,
        eol: String,
    ): String {
        require(selectionStart >= 0 && selectionEnd > selectionStart && selectionEnd <= documentText.length) {
            "选区已失效，请重新选择要改写的代码"
        }
        val normalized = normalizeReplacement(replacement, eol)
        return documentText.substring(0, selectionStart) + normalized + documentText.substring(selectionEnd)
    }

    /** 生成期间文档被改过、或 Document 已不是同一个对象，都不能覆盖用户内容。 */
    fun canApply(snapshotVersion: Long, currentVersion: Long, sameDocument: Boolean): Boolean =
        sameDocument && snapshotVersion == currentVersion
}
