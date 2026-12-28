#!/usr/bin/env bash
# 不依赖 Gradle 的 Kotlin 编译校验。
#
# 为什么要这个脚本：完整 Gradle 构建需要 JDK 21 + Gradle + 1GB 的 IDE 平台下载，
# 每改一行 Kotlin 都跑一遍太重。而「代码能不能编译」只依赖两样东西：
# 一个 kotlinc、以及目标平台的 API jar。本机装了 IDEA，jar 就在那里。
#
# 局限（必须清楚，不要误当等价物）：
#   - 只验编译，不跑插件、不出 .zip、不验证 plugin.xml 是否被平台接受
#   - 不做 Kotlin 与平台之间的 Kotlin 元数据版本严格校验（见下方 skip 参数）
# 所以发布前仍然必须跑一次 ./gradlew build。

set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
KOTLINC="${VIBECODING_KOTLINC:-$ROOT/.cache/kt/kotlinc/bin/kotlinc}"
IDEA_APP="${VIBECODING_IDEA_APP:-/Applications/IntelliJ IDEA.app}"

if [ ! -x "$KOTLINC" ]; then
  echo "找不到 kotlinc：$KOTLINC"
  echo "下载：curl -fL https://github.com/JetBrains/kotlin/releases/download/v2.1.0/kotlin-compiler-2.1.0.zip -o /tmp/kt.zip && unzip -q /tmp/kt.zip -d $ROOT/.cache/kt"
  exit 1
fi

if [ ! -d "$IDEA_APP" ]; then
  echo "找不到 IDEA：$IDEA_APP（可用 VIBECODING_IDEA_APP 指定）"
  exit 1
fi

CONTENTS="$IDEA_APP/Contents"
CP="$(find "$CONTENTS/lib" -maxdepth 1 -name '*.jar' | tr '\n' ':')"
CP="$CP$(find "$CONTENTS/plugins" -maxdepth 3 -name '*.jar' 2>/dev/null | head -300 | tr '\n' ':')"

OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT

echo "用 kotlinc $("$KOTLINC" -version 2>&1 | head -1) 编译 JetBrains 壳…"
# -Xskip-metadata-version-check：
#   IDEA 2026.1 的平台 jar 由比本机 kotlinc 更新的 Kotlin 编译，
#   严格校验会在analyzer里抛 IncompatibleClassExpressionChecker 崩溃（编译器自身的 bug）。
#   跳过它不影响「我们的代码是否用对了 API」这个目标。
"$KOTLINC" \
  -classpath "$CP" \
  -d "$OUT" \
  -Xskip-metadata-version-check \
  "$ROOT"/extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/*.kt

COUNT="$(find "$OUT" -name '*.class' | wc -l | tr -d ' ')"
if [ "$COUNT" -lt 5 ]; then
  echo "❌ 只产出 $COUNT 个 class，预期 5 个，编译可能不完整"
  exit 1
fi
echo "✅ JetBrains 壳编译通过（$COUNT 个 class）"