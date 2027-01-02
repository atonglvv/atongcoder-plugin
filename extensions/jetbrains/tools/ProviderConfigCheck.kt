package dev.vibecoding.jetbrains

import com.fasterxml.jackson.databind.ObjectMapper

/**
 * ProviderConfig 的行为校验（不启动 IDE，直接用 kotlinc 编译后跑）。
 *
 * 为什么需要它：JetBrains 侧没有单测框架，而「配置该不该下发」「apiKey 省略 vs 空串」
 * 这类判断错了的后果很隐蔽——表现为"IDEA 里能跑、VS Code 里报未配置"或者
 * "只改了模型名，密钥被清空了"。这些都是纯逻辑，没必要靠手点界面去发现。
 */
private var failures = 0
private var total = 0

private fun check(name: String, condition: Boolean) {
    total++
    if (condition) {
        println("  ✓ $name")
    } else {
        println("  ✗ $name")
        failures++
    }
}

fun main() {
    val mapper = ObjectMapper()

    println("ProviderConfig:")
    check("默认提供方是 deepseek", ProviderConfig().provider == "deepseek")
    check("未知提供方名回落到默认值", ProviderConfig.normalizeProvider("whatever") == "deepseek")
    check("已知提供方名原样保留", ProviderConfig.normalizeProvider("openai") == "openai")

    check("云端 provider 没 key 时不下发", !ProviderConfig(provider = "deepseek").shouldConfigure(hasApiKey = false))
    check("云端 provider 有 key 时下发", ProviderConfig(provider = "deepseek").shouldConfigure(hasApiKey = true))
    check("本地 provider 没 key 也下发", ProviderConfig(provider = "ollama").shouldConfigure(hasApiKey = false))
    check("自建端点没 key 也下发（网关可能不需要鉴权）", ProviderConfig(provider = "openai-compatible", baseUrl = "http://127.0.0.1:8080").shouldConfigure(hasApiKey = false))

    val withKey = ProviderConfig(provider = "deepseek", baseUrl = " https://api.deepseek.com ", model = "deepseek-chat")
        .toParams(mapper, "sk-test")
    check("apiKey 有值时被写入", withKey.path("apiKey").asText() == "sk-test")
    check("baseUrl 去掉首尾空格", withKey.path("baseUrl").asText() == "https://api.deepseek.com")
    check("model 被写入", withKey.path("model").asText() == "deepseek-chat")

    val noKey = ProviderConfig(provider = "deepseek").toParams(mapper, null)
    // 关键区分：省略 = 保持不变；空串 = 清除。写成空串会静默清掉用户已配好的 key
    check("apiKey 为 null 时字段被省略（而不是空串）", !noKey.has("apiKey"))
    check("空白 baseUrl/model 不下发", !noKey.has("baseUrl") && !noKey.has("model"))

    val blankKey = ProviderConfig(provider = "deepseek").toParams(mapper, "   ")
    check("空白 apiKey 也不会被写成空串", !blankKey.has("apiKey"))

    val described = ProviderConfig(provider = "deepseek", model = "deepseek-chat").describe(hasApiKey = true)
    check("describe 只暴露 hasApiKey，不含密钥内容", described.contains("hasApiKey=true") && !described.contains("sk-"))

    val withEmbedding = ProviderConfig(
        provider = "openai-compatible",
        baseUrl = "http://127.0.0.1:9999/v1",
        model = "main",
        embeddingModel = "  embed-v1  ",
    ).toParams(mapper, "sk-test")
    check("embeddingModel 去空格后下发", withEmbedding.path("embeddingModel").asText() == "embed-v1")
    val blankEmbedding = ProviderConfig(provider = "deepseek", model = "deepseek-chat").toParams(mapper, "sk-test")
    check(
        "embeddingModel 始终下发（空白 = 清除旧值、关闭语义检索）",
        blankEmbedding.has("embeddingModel") && blankEmbedding.path("embeddingModel").asText() == "",
    )
    val describedEmbedding = ProviderConfig(
        provider = "deepseek",
        model = "deepseek-chat",
        embeddingModel = "embed-v1",
    ).describe(hasApiKey = true)
    check(
        "describe 带 embeddingModel 但不含密钥",
        describedEmbedding.contains("embeddingModel=embed-v1") && !describedEmbedding.contains("sk-"),
    )

    println()
    println("NetworkConfig:")
    val emptyNetwork = NetworkConfig()
    check("未配置任何网络项时不下发", emptyNetwork.toParams(mapper) == null)
    val network = NetworkConfig(
        proxyUrl = " http://proxy.example:8080 ",
        noProxy = NetworkConfig.parseHostList("localhost, .corp.example.com  *.internal"),
        strictSSL = false,
    )
    val networkNode = network.toParams(mapper)
    check("代理地址去空格后下发", networkNode?.path("proxyUrl")?.asText() == "http://proxy.example:8080")
    check("NO_PROXY 按逗号/空格拆分", networkNode?.path("noProxy")?.size() == 3)
    check("strictSSL=false 显式下发", networkNode?.path("strictSSL")?.asBoolean() == false)
    check("describe 不含代理凭据", !NetworkConfig(proxyUrl = "http://user:secret@proxy:8080").describe().contains("secret"))
    val caFile = java.io.File.createTempFile("vibecoding-ca", ".pem")
    try {
        caFile.writeText("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n")
        val caNode = NetworkConfig(extraCaFile = caFile.absolutePath).toParams(mapper)
        check("CA 文件内容作为 PEM 数组下发（不是路径）", caNode?.path("caCertificates")?.size() == 1 && caNode.path("caCertificates").path(0).asText().contains("BEGIN CERTIFICATE"))
    } finally {
        caFile.delete()
    }
    check("相对 CA 路径被拒绝", runCatching { NetworkConfig.readCaCertificate("relative.pem") }.isFailure)

    println()
    if (failures == 0) {
        println("✅ ProviderConfig 校验通过（$total 项）")
    } else {
        println("❌ 有 $failures/$total 项不通过")
        kotlin.system.exitProcess(1)
    }
}
