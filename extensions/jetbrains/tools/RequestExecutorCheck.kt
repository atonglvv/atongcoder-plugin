package dev.vibecoding.jetbrains

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

private var failures = 0
private var passed = 0

private fun check(name: String, block: () -> Unit) {
    try {
        block()
        passed += 1
        println("  ✓ $name")
    } catch (e: Throwable) {
        failures += 1
        println("  ✗ $name：${e.message}")
    }
}

private fun assertTrue(condition: Boolean, label: String) {
    if (!condition) throw AssertionError(label)
}

fun main() {
    check("SerialRequestExecutor：提交立即返回，阻塞任务不卡住调用线程") {
        val executor = SerialRequestExecutor("vibecoding-test-blocking")
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val done = CountDownLatch(1)
        val submittedAt = System.nanoTime()
        assertTrue(
            executor.submit {
                started.countDown()
                release.await(2, TimeUnit.SECONDS)
                done.countDown()
            },
            "应接受第一个任务",
        )
        val submitElapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - submittedAt)
        assertTrue(started.await(1, TimeUnit.SECONDS), "worker 应开始执行")
        assertTrue(submitElapsedMs < 500, "submit 不应等待任务结束，实际 ${submitElapsedMs}ms")
        assertTrue(done.count != 0L, "任务不应在 release 前完成")
        release.countDown()
        assertTrue(done.await(1, TimeUnit.SECONDS), "release 后任务应完成")
        executor.shutdownNow()
    }

    check("SerialRequestExecutor：任务异常不会杀死 worker，后续任务照常执行") {
        val logs = ArrayList<String>()
        val executor = SerialRequestExecutor("vibecoding-test-error") { logs.add(it) }
        val second = CountDownLatch(1)
        assertTrue(executor.submit { throw IllegalStateException("boom") }, "应接受失败任务")
        assertTrue(executor.submit { second.countDown() }, "应接受后续任务")
        assertTrue(second.await(1, TimeUnit.SECONDS), "异常后 worker 仍应执行后续任务")
        assertTrue(logs.any { it.contains("boom") }, "异常应写入日志")
        executor.shutdownNow()
    }

    check("SerialRequestExecutor：shutdownNow 中断阻塞任务并拒绝新任务") {
        val executor = SerialRequestExecutor("vibecoding-test-stop")
        val started = CountDownLatch(1)
        val interrupted = CountDownLatch(1)
        val ranAfterStop = AtomicInteger(0)
        assertTrue(
            executor.submit {
                started.countDown()
                try {
                    CountDownLatch(1).await(5, TimeUnit.SECONDS)
                } catch (_: InterruptedException) {
                    interrupted.countDown()
                }
            },
            "应接受阻塞任务",
        )
        assertTrue(started.await(1, TimeUnit.SECONDS), "阻塞任务应已开始")
        executor.shutdownNow()
        assertTrue(interrupted.await(1, TimeUnit.SECONDS), "shutdownNow 应中断正在等待的任务")
        assertTrue(!executor.submit { ranAfterStop.incrementAndGet() }, "关闭后应拒绝新任务")
        assertTrue(ranAfterStop.get() == 0, "关闭后不应执行新任务")
    }

    check("SerialRequestExecutor：多个任务按提交顺序串行执行") {
        val executor = SerialRequestExecutor("vibecoding-test-order")
        val order = java.util.Collections.synchronizedList(ArrayList<Int>())
        val release = CountDownLatch(1)
        val firstStarted = CountDownLatch(1)
        val allDone = CountDownLatch(3)
        assertTrue(
            executor.submit {
                order.add(1)
                firstStarted.countDown()
                release.await(2, TimeUnit.SECONDS)
                allDone.countDown()
            },
            "任务 1",
        )
        assertTrue(executor.submit { order.add(2); allDone.countDown() }, "任务 2")
        assertTrue(executor.submit { order.add(3); allDone.countDown() }, "任务 3")
        assertTrue(firstStarted.await(1, TimeUnit.SECONDS), "任务 1 应开始")
        assertTrue(order == listOf(1), "任务 2/3 不应越过阻塞的任务 1，实际 $order")
        release.countDown()
        assertTrue(allDone.await(2, TimeUnit.SECONDS), "所有任务应完成")
        assertTrue(order == listOf(1, 2, 3), "应保持提交顺序，实际 $order")
        executor.shutdownNow()
    }

    if (failures > 0) {
        println("❌ RequestExecutor 校验失败：$failures 项")
        kotlin.system.exitProcess(1)
    }
    println("✅ RequestExecutor 校验通过（$passed 项）")
}
