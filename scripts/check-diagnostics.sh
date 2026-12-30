#!/usr/bin/env bash
# 校验 JetBrains 侧读诊断（diagnostics/get）的纯逻辑（不需要启动 IDE）。
#
# 存在理由与 check-file-ops.sh 相同：Kotlin 侧没有单测框架，
# 而「严重级映射、offset 换行列、过滤/排序/截断」这类逻辑写错了不会报错，
# 只会让 Agent 拿着错误的行号去改代码，或者把自定义 ERROR 级当 hint 静默丢掉。
#
# 只覆盖 Diagnostics.kt（纯函数）。取高亮的 DiagnosticsGateway 依赖 IDE 运行时，
# 生命周期不在本脚本能力范围内，靠 scripts/check-kotlin.sh 保证能编译。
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

# Diagnostics 不依赖 IDE API，只需要 Kotlin 标准库
"$KOTLINC" \
  -d "$OUT" \
  "$ROOT"/extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/Diagnostics.kt \
  "$ROOT"/extensions/jetbrains/tools/DiagnosticsCheck.kt

KTLIB="$(dirname "$KOTLINC")/../lib/kotlin-stdlib.jar"
"$JAVA_BIN" -cp "$OUT:$KTLIB" dev.vibecoding.jetbrains.DiagnosticsCheckKt