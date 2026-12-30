package dev.vibecoding.jetbrains

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.openapi.ui.ValidationInfo
import com.intellij.util.ui.JBUI
import java.awt.BorderLayout
import java.awt.Dimension
import javax.swing.Action
import javax.swing.BorderFactory
import javax.swing.JComponent
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.JScrollPane
import javax.swing.JTextArea
import javax.swing.ScrollPaneConstants

/**
 * JetBrains 侧的审批弹窗（`request/permission` 的落点）。
 *
 * 设计原则（与 VS Code 卡片对齐，但不复用 JCEF——原生对话框更跟手、也能挡住模块化问题）：
 * - 默认按钮是**拒绝**：不经意的回车不该变成"同意改我的文件"
 * - `destructive` 不提供"本轮同类都允许"：不可恢复的操作必须逐个看
 * - 有 diff 就摆出来（先看要改什么，再决定同不同意）
 * - "改参数"不是自由发挥：必须是 JSON 对象，否则不放行
 *
 * 必须先切到 EDT 再调用（[CoreConnection] 负责）。
 */
class ApprovalDialog(
    project: Project?,
    private val request: JsonNode,
) : DialogWrapper(project, true) {

    private val mapper = ObjectMapper()
    private val risk: String = request.path("risk").asText("write")
    private val forceAskReason: String? = request.path("forceAskReason").takeIf { !it.isNull }?.asText()
    private val ruleHits: List<String> = request.path("ruleHits")
        .takeIf { it.isArray }?.map { it.asText() } ?: emptyList()
    private val offersApproveTurn = ApprovalPolicy.offersApproveTurn(risk, forceAskReason)

    private val argsArea = JTextArea(argsJson(), 6, 60).apply {
        font = JBUI.Fonts.create(java.awt.Font.MONOSPACED, JBUI.scale(12))
        lineWrap = true
        wrapStyleWord = true
        isVisible = false
    }
    private val argsScroll = JScrollPane(argsArea).apply {
        preferredSize = Dimension(JBUI.scale(720), JBUI.scale(110))
        isVisible = false
        border = BorderFactory.createTitledBorder("参数（点「改参数」后可编辑，必须是 JSON 对象）")
    }
    private var argsVisible = false
    private var approveTurnRequested = false

    init {
        title = "Agent 请求执行 ${request.path("tool").asText("操作")}（风险：$risk）"
        setOKButtonText("允许一次")
        setCancelButtonText("拒绝")
        init()
        initValidation()
    }

    private fun argsJson(): String = request.path("args").let { if (it.isMissingNode) "{}" else it.toString() }

    override fun createCenterPanel(): JComponent {
        val panel = JPanel(BorderLayout(0, JBUI.scale(8)))
        panel.border = JBUI.Borders.empty(4)

        val head = JPanel()
        head.layout = javax.swing.BoxLayout(head, javax.swing.BoxLayout.Y_AXIS)

        val summary = request.path("diff").let { diff ->
            if (diff.isMissingNode || diff.isNull) {
                "${request.path("tool").asText("操作")} ${request.path("args").toString().take(300)}"
            } else {
                val stats = diff.path("stats")
                "将修改 ${diff.path("path").asText()}（+${stats.path("added").asInt()} −${stats.path("removed").asInt()}）"
            }
        }
        head.add(JLabel("<html><b>$summary</b></html>"))
        head.add(JLabel("<html><span style='color:#c75450'>风险等级：$risk</span></html>"))
        forceAskReason?.let {
            head.add(JLabel("<html>强制询问原因：${escape(it)}</html>"))
        }
        if (ruleHits.isNotEmpty()) {
            head.add(JLabel("<html>命中规则：${escape(ruleHits.joinToString("、"))}</html>"))
        }
        panel.add(head, BorderLayout.NORTH)

        val diff = request.path("diff")
        val body = JTextArea(previewText(diff), 16, 80).apply {
            isEditable = false
            font = JBUI.Fonts.create(java.awt.Font.MONOSPACED, JBUI.scale(12))
        }
        val scroll = JScrollPane(body).apply {
            preferredSize = Dimension(JBUI.scale(720), JBUI.scale(320))
            verticalScrollBarPolicy = ScrollPaneConstants.VERTICAL_SCROLLBAR_AS_NEEDED
        }
        val center = JPanel(BorderLayout(0, JBUI.scale(6)))
        center.add(scroll, BorderLayout.CENTER)

        center.add(argsScroll, BorderLayout.SOUTH)

        panel.add(center, BorderLayout.CENTER)
        return panel
    }

    private fun previewText(diff: JsonNode): String {
        if (diff.isMissingNode || diff.isNull) {
            return "（这次操作没有给出 diff，参数见下方）"
        }
        val lines = WritePlan.previewLines(
            diff.path("before").asText(""),
            diff.path("after").asText(""),
            maxLines = 400,
        )
        return lines.joinToString("\n")
    }

    override fun createActions(): Array<Action> =
        arrayOf(okAction, editArgsAction(), cancelAction)

    override fun createLeftSideActions(): Array<Action> =
        if (!offersApproveTurn) emptyArray() else arrayOf(approveTurnAction())

    private fun editArgsAction() = object : DialogWrapperAction("改参数") {
        override fun doAction(e: java.awt.event.ActionEvent?) {
            argsVisible = true
            argsScroll.isVisible = true
            argsScroll.revalidate()
            rootPane?.revalidate()
            rootPane?.repaint()
            argsArea.requestFocusInWindow()
        }
    }

    private fun approveTurnAction() = object : DialogWrapperAction("本轮同类都允许") {
        override fun doAction(e: java.awt.event.ActionEvent?) {
            approveTurnRequested = true
            close(OK_EXIT_CODE)
        }
    }

    override fun doValidate(): ValidationInfo? {
        if (!argsVisible) return null
        val raw = argsArea.text.trim()
        if (raw.isEmpty()) return ValidationInfo("参数不能为空；不想改就直接「允许一次」", argsArea)
        return try {
            val parsed = mapper.readTree(raw)
            if (!parsed.isObject) ValidationInfo("参数必须是 JSON 对象（例如 {\"path\":\"a.ts\"}）", argsArea) else null
        } catch (e: Exception) {
            ValidationInfo("参数不是合法 JSON：${e.message}", argsArea)
        }
    }

    /** 打开弹窗并给出结论。无法询问用户时由调用方 fail closed。 */
    fun ask(): ApprovalChoice {
        if (!showAndGet()) {
            return ApprovalChoice.Deny("用户在 IDEA 中拒绝")
        }
        if (approveTurnRequested) return ApprovalChoice.ApproveTurn
        if (argsVisible) return ApprovalChoice.Edit(argsArea.text.trim())
        return ApprovalChoice.ApproveOne
    }

    private fun escape(s: String): String = s
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
}