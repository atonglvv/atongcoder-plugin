package dev.vibecoding.jetbrains

import java.io.File
import java.nio.file.Paths

/**
 * 企业策略文件的 JetBrains 侧加载与校验。
 *
 * 规则必须与 packages/protocol/src/index.ts 的 Policy schema 一致；策略只收紧权限，
 * 不放宽敏感路径/终端逐条审批等既有硬规则。读取或校验失败一律返回错误，绝不当作"无策略"。
 */
data class PolicySpec(
    val version: Int = 1,
    val allowedModes: List<String>? = null,
    val allowedTools: List<String>? = null,
    val allowTerminal: Boolean? = null,
    val sensitivePaths: List<String>? = null,
)

class PolicyException(message: String) : Exception(message)

data class PolicyLocation(
    val path: String,
    val source: String,
    val explicit: Boolean,
)

data class PolicyRead(
    val text: String,
    val source: String,
    val path: String,
)

object PolicyFile {
    const val ENV = "VIBECODING_POLICY_FILE"
    const val WORKSPACE_PATH = ".vibecoding/policy.json"
    private const val MAX_BYTES = 1024L * 1024L

    fun locate(workspaceRoots: List<String>, env: Map<String, String> = System.getenv()): PolicyLocation? {
        val configured = env[ENV]?.trim().orEmpty()
        val root = workspaceRoots.firstOrNull()
        if (configured.isNotEmpty()) {
            val resolved = if (Paths.get(configured).isAbsolute) {
                Paths.get(configured).toAbsolutePath().normalize().toString()
            } else if (root != null) {
                Paths.get(root, configured).toAbsolutePath().normalize().toString()
            } else {
                configured
            }
            return PolicyLocation(resolved, "env:$ENV", true)
        }
        if (root == null) return null
        val path = Paths.get(root, WORKSPACE_PATH).toAbsolutePath().normalize().toString()
        return PolicyLocation(path, "workspace:$WORKSPACE_PATH", false)
    }

    /** 读取文件；没有默认工作区文件时返回 null。显式配置的文件缺失/不可读/过大都抛错。 */
    fun read(location: PolicyLocation?): PolicyRead? {
        if (location == null) return null
        val file = File(location.path)
        if (!file.exists()) {
            if (location.explicit) throw PolicyException("策略文件不存在：${location.path}")
            return null
        }
        if (!file.isFile) throw PolicyException("策略文件不是普通文件：${location.path}")
        if (file.length() > MAX_BYTES) throw PolicyException("策略文件超过 1 MiB 上限：${location.path}")
        val text = try {
            file.readText(Charsets.UTF_8)
        } catch (e: Exception) {
            throw PolicyException("无法读取策略文件 ${location.path}：${e.message}")
        }
        return PolicyRead(text, location.source, location.path)
    }
}

object PolicyParser {
    private val MODES = listOf("plan", "act", "yolo")
    private val TOOLS = listOf(
        "read_file", "list_dir", "search_files", "write_file",
        "find_symbol", "file_outline", "get_diagnostics", "run_terminal",
    )
    private val KEYS = setOf("version", "allowedModes", "allowedTools", "allowTerminal", "sensitivePaths")

    fun parse(raw: Map<*, *>): PolicySpec {
        val unknown = raw.keys.filterNot { it is String && it in KEYS }
        if (unknown.isNotEmpty()) throw PolicyException("策略包含未知字段：$unknown")
        if (raw["version"] != 1) throw PolicyException("策略 version 必须显式为 1")
        val modes = optionalStringList(raw["allowedModes"], "allowedModes", 1, 3)?.map {
            if (it !in MODES) throw PolicyException("allowedModes 含未知模式：$it")
            it
        }
        val tools = optionalStringList(raw["allowedTools"], "allowedTools", 1, Int.MAX_VALUE)?.map {
            if (it !in TOOLS) throw PolicyException("allowedTools 含未知工具：$it")
            it
        }
        val allowTerminal = when (val v = raw["allowTerminal"]) {
            null -> null
            is Boolean -> v
            else -> throw PolicyException("allowTerminal 必须是布尔值")
        }
        val sensitivePaths = optionalStringList(raw["sensitivePaths"], "sensitivePaths", 1, 200)?.map {
            val trimmed = it.trim()
            if (trimmed.isEmpty() || trimmed.length > 512) {
                throw PolicyException("sensitivePaths 每项长度必须为 1..512")
            }
            trimmed
        }
        return PolicySpec(
            version = 1,
            allowedModes = modes,
            allowedTools = tools,
            allowTerminal = allowTerminal,
            sensitivePaths = sensitivePaths,
        )
    }

    private fun optionalStringList(value: Any?, name: String, min: Int, max: Int): List<String>? {
        if (value == null) return null
        if (value !is List<*>) throw PolicyException("$name 必须是数组")
        if (value.size < min || value.size > max) throw PolicyException("$name 数量必须在 $min..$max")
        return value.map {
            if (it !is String) throw PolicyException("$name 只能包含字符串")
            it
        }
    }

    /** 生成传给 Core 的策略对象；省略的字段不写入，保持"未配置=不额外限制" */
    fun toMap(spec: PolicySpec): Map<String, Any> {
        val out = linkedMapOf<String, Any>("version" to spec.version)
        spec.allowedModes?.let { out["allowedModes"] = it }
        spec.allowedTools?.let { out["allowedTools"] = it }
        spec.allowTerminal?.let { out["allowTerminal"] = it }
        spec.sensitivePaths?.let { out["sensitivePaths"] = it }
        return out
    }
}
