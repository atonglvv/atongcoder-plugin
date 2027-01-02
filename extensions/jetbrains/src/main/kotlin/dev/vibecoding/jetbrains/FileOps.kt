package dev.vibecoding.jetbrains

import java.io.File

/**
 * 列目录 / 全文检索（JetBrains 侧的纯逻辑）。
 *
 * 刻意不依赖任何 IDE API：
 *   Kotlin 侧没有单测框架，把逻辑做成纯函数是唯一能"真跑一遍"的方式
 *   （见 tools/FileOpsCheck.kt 与 scripts/check-file-ops.sh）。
 *
 * 列目录默认跳过隐藏项（.git 之类会把结果塞满），检索按 grep 语义会搜普通隐藏文件；
 * 但 `.env`、私钥、凭据目录等**敏感路径**在列目录、检索与 glob 中一律排除，
 * 与 Core / MCP / VS Code 使用同一份默认规则（见 [SensitivePaths]）。
 *
 * `fs/glob` 与 `fs/search` 都会读取根目录和嵌套 `.gitignore` 并跳过常见构建/依赖目录。
 *
 * 已知局限（写在这里，避免被当成已支持）：
 *   - 只读根目录与嵌套 `.gitignore`，不读全局 gitignore、`.git/info/exclude`
 *     或 IDE 的 exclusion 配置
 *   - 检索是逐文件读文本再逐行匹配，不走 IDE 索引；大仓库上比 VS Code 侧慢
 */
object FileOps {
    data class Entry(val path: String, val isDirectory: Boolean, val size: Long?)

    data class ListResult(
        val entries: List<Entry>,
        val truncated: Boolean,
        val hiddenSkipped: Int,
    )

    data class Match(val path: String, val line: Int, val column: Int, val preview: String)

    data class SearchResult(
        val matches: List<Match>,
        val truncated: Boolean,
        val filesScanned: Int,
    )

    /** `fs/glob` 的结果：files 相对工作区根、分隔符统一为斜杠 */
    data class GlobResult(val files: List<String>, val truncated: Boolean)

    private val ALWAYS_SKIP = setOf(".git", ".hg", ".svn")

    /** 构建产物 / 依赖目录：索引不需要它们，递归进去只会白花时间 */
    private val SKIP_DIRS = setOf("node_modules", "build", "dist", ".gradle", ".idea", "vendor", "target")

    /**
     * 按 glob 枚举**文件**（不含目录）。
     *
     * 语义与检索里的 glob 一致：`**` 跨层、`*` 不跨 `/`、`?` 匹配单个非 `/` 字符；
     * 额外做大小写不敏感匹配（macOS / Windows 上更贴近用户预期）。
     * 跳过 VCS 目录、常见构建产物目录与隐藏项；另外在每个目录读取 `.gitignore`，
     * 支持嵌套规则、`!` 取反、目录规则与 `**`。被忽略的目录不再下钻。
     *
     * 达到 limit 立即停止遍历（不扫完整个仓库再截断），此时 truncated=true。
     * 已知局限：
     *   - 截断时返回的是"遍历顺序上先命中的 limit 条"，排序后不一定是全仓库字典序的前缀
     *   - 不读全局 gitignore、`.git/info/exclude` 与 IDE exclusion 配置
     */
    fun glob(root: File, pattern: String, limit: Int): GlobResult {
        if (limit <= 0) return GlobResult(emptyList(), false)
        val regex = globToRegex(pattern, ignoreCase = true)
        val files = mutableListOf<String>()
        var truncated = false

        fun walk(dir: File, rel: String, ignore: GitIgnore) {
            if (truncated) return
            val children = dir.listFiles() ?: return
            // 先加载当前目录的 .gitignore，再决定哪些子项可以进入
            val localIgnore = ignore.withDirectory(dir, rel)
            for (child in children.sortedBy { it.name }) {
                if (truncated) return
                val name = child.name
                val childRel = if (rel.isEmpty()) name else "$rel/$name"
                if (SensitivePaths.isSensitive(childRel)) continue
                if (java.nio.file.Files.isSymbolicLink(child.toPath())) continue
                if (name.startsWith(".")) continue
                if (ALWAYS_SKIP.contains(name) || SKIP_DIRS.contains(name)) continue
                if (localIgnore.isIgnored(childRel, child.isDirectory)) continue
                if (child.isDirectory) {
                    walk(child, childRel, localIgnore)
                } else if (regex.matches(childRel)) {
                    if (files.size >= limit) {
                        truncated = true
                        return
                    }
                    files.add(childRel)
                }
            }
        }

        walk(root, "", GitIgnore.empty())
        return GlobResult(files.sorted(), truncated)
    }
    private const val MAX_FILES_SCANNED = 2000
    private const val MAX_FILE_BYTES = 2L * 1024 * 1024
    private const val MAX_PREVIEW_CHARS = 200

    fun list(root: File, path: String, depth: Int, limit: Int, includeHidden: Boolean): ListResult {
        val base = resolve(root, path)
        val entries = mutableListOf<Entry>()
        var hiddenSkipped = 0
        var truncated = false
        val startRel = if (path.isEmpty() || path == ".") "" else path.trim('/')

        fun walk(dir: File, rel: String, depthLeft: Int) {
            val children = dir.listFiles() ?: return
            val sorted = children.sortedWith(compareBy<File>({ !it.isDirectory }, { it.name }))
            for (child in sorted) {
                if (entries.size >= limit) {
                    truncated = true
                    return
                }
                val name = child.name
                if (ALWAYS_SKIP.contains(name)) continue
                val childRel = if (rel.isEmpty()) name else "$rel/$name"
                if (SensitivePaths.isSensitive(childRel)) continue
                if (java.nio.file.Files.isSymbolicLink(child.toPath())) continue
                if (name.startsWith(".") && !includeHidden) {
                    hiddenSkipped += 1
                    continue
                }
                entries.add(Entry(childRel, child.isDirectory, if (child.isDirectory) null else child.length()))
                if (child.isDirectory && depthLeft > 1) walk(child, childRel, depthLeft - 1)
            }
        }

        walk(base, startRel, maxOf(1, depth))
        return ListResult(entries, truncated, hiddenSkipped)
    }

    fun search(
        root: File,
        query: String,
        isRegex: Boolean,
        caseSensitive: Boolean,
        glob: String?,
        maxResults: Int,
    ): SearchResult {
        val regex = try {
            val options = if (caseSensitive) emptySet() else setOf(RegexOption.IGNORE_CASE)
            if (isRegex) Regex(query, options) else Regex(Regex.escape(query), options)
        } catch (e: Exception) {
            throw IllegalArgumentException("正则不合法：${e.message}")
        }

        val matches = mutableListOf<Match>()
        var filesScanned = 0
        var truncated = false
        val globRegex = glob?.takeIf { it.isNotBlank() }?.let { globToRegex(it) }

        fun scan(file: File, rel: String) {
            if (truncated || matches.size >= maxResults) {
                truncated = true
                return
            }
            if (filesScanned >= MAX_FILES_SCANNED) {
                truncated = true
                return
            }
            if (file.length() > MAX_FILE_BYTES) return
            filesScanned += 1
            val text = try {
                file.readText()
            } catch (e: Exception) {
                return
            }
            if (text.substring(0, minOf(text.length, 8000)).contains('\u0000')) return
            val lines = text.split("\n")
            for (i in lines.indices) {
                val line = lines[i]
                for (m in regex.findAll(line)) {
                    if (matches.size >= maxResults) {
                        truncated = true
                        return
                    }
                    matches.add(Match(rel, i + 1, m.range.first + 1, line.trim().take(MAX_PREVIEW_CHARS)))
                }
            }
        }

        fun walk(dir: File, rel: String, ignore: GitIgnore) {
            val children = dir.listFiles() ?: return
            val localIgnore = ignore.withDirectory(dir, rel)
            for (child in children.sortedBy { it.name }) {
                if (truncated) return
                val name = child.name
                val childRel = if (rel.isEmpty()) name else "$rel/$name"
                if (SensitivePaths.isSensitive(childRel)) continue
                if (java.nio.file.Files.isSymbolicLink(child.toPath())) continue
                if (ALWAYS_SKIP.contains(name) || SKIP_DIRS.contains(name)) continue
                if (localIgnore.isIgnored(childRel, child.isDirectory)) continue
                if (child.isDirectory) {
                    walk(child, childRel, localIgnore)
                } else {
                    if (globRegex != null && !globRegex.matches(childRel)) continue
                    scan(child, childRel)
                }
            }
        }

        walk(root, "", GitIgnore.empty())
        return SearchResult(matches, truncated, filesScanned)
    }

    private fun resolve(root: File, path: String): File {
        SensitivePaths.reason(path)?.let { reason -> throw IllegalArgumentException("敏感路径禁止访问：$path（$reason）") }
        if (path.isEmpty() || path == ".") return root
        val direct = File(path)
        if (direct.isAbsolute) return direct
        return File(root, path)
    }

    /**
     * 支持 `**`、`*`、`?` 与 `{a,b}` 花括号（Core 把源码扩展名合成一个 pattern）。
     * ignoreCase 默认关闭，保持检索行为不变；`fs/glob` 传 true（见 [glob]）。
     */
    internal fun globToRegex(glob: String, ignoreCase: Boolean = false): Regex {
        val flags = if (ignoreCase) setOf(RegexOption.IGNORE_CASE) else emptySet()
        return Regex("^${globBody(glob)}$", flags)
    }

    private fun globBody(glob: String): String {
        val sb = StringBuilder()
        var i = 0
        while (i < glob.length) {
            val c = glob[i]
            when {
                c == '{' -> {
                    val close = matchingBrace(glob, i)
                    if (close < 0) {
                        sb.append("\\{")
                        i += 1
                    } else {
                        val parts = splitAlternatives(glob.substring(i + 1, close))
                        sb.append("(?:").append(parts.joinToString("|") { globBody(it) }).append(")")
                        i = close + 1
                    }
                }
                c == '*' && i + 1 < glob.length && glob[i + 1] == '*' -> {
                    sb.append(".*")
                    i += 2
                    if (i < glob.length && glob[i] == '/') {
                        sb.append("/?")
                        i += 1
                    }
                }
                c == '*' -> {
                    sb.append("[^/]*")
                    i += 1
                }
                c == '?' -> {
                    sb.append("[^/]")
                    i += 1
                }
                else -> {
                    sb.append(Regex.escape(c.toString()))
                    i += 1
                }
            }
        }
        return sb.toString()
    }

    private fun matchingBrace(glob: String, open: Int): Int {
        var depth = 0
        for (i in open until glob.length) {
            if (glob[i] == '{') depth += 1
            if (glob[i] == '}') {
                depth -= 1
                if (depth == 0) return i
            }
        }
        return -1
    }

    private fun splitAlternatives(text: String): List<String> {
        val parts = mutableListOf<String>()
        val current = StringBuilder()
        var depth = 0
        for (c in text) {
            when (c) {
                '{' -> {
                    depth += 1
                    current.append(c)
                }
                '}' -> {
                    depth -= 1
                    current.append(c)
                }
                ',' -> if (depth == 0) {
                    parts.add(current.toString())
                    current.clear()
                } else {
                    current.append(c)
                }
                else -> current.append(c)
            }
        }
        parts.add(current.toString())
        return if (parts.size <= 1) listOf(text) else parts
    }
}
