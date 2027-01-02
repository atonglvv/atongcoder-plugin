package dev.vibecoding.jetbrains

import java.io.File

/**
 * `.gitignore` 的最小实现（服务 `fs/glob` 与 `fs/search` 的工作区遍历）。
 *
 * 支持根目录和嵌套 `.gitignore`、`!` 取反、目录规则末尾 `/`、锚定 `/`、`**`、`*`、`?`
 * 与常见字符类。规则按 git 的"后匹配覆盖先匹配"处理；被忽略的目录不再下钻
 * （git 本身也不允许在被忽略的目录里用 `!` 把文件捞回来）。
 *
 * 明确不支持：全局 gitignore、`.git/info/exclude`、IDE 的 exclusion 配置。
 * 这些不影响正确性（最多多枚举一些文件），但不要声称全量语义。
 */
internal class GitIgnore private constructor(private val rules: List<Rule>) {
    private data class Rule(
        val base: String,
        val regex: Regex,
        val negated: Boolean,
        val dirOnly: Boolean,
    ) {
        fun matches(rel: String, isDirectory: Boolean): Boolean {
            if (dirOnly && !isDirectory) return false
            if (base.isNotEmpty() && rel != base && !rel.startsWith("$base/")) return false
            val sub = if (base.isEmpty()) rel else rel.removePrefix(base).removePrefix("/")
            return regex.matches(sub)
        }
    }

    /** 进入一个目录：如果该目录有 .gitignore，就把新规则接在父规则后面 */
    fun withDirectory(dir: File, base: String): GitIgnore {
        val file = File(dir, ".gitignore")
        if (!file.isFile) return this
        val text = try {
            file.readText()
        } catch (e: Exception) {
            return this
        }
        val additions = parse(text, base)
        if (additions.isEmpty()) return this
        return GitIgnore(rules + additions)
    }

    fun isIgnored(rel: String, isDirectory: Boolean): Boolean {
        var ignored = false
        for (rule in rules) {
            if (rule.matches(rel, isDirectory)) ignored = !rule.negated
        }
        return ignored
    }

    companion object {
        fun empty(): GitIgnore = GitIgnore(emptyList())

        private fun parse(text: String, base: String): List<Rule> {
            val rules = mutableListOf<Rule>()
            for (raw in text.lineSequence()) {
                var line = raw.trimEnd('\r').trimEnd(' ')
                if (line.isEmpty() || line.startsWith("#")) continue
                var negated = false
                if (line.startsWith("!")) {
                    negated = true
                    line = line.substring(1)
                }
                // \# 和 \! 是字面量；去掉转义后继续按普通模式解析
                if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.substring(1)
                if (line.isEmpty()) continue
                var dirOnly = false
                if (line.endsWith("/")) {
                    dirOnly = true
                    line = line.removeSuffix("/")
                }
                val anchored = line.startsWith("/")
                if (anchored) line = line.removePrefix("/")
                if (line.isEmpty()) continue
                val hasSlash = line.contains('/')
                // 没有斜杠且未锚定：任意层级按 basename 匹配；否则相对 .gitignore 所在目录
                val prefix = if (!anchored && !hasSlash) "(?:.*/)?" else ""
                val body = ignoreGlobBody(line)
                val regex = Regex("^$prefix$body$", setOf(RegexOption.IGNORE_CASE))
                rules.add(Rule(base, regex, negated, dirOnly))
            }
            return rules
        }

        private fun ignoreGlobBody(glob: String): String {
            val sb = StringBuilder()
            var i = 0
            while (i < glob.length) {
                val c = glob[i]
                when {
                    c == '\\' && i + 1 < glob.length -> {
                        sb.append(Regex.escape(glob[i + 1].toString()))
                        i += 2
                    }
                    c == '*' && i + 1 < glob.length && glob[i + 1] == '*' -> {
                        i += 2
                        if (i < glob.length && glob[i] == '/') {
                            // `**/` 匹配零层或多层目录
                            sb.append("(?:.*/)?")
                            i += 1
                        } else {
                            sb.append(".*")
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
                    c == '[' -> {
                        val end = glob.indexOf(']', i + 1)
                        if (end < 0) {
                            sb.append("\\[")
                            i += 1
                        } else {
                            var content = glob.substring(i + 1, end)
                            if (content.startsWith("!")) content = "^" + content.substring(1)
                            sb.append("[").append(content).append("]")
                            i = end + 1
                        }
                    }
                    else -> {
                        sb.append(Regex.escape(c.toString()))
                        i += 1
                    }
                }
            }
            return sb.toString()
        }
    }
}
