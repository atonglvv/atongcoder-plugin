package dev.vibecoding.jetbrains

import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ArrayNode
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.editor.Document
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.project.Project
import java.io.File

/**
 * JetBrains 侧的编辑器上下文采集：当前文件的选区、当前文件、当前文件的诊断。
 *
 * 只拿用户此刻正在看的那个编辑器（selectedTextEditor），不做全工作区扫描。
 * 预算裁剪与 @文件/@文件夹 展开都在 Core 统一做，这里只负责把真实状态送过去。
 * 读不到（没有打开的文件、文件在工作区外）就返回空数组，不阻断发送。
 */
object PromptContext {
    /** 与 VS Code 壳一致：超过 200k 字符的巨文件不整份塞进上下文 */
    private const val MAX_FILE_CHARS = 200_000
    private const val MAX_DIAGNOSTICS = 20

    fun collect(project: Project, mapper: ObjectMapper): ArrayNode {
        val array = mapper.createArrayNode()
        val base = project.basePath ?: return array
        val app = ApplicationManager.getApplication()
        if (app == null) {
            // 没有 IDE 应用实例（例如被测试直接调用）时纯函数逻辑仍可用
            return array
        }

        var path: String? = null
        var text = ""
        var eol = "\n"
        var dirty = false
        var version = ""
        var selection: Map<String, Any>? = null

        app.runReadAction {
            val editor = FileEditorManager.getInstance(project).selectedTextEditor ?: return@runReadAction
            val doc: Document = editor.document
            val vf = FileDocumentManager.getInstance().getFile(doc) ?: return@runReadAction
            val file = File(vf.path)
            val rel = try {
                file.relativeTo(File(base)).invariantSeparatorsPath
            } catch (_: IllegalArgumentException) {
                return@runReadAction
            }
            if (rel == ".." || rel.startsWith("../")) return@runReadAction
            // 敏感文件即使当前打开着，也不把选区/正文/路径发给模型
            if (SensitivePaths.isSensitive(rel)) return@runReadAction
            path = rel
            text = doc.text
            eol = if (text.contains("\r\n")) "\r\n" else "\n"
            dirty = FileDocumentManager.getInstance().isDocumentUnsaved(doc)
            version = doc.modificationStamp.toString()

            val sel = editor.selectionModel
            if (sel.hasSelection()) {
                val st = sel.selectedText.orEmpty()
                if (st.isNotEmpty()) {
                    val startLine = doc.getLineNumber(sel.selectionStart) + 1
                    val lastOffset = maxOf(sel.selectionStart, sel.selectionEnd - 1)
                    val endLine = doc.getLineNumber(lastOffset) + 1
                    selection = mapOf(
                        "kind" to "selection",
                        "path" to rel,
                        "text" to st,
                        "startLine" to startLine,
                        "endLine" to endLine,
                        "eol" to eol,
                        "dirty" to dirty,
                    )
                }
            }
        }

        val relPath = path ?: return array

        selection?.let { node ->
            array.add(mapper.valueToTree(node))
        }

        try {
            val editorGateway = EditorGateway({ project }, { listOf(base) })
            val outcome = DiagnosticsGateway({ project }, editorGateway).collect(listOf(relPath))
            val items = mapper.createArrayNode()
            for (raw in outcome.items) {
                val severity = raw["severity"]?.toString()
                if (severity != "error" && severity != "warning") continue
                if (items.size() >= MAX_DIAGNOSTICS) break
                val item = mapper.createObjectNode()
                item.put("severity", severity)
                item.put("line", (raw["line"] as? Number)?.toInt() ?: 1)
                item.put("message", raw["message"]?.toString() ?: "")
                raw["source"]?.toString()?.takeIf { it.isNotBlank() }?.let { item.put("source", it) }
                items.add(item)
            }
            if (items.size() > 0) {
                val node = mapper.createObjectNode()
                node.put("kind", "diagnostics")
                node.put("path", relPath)
                node.set<ArrayNode>("items", items)
                array.add(node)
            }
        } catch (_: Exception) {
            // 诊断取不到不该拦住发送 prompt：只少了这一项
        }

        if (text.length <= MAX_FILE_CHARS) {
            val fileNode = mapper.createObjectNode()
            fileNode.put("kind", "file")
            fileNode.put("path", relPath)
            fileNode.put("text", text)
            fileNode.put("eol", eol)
            fileNode.put("version", version)
            fileNode.put("dirty", dirty)
            array.add(fileNode)
        }

        return array
    }
}
