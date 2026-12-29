package dev.vibecoding.jetbrains

import java.io.ByteArrayInputStream
import java.io.File

/**
 * 协议帧契约校验（Kotlin 侧）—— 与 `packages/protocol/src/fixtures.test.ts` 吃同一批 fixture。
 *
 * 为什么两端都要跑同一份字节：`Framing.kt` 与 `framing.ts` 是两份手写实现，
 * 各自单元测试都过，但只要一端改了分隔符、长度语义或编码，真实通信就会静默失效。
 * 契约不是"两边字段名一致"，而是**线上应当出现的精确字节**。
 *
 * 刻意不依赖 IDEA 平台 jar：只用 JDK + kotlin-stdlib 就能跑，
 * 因此 CI 里不需要装 IDE 也能验证 Kotlin 侧（见 `scripts/check-protocol-fixtures.sh`）。
 *
 * 用法：
 *   java -jar fixture-check.jar <fixtures/protocol 目录>
 */
object ProtocolFixtureCheck {

    @JvmStatic
    fun main(args: Array<String>) {
        val dir = File(args.firstOrNull() ?: "fixtures/protocol")
        if (!dir.isDirectory) {
            fail("找不到 fixture 目录：${dir.absolutePath}")
            return
        }

        val names = dir.listFiles { f -> f.name.endsWith(".frame") }
            ?.map { it.name.removeSuffix(".frame") }
            ?.sorted()
            ?: emptyList()

        if (names.isEmpty()) {
            fail("${dir.absolutePath} 里没有 .frame 用例（路径写错会造成「零用例通过」）")
            return
        }

        var failed = 0
        for (name in names) {
            val frameBytes = File(dir, "$name.frame").readBytes()
            val expectedBody = File(dir, "$name.json").readText(Charsets.UTF_8)

            // 1) 解码：帧 → 正文，必须逐字符一致（含键序）
            val decoded = Framing.readFrame(ByteArrayInputStream(frameBytes))
            if (decoded != expectedBody) {
                println("❌ [$name] 解码结果与 .json 不一致")
                println("   期望: ${expectedBody.take(120)}")
                println("   实得: ${decoded?.take(120)}")
                failed++
                continue
            }

            // 2) 编码：正文 → 帧，必须逐字节一致
            val encoded = Framing.encode(expectedBody)
            if (!encoded.contentEquals(frameBytes)) {
                println("❌ [$name] 编码结果与 .frame 不一致（长度 ${encoded.size} vs ${frameBytes.size}）")
                failed++
                continue
            }

            // 3) Content-Length 必须按 UTF-8 字节数，而不是字符数
            val headerEnd = indexOfHeaderEnd(frameBytes)
            if (headerEnd < 0) {
                println("❌ [$name] 帧里没有 CRLFCRLF 分隔符")
                failed++
                continue
            }
            val header = String(frameBytes, 0, headerEnd, Charsets.ISO_8859_1)
            val declared = header.removePrefix("Content-Length: ").trim().toIntOrNull()
            val actual = frameBytes.size - headerEnd - 4
            if (declared != actual || actual != expectedBody.toByteArray(Charsets.UTF_8).size) {
                println("❌ [$name] Content-Length 不符：声明 $declared，实际正文 $actual")
                failed++
                continue
            }

            println("✅ [$name] 解码/编码/长度三者一致（${frameBytes.size} 字节）")
        }

        // 4) 两帧粘连：必须严格按长度切开，不能靠"读到 EOF"这种实现
        if (names.size >= 2) {
            val a = File(dir, "${names[0]}.frame").readBytes()
            val b = File(dir, "${names[1]}.frame").readBytes()
            val stream = ByteArrayInputStream(a + b)
            val first = Framing.readFrame(stream)
            val second = Framing.readFrame(stream)
            val expectedFirst = File(dir, "${names[0]}.json").readText(Charsets.UTF_8)
            val expectedSecond = File(dir, "${names[1]}.json").readText(Charsets.UTF_8)
            if (first != expectedFirst || second != expectedSecond) {
                println("❌ 两帧粘连解包失败")
                failed++
            } else {
                println("✅ 两帧粘连可正确切分")
            }
        }

        println()
        if (failed > 0) {
            fail("$failed 个用例失败")
            return
        }
        println("✅ Kotlin 帧实现通过全部 ${names.size} 个 fixture（与 TS 侧同源契约）")
    }

    private fun indexOfHeaderEnd(bytes: ByteArray): Int {
        for (i in 0 until bytes.size - 3) {
            if (bytes[i] == 13.toByte() && bytes[i + 1] == 10.toByte() &&
                bytes[i + 2] == 13.toByte() && bytes[i + 3] == 10.toByte()
            ) {
                return i
            }
        }
        return -1
    }

    private fun fail(message: String) {
        println("❌ $message")
        // 退出码非零，脚本与 CI 才能据此判失败
        kotlin.system.exitProcess(1)
    }
}
