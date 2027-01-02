package dev.vibecoding.jetbrains

import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * JetBrains 侧的 `terminal/run`：真的起进程、抽干输出、处理超时。
 *
 * 线程模型（重要）：
 *   - [run] 由 CoreConnection 的单线程 `vibecoding-terminal` worker 调用，**不是 EDT**，
 *     也不在读帧线程上：长命令等待进程结束不会冻结 IDE UI，也不会占住 Core 读帧循环。
 *     终端命令之间仍然串行；不要把等待挪进 EDT 或写动作。
 *   - 进程不碰 IDE API，只做 `ProcessBuilder`，不需要 `runReadAction`/`invokeAndWait`。
 *
 * 已知局限（不要当已支持）：
 *   - stdin 一律关闭（等价 /dev/null），**没有**交互通道：需要输入的命令会立刻读到 EOF 或挂到超时；
 *     交互式判断只是启发式（见 [Terminal.detectInteractive]），会被杀后标 `timedOut`/`interactiveDetected`。
 *   - 输出按字节上限累积：截断时尾部可能正好落在多字节 UTF-8 序列中间，
 *     解码出替换符；此时 `truncated=true`，展示级截断由 Core 做。
 *   - 被我们杀掉（超时/用户取消）时 `exitCode=null`；若被外部信号杀死且不是这两条路径，
 *     JDK 的 `exitValue()` 会给出 128+signal，这里原样透传、不作区分。
 *   - 取消按 `terminalId` 关联：`terminal/cancel` 在读帧线程调用 [cancel]，
 *     它只标记取消并启动短命的 daemon 强杀线程，绝不阻塞读帧。`terminal/run` 在提交 worker
 *     前由 CoreConnection 调 [prepare] 建好控制项，因此取消先于 worker 开始也能生效。
 *   - 子进程环境会清空并只放入清洗后的变量（去掉 token/secret/password 等凭据名），
 *     仍不指定字符集（按 UTF-8 解码）。这只防环境变量泄露，不能阻止命令读取磁盘上的凭据文件。
 */
class TerminalGateway(
    private val editor: EditorGateway,
    private val log: (String) -> Unit = {},
) {
    /** 超时后先 SIGTERM，宽限这么久再 SIGKILL */
    private val graceMs = 2_000L

    /** 结束进程后等读取线程收尾的上限 */
    private val readerJoinMs = 2_000L

    /**
     * 进行中的 terminal/run 控制项。键是 Core 传来的 terminalId；由读帧线程在提交 worker 前
     * 建好、worker 结束时移除，数量只跟"尚未结束的终端请求"有关，不会因为取消通知堆积。
     */
    private val controls = ConcurrentHashMap<String, TerminalControl>()

    /** 在提交 terminal/run worker 之前调用；同一个 id 只会有一个控制项。 */
    fun prepare(terminalId: String) {
        controls.putIfAbsent(terminalId, TerminalControl())
    }

    /** 移除已结束/未执行的控制项；重复调用安全。 */
    fun forget(terminalId: String) {
        controls.remove(terminalId)
    }

    /** terminal/cancel 通知：标记取消并尝试终止已启动的进程；不阻塞、找不存在的 id 直接忽略。 */
    fun cancel(terminalId: String) {
        controls[terminalId]?.cancel()
    }

    fun run(
        command: String,
        cwd: String,
        timeoutMs: Long,
        maxOutputBytes: Int,
        terminalId: String? = null,
    ): Terminal.Outcome {
        require(timeoutMs in 1..600_000) { "timeoutMs 超出范围 1..600000：$timeoutMs" }
        require(maxOutputBytes in 1..1_048_576) { "maxOutputBytes 超出范围 1..1048576：$maxOutputBytes" }

        // Core 已经拦过；壳侧再拦一次，防止绕开 Core 直接调用 gateway
        TerminalSafety.commandSensitiveReason(command)?.let { reason ->
            throw IllegalArgumentException("terminal/run 命令直接引用敏感路径（$reason），已拒绝执行")
        }
        val family = currentFamily()
        val argv = Terminal.buildCommand(command, family)
        val dir = Terminal.resolveCwd(editor.workspaceRoot(), cwd)
        val control = terminalId?.let { controls.computeIfAbsent(it) { TerminalControl() } }

        // 取消先于 worker 开始（或先于 spawn）：一条命令都不要起
        if (control?.cancelled == true) {
            return cancelledOutcome()
        }

        // stdin 必须立刻关闭：子进程等待输入时进程不会退出，而壳又没法给它输入，
        // 不关就会一直挂到超时。用 PIPE 后立即 close（等价 /dev/null，比 INHERIT 安全——
        // INHERIT 会把 IDE 的 stdin 暴露给命令，可能是用户的终端或不存在的句柄）。
        val builder = ProcessBuilder(argv)
            .directory(dir)
            .redirectErrorStream(false)
            .redirectInput(ProcessBuilder.Redirect.PIPE)

        // 清空继承环境再放清洗后的变量：`env`/`printenv` 不能把 IDE 里的 API key 原样打出。
        val originalEnv = System.getenv()
        val safeEnv = TerminalSafety.sanitizeEnvironment(originalEnv)
        builder.environment().clear()
        builder.environment().putAll(safeEnv)

        val proc = try {
            builder.start()
        } catch (e: Exception) {
            throw IllegalStateException("无法启动命令（$command）：${e.message}")
        }
        runCatching { proc.outputStream.close() }
        // 登记进程；若取消恰好发生在 spawn 与这里之间，attach 会立刻终止它
        control?.attach(proc)

        // 累积上限放大 4 倍：给 Core 留展示级截断的余量，但绝不让输出无限吃内存
        val cap = maxOutputBytes.toLong() * 4L
        val outSink = BoundedSink(cap)
        val errSink = BoundedSink(cap)
        // stdout/stderr 各一个线程抽干：不抽干会让管道缓冲区写满，子进程阻塞、我们死等
        val outThread = drainThread(proc.inputStream, outSink, "vibecoding-term-stdout")
        val errThread = drainThread(proc.errorStream, errSink, "vibecoding-term-stderr")

        var timedOut = false
        var cancelled = false
        try {
            val finished = proc.waitFor(timeoutMs, TimeUnit.MILLISECONDS)
            cancelled = control?.cancelled == true
            if (!finished) {
                if (cancelled) {
                    // 取消线程通常已经在收尾；这里再兜底一次，保证不留下孤儿进程
                    runCatching { proc.destroyForcibly() }
                    proc.waitFor(graceMs, TimeUnit.MILLISECONDS)
                } else {
                    timedOut = true
                    terminateProcess(proc)
                }
            }
        } catch (e: InterruptedException) {
            // worker 被中断（Core 关闭/停止）：别留下孤儿进程
            runCatching { proc.destroyForcibly() }
            Thread.currentThread().interrupt()
            throw IllegalStateException("terminal/run 被中断，命令已强制结束")
        }

        outThread.join(readerJoinMs)
        errThread.join(readerJoinMs)
        val readersAlive = outThread.isAlive || errThread.isAlive
        if (readersAlive) {
            // 线程没在宽限内收尾（理论上不会发生）：如实记录，不假装输出完整
            log("terminal 输出读取线程未在 ${readerJoinMs}ms 内结束，已中断")
            outThread.interrupt()
            errThread.interrupt()
        }

        // 壳侧先脱敏：已知环境凭据值只有壳知道，不能为了脱敏把它们发给 Core。
        // Core 还会再做一次模式/模型密钥脱敏；这里不保证覆盖任意编码或自定义格式。
        val knownSecrets = TerminalSafety.sensitiveEnvironmentValues(originalEnv)
        val stdoutRedacted = TerminalSafety.redactOutput(outSink.text(), knownSecrets)
        val stderrRedacted = TerminalSafety.redactOutput(errSink.text(), knownSecrets)
        val stdout = stdoutRedacted.text
        val stderr = stderrRedacted.text
        val redacted = stdoutRedacted.redacted || stderrRedacted.redacted
        val truncated = outSink.overflowed || errSink.overflowed || readersAlive
        // 被超时/取消杀掉时如实给 null：JSON 里写 0 会让 Core 以为命令正常退出
        val exitCode: Int? = if (timedOut || cancelled) null else runCatching { proc.exitValue() }.getOrNull()

        // 只取末尾一段做交互判断，避免把整段输出都塞进启发式
        val tail = (stdout + stderr).takeLast(600)
        val interactive = Terminal.detectInteractive(command, tail, timedOut)
        if (timedOut || interactive) {
            log("terminal 结束：timedOut=$timedOut interactive=$interactive exit=$exitCode cmd=$command")
        }
        return Terminal.Outcome(
            exitCode = exitCode,
            stdout = stdout,
            stderr = stderr,
            truncated = truncated,
            timedOut = timedOut,
            interactiveDetected = interactive,
            redacted = redacted,
            cancelled = cancelled,
        )
    }

    private fun cancelledOutcome(): Terminal.Outcome = Terminal.Outcome(
        exitCode = null,
        stdout = "",
        stderr = "",
        truncated = false,
        timedOut = false,
        interactiveDetected = false,
        redacted = false,
        cancelled = true,
    )

    /** 超时路径：先 SIGTERM，宽限期后再 SIGKILL。 */
    private fun terminateProcess(proc: Process) {
        runCatching { proc.destroy() }
        try {
            if (!proc.waitFor(graceMs, TimeUnit.MILLISECONDS)) {
                runCatching { proc.destroyForcibly() }
                proc.waitFor(graceMs, TimeUnit.MILLISECONDS)
            }
        } catch (_: InterruptedException) {
            runCatching { proc.destroyForcibly() }
            Thread.currentThread().interrupt()
        }
    }

    /**
     * 一次 terminal/run 的取消状态。`cancel()` 只在首次调用时动作；
     * 强杀放到 daemon 线程，避免在 Core 读帧线程上等待宽限期。
     */
    private inner class TerminalControl {
        private val state = Terminal.CancelState()
        @Volatile
        private var process: Process? = null

        val cancelled: Boolean
            get() = state.cancelled

        fun attach(proc: Process) {
            // 先公布进程再问状态机：若取消已先到，这里会拿到 true 并立刻终止它
            process = proc
            if (state.attach()) terminate(proc)
        }

        fun cancel() {
            if (state.cancel()) process?.let { terminate(it) }
        }

        /** 由 CancelState 保证最多触发一次终止流程。 */
        private fun terminate(proc: Process) {
            runCatching { proc.destroy() }
            Thread({
                try {
                    if (!proc.waitFor(graceMs, TimeUnit.MILLISECONDS)) {
                        runCatching { proc.destroyForcibly() }
                        proc.waitFor(graceMs, TimeUnit.MILLISECONDS)
                    }
                } catch (_: InterruptedException) {
                    runCatching { proc.destroyForcibly() }
                }
            }, "vibecoding-term-cancel").apply {
                isDaemon = true
                start()
            }
        }
    }

    private fun currentFamily(): Terminal.Family {
        val os = System.getProperty("os.name").orEmpty().lowercase()
        return if (os.contains("win")) Terminal.Family.WINDOWS else Terminal.Family.POSIX
    }

    private fun drainThread(input: InputStream, sink: BoundedSink, name: String): Thread =
        Thread({
            try {
                input.use { stream ->
                    val buf = ByteArray(8192)
                    while (true) {
                        val n = stream.read(buf)
                        if (n < 0) break
                        sink.write(buf, 0, n)
                    }
                }
            } catch (_: Exception) {
                // 进程被杀时流会异常关闭，属预期；已累积的内容仍然保留
            }
        }, name).apply {
            isDaemon = true
            start()
        }

    /**
     * 有界字节累积器。超上限后只置 overflowed 并停止写入，但读取线程继续把剩余字节读掉
     * （不抽干管道，子进程会卡在写 stdout 上）。
     */
    private class BoundedSink(private val cap: Long) {
        private val buf = ByteArrayOutputStream()
        private var used = 0L

        @Volatile
        var overflowed = false
            private set

        @Synchronized
        fun write(bytes: ByteArray, off: Int, len: Int) {
            if (used >= cap) {
                overflowed = true
                return
            }
            val room = (cap - used).toInt()
            if (len > room) {
                buf.write(bytes, off, room)
                used = cap
                overflowed = true
            } else {
                buf.write(bytes, off, len)
                used += len
            }
        }

        @Synchronized
        fun text(): String = String(buf.toByteArray(), Charsets.UTF_8)
    }
}