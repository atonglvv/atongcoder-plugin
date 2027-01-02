package dev.vibecoding.jetbrains

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.editor.Document
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.progress.ProgressIndicator
import com.intellij.openapi.progress.Task
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiDocumentManager
import com.intellij.openapi.command.WriteCommandAction
import java.io.File
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * JetBrains 侧内联指令（Ctrl/Cmd+I）：
 * 选中代码 → 输入指令 → 后台请求 Core → diff 预览 → 显式确认 → undoable 写回选区。
 *
 * Core 不碰文件、不建会话、不跑工具；编辑器的读写与版本校验全部留在壳里。
 */
class InlineEditAction : AnAction() {
    private val log = Logger.getInstance(InlineEditAction::class.java)
    private val mapper = ObjectMapper()

    override fun update(e: AnActionEvent) {
        val project = e.project
        val editor = e.getData(CommonDataKeys.EDITOR)
        e.presentation.isEnabledAndVisible =
            project != null &&
                editor != null &&
                !editor.isViewer &&
                editor.document.isWritable &&
                editor.selectionModel.hasSelection()
    }

    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        val editor = e.getData(CommonDataKeys.EDITOR) ?: return
        val doc = editor.document
        val vf = FileDocumentManager.getInstance().getFile(doc) ?: run {
            Messages.showWarningDialog(project, "当前编辑器没有对应的文件，无法内联改写。", "Vibecoding 内联改写")
            return
        }
        val base = project.basePath ?: run {
            Messages.showWarningDialog(project, "请先打开一个项目，再使用内联改写。", "Vibecoding 内联改写")
            return
        }
        val rel = try {
            File(vf.path).canonicalFile.relativeTo(File(base).canonicalFile).invariantSeparatorsPath
        } catch (_: IllegalArgumentException) {
            Messages.showWarningDialog(project, "当前文件不在项目工作区内，内联改写不会处理它。", "Vibecoding 内联改写")
            return
        }
        if (rel.isEmpty() || rel == ".." || rel.startsWith("../")) {
            Messages.showWarningDialog(project, "当前文件不在项目工作区内，内联改写不会处理它。", "Vibecoding 内联改写")
            return
        }
        val selection = editor.selectionModel
        val start = minOf(selection.selectionStart, selection.selectionEnd)
        val end = maxOf(selection.selectionStart, selection.selectionEnd)
        if (start >= end) {
            Messages.showWarningDialog(project, "请先选中要改写的代码。", "Vibecoding 内联改写")
            return
        }
        val text = doc.text
        val snapshot = InlineEditSnapshot(
            path = rel,
            documentText = text,
            selectionStart = start,
            selectionEnd = end,
            eol = if (text.contains("\r\n")) "\r\n" else "\n",
            version = doc.modificationStamp,
            languageId = vf.fileType.name,
        )
        val rawInstruction = Messages.showInputDialog(
            project,
            "描述要如何修改所选代码（$rel）",
            "Vibecoding 内联改写",
            Messages.getQuestionIcon(),
        ) ?: return
        val request = try {
            InlineEdit.buildRequest(snapshot, rawInstruction, "inline-${UUID.randomUUID()}")
        } catch (t: IllegalArgumentException) {
            Messages.showWarningDialog(project, t.message ?: "无法开始内联改写", "Vibecoding 内联改写")
            return
        }
        val params = mapper.createObjectNode().apply {
            put("path", request.path)
            put("instruction", request.instruction)
            put("documentText", request.documentText)
            put("selectionStart", request.selectionStart)
            put("selectionEnd", request.selectionEnd)
            request.languageId?.let { put("languageId", it) }
            put("requestId", request.requestId)
        }
        val instruction = request.instruction
        val task = object : Task.Backgroundable(project, "Vibecoding: 正在生成内联改写…", true) {
            override fun run(indicator: ProgressIndicator) {
                val connection = CoreConnection(
                    onEvent = { _ -> },
                    onLog = { line -> log.info(line) },
                    projectProvider = { project },
                )
                try {
                    val root = project.basePath
                    if (root.isNullOrBlank()) {
                        showErrorLater(project, "请先打开一个项目")
                        return
                    }
                    val startError = connection.start(listOf(root), CoreConnection.detectPlatform())
                    if (startError != null) {
                        showErrorLater(project, "内联改写无法启动 Core：$startError")
                        return
                    }
                    ProviderBootstrap.apply(connection) { line -> log.info(line) }?.let { reason ->
                        showErrorLater(project, "内联改写未配置好模型：$reason")
                        return
                    }
                    val future = CompletableFuture<JsonNode>()
                    Thread({
                        try {
                            future.complete(connection.request("inline/edit", params, 180))
                        } catch (t: Throwable) {
                            future.completeExceptionally(t)
                        }
                    }, "vibecoding-inline-edit-request").apply {
                        isDaemon = true
                        start()
                    }
                    while (!future.isDone) {
                        if (indicator.isCanceled) {
                            runCatching {
                                connection.notify(
                                    "model/cancel",
                                    mapper.createObjectNode().put("completionId", request.requestId),
                                )
                            }
                            showInfoLater(project, "已取消内联改写")
                            return
                        }
                        try {
                            future.get(100, TimeUnit.MILLISECONDS)
                        } catch (_: TimeoutException) {
                        }
                    }
                    val result = try {
                        future.get()
                    } catch (t: ExecutionException) {
                        throw t.cause ?: t
                    }
                    ApplicationManager.getApplication().invokeLater {
                        showPreviewAndApply(project, snapshot, doc, vf, result, instruction)
                    }
                } catch (t: Throwable) {
                    if (!indicator.isCanceled) {
                        showErrorLater(project, "内联改写失败：${t.message ?: t.javaClass.simpleName}")
                    }
                } finally {
                    connection.stop()
                }
            }
        }
        task.queue()
    }

    private fun showPreviewAndApply(
        project: Project,
        snapshot: InlineEditSnapshot,
        doc: Document,
        vf: VirtualFile,
        result: JsonNode,
        instruction: String,
    ) {
        if (project.isDisposed) return
        val replacementRaw = result.path("replacement").asText("")
        if (replacementRaw.isEmpty()) {
            Messages.showErrorDialog(project, "模型没有返回可应用的改写结果。", "Vibecoding 内联改写")
            return
        }
        val replacement = InlineEdit.normalizeReplacement(replacementRaw, snapshot.eol)
        val current = FileDocumentManager.getInstance().getDocument(vf)
        if (!InlineEdit.canApply(snapshot.version, doc.modificationStamp, current === doc)) {
            Messages.showWarningDialog(
                project,
                "生成期间代码已变化，已放弃应用；请重新选择后再试。",
                "Vibecoding 内联改写",
            )
            return
        }
        val proposed = try {
            InlineEdit.replaceSelection(snapshot.documentText, snapshot.selectionStart, snapshot.selectionEnd, replacement, snapshot.eol)
        } catch (t: IllegalArgumentException) {
            Messages.showErrorDialog(project, t.message ?: "选区已失效", "Vibecoding 内联改写")
            return
        }
        val preview = WritePlan.previewLines(snapshot.documentText, proposed, maxLines = 600).joinToString("\n")
        val dialog = InlineEditPreviewDialog(project, snapshot.path, instruction, preview)
        if (!dialog.showAndGet()) return
        val currentAfter = FileDocumentManager.getInstance().getDocument(vf)
        if (!InlineEdit.canApply(snapshot.version, doc.modificationStamp, currentAfter === doc)) {
            Messages.showWarningDialog(
                project,
                "预览期间代码已变化，已放弃应用；请重新选择后再试。",
                "Vibecoding 内联改写",
            )
            return
        }
        try {
            WriteCommandAction.runWriteCommandAction(project, "Vibecoding 内联改写 ${snapshot.path}", null, {
                doc.replaceString(snapshot.selectionStart, snapshot.selectionEnd, replacement)
                PsiDocumentManager.getInstance(project).commitDocument(doc)
            })
            Messages.showInfoMessage(project, "已应用内联改写：${snapshot.path}（可撤销）", "Vibecoding 内联改写")
        } catch (t: Throwable) {
            Messages.showErrorDialog(project, "内联改写应用失败：${t.message ?: t.javaClass.simpleName}", "Vibecoding 内联改写")
        }
    }

    private fun showErrorLater(project: Project, message: String) {
        ApplicationManager.getApplication().invokeLater {
            if (!project.isDisposed) Messages.showErrorDialog(project, message, "Vibecoding 内联改写")
        }
    }

    private fun showInfoLater(project: Project, message: String) {
        ApplicationManager.getApplication().invokeLater {
            if (!project.isDisposed) Messages.showInfoMessage(project, message, "Vibecoding 内联改写")
        }
    }
}
