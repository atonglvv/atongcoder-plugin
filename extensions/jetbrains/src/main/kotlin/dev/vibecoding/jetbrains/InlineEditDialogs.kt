package dev.vibecoding.jetbrains

import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.DialogWrapper
import com.intellij.util.ui.JBUI
import java.awt.BorderLayout
import java.awt.Dimension
import java.awt.Font
import javax.swing.JComponent
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.JScrollPane
import javax.swing.JTextArea

/** 内联改写预览：先展示改动，再让用户显式确认是否应用。 */
class InlineEditPreviewDialog(
    project: Project,
    private val path: String,
    private val instruction: String,
    private val preview: String,
) : DialogWrapper(project, true) {
    init {
        title = "Vibecoding 内联改写预览"
        setOKButtonText("应用")
        setCancelButtonText("取消")
        init()
    }

    override fun createCenterPanel(): JComponent {
        val panel = JPanel(BorderLayout(0, JBUI.scale(8)))
        panel.preferredSize = Dimension(JBUI.scale(760), JBUI.scale(460))
        val header = JLabel("将改写应用到 $path：只替换所选范围，应用后可撤销。指令：$instruction")
        val body = JTextArea(preview).apply {
            isEditable = false
            font = JBUI.Fonts.create(Font.MONOSPACED, JBUI.scale(12))
            caretPosition = 0
        }
        panel.add(header, BorderLayout.NORTH)
        panel.add(JScrollPane(body), BorderLayout.CENTER)
        return panel
    }
}
