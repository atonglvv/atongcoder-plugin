package dev.vibecoding.jetbrains

import com.intellij.openapi.options.Configurable
import java.awt.GridBagConstraints
import java.awt.GridBagLayout
import java.awt.Insets
import javax.swing.BorderFactory
import javax.swing.JCheckBox
import javax.swing.JComboBox
import javax.swing.JComponent
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.JPasswordField
import javax.swing.JTextField

/**
 * Settings > Tools > Vibecoding。
 *
 * 用 Swing 手写而不是 UI DSL：这个界面只有四个字段，手写没有额外依赖，
 * 也不会因为平台版本换了 DSL 的类而编译失败。
 *
 * 三个交互决定都是踩过的坑：
 *  1. 密钥框**永远不显示已存的值**，只显示「已保存/未保存」。否则每次打开设置页，
 *     密钥就被渲染进了内存和截图里。
 *  2. 留空 = 保持不动，不是清空。想清空得显式勾「清除已保存的密钥」——
 *     否则"只想改模型名"的人会顺手把 key 删了，然后面对 401 不知所措。
 *  3. 保存后**不下发**，下次发送消息时才下发。因为 Core 可能还没启动，
 *     而在设置页里悄悄起子进程是意外副作用。
 */
class VibecodingConfigurable : Configurable {
    private var panel: JPanel? = null
    private var providerBox: JComboBox<String>? = null
    private var baseUrlField: JTextField? = null
    private var modelField: JTextField? = null
    private var embeddingModelField: JTextField? = null
    private var proxyField: JTextField? = null
    private var noProxyField: JTextField? = null
    private var extraCaFileField: JTextField? = null
    private var strictCheck: JCheckBox? = null
    private var apiKeyField: JPasswordField? = null
    private var clearKeyCheck: JCheckBox? = null
    private var keyStateLabel: JLabel? = null

    override fun getDisplayName(): String = "Vibecoding"

    override fun createComponent(): JComponent {
        val root = JPanel(GridBagLayout())
        root.border = BorderFactory.createEmptyBorder(8, 8, 8, 8)
        val gbc = GridBagConstraints().apply {
            insets = Insets(4, 4, 4, 4)
            anchor = GridBagConstraints.WEST
        }

        var row = 0
        fun addRow(label: String, component: JComponent, hint: String? = null) {
            gbc.gridy = row
            gbc.gridx = 0
            gbc.gridwidth = 1
            gbc.weightx = 0.0
            root.add(JLabel(label), gbc)

            gbc.gridx = 1
            gbc.weightx = 1.0
            gbc.fill = GridBagConstraints.HORIZONTAL
            root.add(component, gbc)

            if (hint != null) {
                gbc.gridy = row + 1
                gbc.gridx = 1
                gbc.weightx = 1.0
                root.add(JLabel(hint).apply { font = font.deriveFont(font.size - 1f) }, gbc)
                row += 1
            }
            row += 1
        }

        val box = JComboBox(ProviderConfig.PROVIDER_IDS.toTypedArray())
        val baseUrl = JTextField(40)
        val model = JTextField(40)
        val embeddingModel = JTextField(40)
        val proxy = JTextField(40)
        val noProxy = JTextField(40)
        val extraCaFile = JTextField(40)
        val strict = JCheckBox("校验 TLS 证书（默认开启；关闭仅用于企业自签环境）")
        val key = JPasswordField(40)
        val clear = JCheckBox("清除已保存的密钥")
        val keyState = JLabel("")

        providerBox = box
        baseUrlField = baseUrl
        modelField = model
        embeddingModelField = embeddingModel
        proxyField = proxy
        noProxyField = noProxy
        extraCaFileField = extraCaFile
        strictCheck = strict
        apiKeyField = key
        clearKeyCheck = clear
        keyStateLabel = keyState

        addRow("提供方", box)
        addRow("端点", baseUrl, "留空使用提供方默认地址；自建网关/代理时填写")
        addRow("模型", model, "留空使用默认模型；自建端点必须填")
        addRow("语义索引模型", embeddingModel, "可选：embedding 模型 id，复用当前端点与 API Key；留空关闭语义检索，只用 L1 词法")
        addRow("代理", proxy, "HTTP/HTTPS 代理地址；留空回退 HTTPS_PROXY / HTTP_PROXY 环境变量")
        addRow("不走代理", noProxy, "逗号或空格分隔的主机，如 localhost,.corp.example.com,*.internal；留空回退 NO_PROXY")
        addRow("额外 CA 文件", extraCaFile, "PEM 文件绝对路径；用于企业自签 CA，内容只传给 Core，不写入日志")
        addRow("", strict, "网络设置在下一次启动 Core 时生效；修改后重新打开面板")
        addRow("API Key", key, "保存到系统钥匙串，不写入配置文件；留空表示不修改")
        addRow("", clear)

        gbc.gridy = row
        gbc.gridx = 1
        gbc.weightx = 1.0
        root.add(keyState, gbc)

        // 让提示语铺满剩余高度，避免控件被垂直居中拉扯
        gbc.gridy = row + 1
        gbc.gridx = 0
        gbc.gridwidth = 2
        gbc.weighty = 1.0
        gbc.fill = GridBagConstraints.BOTH
        root.add(JPanel(), gbc)

        panel = root
        reset()
        return root
    }

    override fun isModified(): Boolean {
        val settings = ProviderSettings.getInstance()
        val current = readForm()
        val savedNetwork = settings.networkConfig().let { it.copy(strictSSL = it.strictSSL ?: true) }
        val networkChanged = readNetworkForm() != savedNetwork
        val keyTouched = (apiKeyField?.password?.isNotEmpty() == true) || (clearKeyCheck?.isSelected == true)
        return current != settings.config() || networkChanged || keyTouched
    }

    override fun apply() {
        val settings = ProviderSettings.getInstance()
        settings.save(readForm())
        settings.saveNetwork(readNetworkForm())

        val keyField = apiKeyField ?: return
        val typed = String(keyField.password)
        if (clearKeyCheck?.isSelected == true) {
            ApiKeyStore.clear()
            keyField.text = ""
            clearKeyCheck?.isSelected = false
        } else if (typed.isNotEmpty()) {
            ApiKeyStore.write(typed)
            keyField.text = ""
        }
        refreshKeyState()
    }

    override fun reset() {
        val settings = ProviderSettings.getInstance()
        val saved = settings.config()
        val network = settings.networkConfig()
        providerBox?.selectedItem = saved.provider
        baseUrlField?.text = saved.baseUrl
        modelField?.text = saved.model
        embeddingModelField?.text = saved.embeddingModel
        proxyField?.text = network.proxyUrl
        noProxyField?.text = network.noProxy.joinToString(",")
        extraCaFileField?.text = network.extraCaFile
        strictCheck?.isSelected = network.strictSSL ?: true
        apiKeyField?.text = ""
        clearKeyCheck?.isSelected = false
        refreshKeyState()
    }

    override fun disposeUIResources() {
        panel = null
        providerBox = null
        baseUrlField = null
        modelField = null
        embeddingModelField = null
        proxyField = null
        noProxyField = null
        extraCaFileField = null
        strictCheck = null
        apiKeyField = null
        clearKeyCheck = null
        keyStateLabel = null
    }

    private fun readForm(): ProviderConfig = ProviderConfig(
        provider = ProviderConfig.normalizeProvider(providerBox?.selectedItem as? String),
        baseUrl = baseUrlField?.text?.trim().orEmpty(),
        model = modelField?.text?.trim().orEmpty(),
        embeddingModel = embeddingModelField?.text?.trim().orEmpty(),
    )

    private fun readNetworkForm(): NetworkConfig = NetworkConfig(
        proxyUrl = proxyField?.text?.trim().orEmpty(),
        noProxy = NetworkConfig.parseHostList(noProxyField?.text.orEmpty()),
        extraCaFile = extraCaFileField?.text?.trim().orEmpty(),
        strictSSL = strictCheck?.isSelected,
    )

    private fun refreshKeyState() {
        keyStateLabel?.text = if (ApiKeyStore.exists()) "钥匙串里已保存密钥" else "钥匙串里暂无密钥"
    }
}
