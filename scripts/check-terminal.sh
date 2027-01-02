#!/usr/bin/env bash
# 校验 JetBrains 侧跑命令（terminal/run）的纯逻辑（不需要启动 IDE）。
#
# 存在理由与 check-diagnostics.sh 相同：Kotlin 侧没有单测框架，
# 而这里最容易写错的恰恰是"不会报错、只会做错事"的部分：
#   - argv 形态错 → 命令在真机上根本跑不起来
#   - 截断切半个字符 → Agent 拿到乱码
#   - exitCode 为 null 被写成 0 → Agent 以为命令成功跑过
#   - cwd 越界 → 命令能改工作区外的文件
#
# 覆盖 Terminal.kt（纯函数）与 SerialRequestExecutor（异步调度）。
# 真起进程、超时、杀进程的 TerminalGateway 依赖 OS 进程与 IDE API，靠
# scripts/check-kotlin.sh 保证能编译，行为未在此验证。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
KOTLINC="${VIBECODING_KOTLINC:-$ROOT/.cache/kt/kotlinc/bin/kotlinc}"
# JAVA_HOME 可能没设（Linux CI 上 setup-java 会设；本机 macOS 用 java_home 查）
if [ -z "${JAVA_HOME:-}" ]; then
  if [ -x /usr/libexec/java_home ]; then
    JAVA_HOME="$(/usr/libexec/java_home -v 21 2>/dev/null || true)"
  fi
fi
JAVA_BIN="${JAVA_HOME:+$JAVA_HOME/bin/java}"
JAVA_BIN="${JAVA_BIN:-$(command -v java || true)}"
if [ -z "$JAVA_BIN" ]; then
  echo "找不到 java（需要 JDK 21）"
  exit 1
fi

if [ ! -x "$KOTLINC" ]; then
  echo "找不到 kotlinc：$KOTLINC（见 scripts/check-kotlin.sh 里的下载提示）"
  exit 1
fi

OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT

# Terminal 不依赖 IDE API，只需要 Kotlin 标准库
"$KOTLINC" \
  -d "$OUT" \
  "$ROOT"/extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/SensitivePaths.kt \
  "$ROOT"/extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/TerminalSafety.kt \
  "$ROOT"/extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/Terminal.kt \
  "$ROOT"/extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/RequestExecutor.kt \
  "$ROOT"/extensions/jetbrains/tools/TerminalCheck.kt \
  "$ROOT"/extensions/jetbrains/tools/RequestExecutorCheck.kt

KTLIB="$(dirname "$KOTLINC")/../lib/kotlin-stdlib.jar"
"$JAVA_BIN" -cp "$OUT:$KTLIB" dev.vibecoding.jetbrains.TerminalCheckKt
"$JAVA_BIN" -cp "$OUT:$KTLIB" dev.vibecoding.jetbrains.RequestExecutorCheckKt
