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

    // ── 终端输出脱敏（镜像 packages/protocol/src/terminal-redaction.ts） ──
    //
    // 不是 DLP：只覆盖常见凭据形态与调用方已知的凭据值，无法识别任意编码、自定义格式
    // 或分片输出。必须先脱敏再截断，否则截断可能把模式切成半截。

    const val REDACTED = "[REDACTED]"
    const val REDACTED_PRIVATE_KEY = "[REDACTED PRIVATE KEY]"
    const val MIN_KNOWN_SECRET_LENGTH = 8

    data class RedactionResult(val text: String, val redacted: Boolean)

    private val PRIVATE_KEY = Regex(
        "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)",
    )
    private val URL_CREDENTIALS = Regex(
        "\\b([a-z][a-z0-9+.-]*://)([^/\\s:@]+):([^/\\s@]+)@",
        RegexOption.IGNORE_CASE,
    )
    private val AUTH_HEADER = Regex(
        "\\b((?:Proxy-)?Authorization\\s*:\\s*(?:Bearer|Basic|Token)\\s+)[^\\s\"',;]+",
        RegexOption.IGNORE_CASE,
    )
    private val BEARER = Regex(
        "\\bBearer\\s+[A-Za-z0-9._~+/=-]{8,}",
        RegexOption.IGNORE_CASE,
    )
    private val KEY_VALUE = Regex(
        "((?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|session[_-]?token|secret|token|password|passwd|pwd|passphrase|credentials?)\\b[\"']?\\s*[:=]\\s*[\"']?)(?!\\[REDACTED(?:\\s+PRIVATE KEY)?\\])([^\"'\\s,;}\\]]+)",
        RegexOption.IGNORE_CASE,
    )
    private val JWT = Regex(
        "\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}",
    )
    private val TOKEN_PREFIX = Regex(
        "(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|npm_[A-Za-z0-9]{20,}|pypi-Ag[A-Za-z0-9_-]{20,})",
    )

    /** 收集凭据类环境变量的非空值；调用方不要写入日志。 */
    fun sensitiveEnvironmentValues(env: Map<String, String?>): List<String> =
        env.entries
            .filter { (name, value) -> !value.isNullOrEmpty() && isSensitiveEnvironmentVariable(name) }
            .map { it.value!! }
            .distinct()

    /**
     * 对终端输出做模式脱敏，并抹掉调用方提供的已知凭据值（长度不足 8 的忽略）。
     * 规则与 TS 侧 `redactTerminalOutput` 保持一致。
     */
    fun redactOutput(text: String, knownSecrets: List<String> = emptyList()): RedactionResult {
        var out = text
        knownSecrets
            .filter { it.length >= MIN_KNOWN_SECRET_LENGTH }
            .distinct()
            .sortedByDescending { it.length }
            .forEach { secret -> out = out.replace(secret, REDACTED) }

        out = PRIVATE_KEY.replace(out, REDACTED_PRIVATE_KEY)
        out = URL_CREDENTIALS.replace(out) { m ->
            m.groupValues[1] + m.groupValues[2] + ":[REDACTED]@"
        }
        out = AUTH_HEADER.replace(out) { m -> m.groupValues[1] + REDACTED }
        out = BEARER.replace(out) { "Bearer " + REDACTED }
        out = KEY_VALUE.replace(out) { m -> m.groupValues[1] + REDACTED }
        out = JWT.replace(out, REDACTED)
        out = TOKEN_PREFIX.replace(out, REDACTED)
        return RedactionResult(out, out != text)
    }
}
