package dev.vibecoding.jetbrains

import java.io.InputStream

/**
 * 帧格式的 Kotlin 实现 —— 必须与 packages/protocol/src/framing.ts 逐字节一致。
 *
 * 布局：`Content-Length: <n>\r\n\r\n<UTF-8 JSON 体>`
 *
 * 为什么两端各自手写而不是生成代码：
 * 生成本身也要维护一套模板与流水线，而这段逻辑只有几十行。
 * 真正防漂移的是 fixtures 契约测试（同一份 JSON 用例喂两端）。
 */
object Framing {
    private const val HEADER_NAME = "Content-Length"
    private const val SEPARATOR = "\r\n\r\n"

    /** 单帧上限，超过即判定协议错误，避免坏长度值耗尽堆内存 */
    const val MAX_FRAME_BYTES: Int = 64 * 1024 * 1024

    fun encode(body: String): ByteArray {
        val payload = body.toByteArray(Charsets.UTF_8)
        val header = "$HEADER_NAME: ${payload.size}$SEPARATOR".toByteArray(Charsets.UTF_8)
        val out = ByteArray(header.size + payload.size)
        System.arraycopy(header, 0, out, 0, header.size)
        System.arraycopy(payload, 0, out, header.size, payload.size)
        return out
    }

    /**
     * 阻塞读取一帧。返回 null 表示流已结束（Core 退出）。
     *
     * 注意：这里用逐字节扫描头部。对 M0 足够（消息频率低），
     * 但 M2 引入 token 流后必须换成带缓冲的扫描，否则 1000+ 事件/秒会明显掉帧。
     */
    fun readFrame(input: InputStream): String? {
        val header = StringBuilder()
        var matched = 0

        while (true) {
            val b = input.read()
            if (b == -1) return null // EOF
            val ch = b.toChar()
            header.append(ch)

            matched = when {
                ch == SEPARATOR[matched] -> matched + 1
                ch == SEPARATOR[0] -> 1
                else -> 0
            }
            if (matched == SEPARATOR.length) break

            if (header.length > 8192) {
                throw IllegalStateException("帧头过长（>8192 字节），管道可能已被污染")
            }
        }

        val length = parseContentLength(header.toString())
        val body = ByteArray(length)
        var read = 0
        while (read < length) {
            val n = input.read(body, read, length - read)
            if (n == -1) throw IllegalStateException("帧体未读满：期望 $length 字节，实际 $read 字节")
            read += n
        }
        return String(body, Charsets.UTF_8)
    }

    private fun parseContentLength(headerText: String): Int {
        for (line in headerText.split("\r\n")) {
            val idx = line.indexOf(':')
            if (idx == -1) continue
            val name = line.substring(0, idx).trim()
            if (!name.equals(HEADER_NAME, ignoreCase = true)) continue
            val raw = line.substring(idx + 1).trim()
            val value = raw.toIntOrNull()
                ?: throw IllegalStateException("Content-Length 非法: $raw")
            if (value < 0) throw IllegalStateException("Content-Length 为负: $value")
            if (value > MAX_FRAME_BYTES) {
                throw IllegalStateException("Content-Length $value 超过上限 $MAX_FRAME_BYTES")
            }
            return value
        }
        throw IllegalStateException("缺少 Content-Length 头: $headerText")
    }
}