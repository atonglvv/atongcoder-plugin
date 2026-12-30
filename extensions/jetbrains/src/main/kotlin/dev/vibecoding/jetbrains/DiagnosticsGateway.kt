package dev.vibecoding.jetbrains

import com.intellij.codeInsight.daemon.DaemonCodeAnalyzer
import com.intellij.codeInsight.daemon.impl.DaemonCodeAnalyzerImpl
import com.intellij.codeInsight.daemon.impl.HighlightInfo
import com.intellij.lang.annotation.HighlightSeverity
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.vfs.LocalFileSystem
import java.io.File

/**
 * JetBrains 侧的 `diagnostics/get`：从 IDE 已经算好的高亮里取诊断。
 *
 * 只读已有结果、不主动跑一遍完整分析：Agent 改完文件后 IDE 自己会重算，
 * 这里等它就是；反过来在这条调用里同步跑分析，会把 Core 的读帧线程卡到超时。
 *
 * 取数路径（IDEA 平台 API）：
 *   LocalFileSystem 找 VirtualFile → FileDocumentManager 拿 Document
 *   → DaemonCodeAnalyzerImpl.getHighlights(document, null, project) 得 List<HighlightInfo>
 *   → offset 换行列交给 Diagnostics.position。
 *
 * 已知局限（不要当已支持）：
 *   - 只读**当前已经算完**的高亮。文件刚被改过、分析还没跑完时会返回空/旧结果，
 *     所以额外记了 `attempted`/`analyzed` 与 notes，让 Core 能区分"没分析"和"没毛病"
 *   - 没有高亮的文件只重启一次 daemon（不睡、不死等），拿到的仍可能是空
 *   - 不返回诊断区间（协议只有单点 line/column），多行问题只报起始位置
 */
class DiagnosticsGateway(
    private val projectProvider: () -> Project?,
    private val editor: EditorGateway,
) {
    /**
     * @param analyzed 真正读到高亮统计的文件数（文件不存在/不是文本文件的不算）
     * @param notes 逐个文件的失败原因，给日志用：不假装这些文件"0 个问题"
     */
    data class Outcome(
        val items: List<Map<String, Any>>,
        val truncated: Boolean,
        val analyzed: Int,
        val notes: List<String>,
    )

    fun collect(paths: List<String>): Outcome {
        val project = projectProvider()
            ?: throw IllegalStateException("没有打开的 IDE 项目，无法读取诊断")
        val app = ApplicationManager.getApplication()
            ?: throw IllegalStateException("当前环境没有 IDE 应用实例")

        val points = mutableListOf<Diagnostics.Point>()
        val notes = mutableListOf<String>()
        var analyzed = 0
        // 整个取数过程必须在读动作里：Document/高亮都不是线程安全的
        app.runReadAction {
            for (path in paths) {
                val file = resolveFile(path)
                if (file == null) {
                    notes += "$path：工作区里找不到这个文件，未分析"
                    continue
                }
                val vf = LocalFileSystem.getInstance().findFileByIoFile(file)
                    ?: LocalFileSystem.getInstance().refreshAndFindFileByIoFile(file)
                if (vf == null) {
                    notes += "$path：不在 IDE 的 VFS 里（可能还没被索引），未分析"
                    continue
                }
                if (vf.isDirectory) {
                    notes += "$path：是目录，跳过"
                    continue
                }
                val doc = FileDocumentManager.getInstance().getDocument(vf)
                if (doc == null) {
                    notes += "$path：IDE 视作非文本文件，未分析"
                    continue
                }
                var infos = highlights(doc, project)
                if (infos.isEmpty()) {
                    // 有界兜底：只重启一次，不等待（等就会卡住读帧线程且结果仍不可靠）
                    if (!restarted) {
                        restarted = true
                        runCatching { DaemonCodeAnalyzer.getInstance(project).restart(vf) }
                            .onFailure { notes += "重启代码分析失败：${it.message}" }
                        infos = highlights(doc, project)
                    }
                }
                analyzed += 1
                infos.forEach { info ->
                    val offset = info.startOffset
                    if (offset < 0) return@forEach
                    val pos = Diagnostics.position(
                        offset = offset,
                        documentLength = doc.textLength,
                        lineOfOffset = { doc.getLineNumber(it) },
                        lineStartOffset = { doc.getLineStartOffset(it) },
                    )
                    points += Diagnostics.Point(
                        path = path,
                        line = pos.line,
                        column = pos.column,
                        severity = toSeverity(info.severity),
                        message = info.description.orEmpty(),
                        source = sourceOf(path),
                        // 检查项的 id（如 KotlinRedundantModifier）对模型定位规则最有用
                        code = info.inspectionToolId,
                    )
                }
            }
        }

        // 协议里没有 minSeverity 字段（过滤由 Core 的 get_diagnostics 工具做），这里全量返回
        val built = Diagnostics.build(points)
        return Outcome(built.items, built.truncated, analyzed, notes)
    }

    @Volatile
    private var restarted = false

    private fun highlights(
        doc: com.intellij.openapi.editor.Document,
        project: Project,
    ): List<HighlightInfo> = try {
        DaemonCodeAnalyzerImpl.getHighlights(doc, null, project) ?: emptyList()
    } catch (e: Exception) {
        emptyList()
    }

    /** 相对路径优先按工作区根解析；绝对路径原样用（与 EditorGateway.resolve 同口径） */
    private fun resolveFile(path: String): File? = try {
        val f = editor.resolve(path)
        if (f.isFile) f else null
    } catch (e: Exception) {
        null
    }

    /**
     * 严重级映射的 IDEA 侧输入：只用 compareTo（自定义级别也保证可比较），
     * 名字仅作兜底——把分支逻辑放在 [Diagnostics.mapSeverity] 里才好单测。
     */
    private fun toSeverity(severity: HighlightSeverity?): Diagnostics.Severity {
        if (severity == null) return Diagnostics.Severity.HINT
        return Diagnostics.mapSeverity(
            Diagnostics.SeverityInput(
                name = severity.myName.orEmpty(),
                atLeastError = severity.compareTo(HighlightSeverity.ERROR) >= 0,
                atLeastWarning = severity.compareTo(HighlightSeverity.WARNING) >= 0,
                atLeastInfo = severity.compareTo(HighlightSeverity.INFORMATION) >= 0,
            ),
        )
    }

    /** 协议里的 source 是"产出这条诊断的工具名"，这里用文件语言（kotlin/java/typescript…） */
    private fun sourceOf(path: String): String? {
        val name = path.substringAfterLast('/')
        val ext = name.substringAfterLast('.', "")
        return ext.lowercase().ifBlank { null }
    }
}