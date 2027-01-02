package dev.vibecoding.jetbrains

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.intellij.credentialStore.CredentialAttributes
import com.intellij.credentialStore.generateServiceName
import com.intellij.ide.passwordSafe.PasswordSafe
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage

/**
 * 插件级配置（JetBrains 侧）。
 *
 * 分工和 VS Code 侧完全一致，不是巧合而是唯一的正确做法：
 *   - 端点/模型 = 普通设置，落在 `vibecoding.xml`（用户可能想看到、想同步）
 *   - API Key   = 系统钥匙串（PasswordSafe），**永不进 xml**
 *
 * 为什么 key 绝不能进 xml：那个文件是明文、会被备份/同步/贴进 issue。
 * Core 本身没有 fs 权限（plain:check 守着），所以密钥的生命周期只能是
 * 「壳从钥匙串读 → 经协议下发 → Core 放内存 → 进程退出即消失」。
 */
@State(name = "VibecodingSettings", storages = [Storage("vibecoding.xml")])
class ProviderSettings : PersistentStateComponent<ProviderSettings.SettingsState> {

    /**
     * 落盘的结构。字段名就是 xml 里的标签名，改名等于让老用户的配置丢失——
     * 要改就得写迁移，别顺手改。
     */
    data class SettingsState(
        var provider: String = ProviderConfig.DEFAULT_PROVIDER,
        var baseUrl: String = "",
        var model: String = "",
        var embeddingModel: String = "",
        var proxy: String = "",
        var noProxy: String = "",
        var extraCaFile: String = "",
        /** "" = 跟随环境变量/默认严格校验；"true"/"false" = 用户在设置里显式选择 */
        var strictSSL: String = "",
    )

    private var state = SettingsState()

    override fun getState(): SettingsState = state

    override fun loadState(state: SettingsState) {
        this.state = state
    }

    fun config(): ProviderConfig = ProviderConfig(
        provider = ProviderConfig.normalizeProvider(state.provider),
        baseUrl = if (state.baseUrl.isNotBlank()) state.baseUrl.trim() else "",
        model = if (state.model.isNotBlank()) state.model.trim() else "",
        embeddingModel = if (state.embeddingModel.isNotBlank()) state.embeddingModel.trim() else "",
    )

    fun networkConfig(): NetworkConfig = NetworkConfig(
        proxyUrl = state.proxy.trim(),
        noProxy = NetworkConfig.parseHostList(state.noProxy),
        extraCaFile = state.extraCaFile.trim(),
        strictSSL = when (state.strictSSL) {
            "true" -> true
            "false" -> false
            else -> null
        },
    )

    fun saveNetwork(config: NetworkConfig) {
        state.proxy = config.proxyUrl.trim()
        state.noProxy = config.noProxy.joinToString(",")
        state.extraCaFile = config.extraCaFile.trim()
        state.strictSSL = config.strictSSL?.toString() ?: ""
    }

    fun save(config: ProviderConfig) {
        state = state.copy(
            provider = ProviderConfig.normalizeProvider(config.provider),
            baseUrl = config.baseUrl.trim(),
            model = config.model.trim(),
            embeddingModel = config.embeddingModel.trim(),
        )
    }

    companion object {
        fun getInstance(): ProviderSettings =
            ApplicationManager.getApplication().getService(ProviderSettings::class.java)
    }
}

/**
 * 钥匙串读写。只暴露三个动作：读、写、清——**没有"顺手落盘到配置里"这条**。
 */
object ApiKeyStore {
    private fun attributes(): CredentialAttributes =
        CredentialAttributes(generateServiceName("vibecoding", "apiKey"), "apiKey")

    fun read(): String? = try {
        PasswordSafe.instance.getPassword(attributes())?.takeIf { it.isNotBlank() }
    } catch (e: Throwable) {
        // 钥匙串被系统锁住/拒绝访问时会抛；此时按"没有 key"处理，让用户重新填。
        // 不能让它把整条链路炸掉——否则用户的问题是"为什么点发送什么都没发生"。
        null
    }

    fun write(key: String) {
        PasswordSafe.instance.setPassword(attributes(), key.trim())
    }

    fun clear() {
        PasswordSafe.instance.setPassword(attributes(), null)
    }

    fun exists(): Boolean = read() != null
}

/**
 * 握手之后把配置下发给 Core。
 *
 * 返回 null 表示下发成功；返回字符串表示"没下发或下发失败"的原因（给日志/面板用）。
 * **失败不抛异常**：配置没配好不该让整个面板不可用——用户仍然应该能发 prompt，
 * 然后看到 Core 给出的可执行错误（PROVIDER_AUTH + hint）。
 */
object ProviderBootstrap {
    fun apply(connection: CoreConnection, log: (String) -> Unit): String? {
        val config = ProviderSettings.getInstance().config()
        val apiKey = ApiKeyStore.read()

        if (!config.shouldConfigure(apiKey != null)) {
            return "未配置 API Key：Settings > Tools > Vibecoding 里填写（或改用本地端点）"
        }

        val result: JsonNode = try {
            connection.request("provider/configure", config.toParams(ObjectMapper(), apiKey))
        } catch (e: Exception) {
            return "下发 provider 配置失败: ${e.message}"
        }

        val entry = result.path("entry")
        // 只记 hasApiKey，绝不把密钥写进日志——日志会被用户贴进 issue
        log(
            "[provider] 已下发: provider=${entry.path("provider").asText()} " +
                "baseUrl=${entry.path("baseUrl").asText()} " +
                "hasApiKey=${entry.path("hasApiKey").asBoolean()} " +
                "模型数=${entry.path("models").size()}",
        )
        if (apiKey != null && !entry.path("hasApiKey").asBoolean()) {
            return "配置已下发但 Core 报告 hasApiKey=false（密钥没送达）"
        }
        return null
    }
}
