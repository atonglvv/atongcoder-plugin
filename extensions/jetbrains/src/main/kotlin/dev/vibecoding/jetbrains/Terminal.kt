package dev.vibecoding.jetbrains

import java.io.File

/**
 * `terminal/run` 的纯逻辑：命令如何变成 argv、工作目录如何解析、输出如何按 UTF-8 字节有界截断、
 * 以及"看起来像在等输入"的启发式判断。
 *
 * 为什么独立成文件：Kotlin 侧没有单测框架，只有把不碰 IDE API 的部分写成纯函数，
 * 才能用 tools/TerminalCheck.kt 真跑一遍（见 scripts/check-terminal.sh）。
 * 真起进程、超时、杀进程的那部分必须依赖 `ProcessBuilder` 与线程，
 * 留在 TerminalGateway 里；这里只保证"喂给它的参数是对的"。
 */
object Terminal {
    /** 目标平台的 shell 家族。仅区分 argv 形态，不区分别的具体实现。 */
    enum class Family {
        WINDOWS,
        POSIX,
    }

    /** Windows 的 cmd 参数；非 Windows 一律 `/bin/sh -c`（macOS/Linux 都有）。 */
    fun buildCommand(command: String, family: Family): List<String> {
        if (command.isBlank()) {
            // 空命令不能"成功执行 0 条命令"并返回 exitCode=0：那会让 Agent 以为跑过了
            throw IllegalArgumentException("terminal/run 的 command 不能为空")
        }
        return when (family) {
            // /d 跳过 AutoRun 注册表项、/s 与 /c 一起用才能把整条命令行原样交给 cmd，
            // 否则带引号的复杂命令会被 cmd 的引号规则吃掉一层
            Family.WINDOWS -> listOf("cmd.exe", "/d", "/s", "/c", command)
            Family.POSIX -> listOf("/bin/sh", "-c", command)
        }
    }

    /**
     * 把协议里的 `cwd` 解析成真实目录，并**拒绝越出工作区**。
     *
     * 参照 EditorGateway.resolve：相对路径相对工作区根。不同点是这里加了边界检查，
     * 因为工作目录会影响命令能读写哪里（`cd ..` 再 `rm -rf` 就是越界操作），
     * 文件读写那边可以靠 IDE 的 undo 兜底，进程没有 undo。
     *
     * 局限：两侧都 canonicalFile 解析软链后再比较，因此软链指向外部会被拒绝；
     * 但检查与 ProcessBuilder.start 之间仍存在 TOCTOU 窗口，这不是内核级隔离。
     */
    fun resolveCwd(workspaceRoot: File, cwd: String): File {
        val root = try {
            workspaceRoot.canonicalFile
        } catch (e: Exception) {
            throw IllegalArgumentException("无法解析工作区根 '${workspaceRoot.path}'：${e.message}")
        }
        if (!root.isDirectory) {
            throw IllegalArgumentException("工作区根不是目录：${root.path}")
        }
        val raw = File(cwd.trim())
        val target = try {
            (if (raw.isAbsolute) raw else File(root, cwd.trim())).canonicalFile
        } catch (e: Exception) {
            throw IllegalArgumentException("无法解析 cwd '$cwd'：${e.message}")
        }
        val rootPath = normalizeForCompare(root.path)
        val targetPath = normalizeForCompare(target.path)
        val inside = targetPath == rootPath ||
            targetPath.startsWith(rootPath.trimEnd(File.separatorChar) + File.separator)
        if (!inside) {
            throw IllegalArgumentException("cwd 越出工作区：$cwd → ${target.path}（只允许工作区内）")
        }
        if (!target.isDirectory) {
            throw IllegalArgumentException("cwd 不是已存在的目录：$cwd → ${target.path}")
        }
        return target
    }

    /** Windows 路径大小写不敏感；其它平台原样比较。 */
    private fun normalizeForCompare(path: String): String =
        if (File.separatorChar == '\\') path.lowercase() else path

    data class Limited(val text: String, val truncated: Boolean)

    /**
     * 按 **UTF-8 字节数** 有界截断，绝不切半个字符。
     *
     * 为什么要逐码点累计而不是 `String.toByteArray().copyOf(n)`：后者切在多字节字符中间，
     * 解码出来是替换符（"�"），既是乱码又会让 Core 侧的 token 统计失真。
     *
     * 注意：这里只做"传输累计上限"，用户看到的展示级截断由 Core 负责，
     * 所以这里宁可少放一个字符，也不越界。
     */
    fun truncate(text: String, maxBytes: Int): Limited {
        if (maxBytes <= 0) return Limited("", text.isNotEmpty())
        var used = 0L
        val sb = StringBuilder()
        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            val len = utf8Length(cp)
            if (used + len > maxBytes) return Limited(sb.toString(), true)
            sb.appendCodePoint(cp)
            used += len
            i += Character.charCount(cp)
        }
        return Limited(text, false)
    }

    private fun utf8Length(codePoint: Int): Int = when {
        codePoint < 0x80 -> 1
        codePoint < 0x800 -> 2
        codePoint < 0x10000 -> 3
        else -> 4
    }

    /**
     * 明显的交互式程序（保守名单）：只要命令行第一个词是它们就当作交互式。
     * 加新名字要保守——误报会让一次正常的 `terminal/run` 被标成"需要人工接管"。
     */
    private val ALWAYS_INTERACTIVE = setOf(
        "vim", "vi", "nvim", "nano", "pico", "emacs",
        "less", "more", "most",
        "top", "htop", "btop",
        "ssh", "telnet", "ftp", "sftp",
        "mysql", "psql", "sqlite3", "redis-cli", "mongo", "mongosh",
        "man", "gdb", "lldb",
    )

    /** 只有**不带参数**才是 REPL 的程序：`node script.js` 是正常批处理，不能误报。 */
    private val REPL_WHEN_BARE = setOf(
        "python", "python3", "node", "irb", "ruby", "bash", "sh", "zsh", "fish", "php", "lua",
    )

    /** 会改写"真正的命令词"的前缀：`sudo vim x` 仍然是 vim。 */
    private val PREFIX_TOKENS = setOf("sudo", "doas", "env", "command", "time", "nohup", "exec", "nice")

    /** 交互提示的文本特征（大小写不敏感）。 */
    private val PROMPT_HINTS = listOf(
        "password:",
        "passphrase",
        "[y/n]",
        "(y/n)",
        "are you sure",
        "continue?",
        "overwrite",
        "请输入",
        "确认",
        "> ",
    )

    /**
     * 是否疑似交互式（**启发式，不是真的检测 TTY**）。
     *
     * 判定规则只有两条：
     *  1. 命令是明显交互式程序（见 [ALWAYS_INTERACTIVE] / [REPL_WHEN_BARE]）；
     *  2. 被超时杀掉，且输出末尾出现了交互提示（[PROMPT_HINTS]）。
     *
     * 已知局限（不要当已支持）：
     *  - 会**漏报**：自定义 prompt、TUI 程序、等待 stdin 但没有提示语的命令都检测不到；
     *  - 会**误报**：日志里恰好打印 "> " 或 "Are you sure"、`less` 被当成管道过滤器等；
     *  - 没有任何 TTY 判断。壳启的是无终端管道，命令本身若 `isatty` 判断会看到"非终端"，
     *    行为可能与用户在 IDE 终端里手敲不一致。
     *
     * 传入的 tail 只需要末尾一段（Gateway 截取最后几百字符），不必是全量输出。
     */
    fun detectInteractive(command: String, tail: String, timedOut: Boolean): Boolean {
        val tokens = tokenize(command)
        if (tokens.isEmpty()) return false
        val words = tokens.dropWhile { token ->
            token in PREFIX_TOKENS || ASSIGNMENT.matches(token)
        }
        val head = words.firstOrNull()
        if (head != null) {
            val name = baseName(head)
            if (name in ALWAYS_INTERACTIVE) return true
            if (name in REPL_WHEN_BARE && words.size == 1) return true
        }
        if (!timedOut) return false
        val lowered = tail.lowercase()
        return PROMPT_HINTS.any { lowered.contains(it) }
    }

    private val ASSIGNMENT = Regex("^[A-Za-z_][A-Za-z0-9_]*=.*")

    /** 粗分词：只按空白切。命令里的引号内容反正也不会是程序名，不需要完整 shell 词法。 */
    private fun tokenize(command: String): List<String> =
        command.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }

    private fun baseName(token: String): String {
        val stripped = token.trim('"', '\'')
        val cut = maxOf(stripped.lastIndexOf('/'), stripped.lastIndexOf('\\'))
        return (if (cut >= 0) stripped.substring(cut + 1) else stripped).lowercase()
    }

    /**
     * 一次 terminal/run 的取消状态机，不依赖 IDE API / 进程实现，便于单测。
     *
     * 读帧线程的 cancel() 与 worker 的 attach() 可能并发，所以两边都用同一把锁裁决：
     *   - cancel 先到：记下 cancelled，attach 时返回 true 让调用方立刻终止进程；
     *   - attach 先到：cancel 返回 true 让调用方立刻终止进程；
     *   - 重复 cancel / 已终止：返回 false，保证最多触发一次终止。
     */
    class CancelState {
        @Volatile
        var cancelled = false
            private set

        private var attached = false
        private var terminating = false

        @Synchronized
        fun cancel(): Boolean {
            if (cancelled) return false
            cancelled = true
            if (attached && !terminating) {
                terminating = true
                return true
            }
            return false
        }

        @Synchronized
        fun attach(): Boolean {
            attached = true
            if (cancelled && !terminating) {
                terminating = true
                return true
            }
            return false
        }
    }

    /**
     * 协议 `TerminalResult` 的线上形态。
     *
     * 单独立出来是为了让「exitCode 为 null 时写 JSON null，而不是编成 0」这条能被断言覆盖：
     * 返回 0 会让 Core/模型以为命令成功执行过。
     */
    data class Outcome(
        val exitCode: Int?,
        val stdout: String,
        val stderr: String,
        val truncated: Boolean,
        val timedOut: Boolean,
        val interactiveDetected: Boolean,
        val redacted: Boolean = false,
        /** 用户取消导致命令被壳主动终止；此时不把退出码 0 当成成功 */
        val cancelled: Boolean = false,
    ) {
        fun toWire(): Map<String, Any?> = linkedMapOf(
            "exitCode" to exitCode,
            "stdout" to stdout,
            "stderr" to stderr,
            "truncated" to truncated,
            "timedOut" to timedOut,
            "interactiveDetected" to interactiveDetected,
            "redacted" to redacted,
            "cancelled" to cancelled,
        )
    }
}