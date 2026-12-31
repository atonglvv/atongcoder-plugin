package dev.vibecoding.jetbrains

import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.wm.ToolWindowManager

/** Tools 菜单入口：打开回滚点选择并执行回滚。 */
class CheckpointRestoreAction : AnAction() {
    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        var view = ChatPanelView.forProject(project)
        if (view == null) {
            // 面板还没创建时尝试打开工具窗口触发创建；仍取不到就明确提示
            ToolWindowManager.getInstance(project).getToolWindow("Vibecoding")?.show()
            view = ChatPanelView.forProject(project)
        }
        if (view == null) {
            Messages.showWarningDialog(
                project,
                "请先打开右侧的 Vibecoding 工具窗口并发送一条消息，再使用回滚。",
                "Vibecoding 回滚",
            )
            return
        }
        view.promptRestoreCheckpoint()
    }
}
