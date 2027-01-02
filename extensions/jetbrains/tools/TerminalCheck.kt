package dev.vibecoding.jetbrains

import java.io.File
import java.nio.file.Files

/**
 * Terminal 纯逻辑的验收：不启动 IDE、不碰平台 jar，只跑 kotlin-stdlib。
 * 断言失败即非零退出，由 scripts/check-terminal.sh 在 CI 与本机执行。
 *
 * 重点在那些「不报错、但结果错得离谱」的地方：
 *   - argv 形态错 → 命令在真机上根本跑不起来（Windows 上尤其明显）
 *   - 截断切半个字符 → Agent 拿到乱码上下文
 *   - exitCode 为 null 被写成 0 → Agent 以为命令成功执行过
 *   - cwd 越界 → 命令能改工作区外的文件
 *   - 交互式误报 → 正常命令被标成"需要人工接管"
 */
private var failures = 0
private var passed = 0

private fun check(name: String, block: () -> Unit) {
    try {
        block()
        passed += 1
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

private inline fun assertThrows(label: String, block: () -> Unit) {
    try {
        block()
    } catch (e: Throwable) {
        return
    }
    throw AssertionError("$label 期望抛错，但没有抛")
}

fun main() {
    check("argv：POSIX 用 /bin/sh -c") {
        assertEquals(
            listOf("/bin/sh", "-c", "ls -la"),
            Terminal.buildCommand("ls -la", Terminal.Family.POSIX),
            "POSIX argv",
        )
    }

    check("argv：Windows 用 cmd.exe /d /s /c") {
        assertEquals(
            listOf("cmd.exe", "/d", "/s", "/c", "dir"),
            Terminal.buildCommand("dir", Terminal.Family.WINDOWS),
            "Windows argv",
        )
    }

    check("argv：命令原文不做改写（引号/管道/分号原样交给 shell）") {
        val command = """echo "a b" && ls | grep x; exit 3"""
        assertEquals(listOf("/bin/sh", "-c", command), Terminal.buildCommand(command, Terminal.Family.POSIX), "POSIX 原文")
        assertEquals(
            listOf("cmd.exe", "/d", "/s", "/c", command),
            Terminal.buildCommand(command, Terminal.Family.WINDOWS),
            "Windows 原文",
        )
    }

    check("argv：空命令明确抛错，不假装成功") {
        assertThrows("空串") { Terminal.buildCommand("", Terminal.Family.POSIX) }
        // 纯空白同样是空：`sh -c "  "` 会返回 0，看起来像"跑成功了"
        assertThrows("纯空白") { Terminal.buildCommand("   \t\n ", Terminal.Family.WINDOWS) }
    }

    check("截断：未超上限时原文返回且不标截断") {
        val r = Terminal.truncate("hello", 100)
        assertEquals("hello", r.text, "text")
        assertEquals(false, r.truncated, "truncated")
    }

    check("截断：字节数正好等于上限不算截断") {
        val r = Terminal.truncate("hello", 5)
        assertEquals("hello", r.text, "text")
        assertEquals(false, r.truncated, "truncated")
        val one = Terminal.truncate("hi", 2)
        assertEquals("hi", one.text, "text")
        assertEquals(false, one.truncated, "truncated")
    }

    check("截断：中日韩字符按 3 字节算，不切半个字符") {
        // "中文" = 3 + 3 = 6 字节；上限 4 只能容下"中"
        val r = Terminal.truncate("中文", 4)
        assertEquals("中", r.text, "text")
        assertEquals(true, r.truncated, "truncated")
        assertTrue(!r.text.contains('\uFFFD'), "不允许出现替换符")
        assertEquals(3, r.text.toByteArray(Charsets.UTF_8).size, "实际字节数不超过上限")

        val exact = Terminal.truncate("中文", 6)
        assertEquals("中文", exact.text, "上限正好等于两字")
        assertEquals(false, exact.truncated, "正好等于上限不算截断")
    }

    check("截断：emoji（4 字节，代理对）边界不产生乱码") {
        val emoji = "😀"
        val cut = Terminal.truncate("a$emoji", 4)
        assertEquals("a", cut.text, "上限 4 只容得下 a + 1 字节，emoji 整块丢弃")
        assertEquals(true, cut.truncated, "truncated")
        assertTrue(!cut.text.contains('\uFFFD'), "不允许出现替换符")

        val full = Terminal.truncate("a$emoji", 5)
        assertEquals("a$emoji", full.text, "上限 5 正好容下 a + 4 字节")
        assertEquals(false, full.truncated, "truncated")
        assertEquals(5, full.text.toByteArray(Charsets.UTF_8).size, "UTF-8 字节数")
    }

    check("截断：上限为 0/负数返回空串并标记丢弃了内容") {
        val zero = Terminal.truncate("abc", 0)
        assertEquals("", zero.text, "text")
        assertEquals(true, zero.truncated, "truncated")
        val negative = Terminal.truncate("abc", -1)
        assertEquals("", negative.text, "text")
        assertEquals(true, negative.truncated, "truncated")
        val empty = Terminal.truncate("", 0)
        assertEquals("", empty.text, "text")
        assertEquals(false, empty.truncated, "空串本来就没内容可丢")
    }

    check("交互式启发式：超时 + Password 提示命中") {
        assertTrue(Terminal.detectInteractive("deploy", "Password: ", timedOut = true), "Password:")
        assertTrue(Terminal.detectInteractive("deploy", "password:", timedOut = true), "小写 password:")
    }

    check("交互式启发式：[y/N] / (y/n) / Are you sure / 请输入 命中") {
        assertTrue(Terminal.detectInteractive("rm-all", "overwrite? [y/N] ", timedOut = true), "[y/N]")
        assertTrue(Terminal.detectInteractive("rm-all", "Continue? (y/n)", timedOut = true), "(y/n)")
        assertTrue(Terminal.detectInteractive("rm-all", "Are you sure you want to continue?", timedOut = true), "Are you sure")
        assertTrue(Terminal.detectInteractive("deploy", "请输入目标环境：", timedOut = true), "请输入")
    }

    check("交互式启发式：同样的提示文本但没超时 → 不误报") {
        assertEquals(false, Terminal.detectInteractive("echo", "Password: ok", timedOut = false), "未超时的提示文本")
        assertEquals(false, Terminal.detectInteractive("npm test", "> ", timedOut = false), "未超时的 > 提示")
    }

    check("交互式启发式：普通命令正常输出不误报") {
        assertEquals(false, Terminal.detectInteractive("echo hello", "hello\n", timedOut = true), "echo")
        assertEquals(false, Terminal.detectInteractive("npm run build", "built in 2s\n", timedOut = true), "npm run build")
        assertEquals(false, Terminal.detectInteractive("git status", "On branch main\n", timedOut = false), "git status")
    }

    check("交互式启发式：明显交互式程序命中（与是否超时无关）") {
        assertTrue(Terminal.detectInteractive("vim notes.md", "", timedOut = false), "vim")
        assertTrue(Terminal.detectInteractive("less README.md", "", timedOut = false), "less")
        assertTrue(Terminal.detectInteractive("/usr/bin/ssh host", "", timedOut = false), "绝对路径 ssh")
        assertTrue(Terminal.detectInteractive("sudo nano /etc/hosts", "", timedOut = false), "sudo 前缀")
    }

    check("交互式启发式：带脚本参数的 node/python 不算 REPL，裸命令才算") {
        assertEquals(false, Terminal.detectInteractive("node script.js", "", timedOut = false), "node script.js")
        assertEquals(false, Terminal.detectInteractive("python -m pytest", "", timedOut = false), "python -m pytest")
        assertTrue(Terminal.detectInteractive("node", "", timedOut = false), "裸 node 是 REPL")
        assertTrue(Terminal.detectInteractive("python", "", timedOut = false), "裸 python 是 REPL")
    }

    check("cwd 解析：相对路径相对工作区根") {
        val root = tempDir()
        try {
            File(root, "sub").mkdirs()
            val dir = Terminal.resolveCwd(root, "sub")
            assertEquals(File(root, "sub").canonicalPath, dir.path, "相对路径")
            // 工作区根本身也算合法
            assertEquals(root.canonicalPath, Terminal.resolveCwd(root, ".").path, "点")
            assertEquals(root.canonicalPath, Terminal.resolveCwd(root, "").path, "空串按工作区根")
            assertEquals(root.canonicalPath, Terminal.resolveCwd(root, root.absolutePath).path, "绝对路径（工作区内）")
        } finally {
            root.deleteRecursively()
        }
    }

    check("cwd 解析：越界路径被拒绝") {
        val root = tempDir()
        try {
            File(root, "sub").mkdirs()
            assertThrows("相对越界 ../..") { Terminal.resolveCwd(root, "../..") }
            assertThrows("子目录里的越界 ../..") { Terminal.resolveCwd(root, "sub/../../") }
            assertThrows("绝对路径越界") { Terminal.resolveCwd(root, root.parentFile.absolutePath) }
        } finally {
            root.deleteRecursively()
        }
    }

    check("cwd 解析：不存在的目录被拒绝，不拿 IDE 进程的 CWD 兜底") {
        val root = tempDir()
        try {
            assertThrows("不存在的子目录") { Terminal.resolveCwd(root, "nope") }
        } finally {
            root.deleteRecursively()
        }
    }

    check("终端安全：敏感路径变体被识别") {
        val rejected = listOf(
            "cat .env",
            "cat config/.env.local",
            "cat ~/.ssh/id_rsa",
            "cat .env*",
            "cat .*",
            "cat .e\"n\"v",
            "cat .e'n'v",
            "cat .en\\v",
            "cat .{env,env.local}",
            "cat id_*",
            "echo \$(cat .env)",
            "python -c \"open('.env').read()\"",
            "FOO=.env true",
            "cat --file=.env",
            "type .env",
            "Get-Content \".env\"",
        )
        for (command in rejected) {
            assertTrue(TerminalSafety.commandSensitiveReason(command) != null, "应命中：$command")
        }
    }

    check("终端安全：普通命令不被误杀") {
        val allowed = listOf(
            "git status",
            "pnpm test",
            "cat .editorconfig",
            "ls .github",
            "cat README.md",
            "grep -r foo src",
            "echo environment.txt",
        )
        for (command in allowed) {
            assertEquals(null, TerminalSafety.commandSensitiveReason(command), "不应命中：$command")
        }
    }

    check("终端安全：凭据环境变量名被识别，普通变量保留") {
        val sensitive = listOf(
            "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "AWS_SECRET_ACCESS_KEY", "AWS_ACCESS_KEY_ID",
            "AWS_SESSION_TOKEN", "GITHUB_TOKEN", "NPM_TOKEN", "DATABASE_URL", "SSH_AUTH_SOCK",
            "MY_SECRET", "SOME_PASSWORD", "TLS_KEY",
        )
        for (name in sensitive) {
            assertTrue(TerminalSafety.isSensitiveEnvironmentVariable(name), "应清洗：$name")
        }
        val ordinary = listOf("PATH", "HOME", "LANG", "CI", "GIT_AUTHOR_NAME", "TERM", "SystemRoot")
        for (name in ordinary) {
            assertTrue(!TerminalSafety.isSensitiveEnvironmentVariable(name), "应保留：$name")
        }
    }

    check("终端安全：sanitizeEnvironment 去掉凭据与 null，保留普通变量") {
        val env = linkedMapOf<String, String?>(
            "PATH" to "/usr/bin",
            "HOME" to "/home/u",
            "DEEPSEEK_API_KEY" to "secret",
            "GITHUB_TOKEN" to "secret",
            "UNSET" to null,
        )
        assertEquals(linkedMapOf("PATH" to "/usr/bin", "HOME" to "/home/u"), TerminalSafety.sanitizeEnvironment(env), "清洗后的环境")
    }

    check("终端输出脱敏：普通文本不误报，常见凭据形态被抹掉") {
        val normal = "PASS 3 tests\nToken count: 42\npassword policy: required\n"
        val normalOut = TerminalSafety.redactOutput(normal)
        assertEquals(normal, normalOut.text, "普通文本应原样保留")
        assertTrue(!normalOut.redacted, "普通文本不应标记 redacted")

        val secret = "known-env-secret-123"
        val text = listOf(
            "Authorization: Bearer abcdef123456",
            "DEEPSEEK_API_KEY=$secret",
            "https://alice:hunter2@example.com/repo.git",
            "{\"apiKey\": \"plain-secret-value\"}",
            "jwt=eyJaaaaaaaaaaaa.bbbbbbbbbbbb.cccccccccccc",
            "ghp_cccccccccccccccccccccccc",
            "-----BEGIN RSA PRIVATE KEY-----",
            "MIIEow",
            "-----END RSA PRIVATE KEY-----",
            "tail",
        ).joinToString("\n")
        val out = TerminalSafety.redactOutput(text, listOf(secret, "short"))
        assertTrue(out.redacted, "应标记 redacted")
        assertTrue(out.text.contains("https://alice:[REDACTED]@example.com/repo.git"), "URL 密码应脱敏")
        assertTrue(out.text.contains("Authorization: Bearer [REDACTED]"), "认证头应脱敏")
        assertTrue(out.text.contains("DEEPSEEK_API_KEY=[REDACTED]"), "敏感环境值应脱敏")
        assertTrue(out.text.contains("\"apiKey\": \"[REDACTED]\""), "JSON 凭据应脱敏")
        assertTrue(out.text.contains("[REDACTED PRIVATE KEY]"), "私钥块应脱敏")
        assertTrue(out.text.endsWith("tail"), "私钥块后的普通文本应保留")
        for (leak in listOf(secret, "abcdef123456", "hunter2", "plain-secret-value", "ghp_cccc", "eyJaaaaaaaaaaaa", "MIIEow")) {
            assertTrue(!out.text.contains(leak), "不应残留：$leak")
        }
        assertTrue(!TerminalSafety.redactOutput("x=short", listOf("short")).redacted, "过短已知值不应参与替换")
    }

    check("终端输出脱敏：幂等且空文本不变") {
        val first = TerminalSafety.redactOutput("password=top-secret\napi_key=abc123456789")
        val second = TerminalSafety.redactOutput(first.text)
        assertTrue(first.redacted, "第一次应命中")
        assertEquals(first.text, second.text, "第二次应保持不变")
        assertTrue(!second.redacted, "第二次不应再标记 redacted")
        val empty = TerminalSafety.redactOutput("")
        assertEquals("", empty.text, "空文本")
        assertTrue(!empty.redacted, "空文本不应标记")
    }

    check("终端安全：只收集敏感变量名对应的非空值") {
        val env = linkedMapOf<String, String?>(
            "PATH" to "/usr/bin",
            "DEEPSEEK_API_KEY" to "sk-real-value-123",
            "GITHUB_TOKEN" to "ghp_realvalue123456",
            "EMPTY_TOKEN" to "",
            "UNSET_SECRET" to null,
        )
        assertEquals(
            listOf("sk-real-value-123", "ghp_realvalue123456").sorted(),
            TerminalSafety.sensitiveEnvironmentValues(env).sorted(),
            "敏感环境值",
        )
    }

    check("Outcome：exitCode 为 null 时线上形态是 null，不是 0") {
        val killed = Terminal.Outcome(
            exitCode = null,
            stdout = "",
            stderr = "",
            truncated = false,
            timedOut = true,
            interactiveDetected = false,
        ).toWire()
        assertTrue(killed.containsKey("exitCode"), "必须带 exitCode 键")
        assertEquals(null, killed["exitCode"], "超时被杀时 exitCode")
        assertTrue(killed["exitCode"] != 0, "绝不能把 null 编成 0")

        val ok = Terminal.Outcome(0, "a", "", false, false, false).toWire()
        assertEquals(0, ok["exitCode"], "真的退出码 0 才写 0")
        val failed = Terminal.Outcome(2, "", "boom", false, false, false).toWire()
        assertEquals(2, failed["exitCode"], "非零退出码原样透传")
        assertEquals(
            listOf("exitCode", "stdout", "stderr", "truncated", "timedOut", "interactiveDetected", "redacted", "cancelled"),
            ok.keys.toList(),
            "字段集合与协议 TerminalResult 一致",
        )

        val cancelled = Terminal.Outcome(
            exitCode = null,
            stdout = "",
            stderr = "",
            truncated = false,
            timedOut = false,
            interactiveDetected = false,
            cancelled = true,
        ).toWire()
        assertEquals(true, cancelled["cancelled"], "取消必须带 cancelled=true")
        assertEquals(null, cancelled["exitCode"], "取消时退出码为 null，绝不能编成 0")
    }

    check("CancelState：取消先到，attach 时要求立刻终止且只触发一次") {
        val state = Terminal.CancelState()
        assertTrue(!state.cancelled, "初始未取消")
        assertTrue(!state.cancel(), "尚未 attach 时只需标记取消")
        assertTrue(state.cancelled, "应标记 cancelled")
        assertTrue(state.attach(), "attach 后发现已取消，应要求终止进程")
        assertTrue(!state.attach(), "重复 attach 不应再次触发终止")
        assertTrue(!state.cancel(), "重复 cancel 不应再次触发终止")
    }

    check("CancelState：attach 先到，cancel 返回终止且只触发一次") {
        val state = Terminal.CancelState()
        assertTrue(!state.attach(), "正常 attach 不应终止")
        assertTrue(!state.cancelled, "未取消")
        assertTrue(state.cancel(), "cancel 应要求终止进程")
        assertTrue(state.cancelled, "应标记 cancelled")
        assertTrue(!state.cancel(), "重复 cancel 不应再次触发终止")
    }

    if (failures > 0) {
        println("❌ Terminal 校验失败：$failures 项")
        kotlin.system.exitProcess(1)
    }
    println("✅ Terminal 校验通过（$passed 项）")
}

/** 建一个临时工作区根：cwd 解析要真目录才测得出 canonical/越界行为 */
private fun tempDir(): File = Files.createTempDirectory("vibecoding-term-check").toFile()