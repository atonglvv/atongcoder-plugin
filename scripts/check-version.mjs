#!/usr/bin/env node
// 版本号一致性校验。
//
// 为什么需要它：`docs/process/release.md` §2 的发布检查清单里一直有一条
// 「版本号三处一致」，但**没有任何脚本在看这件事**——靠人记，于是实打实地漏过一次：
// 根 package.json 还是 0.0.1，JetBrains 插件已经是 0.0.3，CHANGELOG 写着 0.1.0。
// 清单项只要不能自动跑，就等于不存在。
//
// 校验范围（产品版本必须是同一个数）：
//   根 package.json / packages/core / extensions/vscode /
//   extensions/jetbrains 的 pluginVersion / JetBrains 的 CLIENT_VERSION /
//   Core 的 CORE_VERSION / CHANGELOG 最新版本标题
//
// 刻意**不**比较协议版本：它是另一套独立编号（只在协议不兼容时 bump 主版本），
// 拿它跟产品版本对齐是错的。这里只校验它格式合法、且与 Core 支持列表一致。

import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

const problems = []
const info = []

function fail(msg) {
  problems.push(msg)
}

function readJsonVersion(rel) {
  const raw = JSON.parse(readFileSync(join(ROOT, rel), 'utf8'))
  if (!raw.version) fail(`${rel} 没有 version 字段`)
  return raw.version
}

// ---- 产品版本：必须全部相等 ----
const sources = {
  'package.json': readJsonVersion('package.json'),
  'packages/core/package.json': readJsonVersion('packages/core/package.json'),
  'extensions/vscode/package.json': readJsonVersion('extensions/vscode/package.json'),
}

const gradleProps = readFileSync(join(ROOT, 'extensions/jetbrains/gradle.properties'), 'utf8')
const pluginVersion = /^pluginVersion\s*=\s*(.+)$/m.exec(gradleProps)?.[1]?.trim()
if (!pluginVersion) {
  fail('extensions/jetbrains/gradle.properties 缺少 pluginVersion')
} else {
  sources['extensions/jetbrains pluginVersion'] = pluginVersion
}

// JetBrains 壳在握手时上报的 clientVersion：以前是手写字面量，漂过一次
const coreConnKt = readFileSync(
  join(ROOT, 'extensions/jetbrains/src/main/kotlin/dev/vibecoding/jetbrains/CoreConnection.kt'),
  'utf8',
)
const jbClientVersion = /CLIENT_VERSION\s*=\s*"([^"]+)"/.exec(coreConnKt)?.[1]
if (!jbClientVersion) {
  fail('JetBrains CoreConnection.kt 缺少 CLIENT_VERSION')
} else {
  sources['JetBrains CLIENT_VERSION'] = jbClientVersion
}

const versionTs = readFileSync(join(ROOT, 'packages/core/src/version.ts'), 'utf8')
const coreVersion = /CORE_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(versionTs)?.[1]
if (!coreVersion) {
  fail('packages/core/src/version.ts 缺少 CORE_VERSION')
} else {
  sources['packages/core/src/version.ts CORE_VERSION'] = coreVersion
}

const productVersion = sources['package.json']
for (const [where, value] of Object.entries(sources)) {
  if (!SEMVER.test(value)) fail(`${where} 的版本号 "${value}" 不是合法 SemVer`)
  if (value !== productVersion) {
    fail(`${where} 是 ${value}，与根 package.json 的 ${productVersion} 不一致`)
  }
}

// ---- CHANGELOG 必须已经记了这一版 ----
// 版本号改了但 CHANGELOG 没改，是最常见的"发出去的版本没有说明"。
const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8')
if (!new RegExp(`^## \\[${productVersion.replace(/\./g, '\\.')}\\]`, 'm').test(changelog)) {
  fail(`CHANGELOG.md 里没有 "## [${productVersion}]" 小节（改版本号必须同时写变更说明）`)
}
info.push(`产品版本 ${productVersion}（CHANGELOG 有对应小节）`)

// ---- 协议版本：独立编号，只校验自洽 ----
const protocolSrc = readFileSync(join(ROOT, 'packages/protocol/src/index.ts'), 'utf8')
const protocolVersion = /PROTOCOL_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(protocolSrc)?.[1]
const supportedRaw = /SUPPORTED_PROTOCOL_VERSIONS\s*=\s*\[([^\]]*)\]/.exec(protocolSrc)?.[1] ?? ''
const supported = [...supportedRaw.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1])

if (!protocolVersion) {
  fail('packages/protocol/src/index.ts 缺少 PROTOCOL_VERSION')
} else {
  if (!SEMVER.test(protocolVersion)) fail(`协议版本 "${protocolVersion}" 不是合法 SemVer`)
  if (!supported.includes(protocolVersion)) {
    fail(`SUPPORTED_PROTOCOL_VERSIONS 不包含当前协议版本 ${protocolVersion}`)
  }
  info.push(`协议版本 ${protocolVersion}（支持 ${supported.join(', ')}；与产品版本独立，不参与比较）`)
}

// ---- 输出 ----
for (const line of info) console.log(`  · ${line}`)
if (problems.length > 0) {
  console.error('\n❌ 版本号不一致：')
  for (const p of problems) console.error(`   - ${p}`)
  process.exit(1)
}
console.log(`✅ 版本号一致（产品 ${productVersion}，${Object.keys(sources).length} 处来源）`)
