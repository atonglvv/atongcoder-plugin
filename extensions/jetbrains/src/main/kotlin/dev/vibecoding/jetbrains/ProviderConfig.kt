package dev.vibecoding.jetbrains

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode

/**
 * provider 配置的**纯数据**部分：不碰 IDE API、不碰钥匙串。
 *
 * 单独拆出来的理由很实际：JetBrains 侧没有单元测试框架，「配置该不该下发」这种
 * 判断逻辑如果混进带 IDE 依赖的类里，就只能靠手工点界面验证。放在这里可以被
 * `tools/ProviderConfigCheck.kt` 用 kotlinc 直接跑，逻辑改错了立刻能发现。
 *
 * 与 VS Code 侧（providerSettings.ts）必须保持一致：两边判断不同会出现
 * 「同一个 key 在 IDEA 里能跑、在 VS Code 里报未配置」这种最难查的问题。
 */
data class ProviderConfig(
    val provider: String = DEFAULT_PROVIDER,
    val baseUrl: String = "",
    val model: String = "",
    /** L2 语义索引 embedding 模型；空串 = 关闭语义检索，只用 L1 词法 */
    val embeddingModel: String = "",
) {
    /**
     * 端口/模型是否值得下发。
     *
     * 四条路都行得通才下发：有 key（云端）、是本地端点（不用 key）、
     * 或者用户自己填了 baseUrl（自建网关可能不需要鉴权）。
     * 都不满足时**什么都不发**，让 Core 老老实实报「没配置」——
     * 发一个空配置过去会让 Core 的状态变成"配过了但没 key"，错误原因就说不清了。
     */
    fun shouldConfigure(hasApiKey: Boolean): Boolean =
        hasApiKey || provider in LOCAL_PROVIDERS || baseUrl.isNotBlank()

    /**
     * 转成 `provider/configure` 的参数。
     *
     * [apiKey] 为 null 时**省略该字段**（协议语义：省略 = 保持不变），
     * 而不是发空串（空串 = 清除）。这条区分很重要：只改模型名不应该顺手清掉密钥。
     */
    fun toParams(mapper: ObjectMapper, apiKey: String?): ObjectNode =
        mapper.createObjectNode().apply {
            put("provider", provider)
            if (baseUrl.isNotBlank()) put("baseUrl", baseUrl.trim())
            if (model.isNotBlank()) put("model", model.trim())
            // 始终下发（空串 = 清除 Core 侧旧值，关闭语义索引并丢弃内存向量）
            put("embeddingModel", embeddingModel.trim())
            if (apiKey != null && apiKey.isNotBlank()) put("apiKey", apiKey)
        }

    /** 给用户看的一句话描述，日志与设置界面共用（不含密钥）。 */
    fun describe(hasApiKey: Boolean): String =
        "provider=$provider" +
            (if (baseUrl.isNotBlank()) " baseUrl=$baseUrl" else "") +
            (if (model.isNotBlank()) " model=$model" else "") +
            (if (embeddingModel.isNotBlank()) " embeddingModel=$embeddingModel" else "") +
            " hasApiKey=$hasApiKey"

    companion object {
        const val DEFAULT_PROVIDER = "deepseek"

        /** 与协议 ProviderId 枚举一致；顺序即设置界面下拉框的顺序。 */
        val PROVIDER_IDS = listOf(
            "deepseek",
            "openai",
            "openai-compatible",
            "ollama",
            "lmstudio",
            "anthropic",
        )

        /** 本地端点不需要密钥，这是唯一可以"没 key 也下发"的情形。 */
        val LOCAL_PROVIDERS = setOf("ollama", "lmstudio")

        fun normalizeProvider(raw: String?): String {
            val v = raw?.trim().orEmpty()
            return if (v in PROVIDER_IDS) v else DEFAULT_PROVIDER
        }
    }
}
