#!/usr/bin/env bash
# Kotlin 侧的协议帧契约校验 —— 不依赖 Gradle，也不需要 IDEA 安装。
#
# 为什么单独一个脚本：`pnpm test` 只跑 TS，Kotlin 的帧实现此前**完全没被自动化覆盖**，
# 两端靠人眼对齐。这里把同一批 fixture 喂给 `Framing.kt`，两端从此共用一份字节契约。
#
# 只验帧编解码对等，不验插件装配/运行时行为——发布前仍要 `pnpm jetbrains:package`。

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"

KOTLINC="${VIBECODING_KOTLINC:-$ROOT/.cache/kt/kotlinc/bin/kotlinc}"
if [ ! -x "$KOTLINC" ]; then
  KOTLINC="$(command -v kotlinc || true)"
fi
if [ -z "$KOTLINC" ] || [ ! -x "$KOTLINC" ]; then
  echo "找不到 kotlinc（试过 \$VIBECODING_KOTLINC、$ROOT/.cache/kt、PATH）"
  echo "下载：curl -fL https://github.com/JetBrains/kotlin/releases/download/v2.1.0/kotlin-compiler-2.1.0.zip -o /tmp/kt.zip && unzip -q /tmp/kt.zip -d $ROOT/.cache/kt"
  exit 1
fi

JAVA="${JAVA_HOME:+$JAVA_HOME/bin/}java"
if ! command -v "$JAVA" >/dev/null 2>&1; then
  echo "找不到 java（设 JAVA_HOME 或用 PATH 里的 java）"
  exit 1
fi

OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT

echo "用 kotlinc $("$KOTLINC" -version 2>&1 | head -1) 编译帧实现与校验器…"
"$KOTLINC" \
  -include-runtime \
  -d "$OUT/fixture-check.jar" \
  "$ROOT"/extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/Framing.kt \
  "$ROOT"/extensions/jetbrains/tools/ProtocolFixtureCheck.kt

"$JAVA" -jar "$OUT/fixture-check.jar" "$ROOT/fixtures/protocol"
