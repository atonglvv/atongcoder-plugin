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

    /** 启动 Core 并完成握手。返回 null 表示成功，否则返回给用户看的错误文案。 */
    fun start(workspaceRoots: List<String>, platform: String): String? {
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
                put("clientVersion", "0.0.1")
                put("platform", platform)
                putArray("workspaceRoots").also { arr -> workspaceRoots.forEach { arr.add(it) } }
            }
            putObject("capabilities").apply {
                put("diffPreview", true)
                put("terminal", true)
                put("diagnostics", true)
                put("psiAwareEdit", true) // JetBrains 独有能力：结构化改写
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
            else -> throw UnsupportedOperationException("M0 尚未实现编辑器操作: $op")
        }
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
        const val PROTOCOL_VERSION = "0.1.0"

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

            val root = pluginRoot()
            if (root == null) {
                out += "未能确定插件根目录（jar 位置反推与 PathManager 兜底都失败）"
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
        private fun pluginRoot(): File? {
            System.getProperty("vibecoding.pluginPath")?.takeIf { it.isNotBlank() }?.let {
                val f = File(it)
                if (f.isDirectory) return f
            }

            // 从本类所在 jar 反推：…/lib/vibecoding-jetbrains-0.0.1.jar → …（插件根）
            try {
                val src = CoreConnection::class.java.protectionDomain?.codeSource?.location
                if (src != null) {
                    val jar = File(src.toURI())
                    if (jar.isFile) {
                        val libDir = jar.parentFile
                        val root = libDir?.parentFile
                        if (root != null && root.isDirectory) return root
                    }
                }
            } catch (_: Throwable) {
                // 落到下面的兜底
            }

            // 兜底：逐个目录找含本插件 jar 的那一层，再不行就用约定名
            try {
                val cls = Class.forName("com.intellij.openapi.application.PathManager")
                val pluginsPath = cls.getMethod("getPluginsPath").invoke(null) as String
                val pluginsDir = File(pluginsPath)
                val marker = CoreConnection::class.java.protectionDomain?.codeSource?.location
                if (marker != null) {
                    val jarName = File(marker.toURI()).name
                    pluginsDir.listFiles()?.forEach { dir ->
                        if (File(dir, "lib/$jarName").isFile) return dir
                    }
                }
                return File(pluginsDir, "vibecoding")
            } catch (_: Throwable) {
                return null
            }
        }
    }
}