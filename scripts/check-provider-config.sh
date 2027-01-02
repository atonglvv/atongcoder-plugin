#!/usr/bin/env bash
# 校验 JetBrains 壳里 provider 配置的纯逻辑（不需要启动 IDE）。
#
# 存在理由：Kotlin 侧没有单测框架，而「没 key 该不该下发」「apiKey 省略还是空串」
# 这些判断出错的方式很隐蔽（IDEA 与 VS Code 行为不一致 / 密钥被静默清空）。
# 这部分逻辑刻意做成不依赖 IDE API 的纯函数，就是为了能这样直接跑。
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
KOTLINC="${VIBECODING_KOTLINC:-$ROOT/.cache/kt/kotlinc/bin/kotlinc}"
IDEA_APP="${VIBECODING_IDEA_APP:-/Applications/IntelliJ IDEA.app}"
export JAVA_HOME="${JAVA_HOME:-$(/usr/libexec/java_home -v 21 2>/dev/null || echo "")}"

if [ ! -x "$KOTLINC" ]; then
  echo "找不到 kotlinc：$KOTLINC（见 scripts/check-kotlin.sh 里的下载提示）"
  exit 1
fi
if [ ! -d "$IDEA_APP" ]; then
  echo "找不到 IDEA：$IDEA_APP（可用 VIBECODING_IDEA_APP 指定）"
  exit 1
fi

CONTENTS="$IDEA_APP/Contents"
# 只需要 Jackson（ProviderConfig 用到 ObjectNode）
CP="$(find "$CONTENTS/lib" -maxdepth 1 -name '*jackson*.jar' | tr '\n' ':')"

OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT

"$KOTLINC" \
  -classpath "$CP" \
  -d "$OUT" \
  -Xskip-metadata-version-check \
  "$ROOT"/extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/ProviderConfig.kt \
  "$ROOT"/extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/NetworkConfig.kt \
  "$ROOT"/extensions/jetbrains/tools/ProviderConfigCheck.kt

# 运行时必须带 Kotlin 标准库：kotlinc 编译时自带，独立 java 起进程时得手动加
KTLIB="$(dirname "$KOTLINC")/../lib/kotlin-stdlib.jar"
"$JAVA_HOME/bin/java" -cp "$OUT:$CP:$KTLIB" dev.vibecoding.jetbrains.ProviderConfigCheckKt
