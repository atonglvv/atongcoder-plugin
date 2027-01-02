package dev.vibecoding.jetbrains

import java.io.File
import java.time.Instant

/**
 * JetBrains 侧的回滚点（影子 git 仓库）。
 *
 * 逻辑与 `extensions/vscode/src/checkpoints.ts` 对齐，但必须多做一件事：
 * JetBrains 的 `fs/write` 只改内存里的 Document（进 undo 栈，不一定保存），
 * 所以快照不能只 `git add` 磁盘——那会把 Agent 的改动整个漏掉。
 * 这里由 [CheckpointHost.bufferedOverrides] 把未保存的缓冲区内容覆盖进
 * 影子仓库的 index；回滚也走 [CheckpointHost.writeWorkingFile] 回到 IDE，
 * 已打开的文件仍然进 undo 栈，而不是绕过 IDE 直接改磁盘。
 *
 * 影子仓库始终在 IDE 系统目录下（`vibecoding/checkpoints/<hash>`），
 * 不碰用户工作区的 `.git`，不在工作区里多放任何文件。
 */
data class GitResult(
    val code: Int,
    val stdout: String,
    val stderr: String,
)

/** 一个未保存缓冲区对快照的覆盖；path 必须是相对工作区根、用 `/` 分隔。 */
data class BufferOverride(
    val path: String,
    val content: String,
    val mode: String = "100644",
)

data class CheckpointCreateInput(
    val turnId: String,
    val label: String,
)

data class CheckpointInfo(
    val id: String,
    val turnId: String,
    val createdAt: String,
    val label: String,
    val filesChanged: Int,
    val added: Int,
    val removed: Int,
    val settled: Boolean,
    val before: String,
)

data class CheckpointConflict(
    val path: String,
    val ours: String,
    val theirs: String,
)

data class CheckpointRestoreResult(
    val ok: Boolean,
    val restored: List<String>,
    val conflicts: List<CheckpointConflict>,
)

interface CheckpointHost {
    val gitDir: File
    val workTree: File

    /** 建好影子仓库（幂等） */
    fun ensureGitDir()

    /** 跑一条 git 命令；stdin 只在 hash-object 等需要输入的场合使用。 */
    fun runGit(
        args: List<String>,
        env: Map<String, String> = emptyMap(),
        stdin: String? = null,
    ): GitResult

    /** 未保存缓冲区的内容；快照时覆盖同名磁盘文件 */
    fun bufferedOverrides(): List<BufferOverride>

    /** 读工作区现况（缓冲区优先；不存在返回 null） */
    fun readWorkingFile(path: String): String?

    /** 回滚写回：content=null 表示删除；已打开的文件必须走 IDE undo 栈 */
    fun writeWorkingFile(path: String, content: String?)
}

private const val EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
private const val BEFORE_PREFIX = "refs/vibecoding/before/"
private const val AFTER_PREFIX = "refs/vibecoding/after/"

private val IDENTITY = mapOf(
    "GIT_AUTHOR_NAME" to "vibecoding",
    "GIT_AUTHOR_EMAIL" to "checkpoint@vibecoding.local",
    "GIT_COMMITTER_NAME" to "vibecoding",
    "GIT_COMMITTER_EMAIL" to "checkpoint@vibecoding.local",
)

private val EXCLUDES = listOf(":(exclude).vibecoding") +
    SensitivePaths.checkpointGlobs().map { ":(exclude,glob)$it" }

class CheckpointStore(private val host: CheckpointHost) {

    private fun baseArgs(): List<String> =
        listOf("--git-dir", host.gitDir.path, "--work-tree", host.workTree.path)

    private fun git(
        args: List<String>,
        env: Map<String, String> = emptyMap(),
        stdin: String? = null,
    ): String {
        val res = host.runGit(baseArgs() + args, env, stdin)
        if (res.code != 0) {
            val detail = (res.stderr.ifBlank { res.stdout }).trim()
            throw IllegalStateException("git ${args.firstOrNull().orEmpty()} 失败（code ${res.code}）：$detail")
        }
        return res.stdout
    }

    /**
     * 影子仓库若落在工作区内（系统目录被配置到工作区里时），必须排除它自己；
     * 否则 `git add -A` 会把 index 等自己的元数据吞进快照。
     */
    private fun excludes(): List<String> {
        val gitDir = host.gitDir.path.replace('\\', '/').trimEnd('/')
        val workTree = host.workTree.path.replace('\\', '/').trimEnd('/')
        if (gitDir == workTree) return EXCLUDES
        if (gitDir.startsWith("$workTree/")) {
            return EXCLUDES + ":(exclude)${gitDir.removePrefix("$workTree/")}"
        }
        return EXCLUDES
    }

    /** 把当前可见工作区状态做成一个提交，并挂到 refs/... 下 */
    private fun snapshot(refName: String, message: String): String {
        git(listOf("add", "-A", "--") + excludes())
        for (override in host.bufferedOverrides()) {
            val path = override.path.replace('\\', '/').trimStart('/')
            if (path.isEmpty() || SensitivePaths.isSensitive(path)) continue
            val mode = if (override.mode == "100755") "100755" else "100644"
            val sha = git(listOf("hash-object", "-w", "--stdin"), stdin = override.content).trim()
            git(listOf("update-index", "--add", "--cacheinfo", "$mode,$sha,$path"))
        }
        val tree = git(listOf("write-tree")).trim()
        val sha = git(listOf("commit-tree", tree, "-m", message), env = IDENTITY).trim()
        git(listOf("update-ref", refName, sha))
        return sha
    }

    fun create(input: CheckpointCreateInput): CheckpointInfo {
        host.ensureGitDir()
        val id = "${input.turnId}-${System.currentTimeMillis()}"
        val label = input.label.ifBlank { "turn ${input.turnId}" }
        val sha = snapshot("$BEFORE_PREFIX$id", label)
        return CheckpointInfo(
            id = id,
            turnId = input.turnId,
            createdAt = Instant.now().toString(),
            label = label,
            filesChanged = 0,
            added = 0,
            removed = 0,
            settled = false,
            before = sha,
        )
    }

    fun settle(checkpointId: String) {
        host.ensureGitDir()
        if (resolve("$BEFORE_PREFIX$checkpointId") == null) {
            throw IllegalStateException("没有这个 checkpoint：$checkpointId")
        }
        if (resolve("$AFTER_PREFIX$checkpointId") != null) return
        snapshot("$AFTER_PREFIX$checkpointId", "after $checkpointId")
    }

    fun list(limit: Int): List<CheckpointInfo> {
        host.ensureGitDir()
        val out = git(listOf("for-each-ref", "--format=%(objectname) %(refname)", "$BEFORE_PREFIX*"))
        val entries = out.lineSequence()
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .mapNotNull { line ->
                val sp = line.indexOf(' ')
                if (sp <= 0) return@mapNotNull null
                val ref = line.substring(sp + 1)
                val id = ref.removePrefix(BEFORE_PREFIX)
                if (id.isEmpty() || id == ref) return@mapNotNull null
                Triple(line.substring(0, sp), ref, id)
            }
            .sortedByDescending { it.third.substringAfterLast('-').toLongOrNull() ?: 0L }
            .toList()

        val items = mutableListOf<CheckpointInfo>()
        for ((sha, _, id) in entries.take(limit.coerceAtLeast(0))) {
            val after = resolve("$AFTER_PREFIX$id")
            val stats = if (after != null) numstat(sha, after) else Triple(0, 0, 0)
            items += CheckpointInfo(
                id = id,
                turnId = id.replace(Regex("-\\d+$"), ""),
                createdAt = commitDate(sha) ?: Instant.EPOCH.toString(),
                label = git(listOf("show", "-s", "--format=%s", sha)).trim(),
                filesChanged = stats.first,
                added = stats.second,
                removed = stats.third,
                settled = after != null,
                before = sha,
            )
        }
        return items
    }

    /**
     * 回滚到 `before` 那一刻。两条硬规则与 VS Code 侧一致：
     *   ① 只动 before→after 涉及的文件；
     *   ② merge 下当前内容 ≠ after 的文件进 conflicts、**不覆盖**；只有 hard 才覆盖。
     */
    fun restore(checkpointId: String, strategy: String): CheckpointRestoreResult {
        host.ensureGitDir()
        val before = resolve("$BEFORE_PREFIX$checkpointId")
            ?: throw IllegalStateException("没有这个 checkpoint：$checkpointId")
        val after = resolve("$AFTER_PREFIX$checkpointId")

        val diffText = if (after != null) {
            git(listOf("diff", "--numstat", before, after))
        } else {
            git(listOf("diff", "--numstat", before))
        }
        val changed = mutableListOf<String>()
        val binary = mutableSetOf<String>()
        for (line in diffText.lineSequence()) {
            if (line.isBlank()) continue
            val parts = line.split('\t', limit = 3)
            if (parts.size < 3) continue
            val path = parts[2]
            // 旧快照可能录过敏感文件：回滚也绝不读写它们
            if (path.isEmpty() || SensitivePaths.isSensitive(path)) continue
            if (parts[0] == "-" || parts[1] == "-") binary += path else changed += path
        }
        if (changed.isEmpty() && binary.isEmpty()) {
            return CheckpointRestoreResult(true, emptyList(), emptyList())
        }

        val conflicts = mutableListOf<CheckpointConflict>()
        val toRestore = mutableListOf<String>()
        for (path in binary) {
            // 文本 String 通道恢复二进制会把文件写坏；宁可报冲突让用户自己处理，也绝不破坏文件。
            conflicts += CheckpointConflict(path, "<二进制文件>", "<回滚点不直接恢复二进制文件>")
        }
        for (path in changed) {
            val theirs = showFile(before, path)
            val ours = host.readWorkingFile(path)
            val afterContent = if (after != null) showFileOrNull(after, path) else null
            val untouched = after != null && ours == afterContent
            if (strategy == "merge" && !untouched) {
                if (ours == theirs) continue // 已经在目标状态，不用动
                conflicts += CheckpointConflict(path, ours ?: "", theirs)
                continue
            }
            toRestore += path
        }

        for (path in toRestore) {
            val content = showFileOrNull(before, path)
            host.writeWorkingFile(path, content)
        }
        return CheckpointRestoreResult(true, toRestore, conflicts)
    }

    private fun resolve(ref: String): String? {
        val res = host.runGit(baseArgs() + listOf("rev-parse", "--verify", "-q", ref))
        return if (res.code == 0) res.stdout.trim() else null
    }

    private fun commitDate(commit: String): String? {
        val res = host.runGit(baseArgs() + listOf("show", "-s", "--format=%cI", commit))
        return if (res.code == 0) res.stdout.trim() else null
    }

    private fun showFile(commit: String, path: String): String =
        showFileOrNull(commit, path) ?: ""

    private fun showFileOrNull(commit: String, path: String): String? {
        val res = host.runGit(baseArgs() + listOf("show", "$commit:$path"))
        return if (res.code == 0) res.stdout else null
    }

    /** `--numstat` 汇总：返回（文件数, 增行, 删行） */
    private fun numstat(from: String, to: String): Triple<Int, Int, Int> {
        val out = git(listOf("diff", "--numstat", from.ifBlank { EMPTY_TREE }, to))
        var files = 0
        var added = 0
        var removed = 0
        for (line in out.lineSequence()) {
            val parts = line.split('\t')
            if (parts.size < 2) continue
            files += 1
            added += parts[0].toIntOrNull() ?: 0
            removed += parts[1].toIntOrNull() ?: 0
        }
        return Triple(files, added, removed)
    }
}