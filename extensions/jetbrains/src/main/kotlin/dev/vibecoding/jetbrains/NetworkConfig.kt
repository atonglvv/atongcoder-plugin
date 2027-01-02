package dev.vibecoding.jetbrains

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import java.io.File

/**
 * 网络出口配置的纯数据部分。
 *
 * 证书文件由壳读取成 PEM 后随 initialize 传给 Core；Core 不碰 fs，也不应该在
 * 启动参数/日志里看到代理密码。因此 [describe] 只报「是否配置」，不拼完整 URL。
 */
data class NetworkConfig(
    val proxyUrl: String = "",
    val noProxy: List<String> = emptyList(),
    val extraCaFile: String = "",
    /** null = 不显式下发，让 Core 跟随 VIBECODING_PROXY_STRICT_SSL / 默认严格校验 */
    val strictSSL: Boolean? = null,
) {
    fun isEmpty(): Boolean =
        proxyUrl.isBlank() && noProxy.isEmpty() && extraCaFile.isBlank() && strictSSL == null

    /** 转成协议里的 initialize.network；未配置任何项时返回 null。 */
    fun toParams(mapper: ObjectMapper): ObjectNode? {
        if (isEmpty()) return null
        return mapper.createObjectNode().apply {
            if (proxyUrl.isNotBlank()) put("proxyUrl", proxyUrl.trim())
            if (noProxy.isNotEmpty()) {
                putArray("noProxy").also { arr -> noProxy.forEach { arr.add(it) } }
            }
            if (extraCaFile.isNotBlank()) {
                putArray("caCertificates").add(readCaCertificate(extraCaFile.trim()))
            }
            strictSSL?.let { put("strictSSL", it) }
        }
    }

    fun describe(): String =
        "proxy=${if (proxyUrl.isNotBlank()) "configured" else "direct"} " +
            "extraCA=${if (extraCaFile.isNotBlank()) 1 else 0} " +
            "strictSSL=${strictSSL?.toString() ?: "env/default"} " +
            "noProxy=${noProxy.size}"

    companion object {
        fun parseHostList(raw: String): List<String> =
            raw.split(Regex("[,\\s]+")).map { it.trim() }.filter { it.isNotEmpty() }

        /**
         * 读取 PEM 证书。限制大小与协议上限一致（1MB），空文件直接拒绝，
         * 避免「配置了但静默忽略」这种最难排查的情况。
         */
        fun readCaCertificate(path: String): String {
            val file = File(path)
            if (!file.isAbsolute) throw IllegalArgumentException("额外 CA 证书需要填写绝对路径")
            if (!file.isFile) throw IllegalArgumentException("找不到额外 CA 证书文件：$path")
            val text = file.readText(Charsets.UTF_8)
            if (text.trim().isEmpty()) throw IllegalArgumentException("额外 CA 证书文件为空：$path")
            if (text.length > 1_000_000) throw IllegalArgumentException("额外 CA 证书文件过大（上限 1MB）：$path")
            return text
        }
    }
}
