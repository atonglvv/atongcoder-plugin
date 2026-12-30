package dev.vibecoding.jetbrains

import java.io.File

/**
 * 列目录 / 全文检索（JetBrains 侧的纯逻辑）。
 *
 * 刻意不依赖任何 IDE API：
 *   Kotlin 侧没有单测框架，把逻辑做成纯函数是唯一能"真跑一遍"的方式
 *   （见 tools/FileOpsCheck.kt 与 scripts/check-file-ops.sh）。
 *
 * 列目录默认跳过隐藏项（.env、.git 之类会把结果塞满），
 * 而检索按 grep 语义**会**搜隐藏文件——搜 .env / .github 是常见需求。
 *
 * 已知局限（写在这里，避免被当成已支持）：
 *   - 不读 .gitignore / IDE 的 exclusion 配置，只跳过 VCS 目录与隐藏目录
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

    private val ALWAYS_SKIP = setOf(".git", ".hg", ".svn")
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
                if (name.startsWith(".") && !includeHidden) {
                    hiddenSkipped += 1
                    continue
                }
                val childRel = if (rel.isEmpty()) name else "$rel/$name"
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

        fun walk(dir: File, rel: String) {
            val children = dir.listFiles() ?: return
            for (child in children.sortedBy { it.name }) {
                if (truncated) return
                val name = child.name
                if (ALWAYS_SKIP.contains(name)) continue
                val childRel = if (rel.isEmpty()) name else "$rel/$name"
                if (child.isDirectory) {
                    walk(child, childRel)
                } else {
                    if (globRegex != null && !globRegex.matches(childRel)) continue
                    scan(child, childRel)
                }
            }
        }

        walk(root, "")
        return SearchResult(matches, truncated, filesScanned)
    }

    private fun resolve(root: File, path: String): File {
        if (path.isEmpty() || path == ".") return root
        val direct = File(path)
        if (direct.isAbsolute) return direct
        return File(root, path)
    }

    /** 只支持 `**`、`*`、`?` 三种通配，够用且行为可预测 */
    internal fun globToRegex(glob: String): Regex {
        val sb = StringBuilder()
        var i = 0
        while (i < glob.length) {
            val c = glob[i]
            when {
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
        return Regex("^$sb$")
    }
}
