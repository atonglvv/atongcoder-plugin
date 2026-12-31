package dev.vibecoding.jetbrains

import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

/**
 * 会话存档的落盘规则（纯文件逻辑，方便单测）。
 *
 * 位置由“[system]/vibecoding/sessions/[工作区哈希]/[key].json”组成：
 * 不同项目必须隔离，否则两个项目的 sess_1 会互相覆盖。
 * 写入先落临时文件再原子替换，避免进程被杀时留下半个 JSON。
 */
object SessionFiles {
    private val KEY = Regex("^[A-Za-z0-9._-]+$")

    fun scopeId(workspaceRoots: List<String>): String {
        if (workspaceRoots.isEmpty()) throw IllegalArgumentException("没有工作区根，无法定位会话存档")
        val canonical = workspaceRoots.map { root ->
            runCatching { File(root).canonicalFile }.getOrElse { File(root).absoluteFile }.path
        }.sorted().joinToString("\n")
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(canonical.toByteArray(StandardCharsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }.take(16)
    }

    fun file(baseDir: File, workspaceRoots: List<String>, key: String): File {
        if (key.isEmpty() || key.length > 200 || !KEY.matches(key)) throw IllegalArgumentException("非法存档 key: $key")
        return File(File(baseDir, scopeId(workspaceRoots)), "$key.json")
    }

    fun read(file: File): String? =
        if (file.isFile) file.readText(StandardCharsets.UTF_8) else null

    fun write(file: File, content: String) {
        val dir = file.parentFile ?: throw IllegalArgumentException("存档路径没有父目录: ${file.path}")
        dir.mkdirs()
        if (!dir.isDirectory) throw IllegalStateException("无法创建会话存档目录: ${dir.path}")
        val temp = File(dir, "${file.name}.${ProcessHandle.current().pid()}.tmp")
        try {
            temp.writeText(content, StandardCharsets.UTF_8)
            try {
                Files.move(
                    temp.toPath(),
                    file.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: AtomicMoveNotSupportedException) {
                Files.move(temp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } finally {
            if (temp.exists()) temp.delete()
        }
    }
}
