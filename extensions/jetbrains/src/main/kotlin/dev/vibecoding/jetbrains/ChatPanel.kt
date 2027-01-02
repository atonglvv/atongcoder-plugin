package dev.vibecoding.jetbrains

import com.fasterxml.jackson.databind.ObjectMapper
import com.intellij.ide.util.PropertiesComponent
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.event.DocumentEvent
import com.intellij.openapi.editor.event.DocumentListener
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.content.ContentFactory
import com.intellij.ui.jcef.JBCefApp
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefBrowserBase
import com.intellij.ui.jcef.JBCefJSQuery
import javax.swing.JLabel
import javax.swing.JPanel
import java.awt.BorderLayout
import java.io.File
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

private const val SESSION_KEY = "vibecoding.sessionId"

/**
 * 工具窗口入口。
 *
 * JetBrains 侧的 UI 用 JCEF（内嵌 Chromium）承载同一份 Web 前端，
 * 而不是 Swing 重写一遍——理由：两端 UI 逻辑一致，改一处即可同步，
 * 且富文本/流式渲染用 HTML 远比 Swing 省事。
 */
class VibecodingToolWindowFactory : ToolWindowFactory {
    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val panel = ChatPanelView(project)
        val content = ContentFactory.getInstance().createContent(panel.component, "", false)
        content.isCloseable = false
        toolWindow.contentManager.addContent(content)
        Disposer.register(project, panel)
    }

    override fun shouldBeAvailable(project: Project): Boolean = true

}

class ChatPanelView(private val project: Project) : Disposable {
    private val log = Logger.getInstance(ChatPanelView::class.java)
    private val mapper = ObjectMapper()

    val component: JPanel = JPanel(BorderLayout())
    private var browser: JBCefBrowser? = null
    private val connection: CoreConnection

    @Volatile private var sessionId: String? = null
    private val refreshExecutor = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "vibecoding-index-refresh").apply { isDaemon = true }
    }
    private val refreshSeq = AtomicLong()
    private val pendingRefresh = ConcurrentHashMap<String, Long>()
    private val documentListener = object : DocumentListener {
        override fun documentChanged(event: DocumentEvent) {
            scheduleIndexRefresh(event.document)
        }
    }

    init {
        views[project] = this
        if (!JBCefApp.isSupported()) {
            // 宁可明确告知，也不要给出一个空白窗口让用户以为插件坏了
            component.add(
                JLabel("当前 IDE 未启用 JCEF，Vibecoding 面板无法显示。请在 IDE 设置中开启 JCEF。"),
                BorderLayout.NORTH,
            )
        }

        connection = CoreConnection(
            onEvent = { evt -> pushEvent(evt) },
            onLog = { line -> log.info(line) },
            projectProvider = { project },
        )

        // 用户编辑（含未保存 buffer）→ 延迟通知 Core 刷新 L1 索引
        EditorFactory.getInstance().eventMulticaster.addDocumentListener(documentListener, this)

        if (JBCefApp.isSupported()) {
            mountBrowser()
        }
    }

    private fun scheduleIndexRefresh(doc: Document) {
        val base = project.basePath ?: return
        val root = runCatching { File(base).canonicalFile }.getOrElse { File(base).absoluteFile }
        val vf = FileDocumentManager.getInstance().getFile(doc) ?: return
        if (!vf.isInLocalFileSystem || vf.isDirectory) return
        val f = runCatching { File(vf.path).canonicalFile }.getOrElse { return }
        if (!f.startsWith(root)) return
        val rel = f.relativeTo(root).invariantSeparatorsPath
        if (rel.isEmpty() || rel == ".." || rel.startsWith("../") ||
            rel == ".git" || rel.startsWith(".git/") ||
            rel == ".vibecoding" || rel.startsWith(".vibecoding/")
        ) return
        val seq = refreshSeq.incrementAndGet()
        pendingRefresh[rel] = seq
        refreshExecutor.schedule({
            if (pendingRefresh.remove(rel, seq) && connection.isRunning()) {
                val params = mapper.createObjectNode().apply { put("path", rel) }
                runCatching { connection.notify("editor/changed", params) }
                    .onFailure { log.warn("发送 editor/changed 失败", it) }
            }
        }, 300, TimeUnit.MILLISECONDS)
    }

    private fun mountBrowser() {
        val b = JBCefBrowser()
        browser = b

        val query = JBCefJSQuery.create(b as JBCefBrowserBase)
        query.addHandler { raw ->
            onJsMessage(raw)
            null // 不需要回传结果给 JS
        }

        Disposer.register(this) { query.dispose() }

        b.loadHTML(html(query))
        component.add(b.component, BorderLayout.CENTER)
    }

    /** JS → Kotlin：目前只处理 prompt */
    private fun onJsMessage(raw: String) {
        val node = try {
            mapper.readTree(raw)
        } catch (e: Exception) {
            log.warn("无法解析来自面板的消息", e)
            return
        }

        when (node.path("type").asText()) {
            "ready" -> pushStatus("ready", "已就绪（首次点击发送时启动 Core）")
            "prompt" -> {
                val text = node.path("text").asText("").trim()
                if (text.isEmpty()) return
                ApplicationManager.getApplication().executeOnPooledThread {
                    handlePrompt(text)
                }
            }
        }
    }

    private fun handlePrompt(text: String) {
        try {
            if (sessionId == null) {
                val roots = project.basePath?.let { listOf(it) } ?: emptyList()
                if (roots.isEmpty()) {
                    pushStatus("error", "请先打开一个项目")
                    return
                }
                val platform = CoreConnection.detectPlatform()
                val err = connection.start(roots, platform)
                if (err != null) {
                    pushStatus("error", err)
                    return
                }
                // 配置下发失败不阻断：让用户仍然能发 prompt，由 Core 报出可执行的错误
                ProviderBootstrap.apply(connection) { line -> log.info(line) }?.let { why ->
                    pushStatus("error", why)
                }
                val props = PropertiesComponent.getInstance(project)
                val saved = props.getValue(SESSION_KEY)?.takeIf { it.isNotBlank() }
                var restored: com.fasterxml.jackson.databind.JsonNode? = null
                if (saved != null) {
                    try {
                        val loaded = connection.request(
                            "session/load",
                            mapper.createObjectNode().put("sessionId", saved),
                        )
                        sessionId = loaded.path("sessionId").asText(saved)
                        restored = loaded
                    } catch (e: Exception) {
                        // 只有“确实没有存档”才新建；存档损坏/读取失败必须让用户看到
                        if ((e.message ?: "").contains("没有可恢复的会话存档")) {
                            props.unsetValue(SESSION_KEY)
                            pushStatus("info", "上次会话没有持久化存档，已新建会话")
                        } else {
                            throw e
                        }
                    }
                }
                if (sessionId == null) {
                    val created = connection.request(
                        "session/create",
                        mapper.createObjectNode().put("mode", connection.defaultSessionMode()),
                    )
                    sessionId = created.path("sessionId").asText()
                    props.setValue(SESSION_KEY, sessionId)
                }
                restored?.get("messages")?.let { pushHistory(it) }
            }

            val context = try {
                PromptContext.collect(project, mapper)
            } catch (e: Exception) {
                log.warn("采集编辑器上下文失败，本次不带上下文发送", e)
                mapper.createArrayNode()
            }
            val params = mapper.createObjectNode().apply {
                put("sessionId", sessionId)
                put("text", text)
                set<com.fasterxml.jackson.databind.node.ArrayNode>("context", context)
            }
            connection.request("session/prompt", params)
        } catch (e: Exception) {
            pushStatus("error", e.message ?: "调用 Core 失败")
        }
    }

    /** Core 事件 → Webview。JSON 本身就是合法 JS 字面量，直接内联即可。 */
    private fun pushEvent(evt: com.fasterxml.jackson.databind.JsonNode) {
        val js = "window.__vibecodingEvent(${evt.toString()});"
        execute(js)
    }

    private fun pushStatus(status: String, detail: String) {
        val payload = mapper.createObjectNode().apply {
            put("status", status)
            put("detail", detail)
        }
        execute("window.__vibecodingStatus(${payload.toString()});")
    }

    /** 把 Core 恢复出来的历史交给 Webview。 */
    private fun pushHistory(messages: com.fasterxml.jackson.databind.JsonNode) {
        if (!messages.isArray || messages.size() == 0) return
        execute("window.__vibecodingHistory(${messages.toString()});")
    }

    private fun execute(js: String) {
        val b = browser ?: return
        try {
            b.cefBrowser.executeJavaScript(js, b.cefBrowser.url, 0)
        } catch (e: Exception) {
            log.warn("执行 JS 失败", e)
        }
    }

    /**
     * 回滚入口（「Vibecoding: 回滚到某个版本…」）。
     *
     * 先让用户选 checkpoint，再选 merge / hard，然后调 Core 的 `checkpoint/restore`；
     * 真正的 git 操作和写回都在壳的 `checkpoint/…` editor op 里。
     */
    fun promptRestoreCheckpoint() {
        if (!connection.isRunning()) {
            Messages.showWarningDialog(
                project,
                "Vibecoding 尚未连接 Core。请先在右侧 Vibecoding 面板里发送一条消息，再使用回滚。",
                "Vibecoding",
            )
            return
        }
        ApplicationManager.getApplication().executeOnPooledThread {
            try {
                val params = mapper.createObjectNode().put("limit", 50)
                val items = connection.request("checkpoint/list", params)
                ApplicationManager.getApplication().invokeLater { chooseCheckpoint(items) }
            } catch (e: Exception) {
                ApplicationManager.getApplication().invokeLater {
                    Messages.showErrorDialog(project, "读取回滚点失败：${e.message}", "Vibecoding 回滚")
                }
            }
        }
    }

    private fun chooseCheckpoint(items: com.fasterxml.jackson.databind.JsonNode) {
        if (!items.isArray || items.size() == 0) {
            Messages.showInfoMessage(
                project,
                "还没有可回滚的版本（Agent 每次改文件前才会记一个）",
                "Vibecoding 回滚",
            )
            return
        }
        val choices = items.map { item ->
            val files = item.path("filesChanged").asInt(0)
            val added = item.path("added").asInt(0)
            val removed = item.path("removed").asInt(0)
            val settledNote = if (item.path("settled").asBoolean(false)) {
                ""
            } else {
                "（没有记录\"写完后\"的状态，回滚只报冲突不覆盖）"
            }
            "${item.path("label").asText("未命名改动")} · ${formatCheckpointTime(item.path("createdAt").asText(""))} · " +
                "$files 个文件 +$added −$removed$settledNote"
        }.toTypedArray()
        val picked = Messages.showChooseDialog(
            project,
            "回滚到哪个版本？（只回滚 Agent 动过的文件）",
            "Vibecoding 回滚",
            Messages.getQuestionIcon(),
            choices,
            choices[0],
        )
        if (picked < 0 || picked >= items.size()) return
        val selected = items[picked]
        val strategies = arrayOf(
            "安全回滚（推荐）：你之后手改过的文件只报冲突，不覆盖",
            "强制回滚：覆盖你之后的手改（不可自动撤销，慎选）",
        )
        val mode = Messages.showChooseDialog(
            project,
            "选择回滚方式",
            "Vibecoding 回滚",
            Messages.getQuestionIcon(),
            strategies,
            strategies[0],
        )
        if (mode < 0) return
        val strategy = if (mode == 1) "hard" else "merge"
        val id = selected.path("id").asText("")
        if (id.isEmpty()) return
        ApplicationManager.getApplication().executeOnPooledThread {
            try {
                val params = mapper.createObjectNode().apply {
                    put("checkpointId", id)
                    put("strategy", strategy)
                }
                val res = connection.request("checkpoint/restore", params)
                val restored = res.path("restored")
                val conflicts = res.path("conflicts")
                val parts = mutableListOf("已恢复 ${restored.size()} 个文件")
                if (conflicts.size() > 0) {
                    val paths = conflicts.mapNotNull { it.path("path").asText("").takeIf { p -> p.isNotBlank() } }
                    parts += "${conflicts.size()} 个文件没有覆盖（你之后改过，或是二进制文件）：${paths.joinToString("、")}"
                }
                val text = parts.joinToString("；")
                ApplicationManager.getApplication().invokeLater {
                    if (conflicts.size() > 0) {
                        Messages.showWarningDialog(project, text, "Vibecoding 回滚")
                    } else {
                        Messages.showInfoMessage(project, text, "Vibecoding 回滚")
                    }
                }
            } catch (e: Exception) {
                ApplicationManager.getApplication().invokeLater {
                    Messages.showErrorDialog(project, "回滚失败：${e.message}", "Vibecoding 回滚")
                }
            }
        }
    }

    private fun formatCheckpointTime(raw: String): String {
        if (raw.isBlank()) return ""
        val instant = runCatching { Instant.parse(raw) }.getOrNull()
            ?: runCatching { OffsetDateTime.parse(raw).toInstant() }.getOrNull()
            ?: return raw
        return DateTimeFormatter.ofPattern("MM-dd HH:mm")
            .withZone(ZoneId.systemDefault())
            .format(instant)
    }

    override fun dispose() {
        views.remove(project, this)
        EditorFactory.getInstance().eventMulticaster.removeDocumentListener(documentListener)
        pendingRefresh.clear()
        refreshExecutor.shutdownNow()
        try {
            connection.stop()
        } catch (e: Exception) {
            log.warn("停止 Core 失败", e)
        }
        browser?.dispose()
        browser = null
    }

    private fun html(query: JBCefJSQuery): String = """
<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<style>
  body { font-family: -apple-system, "Segoe UI", "PingFang SC", sans-serif; font-size: 13px;
         margin: 0; height: 100vh; display: flex; flex-direction: column; background: var(--bg, #1e1f22); color: #dfe1e5; }
  #log { flex: 1; overflow-y: auto; padding: 10px 12px; white-space: pre-wrap; line-height: 1.6; }
  .status { font-size: 11px; opacity: .7; }
  .status.error { color: #ff6b68; }
  .tool { font-family: Menlo, Consolas, monospace; font-size: 12px; opacity: .9; }
  #composer { border-top: 1px solid #393b40; padding: 8px; display: flex; gap: 6px; }
  textarea { flex: 1; resize: none; min-height: 52px; background: #2b2d30; color: #dfe1e5;
             border: 1px solid #393b40; border-radius: 4px; padding: 6px; font-family: inherit; font-size: inherit; }
  button { padding: 6px 12px; background: #3574f0; color: #fff; border: none; border-radius: 4px; cursor: pointer; }
</style>
</head>
<body>
  <div id="log"><div class="status" id="hint">已接入模型（OpenAI 兼容）。首次使用请在 Settings &gt; Tools &gt; Vibecoding 里填写 API Key。</div></div>
  <div id="composer">
    <textarea id="input" placeholder="描述你想让 Agent 做的事"></textarea>
    <button id="send">发送</button>
  </div>
<script>
  const log = document.getElementById('log');
  const input = document.getElementById('input');

  function line(text, cls) {
    const d = document.createElement('div');
    if (cls) d.className = cls;
    d.textContent = text;
    log.appendChild(d);
    log.scrollTop = log.scrollHeight;
  }

  window.__vibecodingHistory = function (messages) {
    var hint = document.getElementById('hint');
    if (hint) hint.remove();
    line('— 已恢复上次会话 —', 'status');
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      if (m.role === 'user' && m.content) {
        line('▸ 你：' + m.content);
      } else if (m.role === 'assistant') {
        if (m.content) line(m.content);
        var calls = m.toolCalls || [];
        for (var j = 0; j < calls.length; j++) line('· 调用工具 ' + calls[j].name, 'status');
      } else if (m.role === 'tool' && m.content) {
        var clipped = m.content.length > 300 ? m.content.slice(0, 300) + '…' : m.content;
        line('· 工具结果：' + clipped, 'status');
      }
    }
  };

  window.__vibecodingEvent = function (evt) {
    if (evt.type === 'text') line(evt.part);
    else if (evt.type === 'toolCall') {
      // 状态机顺序固定：pending → [awaitingApproval → approved] → running → done|denied|failed
      var label = { pending: '准备中', awaitingApproval: '等待你批准…', approved: '已批准',
                    running: '执行中…', done: '完成', denied: '已拒绝', failed: '失败' }[evt.status] || evt.status;
      var text = evt.tool + ' ' + label;
      if (evt.argsPreview) text += ' · ' + evt.argsPreview;
      if (evt.status === 'done' && evt.resultPreview) text += '\n  ' + evt.resultPreview;
      if (evt.status === 'failed' && evt.resultPreview) text += '\n  ' + evt.resultPreview;
      line(text, 'tool');
    }
    else if (evt.type === 'error') {
      var text = '错误 [' + evt.code + '] ' + evt.detail;
      // hint 是"下一步该怎么办"，比错误码本身更有用，不能吞掉
      if (evt.hint) text += '\n  → ' + evt.hint;
      line(text, 'status error');
    }
    else if (evt.type === 'turnEnd') line('— 本轮结束（' + evt.stopReason + '）—', 'status');
    else if (evt.type === 'compaction') {
      line('已压缩更早对话（' + evt.beforeChars + ' → ' + evt.afterChars + ' 字符，合并 ' + evt.summarizedMessages + ' 条消息）', 'status');
    }
    else if (evt.type === 'indexStatus' && evt.message) line('索引：' + evt.message, 'status');
    else if (evt.type === 'checkpoint' && evt.message) line('↩ ' + evt.message, 'status');
  };

  window.__vibecodingStatus = function (s) {
    line(s.detail ? s.status + '：' + s.detail : s.status,
         s.status === 'error' || s.status === 'failed' ? 'status error' : 'status');
  };

  function post(msg) { ${query.inject("msg")} }

  function send() {
    const text = input.value.trim();
    if (!text) return;
    line('▸ 你：' + text);
    input.value = '';
    post(JSON.stringify({ type: 'prompt', text: text }));
  }

  document.getElementById('send').addEventListener('click', send);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
  });

  post(JSON.stringify({ type: 'ready' }));
</script>
</body>
</html>"""

    companion object {
        private val views = ConcurrentHashMap<Project, ChatPanelView>()

        fun forProject(project: Project): ChatPanelView? = views[project]
    }
}
