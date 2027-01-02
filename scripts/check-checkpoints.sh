#!/usr/bin/env bash
# 校验 JetBrains 回滚点逻辑（不需要启动 IDE，但用真实 git 跑影子仓库）。
#
# 这些规则写错不会报错，只会覆盖用户手改的文件或回滚错东西，所以用真实 git 断言。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
KOTLINC="${VIBECODING_KOTLINC:-$ROOT/.cache/kt/kotlinc/bin/kotlinc}"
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

"$KOTLINC" \
  -d "$OUT" \
  "$ROOT"/extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/SensitivePaths.kt \
  "$ROOT"/extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/CheckpointStore.kt \
  "$ROOT"/extensions/jetbrains/tools/CheckpointCheck.kt

KTLIB="$(dirname "$KOTLINC")/../lib/kotlin-stdlib.jar"
"$JAVA_BIN" -cp "$OUT:$KTLIB" dev.vibecoding.jetbrains.CheckpointCheckKt
