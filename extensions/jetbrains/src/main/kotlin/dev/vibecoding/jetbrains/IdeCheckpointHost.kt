package dev.vibecoding.jetbrains

import com.intellij.openapi.application.PathManager
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.charset.StandardCharsets
import java.security.MessageDigest

/**
 * 回滚点在生产 JetBrains 里的宿主：影子仓库放 IDE 系统目录（不碰用户 `.git`），
 * 未保存缓冲区通过 [EditorGateway.unsavedOverrides] 进快照，回滚写回通过
 * [EditorGateway.restoreWorkingFile] 进 IDE。
 */
class IdeCheckpointHost(
    private val editor: EditorGateway,
    override val workTree: File,
) : CheckpointHost {
    override val gitDir: File = shadowGitDir(workTree)

    override fun ensureGitDir() {
        if (File(gitDir, "HEAD").isFile) return
        gitDir.mkdirs()
        val init = runGit(listOf("init", "--bare", "-q", gitDir.path))
        if (init.code != 0) throw IllegalStateException("初始化回滚点仓库失败：${init.stderr.trim()}")
        // 路径含中文时不能加引号转义，否则 diff 出来的路径无法对应工作区文件
        val cfg = runGit(listOf("--git-dir", gitDir.path, "config", "core.quotepath", "false"))
        if (cfg.code != 0) throw IllegalStateException("配置回滚点仓库失败：${cfg.stderr.trim()}")
        val crlf = runGit(listOf("--git-dir", gitDir.path, "config", "core.autocrlf", "false"))
        if (crlf.code != 0) throw IllegalStateException("配置回滚点仓库失败：${crlf.stderr.trim()}")
    }

    override fun runGit(
        args: List<String>,
        env: Map<String, String>,
        stdin: String?,
    ): GitResult {
        return try {
            val pb = ProcessBuilder(listOf("git") + args)
            pb.directory(workTree)
            pb.environment().putAll(env)
            val p = pb.start()
            val outBuf = ByteArrayOutputStream()
            val errBuf = ByteArrayOutputStream()
            val outThread = Thread({
                p.inputStream.use { it.copyTo(outBuf) }
            }, "vibecoding-checkpoint-git-out").apply { isDaemon = true; start() }
            val errThread = Thread({
                p.errorStream.use { it.copyTo(errBuf) }
            }, "vibecoding-checkpoint-git-err").apply { isDaemon = true; start() }
            if (stdin != null) {
                p.outputStream.use { it.write(stdin.toByteArray(StandardCharsets.UTF_8)) }
            } else {
                p.outputStream.close()
            }
            val code = p.waitFor()
            outThread.join()
            errThread.join()
            GitResult(
                code,
                outBuf.toString(StandardCharsets.UTF_8),
                errBuf.toString(StandardCharsets.UTF_8),
            )
        } catch (e: Throwable) {
            GitResult(127, "", e.message ?: "无法启动 git")
        }
    }

    override fun bufferedOverrides(): List<BufferOverride> = editor.unsavedOverrides()

    override fun readWorkingFile(path: String): String? = editor.readWorkingContent(path)

    override fun writeWorkingFile(path: String, content: String?) = editor.restoreWorkingFile(path, content)

    companion object {
        /** 影子仓库路径只由工作区路径决定，跨 IDE 重启保持一致。 */
        fun shadowGitDir(workTree: File): File {
            val root = runCatching { workTree.canonicalFile }.getOrElse { workTree.absoluteFile }
            val digest = MessageDigest.getInstance("SHA-256")
                .digest(root.path.toByteArray(StandardCharsets.UTF_8))
            val hex = digest.joinToString("") { "%02x".format(it) }.take(16)
            return File(PathManager.getSystemPath(), "vibecoding/checkpoints/$hex")
        }
    }
}
