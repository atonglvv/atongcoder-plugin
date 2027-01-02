package dev.vibecoding.jetbrains

/**
 * 终端安全策略的 Kotlin 镜像。
 *
 * Core / VS Code 使用 packages/protocol/src/terminal-safety.ts；JetBrains 壳不依赖 TypeScript，
 * 因此这里的命令扫描与环境变量清洗必须与 TS 侧逐条保持同一组规则。修改任一侧时，
 * 同时更新另一侧以及 tools/TerminalCheck.kt。
 *
 * 这不是沙箱：只做静态字符串检查与环境变量清洗，不能阻止变量拼接、编码、脚本/外部程序
 * 间接读取，也不能阻止命令直接读取磁盘上的凭据文件。
 */
object TerminalSafety {
    private val SENSITIVE_ENV_NAME_PATTERNS: List<Regex> = listOf(
        Regex("(^|_)(API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|CREDENTIALS|AUTH_?TOKEN|SESSION_?TOKEN|COOKIE)(_|$)", RegexOption.IGNORE_CASE),
        Regex("(^|_)KEY$", RegexOption.IGNORE_CASE),
        Regex("(^|_)(SSH_AUTH_SOCK|SSH_AGENT_PID|GPG_AGENT_INFO|KRB5CCNAME)(_|$)", RegexOption.IGNORE_CASE),
        Regex("(^|_)(DATABASE_URL|REDIS_URL|MONGO_URL|MONGODB_URI|SENTRY_DSN)$", RegexOption.IGNORE_CASE),
    )

    /** 判断环境变量名是否属于凭据类（大小写不敏感）。 */
    fun isSensitiveEnvironmentVariable(name: String): Boolean =
        SENSITIVE_ENV_NAME_PATTERNS.any { it.containsMatchIn(name) }

    /** 复制一份可以交给终端子进程的环境：去掉凭据类变量与 null 值。 */
    fun sanitizeEnvironment(env: Map<String, String?>): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        for ((name, value) in env) {
            if (value == null) continue
            if (isSensitiveEnvironmentVariable(name)) continue
            out[name] = value
        }
        return out
    }

    private val WORD_BREAK = setOf(' ', '\t', '\r', '\n', '|', '&', ';', '<', '>', '(', ')', '`')
    private val DQ_ESCAPABLE = setOf('"', '\\', '$', '`')

    /** 去掉 shell 引号/转义，按 shell 词法切词；保留大括号、方括号与 `$` 供后续模式检查。 */
    private fun shellWords(command: String): List<String> {
        val words = ArrayList<String>()
        val current = StringBuilder()
        var active = false
        var quote: Char? = null
        var i = 0
        fun flush() {
            if (active) words.add(current.toString())
            current.setLength(0)
            active = false
        }
        while (i < command.length) {
            val ch = command[i]
            if (quote == '\'') {
                if (ch == '\'') quote = null else current.append(ch)
                active = true
                i++
                continue
            }
            if (quote == '"') {
                if (ch == '"') {
                    quote = null
                    i++
                } else if (ch == '\\' && i + 1 < command.length && command[i + 1] in DQ_ESCAPABLE) {
                    current.append(command[i + 1])
                    i += 2
                } else {
                    current.append(ch)
                    i++
                }
                active = true
                continue
            }
            if (ch == '\'' || ch == '"') {
                quote = ch
                active = true
                i++
                continue
            }
            if (ch == '\\' && i + 1 < command.length) {
                current.append(command[i + 1])
                active = true
                i += 2
                continue
            }
            if (ch in WORD_BREAK) {
                flush()
                i++
                continue
            }
            current.append(ch)
            active = true
            i++
        }
        flush()
        return words
    }

    /** 宽松分词：补充引号内部的命令替换、Python 字符串等片段。 */
    private fun looseTokens(command: String): List<String> =
        command.split(Regex("[\\s\"'`=|&;<>()\\[\\]{},]+")).filter { it.isNotEmpty() }

    /** 展开简单大括号列表（`{env,env.local}`），结果数有上限。 */
    private fun expandBraces(word: String, limit: Int = 64): List<String> {
        val open = word.indexOf('{')
        if (open < 0) return listOf(word)
        var depth = 0
        var close = -1
        val commas = ArrayList<Int>()
        for (i in open until word.length) {
            val ch = word[i]
            if (ch == '{') {
                depth++
            } else if (ch == '}') {
                depth--
                if (depth == 0) {
                    close = i
                    break
                }
            } else if (ch == ',' && depth == 1) {
                commas.add(i)
            }
        }
        if (close < 0 || commas.isEmpty()) return listOf(word)
        val prefix = word.substring(0, open)
        val suffix = word.substring(close + 1)
        val body = word.substring(open + 1, close)
        val parts = ArrayList<String>()
        var start = 0
        for (comma in commas) {
            // comma 是整词下标，body 从 open+1 开始
            val at = comma - (open + 1)
            parts.add(body.substring(start, at))
            start = at + 1
        }
        parts.add(body.substring(start))
        val out = ArrayList<String>()
        for (part in parts) {
            for (variant in expandBraces(prefix + part + suffix, limit)) {
                out.add(variant)
                if (out.size >= limit) return out
            }
        }
        return out
    }

    private fun hasHiddenGlob(word: String): Boolean =
        word.replace('\\', '/').split('/').any { Regex("^\\.[^/]*[*?\\[]").containsMatchIn(it) }

    private fun hasKeyGlob(word: String): Boolean {
        val base = word.replace('\\', '/').split('/').lastOrNull() ?: ""
        return Regex("^id_[*?\\[]", RegexOption.IGNORE_CASE).containsMatchIn(base)
    }

    private fun tokenSensitiveReason(token: String): String? {
        val trimmed = token.replace(Regex("[.,:;!?]+$"), "")
        if (trimmed.isEmpty()) return null
        SensitivePaths.reason(trimmed)?.let { return it }
        if (hasHiddenGlob(trimmed)) return "敏感路径隐藏文件模式"
        if (hasKeyGlob(trimmed)) return "敏感文件模式 id_*"
        return null
    }

    /**
     * 终端命令是否直接引用敏感路径；命中时返回可展示原因。
     * 覆盖范围与 TS 侧 `terminalCommandSensitiveReason` 一致；不支持变量拼接、编码、别名、
     * shell 函数或外部程序间接读取。
     */
    fun commandSensitiveReason(command: String): String? {
        for (word in shellWords(command)) {
            for (variant in expandBraces(word)) {
                tokenSensitiveReason(variant)?.let { return it }
                var eq = variant.indexOf('=')
                while (eq >= 0) {
                    tokenSensitiveReason(variant.substring(eq + 1))?.let { return it }
                    eq = variant.indexOf('=', eq + 1)
                }
            }
        }
        for (token in looseTokens(command)) {
            tokenSensitiveReason(token)?.let { return it }
        }
        return null
    }
}
