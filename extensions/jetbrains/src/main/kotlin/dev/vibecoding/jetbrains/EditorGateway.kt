package dev.vibecoding.jetbrains

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.editor.Document
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiDocumentManager
import java.io.File

/**
 * JetBrains 侧的 `fs/…` 实现。
 *
 * 与 VS Code 侧的差别（也是这里必须走 IDE API 的原因）：
 * 写入不能直接 `File.writeText`——那样用户的 **Ctrl+Z 就撤销不了**，
 * 而且打开着的编辑器缓冲区会和磁盘内容打架。所以：
 *
 * - 读：文件已在编辑器里打开时**读缓冲区**（`fromBuffer: true`），否则读磁盘
 * - 写：走 `WriteCommandAction` + `Document.setText`，改动进 undo 栈，
 *       PSI 视图在同一个写命令里 commit，代码分析不会看到过期树
 * - 乐观锁：[WritePlan.decide] 用**当前可见内容**（缓冲区优先）比对 `baseVersion`，
 *       不一致一律 conflict，绝不覆盖
 *
 * 未保存的缓冲区会保持"脏"（与 VS Code 的 `WorkspaceEdit` 行为一致）：用户看得见改动、
 * 可以撤销，落盘时机由用户决定。这一点在 `appliedVia` 里如实标成 `psi`。
 */
class EditorGateway(
    private val projectProvider: () -> Project?,
    private val workspaceRoots: () -> List<String>,
) {
    private val mapper = ObjectMapper()

    fun workspaceRoot(): File {
        val root = workspaceRoots().firstOrNull()
            ?: throw IllegalStateException("没有工作区根，无法操作文件")
        return File(root)
    }

    /**
     * 协议里的 path 可能是**相对路径**（模型就是这么写的）。
     * 必须按工作区根解析——否则 `File("src/a.ts")` 会相对 IDE 进程的 CWD，
     * 真机上表现为"文件明明存在却报不存在"（VS Code 侧踩过同一个坑）。
     */
    fun resolve(path: String): File {
        val f = if (File(path).isAbsolute) File(path) else File(workspaceRoot(), path)
        // 词法路径 + 真实路径双重检查：根目录内指向 .env / .ssh 的软链也不能读
        SensitivePaths.reason(path)?.let { throw IllegalArgumentException("敏感路径禁止访问：$path（$it）") }
        val rootCanonical = runCatching { workspaceRoot().canonicalFile }.getOrNull()
        val canonical = runCatching { f.canonicalFile }.getOrNull()
        val target = if (canonical != null && rootCanonical != null) {
            val rootPath = rootCanonical.path
            if (canonical.path == rootPath) "" else if (canonical.path.startsWith(rootPath + File.separator)) {
                canonical.path.substring(rootPath.length + 1)
            } else canonical.path
        } else path
        SensitivePaths.reason(target)?.let { throw IllegalArgumentException("敏感路径禁止访问：$path（$it）") }
        return f
    }

    fun stat(path: String): ObjectNode {
        val f = resolve(path)
        // 索引缓存校准用：有打开缓冲区时版本必须和 read() 的可见内容一致
        val doc = onEdt { documentFor(f) }
        val text = when {
            doc != null -> doc.text
            f.isFile -> runCatching { f.readText() }.getOrNull()
            else -> null
        }
        return mapper.createObjectNode().apply {
            put("exists", f.exists())
            put("isFile", f.isFile)
            put("isDirectory", f.isDirectory)
            if (f.exists()) put("size", f.length())
            if (text != null) put("version", WritePlan.version(text))
        }
    }

    fun read(path: String): ObjectNode {
        val f = resolve(path)
        if (f.isDirectory) throw IllegalStateException("$path 是目录，不能当文件读")

        val doc = onEdt { documentFor(f) }
        if (doc != null) {
            val text = doc.text
            return mapper.createObjectNode().apply {
                put("text", text)
                put("version", WritePlan.version(text))
                put("eol", detectEol(text))
                // 缓冲区里有用户没保存的改动：Core 必须知道这件事
                put("fromBuffer", true)
                put("truncated", false)
            }
        }

        if (!f.isFile) throw IllegalStateException("文件不存在: $path")
        val text = f.readText()
        return mapper.createObjectNode().apply {
            put("text", text)
            put("version", WritePlan.version(text))
            put("eol", detectEol(text))
            put("fromBuffer", false)
            put("truncated", false)
        }
    }

    /**
     * `fs/write`：唯一会改用户文件的入口。
     *
     * 返回结构与协议 `FsWriteResult` 一致；**冲突不是异常**，而是 `ok:false, conflict:true`，
     * 让 Core 把它转成「文件已被改动，请重读」的用户可见提示。
     */
    fun write(path: String, content: String, baseVersion: String, eol: String): ObjectNode {
        val f = resolve(path)
        var out: ObjectNode? = null
        var failure: Throwable? = null

        onEdtVoid {
            try {
                out = writeOnEdt(f, content, baseVersion, eol)
            } catch (t: Throwable) {
                failure = t
            }
        }
        failure?.let { throw it }
        return out ?: throw IllegalStateException("写入没有产生结果")
    }

    private fun writeOnEdt(f: File, content: String, baseVersion: String, eol: String): ObjectNode {
        if (f.isDirectory) throw IllegalStateException("${f.path} 是目录，不能写入")
        // 新建文件要记住"原本不存在"：否则空文件会让乐观锁误判成冲突
        val existedBefore = f.exists()
        val project = projectProvider()
        val vf = ensureVirtualFile(f) ?: throw IllegalStateException("无法在 IDE 里定位文件: ${f.path}")

        val docManager = FileDocumentManager.getInstance()
        val doc = docManager.getDocument(vf)
            ?: throw UnsupportedOperationException("IDE 无法把 ${f.name} 当作文本编辑（可能是二进制文件）")

        // 乐观锁比的是"用户现在看到的内容"——已打开的编辑器里可能有还没保存的改动
        val currentText: String? = if (existedBefore) doc.text else null
        return when (val decision = WritePlan.decide(currentText, baseVersion, content, eol)) {
            is WriteDecision.Conflict -> mapper.createObjectNode().apply {
                put("ok", false)
                put("newVersion", decision.currentVersion)
                put("appliedVia", "psi")
                put("conflict", true)
            }

            is WriteDecision.NoChange -> mapper.createObjectNode().apply {
                put("ok", true)
                put("newVersion", decision.currentVersion)
                put("appliedVia", "psi")
            }

            is WriteDecision.Ok -> {
                WriteCommandAction.runWriteCommandAction(project, "Vibecoding 写入 ${f.name}", null, {
                    doc.setText(decision.text)
                    // PSI 树跟着提交：否则跳转/补全/检查会看到旧内容
                    project?.let { PsiDocumentManager.getInstance(it).commitDocument(doc) }
                })
                mapper.createObjectNode().apply {
                    put("ok", true)
                    put("newVersion", WritePlan.version(doc.text))
                    put("appliedVia", "psi")
                }
            }
        }
    }

    /**
     * 回滚点用：未保存的缓冲区内容（工作区相对路径）。
     *
     * Agent 的 `fs/write` 只改 Document、不落盘；普通 git 快照只看磁盘就会把 Agent 的
     * 改动整段漏掉。所以快照必须用这里的覆盖列表把缓冲区内容写进影子仓库的 index。
     */
    fun unsavedOverrides(): List<BufferOverride> {
        val root = runCatching { workspaceRoot().canonicalFile }.getOrElse { workspaceRoot().absoluteFile }
        val out = mutableListOf<BufferOverride>()
        onEdt {
            val dm = FileDocumentManager.getInstance()
            for (doc in dm.unsavedDocuments) {
                val vf = dm.getFile(doc) ?: continue
                if (!vf.isInLocalFileSystem || vf.isDirectory) continue
                val f = runCatching { File(vf.path).canonicalFile }.getOrElse { File(vf.path) }
                if (!f.startsWith(root)) continue
                val rel = f.relativeTo(root).invariantSeparatorsPath
                if (rel.isEmpty()) continue
                if (rel == ".git" || rel.startsWith(".git/") ||
                    rel == ".vibecoding" || rel.startsWith(".vibecoding/")
                ) continue
                out += BufferOverride(rel, doc.text, if (f.canExecute()) "100755" else "100644")
            }
        }
        return out
    }

    /** 回滚点用：读当前可见内容（缓冲区优先）；不存在返回 null。 */
    fun readWorkingContent(path: String): String? {
        val f = resolve(path)
        val doc = onEdt { documentFor(f) }
        if (doc != null) return doc.text
        if (!f.isFile) return null
        return runCatching { f.readText() }.getOrNull()
    }

    /**
     * 回滚写回文件。已打开的文件走 `Document.setText`（进 undo 栈、保持脏），
     * 没打开的文件直接通过 VFS 落盘；content=null 表示删除。
     *
     * 不直接 `File.writeText`：否则用户按 Ctrl+Z 撤销不了，编辑器缓冲区也会和磁盘打架。
     */
    fun restoreWorkingFile(path: String, content: String?) {
        val f = resolve(path)
        if (content == null) {
            deleteFile(f)
            return
        }

        var failure: Throwable? = null
        onEdtVoid {
            try {
                val project = projectProvider()
                val openDoc = documentFor(f)
                if (openDoc != null) {
                    if (openDoc.text != content) {
                        WriteCommandAction.runWriteCommandAction(project, "Vibecoding 回滚 ${f.name}", null, {
                            openDoc.setText(content)
                            project?.let { PsiDocumentManager.getInstance(it).commitDocument(openDoc) }
                        })
                    }
                    return@onEdtVoid
                }
                if (f.isFile) {
                    val onDisk = runCatching { f.readText() }.getOrNull()
                    if (onDisk == content) return@onEdtVoid
                }
                val vf = ensureVirtualFile(f)
                    ?: throw IllegalStateException("无法在 IDE 里定位文件: ${f.path}")
                WriteCommandAction.runWriteCommandAction(project, "Vibecoding 回滚 ${f.name}", null, {
                    vf.setBinaryContent(content.toByteArray(Charsets.UTF_8))
                })
                LocalFileSystem.getInstance().refreshAndFindFileByIoFile(f)
            } catch (t: Throwable) {
                failure = t
            }
        }
        failure?.let { throw it }
    }

    private fun deleteFile(f: File) {
        var failure: Throwable? = null
        onEdtVoid {
            try {
                val project = projectProvider()
                val fs = LocalFileSystem.getInstance()
                val vf = if (f.exists()) fs.refreshAndFindFileByIoFile(f) else null
                if (vf != null) {
                    val dm = FileDocumentManager.getInstance()
                    dm.getCachedDocument(vf)?.let { doc ->
                        if (dm.isDocumentUnsaved(doc)) dm.saveDocument(doc)
                    }
                    project?.let { FileEditorManager.getInstance(it).closeFile(vf) }
                    WriteCommandAction.runWriteCommandAction(project, "Vibecoding 回滚删除 ${f.name}", null, {
                        vf.delete(project)
                    })
                }
                if (f.exists()) {
                    f.delete()
                    f.parentFile?.let { fs.refreshAndFindFileByIoFile(it) }
                }
            } catch (t: Throwable) {
                failure = t
            }
        }
        failure?.let { throw it }
    }

    /** 新建文件也走 IDE：先落一个空文件，再由调用方在同一处 `Document.setText` 填内容 */
    private fun ensureVirtualFile(f: File): VirtualFile? {
        val fs = LocalFileSystem.getInstance()
        if (f.exists()) return fs.refreshAndFindFileByIoFile(f)
        f.parentFile?.mkdirs()
        if (!f.createNewFile()) return null
        return fs.refreshAndFindFileByIoFile(f)
    }

    private fun documentFor(f: File): Document? {
        if (!f.isFile) return null
        val vf = LocalFileSystem.getInstance().refreshAndFindFileByIoFile(f) ?: return null
        return FileDocumentManager.getInstance().getCachedDocument(vf)
    }

    private fun detectEol(text: String): String = if (text.contains("\r\n")) "\r\n" else "\n"

    private fun <T> onEdt(block: () -> T): T {
        val app = ApplicationManager.getApplication()
            ?: throw IllegalStateException("当前环境没有 IDE 应用实例")
        if (app.isDispatchThread) return block()
        var result: T? = null
        var failure: Throwable? = null
        @Suppress("UNCHECKED_CAST")
        app.invokeAndWait {
            try {
                result = block()
            } catch (t: Throwable) {
                failure = t
            }
        }
        failure?.let { throw it }
        return result as T
    }

    private fun onEdtVoid(block: () -> Unit) {
        val app = ApplicationManager.getApplication()
            ?: throw IllegalStateException("当前环境没有 IDE 应用实例")
        if (app.isDispatchThread) {
            block()
            return
        }
        var failure: Throwable? = null
        app.invokeAndWait {
            try {
                block()
            } catch (t: Throwable) {
                failure = t
            }
        }
        failure?.let { throw it }
    }

    companion object {
        /** 供 [CoreConnection] 判断是不是"文件不存在"这类可以回给模型的正常结果 */
        fun isJsonNull(node: JsonNode?): Boolean = node == null || node.isNull
    }
}