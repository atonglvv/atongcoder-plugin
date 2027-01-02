package dev.vibecoding.jetbrains

import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * 把阻塞型请求从 Core 读帧线程移走的串行执行器。
 *
 * `terminal/run` 可能等上几分钟（直到超时或进程退出）。如果它在读帧线程上等待，
 * 期间 Core 发来的任何其它请求/通知都要排队，整个壳像卡死一样。这里只给终端使用一个
 * 单线程 daemon worker：读帧线程只负责提交任务并继续读下一帧，终端命令之间仍串行，
 * 不会因为多次请求同时堆积多个进程。
 *
 * `shutdownNow()` 会中断正在等待的 worker；TerminalGateway 收到中断后会强杀子进程。
 * 一旦关闭就拒绝新任务（Core 连接已结束，不应该再接受终端请求）。
 */
class SerialRequestExecutor(
    private val threadName: String,
    private val log: (String) -> Unit = {},
) {
    private var executor: ExecutorService? = null
    private var stopped = false

    /** 提交一个任务；已关闭时返回 false，由调用方回错误而不是假装已执行。 */
    @Synchronized
    fun submit(task: () -> Unit): Boolean {
        if (stopped) return false
        var current = executor
        if (current == null || current.isShutdown) {
            current = Executors.newSingleThreadExecutor { runnable ->
                Thread(runnable, threadName).apply { isDaemon = true }
            }
            executor = current
        }
        return try {
            current.execute {
                try {
                    task()
                } catch (e: Throwable) {
                    // 单个任务失败不能杀死 worker；后续请求还要继续跑
                    log("$threadName 任务异常: ${e.message ?: e.javaClass.simpleName}")
                }
            }
            true
        } catch (_: RejectedExecutionException) {
            false
        }
    }

    /** 停止接收新任务，并中断正在执行的阻塞任务。可重复调用。 */
    @Synchronized
    fun shutdownNow() {
        stopped = true
        executor?.shutdownNow()
        executor = null
    }
}
