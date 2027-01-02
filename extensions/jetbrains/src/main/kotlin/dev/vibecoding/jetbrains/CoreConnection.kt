package dev.vibecoding.jetbrains

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import com.intellij.openapi.application.PathManager
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Core 进程与 JSON-RPC 连接（JetBrains 侧）。
 *
 * 与 VS Code 侧同构：spawn 子进程、帧收发、双向调用。
 * 差异只在「request/editor 的具体实现」——JetBrains 侧将来要走 PSI + WriteCommandAction，
 * 才能保住 undo 栈与重构事务，而不是简单落盘。
 */
class CoreConnection(
    private val onEvent: (JsonNode) -> Unit,
    private val onLog: (String) -> Unit,
    projectProvider: () -> com.intellij.openapi.project.Project? = { null },
) {
    private val mapper = ObjectMapper()

    /** fs 系列 op 的真实实现（读缓冲区、写走 undo 栈）都在这里 */
    private val editor = EditorGateway(projectProvider) { workspaceRoots }

    /** `diagnostics/get`：读 IDE 已算好的高亮，让 Agent 改完代码能自查 */
    private val diagnostics = DiagnosticsGateway(projectProvider, editor)

    /**
     * `terminal/run`：真起进程。执行放在专用单线程 worker 上，读帧线程只负责提交，
     * 长命令等待期间其它 editor op / 事件仍可继续处理；命令之间串行，避免堆积进程。
     */
    private val terminal = TerminalGateway(editor, onLog)
    private val terminalExecutor = SerialRequestExecutor("vibecoding-terminal", onLog)
    private val checkpointStores = ConcurrentHashMap<String, CheckpointStore>()
    private val nextId = AtomicLong(1)
    private val pending = ConcurrentHashMap<Long, CompletableFuture<JsonNode>>()

    @Volatile private var process: Process? = null
    @Volatile private var readerThread: Thread? = null
    @Volatile private var closed = false

    var coreVersion: String = "unknown"
        private set

    /** 工作区根：`fs/list`、`fs/search` 收到的相对路径都相对第一个根解析 */
    @Volatile
    private var workspaceRoots: List<String> = emptyList()

    /** 握手返回的策略允许模式；未配置策略时保持三档可用 */
    @Volatile
    private var allowedModes: List<String> = listOf("plan", "act", "yolo")

    /** 当前是否已经有一份有效策略（含只读兜底），用于决定无效更新是保留还是降级 */
    @Volatile
    private var hasPolicy: Boolean = false

    @Volatile
    private var policyWatcher: ScheduledExecutorService? = null

    /** 上一次已处理的策略观察指纹，避免轮询重复下发同一份策略 */
    @Volatile
    private var lastPolicyState: String? = null

    /** 按策略选择新建会话的默认模式：优先 act，被禁则取允许的第一档 */
    fun defaultSessionMode(): String =
        if (allowedModes.contains("act")) "act" else allowedModes.firstOrNull() ?: "act"

    /** 启动 Core 并完成握手。返回 null 表示成功，否则返回给用户看的错误文案。 */
    fun start(workspaceRoots: List<String>, platform: String): String? {
        this.workspaceRoots = workspaceRoots
        val policyRead = try {
            PolicyFile.read(PolicyFile.locate(workspaceRoots))
        } catch (e: PolicyException) {
            return e.message
        }
        val policySpec = try {
            if (policyRead == null) null else {
                val raw = mapper.readValue(policyRead.text, Map::class.java)
                PolicyParser.parse(raw)
            }
        } catch (e: Exception) {
            return "策略文件不合法 ${policyRead?.source ?: ""}：${e.message}"
        }
        if (policyRead != null) onLog("已加载策略 source=${policyRead.source}")
        val binary = resolveBinary(platform)
            ?: return buildString {
                append("找不到 Core 可执行文件。已查找：\n")
                explainBinaryLookup(platform).forEach { append("  · ").append(it).append('\n') }
                append("可在 Help > Edit Custom Properties 中设置 ")
                append("-Dvibecoding.corePath=/绝对路径/vibecoding-core-$platform")
            }

        onLog("启动 Core: ${binary.absolutePath}")
        val proc = try {
            ProcessBuilder(binary.absolutePath, "--stdio")
                .redirectErrorStream(false)
                .start()
        } catch (e: Exception) {
            return "无法启动 Core: ${e.message}"
        }
        process = proc

        readerThread = Thread({ readLoop(proc) }, "vibecoding-core-reader").apply {
            isDaemon = true
            start()
        }
        // Core 的 stderr 是日志，必须单独抽干，否则管道填满会让 Core 卡死
        Thread({
            proc.errorStream.bufferedReader(Charsets.UTF_8).useLines { lines ->
                lines.forEach { onLog("[core] $it") }
            }
        }, "vibecoding-core-stderr").apply { isDaemon = true; start() }

        val network = try {
            ProviderSettings.getInstance().networkConfig()
        } catch (e: Exception) {
            return "读取网络配置失败：${e.message}"
        }
        val networkNode = try {
            network.toParams(mapper)
        } catch (e: Exception) {
            return "读取额外 CA 证书失败：${e.message}"
        }
        if (networkNode != null) onLog("[network] ${network.describe()}")

        val params = mapper.createObjectNode().apply {
            put("protocolVersion", PROTOCOL_VERSION)
            putObject("client").apply {
                put("name", "jetbrains")
                put("ideVersion", "2026.1")
                put("clientVersion", CLIENT_VERSION)
                put("platform", platform)
                putArray("workspaceRoots").also { arr -> workspaceRoots.forEach { arr.add(it) } }
            }
            putObject("capabilities").apply {
                put("diffPreview", true)
                put("terminal", true)
                put("diagnostics", true)
                put("psiAwareEdit", true) // JetBrains 独有能力：结构化改写
                // JetBrains 回滚点已实现：影子仓库在 IDE 系统目录，快照覆盖未保存缓冲区，
                // 回滚写回走 IDE（已打开文件进 undo 栈）。声明 true 后 Core 才会让用户回滚。
                put("checkpoint", true)
                // 会话存档已实现：storage/read、storage/write 按工作区隔离落盘
                put("storage", true)
            }
        }
        if (networkNode != null) params.set<ObjectNode>("network", networkNode)
        if (policySpec != null && policyRead != null) {
            params.set<ObjectNode>("policy", mapper.valueToTree(PolicyParser.toMap(policySpec)))
            params.put("policySource", policyRead.source)
            params.put("policyPath", policyRead.path)
        }

        return try {
            val result = request("initialize", params)
            coreVersion = result.path("coreVersion").asText("unknown")
            val summary = result.path("policy")
            hasPolicy = summary.isObject
            if (summary.isObject) {
                val modes = summary.path("allowedModes")
                if (modes.isArray && modes.size() > 0) {
                    allowedModes = modes.map { it.asText() }
                }
            }
            if (!result.path("compatible").asBoolean(false)) {
                result.path("message").asText("协议不兼容（Core 未给出原因）")
            } else {
                lastPolicyState = policyFingerprint(policyRead, policySpec, null)
                startPolicyWatcher()
                null
            }
        } catch (e: Exception) {
            "握手失败: ${e.message}"
        }
    }

    private fun startPolicyWatcher() {
        policyWatcher?.shutdownNow()
        val executor = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "vibecoding-policy-watch").apply { isDaemon = true }
        }
        executor.scheduleWithFixedDelay({ checkPolicyFile() }, 500, 500, TimeUnit.MILLISECONDS)
        policyWatcher = executor
    }

    private fun policyFingerprint(read: PolicyRead?, spec: PolicySpec?, error: String?): String =
        when {
            error != null -> "error:$error"
            read == null -> "none"
            spec == null -> "error:无法解析策略"
            else -> "ok:${read.source}:${read.path}:${read.text}"
        }

    /** 轮询策略文件并在变化时通知 Core；无效更新保留上一份有效策略，无有效策略则只读兜底 */
    private fun checkPolicyFile() {
        if (closed || !isRunning()) return
        var location: PolicyLocation? = null
        val read: PolicyRead?
        val spec: PolicySpec?
        try {
            location = PolicyFile.locate(workspaceRoots)
            read = PolicyFile.read(location)
            spec = if (read == null) null else {
                val raw = mapper.readValue(read.text, Map::class.java)
                PolicyParser.parse(raw)
            }
        } catch (e: Exception) {
            val state = policyFingerprint(null, null, e.message ?: "策略文件不合法")
            if (state == lastPolicyState) return
            if (hasPolicy) {
                lastPolicyState = state
                onLog("策略文件热更新无效，继续使用上一份有效策略：${e.message}")
                return
            }
            onLog("策略文件热更新无效且此前没有有效策略，已切换到只读安全兜底：${e.message}")
            val fallback = PolicySpec(
                version = 1,
                allowedModes = listOf("plan"),
                allowedTools = listOf(
                    "read_file", "list_dir", "search_files",
                    "find_symbol", "file_outline", "get_diagnostics",
                ),
                allowTerminal = false,
            )
            val params = mapper.createObjectNode().apply {
                set<ObjectNode>("policy", mapper.valueToTree(PolicyParser.toMap(fallback)))
                put("policySource", "fallback:invalid-policy")
                location?.path?.let { put("policyPath", it) }
            }
            try {
                request("policy/update", params)
                allowedModes = listOf("plan")
                hasPolicy = true
                lastPolicyState = state
            } catch (e2: Exception) {
                lastPolicyState = "failed:${e2.message}"
                onLog("企业策略热更新失败（只读兜底未能下发）：${e2.message}")
            }
            return
        }

        val state = policyFingerprint(read, spec, null)
        if (state == lastPolicyState) return
        val params = mapper.createObjectNode().apply {
            if (spec != null && read != null) {
                set<ObjectNode>("policy", mapper.valueToTree(PolicyParser.toMap(spec)))
                put("policySource", read.source)
                put("policyPath", read.path)
            }
        }
        try {
            request("policy/update", params)
            if (spec == null || read == null) {
                allowedModes = listOf("plan", "act", "yolo")
                hasPolicy = false
                onLog("策略文件已移除，已取消企业策略")
            } else {
                allowedModes = spec.allowedModes ?: listOf("plan", "act", "yolo")
                hasPolicy = true
                onLog("企业策略已热更新 source=${read.source}")
            }
            lastPolicyState = state
        } catch (e: Exception) {
            lastPolicyState = "failed:${e.message}"
            onLog("企业策略热更新失败：${e.message}")
        }
    }

    fun request(method: String, params: JsonNode? = null, timeoutSec: Long = 60): JsonNode {
        val proc = process ?: throw IllegalStateException("Core 未启动")
        val id = nextId.getAndIncrement()
        val msg = mapper.createObjectNode().apply {
            put("jsonrpc", "2.0")
            put("id", id)
            put("method", method)
            if (params != null) set<ObjectNode>("params", params)
        }
        val future = CompletableFuture<JsonNode>()
        pending[id] = future
        try {
            write(proc, msg)
            return future.get(timeoutSec, TimeUnit.SECONDS)
        } finally {
            pending.remove(id)
        }
    }

    fun notify(method: String, params: JsonNode?) {
        val proc = process ?: return
        val msg = mapper.createObjectNode().apply {
            put("jsonrpc", "2.0")
            put("method", method)
            if (params != null) set<ObjectNode>("params", params)
        }
        write(proc, msg)
    }

    fun isRunning(): Boolean = process?.isAlive == true

    fun stop() {
        closed = true
        policyWatcher?.shutdownNow()
        policyWatcher = null
        // 先中断正在等待的终端命令；TerminalGateway 收到中断会强杀子进程
        terminalExecutor.shutdownNow()
        val proc = process ?: return
        process = null
        try {
            notify("shutdown", null)
        } catch (_: Exception) {
        }
        try {
            if (!proc.waitFor(700, TimeUnit.MILLISECONDS)) proc.destroyForcibly()
        } catch (_: Exception) {
            proc.destroyForcibly()
        }
        pending.values.forEach { it.completeExceptionally(IllegalStateException("Core 已停止")) }
        pending.clear()
    }

    // ── 内部 ───────────────────────────────────────────────

    private fun write(proc: Process, msg: ObjectNode) {
        val bytes = Framing.encode(msg.toString())
        synchronized(proc) {
            proc.outputStream.write(bytes)
            proc.outputStream.flush()
        }
    }

    private fun readLoop(proc: Process) {
        try {
            while (!closed) {
                val body = Framing.readFrame(proc.inputStream) ?: break
                dispatch(body)
            }
        } catch (e: Exception) {
            if (!closed) onLog("读取循环异常: ${e.message}")
        } finally {
            onLog("Core 连接结束")
            closed = true
            // Core 已断开，继续等某个 terminal/run 没有意义（且可能留下子进程）
            terminalExecutor.shutdownNow()
        }
    }

    private fun dispatch(body: String) {
        val node = try {
            mapper.readTree(body)
        } catch (e: Exception) {
            onLog("帧体不是合法 JSON: ${e.message}")
            return
        }

        val hasId = node.has("id") && !node.get("id").isNull
        val method = if (node.has("method")) node.get("method").asText() else null

        // 响应我们的请求
        if (method == null && hasId) {
            val id = node.get("id").asLong()
            val future = pending.remove(id) ?: return
            val error = node.get("error")
            if (error != null && !error.isNull) {
                future.completeExceptionally(
                    RuntimeException("[${error.path("code").asInt()}] ${error.path("message").asText()}"),
                )
            } else {
                future.complete(node.get("result"))
            }
            return
        }

        if (method == null) return

        // 通知
        if (!hasId) {
            if (method == "event") {
                node.get("params")?.let(onEvent)
            } else if (method == "terminal/cancel") {
                val terminalId = node.get("params")?.path("terminalId")?.asText().orEmpty()
                if (terminalId.isNotBlank()) {
                    // 读帧线程只标记取消并起短命强杀线程，不在这里等待进程退出
                    terminal.cancel(terminalId)
                }
            }
            return
        }

        // Core → 壳 的反向请求
        val idNode = node.get("id")
        when (method) {
            "request/editor" -> {
                val params = node.get("params")
                val op = params?.path("op")?.asText().orEmpty()
                if (op == "terminal/run") {
                    // 终端可能阻塞到超时，不能占着读帧线程；其余 op 仍同步处理。
                    // 先在读帧线程登记取消控制项，再提交 worker：这样哪怕 worker 还没开始，
                    // 紧跟 terminal/run 之后到达的 terminal/cancel 也能命中并标记取消。
                    val terminalId = params?.path("terminalId")
                        ?.takeIf { it.isTextual }
                        ?.asText()
                        ?.takeIf { it.isNotBlank() }
                    if (terminalId != null) terminal.prepare(terminalId)
                    val accepted = terminalExecutor.submit {
                        try {
                            respondResult(idNode, handleEditorOp(op, params))
                        } catch (e: Exception) {
                            respondError(idNode, -32001, e.message ?: "终端操作失败")
                        } finally {
                            if (terminalId != null) terminal.forget(terminalId)
                        }
                    }
                    if (!accepted) {
                        if (terminalId != null) terminal.forget(terminalId)
                        respondError(idNode, -32001, "终端执行器已停止（Core 连接已关闭）")
                    }
                    return
                }
                try {
                    val result = handleEditorOp(op, params)
                    respondResult(idNode, result)
                } catch (e: Exception) {
                    respondError(idNode, -32001, e.message ?: "编辑器操作失败")
                }
            }
            "request/permission" -> {
                val decision = try {
                    askPermission(node.get("params"))
                } catch (e: Exception) {
                    // 弹窗起不来就 fail closed：宁可让用户看到"被拒绝"，也不能默认放行
                    onLog("审批弹窗失败，按拒绝处理: ${e.message}")
                    deny(
                        node.get("params")?.path("requestId")?.asText().orEmpty(),
                        "审批界面出错（${e.message}），已按拒绝处理",
                    )
                }
                respondResult(idNode, decision)
            }
            else -> respondError(idNode, -32601, "壳未实现 $method")
        }
    }

    /**
     * `fs/…`。读、写都在这里；写入走 [EditorGateway] → WriteCommandAction，进 undo 栈。
     * 未实现的 op 一律抛 [UnsupportedOperationException]（回给 Core 是 `-32001`），
     * 不假装成功——壳骗 Core 一次，Agent 就会拿着假结果继续往下走。
     */
    private fun sessionBaseDir(): File =
        File(PathManager.getSystemPath(), "vibecoding/sessions")

    private fun handleEditorOp(op: String, params: JsonNode?): JsonNode {
        val path = params?.path("path")?.asText().orEmpty()
        return when (op) {
            "fs/stat" -> editor.stat(path)
            "fs/read" -> editor.read(path)
            "fs/write" -> {
                val content = params?.path("content")?.asText()
                    ?: throw IllegalArgumentException("fs/write 缺少 content")
                val baseVersion = params.path("baseVersion").asText()
                val eol = params.path("eol").takeIf { !it.isNull }?.asText() ?: "\n"
                editor.write(path, content, baseVersion, eol)
            }
            "fs/glob" -> {
                val pattern = params?.path("pattern")?.takeIf { !it.isNull }?.asText()
                    ?: throw IllegalArgumentException("fs/glob 缺少 pattern")
                val limit = params?.path("limit")?.asInt(500) ?: 500
                val r = FileOps.glob(editor.workspaceRoot(), pattern, limit)
                mapper.createObjectNode().apply {
                    putArray("files").also { arr -> r.files.forEach { arr.add(it) } }
                    put("truncated", r.truncated)
                }
            }
            "fs/list" -> {
                val depth = params?.path("depth")?.asInt(1) ?: 1
                val limit = params?.path("limit")?.asInt(200) ?: 200
                val includeHidden = params?.path("includeHidden")?.asBoolean(false) ?: false
                val r = FileOps.list(editor.workspaceRoot(), path, depth, limit, includeHidden)
                mapper.createObjectNode().apply {
                    putArray("entries").also { arr ->
                        r.entries.forEach { e ->
                            arr.addObject().apply {
                                put("path", e.path)
                                put("isDirectory", e.isDirectory)
                                e.size?.let { put("size", it) }
                            }
                        }
                    }
                    put("truncated", r.truncated)
                    put("hiddenSkipped", r.hiddenSkipped)
                }
            }
            "fs/search" -> {
                val query = params?.path("query")?.asText().orEmpty()
                val isRegex = params?.path("isRegex")?.asBoolean(false) ?: false
                val caseSensitive = params?.path("caseSensitive")?.asBoolean(false) ?: false
                val glob = params?.path("glob")?.takeIf { !it.isNull }?.asText()
                val maxResults = params?.path("maxResults")?.asInt(100) ?: 100
                val r = FileOps.search(editor.workspaceRoot(), query, isRegex, caseSensitive, glob, maxResults)
                mapper.createObjectNode().apply {
                    putArray("matches").also { arr ->
                        r.matches.forEach { m ->
                            arr.addObject().apply {
                                put("path", m.path)
                                put("line", m.line)
                                put("column", m.column)
                                put("preview", m.preview)
                            }
                        }
                    }
                    put("truncated", r.truncated)
                    put("filesScanned", r.filesScanned)
                }
            }
            // 读 IDE 诊断：Agent 改完文件后靠它自查。只报关心的那几个文件，
            // 不做全工作区诊断（IDEA 全量高亮代价高，且两端语义对不上）。
            "storage/read" -> {
                val key = params?.path("key")?.asText()
                    ?: throw IllegalArgumentException("storage/read 缺少 key")
                val file = SessionFiles.file(sessionBaseDir(), workspaceRoots, key)
                val content = SessionFiles.read(file)
                mapper.createObjectNode().apply {
                    if (content == null) putNull("content") else put("content", content)
                }
            }
            "storage/write" -> {
                val key = params?.path("key")?.asText()
                    ?: throw IllegalArgumentException("storage/write 缺少 key")
                val contentNode = params?.get("content")
                if (contentNode == null || contentNode.isNull) {
                    throw IllegalArgumentException("storage/write 缺少 content")
                }
                val file = SessionFiles.file(sessionBaseDir(), workspaceRoots, key)
                SessionFiles.write(file, contentNode.asText())
                mapper.createObjectNode().put("ok", true)
            }
            "diagnostics/get" -> {
                val pathsNode = params?.path("paths")
                if (pathsNode == null || !pathsNode.isArray || pathsNode.size() == 0) {
                    throw IllegalArgumentException("diagnostics/get 缺少 paths（1..$MAX_DIAGNOSTIC_PATHS 个相对路径）")
                }
                if (pathsNode.size() > MAX_DIAGNOSTIC_PATHS) {
                    throw IllegalArgumentException(
                        "diagnostics/get 一次最多 $MAX_DIAGNOSTIC_PATHS 个路径，收到 ${pathsNode.size()} 个",
                    )
                }
                val paths = pathsNode.mapNotNull { it.asText().takeIf { p -> p.isNotBlank() } }
                val outcome = diagnostics.collect(paths)
                // 没分析到的文件要留痕：否则日志里只有"0 个问题"，看起来像一切正常
                if (outcome.notes.isNotEmpty()) onLog("[diag] ${outcome.notes.joinToString("；")}")
                mapper.createObjectNode().apply {
                    putArray("items").also { arr ->
                        outcome.items.forEach { item ->
                            arr.addObject().apply {
                                item.forEach { (key, value) ->
                                    when (value) {
                                        is Int -> put(key, value)
                                        is Boolean -> put(key, value)
                                        else -> put(key, value.toString())
                                    }
                                }
                            }
                        }
                    }
                    put("truncated", outcome.truncated)
                    put("analyzed", outcome.analyzed)
                }
            }
            // 跑命令：真正起子进程，stdin 关闭、输出有界、超时强杀。
            // 结果就是协议 TerminalResult 的字段，直接平铺返回（不包 items）。
            "terminal/run" -> {
                val commandNode = params?.path("command")
                if (commandNode == null || !commandNode.isTextual || commandNode.asText().isBlank()) {
                    throw IllegalArgumentException("terminal/run 缺少非空的 command")
                }
                val command = commandNode.asText()
                val cwdNode = params?.path("cwd")
                if (cwdNode == null || cwdNode.isMissingNode || cwdNode.isNull || !cwdNode.isTextual) {
                    throw IllegalArgumentException("terminal/run 缺少字符串 cwd")
                }
                // 空串按工作区根处理（`cd` 后的默认位置）；越界/不存在的目录由 Terminal.resolveCwd 拒绝
                val cwd = cwdNode.asText().ifBlank { "." }

                val timeoutNode = params.path("timeoutMs")
                val timeoutMs = if (timeoutNode.isMissingNode || timeoutNode.isNull) {
                    DEFAULT_TERMINAL_TIMEOUT_MS
                } else {
                    if (!timeoutNode.isIntegralNumber) throw IllegalArgumentException("terminal/run 的 timeoutMs 必须是整数")
                    timeoutNode.asLong()
                }
                if (timeoutMs !in 1..MAX_TERMINAL_TIMEOUT_MS) {
                    throw IllegalArgumentException(
                        "terminal/run 的 timeoutMs 超出范围 1..$MAX_TERMINAL_TIMEOUT_MS，收到 $timeoutMs",
                    )
                }

                val maxNode = params.path("maxOutputBytes")
                val maxOutputBytes = if (maxNode.isMissingNode || maxNode.isNull) {
                    DEFAULT_MAX_OUTPUT_BYTES
                } else {
                    if (!maxNode.isIntegralNumber) throw IllegalArgumentException("terminal/run 的 maxOutputBytes 必须是整数")
                    maxNode.asLong()
                }
                if (maxOutputBytes !in 1..MAX_MAX_OUTPUT_BYTES) {
                    throw IllegalArgumentException(
                        "terminal/run 的 maxOutputBytes 超出范围 1..$MAX_MAX_OUTPUT_BYTES，收到 $maxOutputBytes",
                    )
                }

                val terminalId = params.path("terminalId")
                    .takeIf { it.isTextual }
                    ?.asText()
                    ?.takeIf { it.isNotBlank() }
                val outcome = terminal.run(command, cwd, timeoutMs, maxOutputBytes.toInt(), terminalId)
                mapper.createObjectNode().apply {
                    outcome.toWire().forEach { (key, value) ->
                        when (value) {
                            // exitCode 为 null 时必须写 JSON null，绝不能写成 0
                            null -> putNull(key)
                            is Boolean -> put(key, value)
                            is Int -> put(key, value)
                            else -> put(key, value.toString())
                        }
                    }
                }
            }
            // 回滚点：所有 git 操作都在影子仓库里，绝不碰用户工作区的 .git。
            // 建快照/补拍 after 会在 Core 每次写文件前/一轮结束后被调用。
            "checkpoint/create" -> {
                val turnId = params?.path("turnId")?.asText()?.takeIf { it.isNotBlank() }
                    ?: throw IllegalArgumentException("checkpoint/create 缺少非空的 turnId")
                val label = params?.path("label")?.asText().orEmpty()
                val info = checkpointStore().create(CheckpointCreateInput(turnId, label))
                onLog("已记下回滚点 ${info.id}（${info.label}）")
                checkpointInfoJson(info)
            }
            "checkpoint/settle" -> {
                val checkpointId = params?.path("checkpointId")?.asText()?.takeIf { it.isNotBlank() }
                    ?: throw IllegalArgumentException("checkpoint/settle 缺少非空的 checkpointId")
                checkpointStore().settle(checkpointId)
                mapper.createObjectNode().put("ok", true)
            }
            "checkpoint/list" -> {
                val limit = params?.path("limit")?.asInt(20) ?: 20
                if (limit !in 1..200) throw IllegalArgumentException("checkpoint/list 的 limit 必须在 1..200")
                val items = checkpointStore().list(limit)
                mapper.createArrayNode().also { arr -> items.forEach { arr.add(checkpointInfoJson(it)) } }
            }
            "checkpoint/restore" -> {
                val checkpointId = params?.path("checkpointId")?.asText()?.takeIf { it.isNotBlank() }
                    ?: throw IllegalArgumentException("checkpoint/restore 缺少非空的 checkpointId")
                val strategy = params?.path("strategy")?.takeIf { !it.isMissingNode && !it.isNull }?.asText()
                    ?: "merge"
                if (strategy != "merge" && strategy != "hard") {
                    throw IllegalArgumentException("checkpoint/restore 的 strategy 只能是 merge 或 hard")
                }
                val res = checkpointStore().restore(checkpointId, strategy)
                onLog("回滚 ${checkpointId}：恢复 ${res.restored.size} 个，冲突 ${res.conflicts.size} 个")
                mapper.createObjectNode().apply {
                    put("ok", res.ok)
                    putArray("restored").also { arr -> res.restored.forEach { arr.add(it) } }
                    putArray("conflicts").also { arr ->
                        res.conflicts.forEach { c ->
                            arr.addObject().apply {
                                put("path", c.path)
                                put("ours", c.ours)
                                put("theirs", c.theirs)
                            }
                        }
                    }
                }
            }
            else -> throw UnsupportedOperationException("尚未实现编辑器操作: $op")
        }
    }

    private fun checkpointStore(): CheckpointStore {
        val root = runCatching { editor.workspaceRoot().canonicalFile }
            .getOrElse { editor.workspaceRoot().absoluteFile }
        return checkpointStores.computeIfAbsent(root.path) {
            CheckpointStore(IdeCheckpointHost(editor, root))
        }
    }

    private fun checkpointInfoJson(info: CheckpointInfo): ObjectNode =
        mapper.createObjectNode().apply {
            put("id", info.id)
            put("turnId", info.turnId)
            put("createdAt", info.createdAt)
            put("label", info.label)
            put("filesChanged", info.filesChanged)
            put("added", info.added)
            put("removed", info.removed)
            put("settled", info.settled)
            put("before", info.before)
        }

    /**
     * `request/permission` 的落点：read 自动放行，其余弹原生审批框。
     *
     * 为什么要切 EDT：DialogWrapper 只能在 EDT 上建，而这条调用来自读帧线程。
     * 等真人最长 5 分钟由 Core 侧的 PermissionBroker 负责超时（超时即拒绝）。
     */
    private fun askPermission(params: JsonNode?): JsonNode {
        val requestId = params?.path("requestId")?.asText().orEmpty()
        if (params == null) return deny(requestId, "Core 没有下发审批请求参数")
        val risk = params.path("risk").asText("write")
        val forceAsk = params.path("forceAskReason").takeIf { !it.isNull }?.asText()

        // 读文件不该打断用户；但凡带了强制询问原因，一律照问（与 Core 的 ALWAYS_ASK 双重保障）
        if (ApprovalPolicy.autoApprove(risk, forceAsk)) {
            onLog("[perm] 自动放行 read: ${params.path("tool").asText()}")
            return approve(requestId)
        }

        val app = com.intellij.openapi.application.ApplicationManager.getApplication()
            ?: return deny(requestId, "当前环境没有 IDE 应用实例，无法询问用户")

        var choice: ApprovalChoice? = null
        var failure: Throwable? = null
        val run = Runnable {
            try {
                choice = ApprovalDialog(projectFor(), params).ask()
            } catch (t: Throwable) {
                failure = t
            }
        }
        if (app.isDispatchThread) run.run() else app.invokeAndWait(run)
        failure?.let { throw it }

        return when (val c = choice ?: ApprovalChoice.Deny("审批没有产生结论")) {
            is ApprovalChoice.ApproveOne -> {
                onLog("[perm] 用户允许一次: $risk")
                approve(requestId)
            }

            is ApprovalChoice.ApproveTurn -> {
                onLog("[perm] 用户允许本轮同类操作: $risk")
                mapper.createObjectNode().apply {
                    put("requestId", requestId)
                    put("decision", "approveTurn")
                }
            }

            is ApprovalChoice.Edit -> {
                val edited = try {
                    mapper.readTree(c.argsJson)
                } catch (e: Exception) {
                    return deny(requestId, "改后的参数不是合法 JSON，已按拒绝处理")
                }
                if (!edited.isObject) return deny(requestId, "改后的参数不是 JSON 对象，已按拒绝处理")
                onLog("[perm] 用户改参数后放行: $risk")
                mapper.createObjectNode().apply {
                    put("requestId", requestId)
                    put("decision", "edit")
                    set<JsonNode>("args", edited)
                }
            }

            is ApprovalChoice.Deny -> {
                onLog("[perm] 用户拒绝: ${c.reason}")
                deny(requestId, c.reason)
            }
        }
    }

    private fun projectFor(): com.intellij.openapi.project.Project? =
        com.intellij.openapi.project.ProjectManager.getInstanceIfCreated()
            ?.openProjects?.firstOrNull()

    private fun approve(requestId: String): JsonNode = mapper.createObjectNode().apply {
        put("requestId", requestId)
        put("decision", "approve")
    }

    private fun deny(requestId: String, reason: String): JsonNode = mapper.createObjectNode().apply {
        put("requestId", requestId)
        put("decision", "deny")
        put("reason", reason)
    }

    private fun respondResult(id: JsonNode, result: JsonNode) {
        val proc = process ?: return
        val msg = mapper.createObjectNode().apply {
            put("jsonrpc", "2.0")
            set<JsonNode>("id", id)
            set<JsonNode>("result", result)
        }
        write(proc, msg)
    }

    private fun respondError(id: JsonNode, code: Int, message: String) {
        val proc = process ?: return
        val msg = mapper.createObjectNode().apply {
            put("jsonrpc", "2.0")
            set<JsonNode>("id", id)
            putObject("error").apply {
                put("code", code)
                put("message", message)
            }
        }
        write(proc, msg)
    }

    companion object {
        /** 插件 id，必须与 plugin.xml 里的 <id> 一致。 */
        private const val PLUGIN_ID = "dev.vibecoding"

        const val PROTOCOL_VERSION = "0.1.0"

        /** 协议规定范围 1..50；超了直接报错，别静默截断让 Core 以为查全了 */
        private const val MAX_DIAGNOSTIC_PATHS = 50

        /** 与协议默认值一致（TerminalResult 的 timeoutMs 默认 120s） */
        private const val DEFAULT_TERMINAL_TIMEOUT_MS = 120_000L

        /** 上限 10 分钟：再长就该让 Agent 拆成多条命令，避免单条命令长期占用唯一的终端 worker */
        private const val MAX_TERMINAL_TIMEOUT_MS = 600_000L

        /** 与协议默认值一致（默认 64KiB） */
        private const val DEFAULT_MAX_OUTPUT_BYTES = 65_536L

        /** 1MiB：超过这个量级本来就该写文件再看，硬扛只会吃内存 */
        private const val MAX_MAX_OUTPUT_BYTES = 1_048_576L

        /**
         * 壳自己的版本。以前这里是手写的 "0.0.1"，产品版本改到 0.1.0 后它悄悄漂了——
         * 声明成一个常量并纳入 `pnpm check:version`，才不会继续漂。
         */
        const val CLIENT_VERSION = "0.1.0"

        /**
         * 平台串必须与协议枚举一致。
         * Remote Development 场景下这里的 os/arch 指的是**远端**（插件跑在 host 上），
         * 这正是实际需要的语义。
         */
        fun detectPlatform(): String {
            val os = System.getProperty("os.name").lowercase()
            val arch = System.getProperty("os.arch").lowercase()
            val isArm = arch.contains("aarch64") || arch.contains("arm64")
            return when {
                os.contains("mac") && isArm -> "darwin-arm64"
                os.contains("mac") -> "darwin-x64"
                os.contains("win") -> "win32-x64"
                isArm -> "linux-arm64"
                else -> "linux-x64"
            }
        }

        fun resolveBinary(platform: String): File? {
            val exe = if (platform.startsWith("win32")) ".exe" else ""
            val name = "vibecoding-core-$platform$exe"

            System.getProperty("vibecoding.corePath")?.takeIf { it.isNotBlank() }?.let {
                val f = File(it)
                if (f.isFile) return f
            }
            System.getenv("VIBECODING_CORE_PATH")?.takeIf { it.isNotBlank() }?.let {
                val f = File(it)
                if (f.isFile) return f
            }

            // 1) 插件自带 bin/（安装形态：Core 与插件一起分发）
            pluginRoot()?.let { root ->
                val fromPlugin = File(root, "bin/$name")
                if (fromPlugin.isFile) return fromPlugin

                // 2) 开发期：monorepo 的 dist/core/（从插件目录回溯三级到仓库根）
                val fromRepo = File(root, "../../../dist/core/$name").canonicalFile
                if (fromRepo.isFile) return fromRepo
            }

            return null
        }

        /**
         * 把 [resolveBinary] 的查找过程逐条摊开，用于失败提示。
         *
         * 为什么要这个：安装形态下用户看不到任何日志，一句「找不到 Core」无法区分
         * 是「插件根本不知道自己装在哪」「bin/ 没被打进包」还是「平台名不匹配」。
         * 直接列出每个候选路径和存在与否，用户复制回来就能定位。
         */
        fun explainBinaryLookup(platform: String): List<String> {
            val exe = if (platform.startsWith("win32")) ".exe" else ""
            val name = "vibecoding-core-$platform$exe"
            val out = mutableListOf<String>()

            fun mark(f: File) = "${f.absolutePath}（${if (f.isFile) "存在" else "不存在"}）"

            val prop = System.getProperty("vibecoding.corePath")
            out += if (prop.isNullOrBlank()) "-Dvibecoding.corePath 未设置" else "corePath = ${mark(File(prop))}"
            val env = System.getenv("VIBECODING_CORE_PATH")
            out += if (env.isNullOrBlank()) "VIBECODING_CORE_PATH 未设置" else "env = ${mark(File(env))}"

            val (root, trail) = locatePluginRoot()
            if (root == null) {
                out += "未能确定插件根目录，定位路线："
                trail.forEach { out += "    · $it" }
            } else {
                out += "插件根目录 = ${root.absolutePath}"
                out += "  bin/ = ${mark(File(root, "bin/$name"))}"
                out += "  仓库 = ${mark(File(root, "../../../dist/core/$name").canonicalFile)}"
            }
            out += "当前平台标识 = $platform（期望文件名 $name）"
            return out
        }

        /**
         * 插件根目录。
         *
         * 不能写死 `<plugins>/vibecoding`：安装目录名取自**构建工件的名字**
         * （`buildPlugin` 产物是 `vibecoding-jetbrains/`，来自工程目录名），
         * 与 `pluginName` 无关。写死会导致插件内 `bin/` 与 monorepo 回退两条路径
         * 同时落空 —— 表现就是面板报「找不到 Core 可执行文件」，但二进制其实就在旁边的
         * `dist/core/` 里。
         *
         * 可靠做法是从**自身 jar 的位置**反推：`<plugins>/<任意目录名>/lib/<x>.jar` → 上两级。
         */
        private fun pluginRoot(): File? = locatePluginRoot().first

        /**
         * 定位本插件的安装根目录，并**记录每条路线的结果**。
         *
         * 依次尝试四条路线，第一条命中即返回：
         *  1. 系统属性 `vibecoding.pluginPath`（人工覆盖，用于排查）；
         *  2. 问 IDE 自己（`PluginManagerCore`，官方入口，最可靠）；
         *  3. 从自身 jar 位置反推（`<plugins>/<目录>/lib/<x>.jar` → 上两级）；
         *  4. 扫 `<plugins>` 目录，找 lib/ 里有本插件 jar 或 bin/ 里有 Core 的那一层。
         *
         * 为什么不写死目录名：安装目录名来自**构建工件名**（`buildPlugin` 产物是
         * `vibecoding-jetbrains/`，取自工程目录名），与 `pluginName` 无关；写死
         * `<plugins>/vibecoding` 会让插件内 `bin/` 与 monorepo 回退两条路径同时落空。
         *
         * 更重要的是：**找不到就返回 null，绝不猜一个"看起来合理"的路径**。
         * 之前的兜底直接返回 `File(pluginsDir, "vibecoding")`，于是错误提示里出现了
         * 一个根本不存在的目录，把"四条路线全失败"伪装成"目录名不匹配"，
         * 用户为此多跑了两轮安装。
         */
        private fun locatePluginRoot(): Pair<File?, List<String>> {
            val trail = mutableListOf<String>()

            // 1) 人工覆盖
            val prop = System.getProperty("vibecoding.pluginPath")
            if (prop.isNullOrBlank()) {
                trail += "pluginPath 属性未设置"
            } else {
                val f = File(prop)
                if (f.isDirectory) {
                    trail += "pluginPath 属性 → ${f.absolutePath}"
                    return f to trail
                }
                trail += "pluginPath 属性不是目录：$prop"
            }

            // 2) 问 IDE 要本插件的安装路径
            idePluginPath()?.let {
                trail += "IDE 插件描述符 → ${it.absolutePath}"
                return it to trail
            } ?: run { trail += "IDE 插件描述符查询失败（API 不可用或未找到 $PLUGIN_ID）" }

            // 3) 自身 jar 反推
            classJar()?.let { jar ->
                val root = jar.parentFile?.parentFile
                if (root != null && root.isDirectory) {
                    trail += "自身 jar 反推 → ${root.absolutePath}"
                    return root to trail
                }
                trail += "自身 jar 反推失败（上两级不是目录）：${jar.absolutePath}"
            } ?: run { trail += "取不到自身 jar 位置（protectionDomain 为空）" }

            // 4) 扫 plugins 目录认自家包
            pluginsDir()?.let { dir ->
                dir.listFiles()?.sortedBy { it.name }?.forEach { child ->
                    val hasJar = File(child, "lib").listFiles()
                        ?.any { it.name.startsWith("vibecoding-jetbrains") && it.name.endsWith(".jar") } == true
                    val hasBin = File(child, "bin").listFiles()
                        ?.any { it.name.startsWith("vibecoding-core-") } == true
                    if (hasJar || hasBin) {
                        trail += "扫描 plugins 目录命中 → ${child.absolutePath}"
                        return child to trail
                    }
                }
                trail += "扫描 ${dir.absolutePath} 未找到含 vibecoding 包的目录"
            } ?: run { trail += "取不到 plugins 目录（PathManager 反射失败）" }

            return null to trail
        }

        private fun idePluginPath(): File? = try {
            val core = Class.forName("com.intellij.ide.plugins.PluginManagerCore")
            val pluginIdCls = Class.forName("com.intellij.openapi.extensions.PluginId")
            var desc: Any? = null

            // 老版本入口：PluginManagerCore.getPlugin(PluginId)
            val id = pluginIdCls.getMethod("getId", String::class.java).invoke(null, PLUGIN_ID)
            core.methods.firstOrNull { it.name == "getPlugin" && it.parameterCount == 1 }
                ?.let { desc = runCatching { it.invoke(null, id) }.getOrNull() }

            // 新版本可能没有 getPlugin，退到 getLoadedPlugins() 按 id 过滤
            if (desc == null) {
                core.methods.firstOrNull { it.name == "getLoadedPlugins" && it.parameterCount == 0 }
                    ?.let { m ->
                        (runCatching { m.invoke(null) }.getOrNull() as? List<*>)?.forEach { d ->
                            if (d == null || desc != null) return@forEach
                            val pid = runCatching {
                                d.javaClass.methods.firstOrNull { it.name == "getPluginId" }?.invoke(d)
                            }.getOrNull()
                            val idStr = pid?.let {
                                runCatching {
                                    it.javaClass.methods.firstOrNull { mm -> mm.name == "getIdString" }?.invoke(it)
                                }.getOrNull()?.toString() ?: it.toString()
                            }
                            if (idStr == PLUGIN_ID) desc = d
                        }
                    }
            }

            val path = desc?.let { d ->
                runCatching {
                    d.javaClass.methods.firstOrNull { it.name == "getPluginPath" && it.parameterCount == 0 }?.invoke(d)
                }.getOrNull() as? File
            }
            path?.takeIf { it.isDirectory }
        } catch (_: Throwable) {
            null
        }

        /** 自身 class 文件的容器（安装形态下就是插件 jar）。 */
        private fun classJar(): File? = try {
            val src = CoreConnection::class.java.protectionDomain?.codeSource?.location
            val f = src?.let { File(it.toURI()) }
            if (f != null && f.isFile) f else null
        } catch (_: Throwable) {
            null
        }

        /** `<IDE 配置>/plugins`，只用来做最后一条扫描路线。 */
        private fun pluginsDir(): File? = try {
            val cls = Class.forName("com.intellij.openapi.application.PathManager")
            val p = cls.getMethod("getPluginsPath").invoke(null) as? String
            val f = p?.let { File(it) }
            if (f != null && f.isDirectory) f else null
        } catch (_: Throwable) {
            null
        }

    }
}