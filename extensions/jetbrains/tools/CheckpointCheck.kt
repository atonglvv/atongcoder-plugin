package dev.vibecoding.jetbrains

import java.io.File
import java.nio.charset.StandardCharsets
import kotlin.io.path.createTempDirectory

/**
 * CheckpointStore 的验收：不需要 IDE，但用**真实 git** 跑影子仓库。
 *
 * 覆盖的是回滚的正确性底线：建快照、补拍 after、只回滚 Agent 动过的文件、
 * 用户手改过就报冲突不覆盖、hard 才覆盖、新建/删除文件能回去，
 * 以及 JetBrains 特有的“未保存缓冲区要进快照”。
 * 由 `scripts/check-checkpoints.sh` 执行。
 */
private var failures = 0

private fun check(name: String, block: () -> Unit) {
    try {
        block()
        println("  ✓ $name")
    } catch (e: Throwable) {
        failures += 1
        println("  ✗ $name：${e.message}")
    }
}

private fun assertEquals(expected: Any?, actual: Any?, label: String) {
    if (expected != actual) throw AssertionError("$label 期望 $expected，实际 $actual")
}

private fun assertTrue(condition: Boolean, label: String) {
    if (!condition) throw AssertionError(label)
}

private fun assertThrows(label: String, block: () -> Unit) {
    try {
        block()
    } catch (_: Throwable) {
        return
    }
    throw AssertionError("$label 期望抛异常，但没有")
}

/** 测试用宿主：磁盘 + 一个模拟“已打开未保存缓冲区”的 map。 */
private class TestHost(val root: File, override val gitDir: File) : CheckpointHost {
    override val workTree: File = root
    val buffers = linkedMapOf<String, String>()

    fun writeDisk(path: String, text: String) {
        val f = File(root, path)
        f.parentFile?.mkdirs()
        f.writeText(text, StandardCharsets.UTF_8)
    }

    fun openBuffer(path: String, text: String) {
        buffers[path] = text
    }

    override fun ensureGitDir() {
        if (File(gitDir, "HEAD").isFile) return
        gitDir.mkdirs()
        checkGit(listOf("init", "--bare", "-q", gitDir.path), emptyMap())
        checkGit(listOf("--git-dir", gitDir.path, "config", "core.autocrlf", "false"), emptyMap())
    }

    private fun checkGit(args: List<String>, env: Map<String, String>): String {
        val res = runGit(args, env)
        if (res.code != 0) throw AssertionError("git ${args.joinToString(" ")} 失败：${res.stderr}")
        return res.stdout
    }

    override fun runGit(
        args: List<String>,
        env: Map<String, String>,
        stdin: String?,
    ): GitResult {
        return try {
            val pb = ProcessBuilder(listOf("git") + args)
            pb.directory(root)
            pb.environment().putAll(env)
            val p = pb.start()
            if (stdin != null) {
                p.outputStream.use { it.write(stdin.toByteArray(StandardCharsets.UTF_8)) }
            } else {
                p.outputStream.close()
            }
            val out = p.inputStream.readBytes().toString(StandardCharsets.UTF_8)
            val err = p.errorStream.readBytes().toString(StandardCharsets.UTF_8)
            GitResult(p.waitFor(), out, err)
        } catch (e: Throwable) {
            GitResult(127, "", e.message ?: "无法启动 git")
        }
    }

    override fun bufferedOverrides(): List<BufferOverride> =
        buffers.map { BufferOverride(it.key, it.value) }

    override fun readWorkingFile(path: String): String? {
        buffers[path]?.let { return it }
        val f = File(root, path)
        return if (f.isFile) f.readText(StandardCharsets.UTF_8) else null
    }

    override fun writeWorkingFile(path: String, content: String?) {
        if (path in buffers) {
            if (content == null) buffers.remove(path) else buffers[path] = content
            return
        }
        val f = File(root, path)
        if (content == null) {
            f.delete()
        } else {
            f.parentFile?.mkdirs()
            f.writeText(content, StandardCharsets.UTF_8)
        }
    }

    fun show(ref: String, path: String): String? {
        val res = runGit(
            listOf("--git-dir", gitDir.path, "--work-tree", root.path, "show", "$ref:$path"),
        )
        return if (res.code == 0) res.stdout else null
    }

    fun afterRef(id: String): String? {
        val res = runGit(
            listOf(
                "--git-dir", gitDir.path, "--work-tree", root.path,
                "rev-parse", "--verify", "-q", "refs/vibecoding/after/$id",
            ),
        )
        return if (res.code == 0) res.stdout.trim() else null
    }
}

private class Fixture(name: String) {
    val base: File = createTempDirectory("vibecoding-checkpoint-$name-").toFile()
    val root = File(base, "work").apply { mkdirs() }
    val host = TestHost(root, File(base, "shadow"))
    val store = CheckpointStore(host)

    fun close() {
        base.deleteRecursively()
    }
}

private inline fun withFixture(name: String, block: (Fixture) -> Unit) {
    val f = Fixture(name)
    try {
        block(f)
    } finally {
        f.close()
    }
}

private fun create(store: CheckpointStore, turnId: String = "T1", label: String = "turn test"): CheckpointInfo =
    store.create(CheckpointCreateInput(turnId, label))

fun main() {
    check("敏感文件不进快照（含未保存缓冲区），旧快照也不回滚它们") {
        withFixture("sensitive") { f ->
            f.host.writeDisk(".env", "SECRET=disk\n")
            f.host.writeDisk(".ssh/id_rsa", "KEY\n")
            f.host.writeDisk("a.txt", "one\n")
            f.host.openBuffer(".env", "SECRET=buffer\n")
            val info = create(f.store)
            val ref = "refs/vibecoding/before/${info.id}"
            assertEquals(null, f.host.show(ref, ".env"), ".env 不应进入快照")
            assertEquals(null, f.host.show(ref, ".ssh/id_rsa"), ".ssh 不应进入快照")
            assertEquals("one\n", f.host.show(ref, "a.txt"), "普通文件仍应进入快照")

            // 模拟旧版本留下的、已经包含敏感文件的快照
            val base = listOf("--git-dir", f.host.gitDir.path, "--work-tree", f.root.path)
            val add = f.host.runGit(base + listOf("add", "-A", "--", "."), emptyMap(), null)
            assertTrue(add.code == 0, "旧快照 git add 失败：${add.stderr}")
            val tree = f.host.runGit(base + listOf("write-tree"), emptyMap(), null)
            assertTrue(tree.code == 0, "旧快照 write-tree 失败：${tree.stderr}")
            val commit = f.host.runGit(
                base + listOf("commit-tree", tree.stdout.trim(), "-m", "legacy"),
                mapOf(
                    "GIT_AUTHOR_NAME" to "vibecoding",
                    "GIT_AUTHOR_EMAIL" to "checkpoint@vibecoding.local",
                    "GIT_COMMITTER_NAME" to "vibecoding",
                    "GIT_COMMITTER_EMAIL" to "checkpoint@vibecoding.local",
                ),
                null,
            )
            assertTrue(commit.code == 0, "旧快照 commit-tree 失败：${commit.stderr}")
            val update = f.host.runGit(
                base + listOf("update-ref", "refs/vibecoding/before/legacy-1", commit.stdout.trim()),
                emptyMap(),
                null,
            )
            assertTrue(update.code == 0, "旧快照 update-ref 失败：${update.stderr}")

            f.host.writeDisk(".env", "SECRET=new\n")
            val res = f.store.restore("legacy-1", "hard")
            assertEquals(emptyList<String>(), res.restored, "敏感路径不应恢复")
            assertEquals(emptyList<String>(), res.conflicts.map { it.path }, "敏感路径不应出现在冲突")
            assertEquals("SECRET=new\n", File(f.root, ".env").readText(), "磁盘 .env 不应被改动")
            assertEquals("SECRET=buffer\n", f.host.readWorkingFile(".env"), "缓冲区 .env 不应被改动")
        }
    }

    check("create 建 before 快照并返回可列出的 checkpoint") {
        withFixture("create") { f ->
            f.host.writeDisk("a.txt", "one\n")
            val info = create(f.store)
            assertEquals("T1", info.turnId, "turnId")
            assertEquals("turn test", info.label, "label")
            assertTrue(info.id.startsWith("T1-"), "id 应以 turnId 开头：${info.id}")
            assertTrue(!info.settled, "刚建的快照还未补拍 after")
            assertTrue(info.before.isNotBlank(), "before sha")
            assertEquals("one\n", f.host.show("refs/vibecoding/before/${info.id}", "a.txt"), "before 快照内容")
            val listed = f.store.list(20)
            assertEquals(1, listed.size, "list 条数")
            assertEquals(info.id, listed[0].id, "list id")
            assertEquals(false, listed[0].settled, "list settled")
        }
    }

    check("未保存缓冲区会覆盖磁盘内容进入快照，且不会擅自保存文件") {
        withFixture("buffer") { f ->
            f.host.writeDisk("a.txt", "disk\n")
            f.host.openBuffer("a.txt", "buffer\n")
            val info = create(f.store)
            assertEquals(
                "buffer\n",
                f.host.show("refs/vibecoding/before/${info.id}", "a.txt"),
                "快照应取缓冲区内容",
            )
            assertEquals("disk\n", File(f.root, "a.txt").readText(), "建快照不能替用户保存")
            f.host.openBuffer("a.txt", "agent\n")
            f.store.settle(info.id)
            assertEquals(
                "agent\n",
                f.host.show("refs/vibecoding/after/${info.id}", "a.txt"),
                "settle 也应取缓冲区内容",
            )
            assertEquals("disk\n", File(f.root, "a.txt").readText(), "settle 也不能替用户保存")
        }
    }

    check("settle 后 list 给出文件数与增删行数") {
        withFixture("stats") { f ->
            f.host.writeDisk("a.txt", "one\n")
            val info = create(f.store)
            f.host.openBuffer("a.txt", "two\n")
            f.store.settle(info.id)
            val listed = f.store.list(20)
            assertEquals(1, listed.size, "list 条数")
            assertTrue(listed[0].settled, "已 settle")
            assertEquals(1, listed[0].filesChanged, "filesChanged")
            assertEquals(1, listed[0].added, "added")
            assertEquals(1, listed[0].removed, "removed")
        }
    }

    check("merge 回滚：当前仍是 Agent 写的 after → 安全恢复 before") {
        withFixture("merge-ok") { f ->
            f.host.writeDisk("a.txt", "before\n")
            val info = create(f.store)
            f.host.openBuffer("a.txt", "agent\n")
            f.store.settle(info.id)
            val res = f.store.restore(info.id, "merge")
            assertTrue(res.ok, "restore ok")
            assertEquals(listOf("a.txt"), res.restored, "restored")
            assertEquals(emptyList<String>(), res.conflicts.map { it.path }, "conflicts")
            assertEquals("before\n", f.host.readWorkingFile("a.txt"), "恢复后缓冲区内容")
        }
    }

    check("merge 回滚：用户之后手改过 → 进 conflicts，绝不覆盖") {
        withFixture("conflict") { f ->
            f.host.writeDisk("a.txt", "before\n")
            val info = create(f.store)
            f.host.writeDisk("a.txt", "agent\n")
            f.store.settle(info.id)
            f.host.writeDisk("a.txt", "user\n")
            val res = f.store.restore(info.id, "merge")
            assertEquals(emptyList<String>(), res.restored, "restored")
            assertEquals(listOf("a.txt"), res.conflicts.map { it.path }, "conflicts")
            assertEquals("user\n", res.conflicts[0].ours, "冲突里应给出当前内容")
            assertEquals("before\n", res.conflicts[0].theirs, "冲突里应给出回滚目标")
            assertEquals("user\n", f.host.readWorkingFile("a.txt"), "用户内容必须保留")
        }
    }

    check("merge 回滚：未 settle 无法分清是谁改的 → 一律冲突") {
        withFixture("unsettled") { f ->
            f.host.writeDisk("a.txt", "before\n")
            val info = create(f.store)
            f.host.writeDisk("a.txt", "agent-no-settle\n")
            val res = f.store.restore(info.id, "merge")
            assertEquals(emptyList<String>(), res.restored, "restored")
            assertEquals(listOf("a.txt"), res.conflicts.map { it.path }, "conflicts")
            assertEquals("agent-no-settle\n", f.host.readWorkingFile("a.txt"), "不能覆盖")
        }
    }

    check("hard 回滚：明确覆盖用户之后的手改") {
        withFixture("hard") { f ->
            f.host.writeDisk("a.txt", "before\n")
            val info = create(f.store)
            f.host.writeDisk("a.txt", "agent\n")
            f.store.settle(info.id)
            f.host.writeDisk("a.txt", "user\n")
            val res = f.store.restore(info.id, "hard")
            assertEquals(listOf("a.txt"), res.restored, "restored")
            assertEquals(emptyList<String>(), res.conflicts.map { it.path }, "conflicts")
            assertEquals("before\n", f.host.readWorkingFile("a.txt"), "hard 恢复后内容")
        }
    }

    check("merge 回滚：删除 Agent 新建的文件") {
        withFixture("delete-new") { f ->
            f.host.writeDisk("keep.txt", "keep\n")
            val info = create(f.store)
            f.host.writeDisk("new.txt", "agent-created\n")
            f.store.settle(info.id)
            val res = f.store.restore(info.id, "merge")
            assertEquals(listOf("new.txt"), res.restored, "restored")
            assertTrue(!File(f.root, "new.txt").exists(), "新建文件应被删除")
            assertTrue(File(f.root, "keep.txt").exists(), "未动过的文件应保留")
        }
    }

    check("merge 回滚：重建 Agent 删除的文件") {
        withFixture("recreate") { f ->
            f.host.writeDisk("a.txt", "before\n")
            val info = create(f.store)
            File(f.root, "a.txt").delete()
            f.store.settle(info.id)
            val res = f.store.restore(info.id, "merge")
            assertEquals(listOf("a.txt"), res.restored, "restored")
            assertEquals("before\n", File(f.root, "a.txt").readText(), "文件应被重建")
        }
    }

    check("只回滚本快照涉及的文件，别人的改动不碰") {
        withFixture("scope") { f ->
            f.host.writeDisk("a.txt", "before\n")
            f.host.writeDisk("other.txt", "other-before\n")
            val info = create(f.store)
            f.host.writeDisk("a.txt", "agent\n")
            f.store.settle(info.id)
            f.host.writeDisk("other.txt", "user-unrelated\n")
            val res = f.store.restore(info.id, "merge")
            assertEquals(listOf("a.txt"), res.restored, "restored")
            assertEquals("before\n", File(f.root, "a.txt").readText(), "a 恢复")
            assertEquals("user-unrelated\n", File(f.root, "other.txt").readText(), "无关文件应保留")
        }
    }

    check("还没有 after 时重复 settle 是幂等的") {
        withFixture("settle-twice") { f ->
            f.host.writeDisk("a.txt", "one\n")
            val info = create(f.store)
            f.host.writeDisk("a.txt", "two\n")
            f.store.settle(info.id)
            val first = f.host.afterRef(info.id)
            f.store.settle(info.id)
            assertEquals(first, f.host.afterRef(info.id), "after ref 不应被覆盖")
        }
    }

    check("不存在的 checkpoint 明确报错，不假装回滚成功") {
        withFixture("missing") { f ->
            assertThrows("settle 未知 id") { f.store.settle("nope-1") }
            assertThrows("restore 未知 id") { f.store.restore("nope-1", "merge") }
        }
    }

    check("影子仓库不碰工作区自己的 .git，也不在工作区留下新文件") {
        withFixture("isolation") { f ->
            f.host.writeDisk("a.txt", "one\n")
            val userGit = File(f.root, ".git")
            userGit.mkdirs()
            File(userGit, "HEAD").writeText("ref: refs/heads/main\n")
            val info = create(f.store)
            f.host.writeDisk("a.txt", "two\n")
            f.store.settle(info.id)
            assertEquals("ref: refs/heads/main\n", File(userGit, "HEAD").readText(), "用户 .git/HEAD 不能被改")
            assertTrue(!File(f.root, ".vibecoding").exists(), "工作区不应出现 .vibecoding")
            assertTrue(File(f.host.gitDir, "HEAD").exists(), "影子仓库应在工作区外")
        }
    }

    check("二进制文件不冒险用文本通道恢复，硬回滚也不覆盖") {
        withFixture("binary") { f ->
            val original = byteArrayOf(0, 1, 2, 3, -1, -2, 65, 66)
            val agent = byteArrayOf(0, 9, 8, 7, -1, -2, 67, 68)
            val user = byteArrayOf(0, 4, 5, 6, -1, -2, 69, 70)
            File(f.root, "blob.bin").writeBytes(original)
            val info = create(f.store)
            File(f.root, "blob.bin").writeBytes(agent)
            f.store.settle(info.id)
            File(f.root, "blob.bin").writeBytes(user)
            val res = f.store.restore(info.id, "hard")
            assertEquals(emptyList<String>(), res.restored, "二进制不应被写回")
            assertEquals(listOf("blob.bin"), res.conflicts.map { it.path }, "应报冲突")
            assertTrue(File(f.root, "blob.bin").readBytes().contentEquals(user), "二进制原样保留")
        }
    }

    if (failures > 0) {
        println("Checkpoint 检查失败：$failures 项")
        kotlin.system.exitProcess(1)
    }
    println("Checkpoint 检查全部通过")
}