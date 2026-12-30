package dev.vibecoding.jetbrains

import java.security.MessageDigest

/**
 * 落盘前的纯逻辑：版本号、换行归一、乐观锁判定、diff 预览。
 *
 * 为什么单独一个文件、且不碰任何 IDE API：
 * 这几件事写错了不会抛异常，只会**悄悄改坏用户的文件**（覆盖掉别人刚存的版本、
 * 或者把整个文件的换行风格换掉）。JetBrains 侧没有单测框架，靠
 * `tools/WritePlanCheck.kt` + `scripts/check-write-plan.sh` 在没有 IDE 的情况下真跑断言。
 *
 * 版本号格式必须和 `fs/read` 返回的一致（`sha256:<hex>`），否则乐观锁永远对不上。
 */
object WritePlan {
    /** 文件不存在时的版本：Agent 想"新建文件"必须拿着它来 */
    const val MISSING_VERSION = "sha256:missing"

    /** 与 Core 侧 `fs/read` 的 `version` 同一口径：`sha256:<hex>` */
    fun version(text: String): String = "sha256:" + sha256Hex(text)

    fun sha256Hex(text: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
        return digest.digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }

    /**
     * 把 [text] 的换行统一成 [eol]。
     *
     * 先全部折成 `\n` 再展开，避免 `\r\n` 被拆成两次替换后变成 `\r\r\n`
     * （这是真实会发生的 bug：直接 `replace("\n", "\r\n")` 会把已有 CRLF 变成 CRCRLF）。
     */
    fun normalizeEol(text: String, eol: String): String {
        val lf = text.replace("\r\n", "\n").replace('\r', '\n')
        return if (eol == "\r\n") lf.replace("\n", "\r\n") else lf
    }

    /**
     * 乐观锁判定：动手之前必须确认"现在文件里的东西 == Agent 读到的版本"。
     *
     * [currentText] 为 null 表示文件当前不存在。
     * 不一致一律返回 [WriteDecision.Conflict]——**绝不覆盖**，交给 Core 转成冲突事件。
     */
    fun decide(currentText: String?, baseVersion: String, content: String, eol: String): WriteDecision {
        val currentVersion = currentText?.let { version(it) } ?: MISSING_VERSION
        if (currentVersion != baseVersion) return WriteDecision.Conflict(currentVersion)
        val normalized = normalizeEol(content, eol)
        if (normalized == currentText) return WriteDecision.NoChange(currentVersion)
        return WriteDecision.Ok(normalized, version(normalized))
    }

    /**
     * 审批弹窗里的 diff 预览：只裁掉公共前后缀，逐行标 `-` / `+`。
     *
     * 不做 LCS——预览是给人扫一眼的，权威表示是 before/after 全文（与 VS Code 侧同口径）。
     * [maxLines] 只限制**输出行数**，超出时明确写"省略 N 行"，不假装看全了。
     */
    fun previewLines(before: String, after: String, maxLines: Int = 60): List<String> {
        val old = splitLines(before)
        val new = splitLines(after)

        var prefix = 0
        while (prefix < old.size && prefix < new.size && old[prefix] == new[prefix]) prefix++
        var suffix = 0
        while (suffix < old.size - prefix && suffix < new.size - prefix &&
            old[old.size - 1 - suffix] == new[new.size - 1 - suffix]
        ) {
            suffix++
        }

        val removed = old.subList(prefix, old.size - suffix)
        val added = new.subList(prefix, new.size - suffix)

        val out = mutableListOf<String>()
        out += "  … 前 $prefix 行未变 …"
        removed.forEach { out += "- $it" }
        added.forEach { out += "+ $it" }
        if (suffix > 0) out += "  … 后 $suffix 行未变 …"

        if (out.size <= maxLines) return out
        val omitted = out.size - maxLines
        return out.take(maxLines) + "  … 还有 $omitted 行没显示（共 -${removed.size} +${added.size}）…"
    }

    private fun splitLines(text: String): List<String> =
        text.replace("\r\n", "\n").replace('\r', '\n').split('\n')
}

sealed class WriteDecision {
    /** 版本一致、内容有变化：按 [text] 写入，新版本为 [newVersion] */
    data class Ok(val text: String, val newVersion: String) : WriteDecision()

    /** 版本不一致：现在文件是 [currentVersion]，绝不能覆盖 */
    data class Conflict(val currentVersion: String) : WriteDecision()

    /** 版本一致但内容没变：不写、不动 undo 栈，但仍要告诉 Core 当前版本 */
    data class NoChange(val currentVersion: String) : WriteDecision()
}