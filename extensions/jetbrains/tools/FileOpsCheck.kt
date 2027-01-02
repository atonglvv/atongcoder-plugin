package dev.vibecoding.jetbrains

import java.io.File
import java.nio.file.Files

/**
 * FileOps 的验收：用真实临时目录跑，不 mock。
 * 断言失败即非零退出，由 scripts/check-file-ops.sh 在 CI 与本机执行。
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

fun main() {
    val root = Files.createTempDirectory("vibecoding-fileops").toFile()
    try {
        File(root, "src/deep").mkdirs()
        File(root, ".git/objects").mkdirs()
        File(root, ".hidden").mkdirs()
        File(root, ".ssh").mkdirs()
        File(root, ".config/gcloud").mkdirs()
        File(root, "certs").mkdirs()
        File(root, "config").mkdirs()
        File(root, "src/a.ts").writeText("const alpha = 1\n// TODO: beta\nconst gamma = 2\n")
        File(root, "src/deep/b.ts").writeText("TODO: deep\n")
        File(root, "README.md").writeText("# readme TODO\n")
        File(root, ".git/objects/blob").writeText("TODO: never\n")
        File(root, ".hidden/secret.txt").writeText("TODO: hidden\n")
        File(root, "src/logo.bin").writeBytes(byteArrayOf(0, 1, 0x54, 0x4f, 0x44, 0x4f))
        // glob 用：第三个 .ts 用于测截断与「正好等于 limit 不算截断」
        File(root, "src/deep/c.ts").writeText("export const c = 3\n")
        File(root, "node_modules/pkg").mkdirs()
        File(root, "build").mkdirs()
        File(root, "node_modules/pkg/x.ts").writeText("export const x = 1\n")
        File(root, "build/out.ts").writeText("export const out = 1\n")
        File(root, "empty").mkdirs()
        // 敏感路径夹具：全部带 TODO，但任何列举/检索/glob 都不能返回它们
        File(root, ".env").writeText("API_KEY=secret\nTODO secret\n")
        File(root, ".env.ts").writeText("export const secret = 'TODO'\n")
        File(root, ".ssh/id_rsa").writeText("TODO private key\n")
        File(root, ".config/gcloud/credentials.json").writeText("{\"TODO\": true}\n")
        File(root, "certs/server.pem").writeText("TODO pem\n")
        File(root, "config/.npmrc").writeText("//registry.npmjs.org/:_authToken=TODO\n")
        File(root, "src/credentials.json").writeText("{\"TODO\": true}\n")
        File(root, "src/service-account-prod.json").writeText("{\"TODO\": true}\n")

        check("敏感路径策略：代表性路径与 TS 侧一致") {
            val blocked = listOf(
                ".env", "config/.env.local", "apps/web/.env.production", ".envrc",
                ".ssh/config", "home/.ssh/id_rsa", "keys/id_ed25519", "certs/server.pem",
                "certs/server.key", "deploy/app.p12", "secrets/credentials.json",
                "config/.npmrc", ".aws/credentials", ".kube/config", ".docker/config.json",
                ".config/gcloud/application_default_credentials.json", ".config/gh/hosts.yml",
                ".git/config", ".git-credentials", "certs/keystore.jks",
                "deploy/service-account-prod.json", "config\\.SSH\\id_rsa",
            )
            for (path in blocked) {
                assertTrue(SensitivePaths.isSensitive(path), "应拦截 $path")
            }
            val allowed = listOf(
                "src/env.ts", "src/environment.ts", "docs/.environment.md",
                "src/credentials.ts", "config/application.yml", ".github/workflows/ci.yml",
                "pnpm-lock.yaml", "README.md",
            )
            for (path in allowed) {
                assertTrue(!SensitivePaths.isSensitive(path), "应放行 $path")
            }
        }

        check("列目录：一层不含孙辈，目录在前") {
            val r = FileOps.list(root, "src", 1, 100, false)
            assertEquals(listOf("src/deep", "src/a.ts", "src/logo.bin"), r.entries.map { it.path }, "条目")
            assertEquals(false, r.truncated, "truncated")
        }

        check("列目录：depth=2 展开子目录") {
            val r = FileOps.list(root, "src", 2, 100, false)
            assertTrue(r.entries.any { it.path == "src/deep/b.ts" }, "应包含 src/deep/b.ts")
        }

        check("列目录：隐藏项计数，.git 永不展开") {
            val r = FileOps.list(root, "", 1, 100, false)
            assertEquals(2, r.hiddenSkipped, "hiddenSkipped（.hidden 与 .config）")
            assertTrue(r.entries.none { it.path == ".git" }, ".git 不应出现")
            assertTrue(r.entries.none { it.path == ".hidden" }, ".hidden 默认不出现")
            assertTrue(r.entries.none { it.path == ".env" }, ".env 不应出现")
            assertTrue(r.entries.none { it.path == ".ssh" }, ".ssh 不应出现")

            val shown = FileOps.list(root, "", 1, 100, true)
            assertTrue(shown.entries.any { it.path == ".hidden" }, "includeHidden 时应出现 .hidden")
            assertTrue(shown.entries.none { it.path == ".git" }, ".git 仍不应出现")
            assertTrue(shown.entries.none { it.path == ".env" }, ".env 仍不应出现")
            assertTrue(shown.entries.none { it.path == ".ssh" }, ".ssh 仍不应出现")
            assertTrue(shown.entries.none { it.path == "config/.npmrc" }, ".npmrc 不应出现")
            val config = FileOps.list(root, ".config", 3, 100, true)
            assertTrue(config.entries.none { it.path == ".config/gcloud" || it.path.contains("credentials") }, "gcloud 不应展开")
        }

        check("列目录：达到 limit 截断") {
            val r = FileOps.list(root, "", 3, 2, false)
            assertEquals(2, r.entries.size, "条目数")
            assertEquals(true, r.truncated, "truncated")
        }

        check("列目录：直接访问敏感目录被拒绝") {
            try {
                FileOps.list(root, ".ssh", 3, 100, true)
                throw AssertionError("应当抛异常")
            } catch (e: IllegalArgumentException) {
                assertTrue(e.message!!.contains("敏感路径"), "错误信息应说明敏感路径")
            }
        }

        check("列目录：路径不存在返回空") {
            val r = FileOps.list(root, "nope", 1, 10, false)
            assertEquals(0, r.entries.size, "条目数")
        }

        check("glob：跨层通配命中并按字典序") {
            val r = FileOps.glob(root, "**/*.ts", 500)
            assertEquals(listOf("src/a.ts", "src/deep/b.ts", "src/deep/c.ts"), r.files, "文件")
            assertEquals(false, r.truncated, "truncated")
        }

        check("glob：星号不跨目录") {
            val r = FileOps.glob(root, "src/*.ts", 500)
            assertEquals(listOf("src/a.ts"), r.files, "文件")
        }

        check("glob：问号匹配单个非斜杠字符") {
            assertEquals(listOf("src/a.ts"), FileOps.glob(root, "src/?.ts", 500).files, "单字符")
            assertEquals(0, FileOps.glob(root, "src/???.ts", 500).files.size, "不能多字符")
        }

        check("glob：跳过依赖/构建目录与隐藏目录") {
            val files = FileOps.glob(root, "**/*.ts", 500).files
            assertTrue(files.none { it.contains("node_modules") }, "node_modules 不应出现")
            assertTrue(files.none { it.startsWith(".git/") }, ".git 不应出现")
            assertTrue(files.none { it.startsWith(".hidden/") }, ".hidden 不应出现")
            assertTrue(files.none { it.startsWith("build/") }, "build 不应出现")
        }

        check("glob：达到 limit 立即截断，条数正好等于 limit") {
            val r = FileOps.glob(root, "**/*.ts", 2)
            assertEquals(2, r.files.size, "文件数")
            assertEquals(true, r.truncated, "truncated")
        }

        check("glob：命中数正好等于 limit 不算截断") {
            val r = FileOps.glob(root, "**/*.ts", 3)
            assertEquals(3, r.files.size, "文件数")
            assertEquals(false, r.truncated, "truncated")
        }

        check("glob：空目录返回空列表") {
            val r = FileOps.glob(root, "empty/**/*.md", 500)
            assertEquals(0, r.files.size, "文件数")
            assertEquals(false, r.truncated, "truncated")
        }

        check("glob：大小写不敏感") {
            val r = FileOps.glob(root, "SRC/*.TS", 500)
            assertEquals(listOf("src/a.ts"), r.files, "文件")
        }

        check("检索：行号与列号、每行多处命中") {
            val r = FileOps.search(root, "TODO", false, false, null, 100)
            val hits = r.matches.map { "${it.path}:${it.line}:${it.column}" }
            // 检索会搜普通隐藏文件（.hidden 仍命中），但 .env / 私钥 / 凭据目录一律排除；
            // 列目录默认不展开隐藏项——两者在普通隐藏文件上刻意不同
            assertEquals(
                listOf(".hidden/secret.txt:1:1", "README.md:1:10", "src/a.ts:2:4", "src/deep/b.ts:1:1"),
                hits,
                "命中",
            )
            val aTs = r.matches.first { it.path == "src/a.ts" }
            assertEquals("// TODO: beta", aTs.preview, "preview")
        }

        check("检索：区分大小写") {
            val r = FileOps.search(root, "todo", false, true, null, 100)
            assertEquals(0, r.matches.size, "命中数")
        }

        check("检索：跳过二进制") {
            val r = FileOps.search(root, "TODO", false, false, null, 100)
            assertTrue(r.matches.none { it.path.endsWith(".bin") }, ".bin 不应命中")
        }

        check("检索/glob：敏感路径不命中") {
            val hits = FileOps.search(root, "TODO", false, false, null, 100).matches.map { it.path }
            assertTrue(hits.contains(".hidden/secret.txt"), "普通隐藏文件仍应命中")
            val sensitive = listOf(
                ".env", ".env.ts", ".ssh/id_rsa", ".config/gcloud/credentials.json",
                "certs/server.pem", "config/.npmrc", "src/credentials.json",
                "src/service-account-prod.json",
            )
            for (path in sensitive) {
                assertTrue(hits.none { it == path }, "检索不应命中 $path")
                assertTrue(FileOps.glob(root, "**/*", 500).files.none { it == path }, "glob 不应返回 $path")
            }
        }

        check("符号链接不跟随（指向敏感文件的软链也不读）") {
            val link = File(root, "src/secret-link.ts")
            try {
                Files.createSymbolicLink(link.toPath(), File(root, ".env").toPath())
                val hits = FileOps.search(root, "TODO", false, false, null, 100).matches.map { it.path }
                assertTrue(hits.none { it == "src/secret-link.ts" }, "软链不应被检索")
                assertTrue(FileOps.glob(root, "**/*.ts", 500).files.none { it == "src/secret-link.ts" }, "软链不应进 glob")
                assertTrue(FileOps.list(root, "src", 1, 100, true).entries.none { it.path == "src/secret-link.ts" }, "软链不应列出")
            } catch (_: UnsupportedOperationException) {
                // 某些平台/文件系统不支持软链：跳过该项，不假装覆盖
            } finally {
                link.delete()
            }
        }

        check("检索：上限截断") {
            val r = FileOps.search(root, "TODO", false, false, null, 2)
            assertEquals(2, r.matches.size, "命中数")
            assertEquals(true, r.truncated, "truncated")
        }

        check("检索：glob 过滤") {
            val r = FileOps.search(root, "TODO", false, false, "src/**/*.ts", 100)
            assertEquals(listOf("src/a.ts", "src/deep/b.ts"), r.matches.map { it.path }, "命中文件")
        }

        check("检索：正则非法要报错") {
            try {
                FileOps.search(root, "(", true, false, null, 10)
                throw AssertionError("应当抛异常")
            } catch (e: IllegalArgumentException) {
                assertTrue(e.message!!.contains("正则不合法"), "错误信息应说明正则不合法")
            }
        }

        check("检索：零宽正则不死循环") {
            val r = FileOps.search(root, "x*", true, false, "README.md", 5)
            assertTrue(r.matches.size <= 5, "命中数应有上限")
        }

        // 单独的目录：验证 .gitignore 的根/嵌套规则、锚定、取反和目录剪枝
        val ignoreRoot = Files.createTempDirectory("vibecoding-ignore").toFile()
        try {
            File(ignoreRoot, "src/nested").mkdirs()
            File(ignoreRoot, "src/local").mkdirs()
            File(ignoreRoot, "src/generated").mkdirs()
            File(ignoreRoot, "ignored").mkdirs()
            File(ignoreRoot, "docs").mkdirs()
            File(ignoreRoot, ".gitignore").writeText(
                """
                # 注释与空行
                ignored/
                *.log
                !keep.log
                /root-only.ts
                src/generated/
                docs/local.md
                """.trimIndent() + "\n",
            )
            File(ignoreRoot, "src/.gitignore").writeText("local/\n*.tmp\n!keep.tmp\n")
            File(ignoreRoot, "src/keep.ts").writeText("NEEDLE keep\n")
            File(ignoreRoot, "src/keep.kt").writeText("NEEDLE keep\n")
            File(ignoreRoot, "src/keep.py").writeText("NEEDLE keep\n")
            File(ignoreRoot, "src/nested/ok.ts").writeText("NEEDLE ok\n")
            File(ignoreRoot, "src/nested/root-only.ts").writeText("NEEDLE rooted\n")
            File(ignoreRoot, "src/x.tmp").writeText("NEEDLE dropped\n")
            File(ignoreRoot, "src/keep.tmp").writeText("NEEDLE keep\n")
            File(ignoreRoot, "src/drop.log").writeText("NEEDLE dropped\n")
            File(ignoreRoot, "keep.log").writeText("NEEDLE keep\n")
            File(ignoreRoot, "root-only.ts").writeText("NEEDLE dropped\n")
            File(ignoreRoot, "ignored/z.ts").writeText("NEEDLE dropped\n")
            File(ignoreRoot, "src/generated/y.ts").writeText("NEEDLE dropped\n")
            File(ignoreRoot, "src/local/x.ts").writeText("NEEDLE dropped\n")
            File(ignoreRoot, "docs/keep.md").writeText("NEEDLE keep\n")
            File(ignoreRoot, "docs/local.md").writeText("NEEDLE dropped\n")

            check("glob：读取根与嵌套 .gitignore，支持锚定/取反/目录剪枝") {
                val r = FileOps.glob(ignoreRoot, "**/*.{ts,kt,py,md,log,tmp}", 500)
                assertEquals(
                    listOf(
                        "docs/keep.md",
                        "keep.log",
                        "src/keep.kt",
                        "src/keep.py",
                        "src/keep.tmp",
                        "src/keep.ts",
                        "src/nested/ok.ts",
                        "src/nested/root-only.ts",
                    ),
                    r.files,
                    "文件",
                )
            }

            check("glob：花括号任一扩展名命中") {
                val r = FileOps.glob(ignoreRoot, "**/*.{ts,kt}", 500)
                assertEquals(
                    listOf("src/keep.kt", "src/keep.ts", "src/nested/ok.ts", "src/nested/root-only.ts"),
                    r.files,
                    "文件",
                )
            }

            check("检索：读取根与嵌套 .gitignore，支持锚定/取反/目录剪枝") {
                val r = FileOps.search(ignoreRoot, "NEEDLE", false, false, null, 500)
                assertEquals(
                    listOf(
                        "docs/keep.md",
                        "keep.log",
                        "src/keep.kt",
                        "src/keep.py",
                        "src/keep.tmp",
                        "src/keep.ts",
                        "src/nested/ok.ts",
                        "src/nested/root-only.ts",
                    ),
                    r.matches.map { it.path },
                    "命中文件",
                )
            }
        } finally {
            ignoreRoot.deleteRecursively()
        }
    } finally {
        root.deleteRecursively()
    }

    if (failures > 0) {
        println("❌ FileOps 校验失败：$failures 项")
        kotlin.system.exitProcess(1)
    }
    println("✅ FileOps 校验通过（全部）")
}
