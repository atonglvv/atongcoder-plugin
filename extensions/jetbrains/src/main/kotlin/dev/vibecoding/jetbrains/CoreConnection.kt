package dev.vibecoding.jetbrains

import com.fasterxml.jackson.databind.JsonNode
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.databind.node.ObjectNode
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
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
) {
    private val mapper = ObjectMapper()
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

    /** 启动 Core 并完成握手。返回 null 表示成功，否则返回给用户看的错误文案。 */
    fun start(workspaceRoots: List<String>, platform: String): String? {
        this.workspaceRoots = workspaceRoots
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
                // 回滚点还没在 JetBrains 侧实现（没有影子仓库、也没有写入通道），
                // 如实声明 false：Core 会因此不假装本轮"可回滚"。
                put("checkpoint", false)
            }
        }

        return try {
            val result = request("initialize", params)
            coreVersion = result.path("coreVersion").asText("unknown")
            if (!result.path("compatible").asBoolean(false)) {
                result.path("message").asText("协议不兼容（Core 未给出原因）")
            } else {
                null
            }
        } catch (e: Exception) {
            "握手失败: ${e.message}"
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

    fun stop() {
        closed = true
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
            }
            return
        }

        // Core → 壳 的反向请求
        val idNode = node.get("id")
        when (method) {
            "request/editor" -> {
                val params = node.get("params")
                val op = params?.path("op")?.asText().orEmpty()
                try {
                    val result = handleEditorOp(op, params)
                    respondResult(idNode, result)
                } catch (e: Exception) {
                    respondError(idNode, -32001, e.message ?: "编辑器操作失败")
                }
            }
            "request/permission" -> {
                // M0：read 自动放行，其它一律拒绝并让用户在面板确认（M1 接真实审批 UI）
                val risk = node.get("params")?.path("risk")?.asText().orEmpty()
                val requestId = node.get("params")?.path("requestId")?.asText().orEmpty()
                val decision = mapper.createObjectNode().apply {
                    put("requestId", requestId)
                    if (risk == "read") {
                        put("decision", "approve")
                    } else {
                        put("decision", "deny")
                        put("reason", "M0 尚未实现 JetBrains 侧审批 UI")
                    }
                }
                respondResult(idNode, decision)
            }
            else -> respondError(idNode, -32601, "壳未实现 $method")
        }
    }

    /**
     * M0 只实现只读操作。
     * fs/write 必须走 PSI + WriteCommandAction 才能进入 undo 栈，M1 再做——
     * 在此之前宁可明确拒绝，也不要偷偷落盘破坏用户的撤销历史。
     */
    private fun handleEditorOp(op: String, params: JsonNode?): JsonNode {
        val path = params?.path("path")?.asText().orEmpty()
        return when (op) {
            "fs/stat" -> {
                val f = File(path)
                mapper.createObjectNode().apply {
                    put("exists", f.exists())
                    put("isFile", f.isFile)
                    put("isDirectory", f.isDirectory)
                    if (f.exists()) put("size", f.length())
                }
            }
            "fs/read" -> {
                val f = File(path)
                val text = f.readText()
                mapper.createObjectNode().apply {
                    put("text", text)
                    put("version", "sha256:${sha256(text)}")
                    put("eol", if (text.contains("\r\n")) "\r\n" else "\n")
                    put("fromBuffer", false)
                    put("truncated", false)
                }
            }
            "fs/list" -> {
                val depth = params?.path("depth")?.asInt(1) ?: 1
                val limit = params?.path("limit")?.asInt(200) ?: 200
                val includeHidden = params?.path("includeHidden")?.asBoolean(false) ?: false
                val r = FileOps.list(workspaceRoot(), path, depth, limit, includeHidden)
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
                val r = FileOps.search(workspaceRoot(), query, isRegex, caseSensitive, glob, maxResults)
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
            else -> throw UnsupportedOperationException("尚未实现编辑器操作: $op")
        }
    }

    private fun workspaceRoot(): File {
        val root = workspaceRoots.firstOrNull()
            ?: throw IllegalStateException("没有工作区根，无法列目录/检索")
        return File(root)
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

    private fun sha256(text: String): String {
        val digest = java.security.MessageDigest.getInstance("SHA-256")
        return digest.digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }

    companion object {
        /** 插件 id，必须与 plugin.xml 里的 <id> 一致。 */
        private const val PLUGIN_ID = "dev.vibecoding"

        const val PROTOCOL_VERSION = "0.1.0"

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