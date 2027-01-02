package dev.vibecoding.jetbrains

/**
 * 敏感路径策略的 Kotlin 镜像。
 *
 * Core、MCP、VS Code 使用 packages/protocol/src/sensitive-paths.ts；JetBrains 壳不依赖
 * TypeScript 包，因此这里必须逐条保持同一组规则。修改任何一侧时，同时更新另一侧与
 * 两端的代表性路径测试（tools/FileOpsCheck.kt 与 packages/protocol 的测试）。
 */
object SensitivePaths {
    private val DIRECTORY_SEGMENTS: List<List<String>> = listOf(
        listOf(".git"),
        listOf(".hg"),
        listOf(".svn"),
        listOf(".ssh"),
        listOf(".aws"),
        listOf(".azure"),
        listOf(".gnupg"),
        listOf(".kube"),
        listOf(".docker"),
        listOf(".terraform"),
        listOf(".1password"),
        listOf(".bitwarden"),
        listOf(".password-store"),
        listOf(".config", "gcloud"),
        listOf(".config", "gh"),
    )

    private val FILE_NAMES: Set<String> = setOf(
        ".env",
        ".envrc",
        ".npmrc",
        ".pypirc",
        ".netrc",
        ".git-credentials",
        ".htpasswd",
        ".pgpass",
        ".my.cnf",
        "credentials.json",
        "secrets.json",
        "auth.json",
        "token.json",
    )

    private val FILE_SUFFIXES: List<String> = listOf(
        ".pem",
        ".key",
        ".p12",
        ".pfx",
        ".jks",
        ".keystore",
        ".p8",
        ".ppk",
        ".kdbx",
    )

    private val FILE_PATTERNS: List<Regex> = listOf(
        Regex("^\\.env\\..+$", RegexOption.IGNORE_CASE),
        Regex("^id_(rsa|dsa|ecdsa|ed25519)(\\.pub)?$", RegexOption.IGNORE_CASE),
        Regex("^service-account.*\\.json$", RegexOption.IGNORE_CASE),
    )

    private fun segments(input: String): List<String> =
        input.replace('\\', '/')
            .split('/')
            .filter { it.isNotEmpty() && it != "." && it != ".." }
            .map { it.lowercase() }

    private fun containsSequence(haystack: List<String>, needle: List<String>): Boolean {
        if (needle.isEmpty() || haystack.size < needle.size) return false
        for (i in 0..(haystack.size - needle.size)) {
            var ok = true
            for (j in needle.indices) {
                if (haystack[i + j] != needle[j]) {
                    ok = false
                    break
                }
            }
            if (ok) return true
        }
        return false
    }

    /** 命中时返回可展示原因，否则返回 null。只看路径名，不访问文件系统。 */
    fun reason(input: String): String? {
        val parts = segments(input)
        if (parts.isEmpty()) return null
        val base = parts[parts.size - 1]
        for (sequence in DIRECTORY_SEGMENTS) {
            if (containsSequence(parts, sequence)) {
                return "敏感目录 ${sequence.joinToString("/")}"
            }
        }
        if (FILE_NAMES.contains(base)) return "敏感文件 $base"
        for (suffix in FILE_SUFFIXES) {
            if (base.endsWith(suffix)) return "敏感文件类型 $suffix"
        }
        for (pattern in FILE_PATTERNS) {
            if (pattern.matches(base)) return "敏感文件 $base"
        }
        return null
    }

    fun isSensitive(input: String): Boolean = reason(input) != null

    /**
     * 影子仓库 `git add -A` 的排除模式（git pathspec glob）。
     * 必须与 TS 侧 SENSITIVE_CHECKPOINT_GLOBS 保持同一组；最后一道防线是
     * CheckpointStore 对缓冲区和回滚路径再做一次 [isSensitive] 过滤。
     */
    fun checkpointGlobs(): List<String> = buildList {
        for (parts in DIRECTORY_SEGMENTS) add("**/${parts.joinToString("/")}/**")
        for (name in FILE_NAMES) add("**/$name")
        for (suffix in FILE_SUFFIXES) add("**/*$suffix")
        add("**/.env.*")
        add("**/id_rsa")
        add("**/id_rsa.pub")
        add("**/id_dsa")
        add("**/id_dsa.pub")
        add("**/id_ecdsa")
        add("**/id_ecdsa.pub")
        add("**/id_ed25519")
        add("**/id_ed25519.pub")
        add("**/service-account*.json")
    }
}
