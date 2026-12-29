#!/usr/bin/env node
// 生成发布清单 + SHA256SUMS。所有分发产物在此登记，用户可用系统工具校验。
//
// 为什么需要：产物是"从 CI 或本地打出来的二进制，经 CDN/网盘/邮件到达用户机器"。
// 中途被截断、被替换、被缓存成旧文件，现象都是"装上了但起不来"。
// 校验和是唯一能在用户侧低成本断言"我拿到的是不是作者发的那份"的手段。
//
// 用法：
//   node scripts/release-manifest.mjs              # 写 dist/release/
//   node scripts/release-manifest.mjs --out <dir>
//
// 产出：
//   dist/release/SHA256SUMS              标准格式，`shasum -a 256 -c` 可直接验
//   dist/release/release-manifest.json   结构化清单（含签名状态、版本、commit）

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = join(HERE, '..')

const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64']

function parseArgs(argv) {
  const out = { out: join(REPO_ROOT, 'dist', 'release') }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') out.out = argv[++i]
  }
  return out
}

function sha256(file) {
  const hash = createHash('sha256')
  hash.update(readFileSync(file))
  return hash.digest('hex')
}

function platformOf(name) {
  return PLATFORMS.find((p) => name.includes(p)) ?? null
}

function readJsonVersion(path, getter) {
  try {
    return getter(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return null
  }
}

function readGradleProperty(path, key) {
  try {
    const m = new RegExp(`^${key}=(.+)$`, 'm').exec(readFileSync(path, 'utf8'))
    return m?.[1]?.trim() ?? null
  } catch {
    return null
  }
}

/**
 * 用 codesign 判断 Mach-O 的签名状态。
 *
 * 这里有个反直觉的真实情况：Bun 发布的 darwin-x64 运行时**自带** Bun 作者团队
 * （Developer ID ... Jarred Sumner）的签名，darwin-arm64 则只是 linker 的 adhoc 签名。
 * 也就是说「有签名」不等于「是我们签的」——直接把这种包发出去，用户看到的是
 * 第三方身份的签名，公证也过不了我们的账号。所以这里既报状态也报签名人。
 */
function darwinSignature(file) {
  const res = spawnSync('codesign', ['-dv', '--verbose=4', file], { encoding: 'utf8' })
  const text = `${res.stdout ?? ''}${res.stderr ?? ''}` // codesign 把这些写到 stderr
  if (res.error) return { state: 'unknown', signer: null, hardenedRuntime: null }

  const authorities = [...text.matchAll(/^Authority=(.+)$/gm)].map((m) => m[1].trim())
  const teamId = /^TeamIdentifier=(.+)$/m.exec(text)?.[1]?.trim() ?? null
  const flags = /flags=(0x[0-9a-f]+)(\([^)]*\))?/m.exec(text)
  const hardenedRuntime = flags ? /\(runtime\)/.test(flags[0]) : null

  if (/code object is not signed at all/.test(text)) {
    return { state: 'unsigned', signer: null, hardenedRuntime: null }
  }

  const adhoc = /Signature=adhoc/.test(text)
  const signer = authorities[0] ?? null
  const expected = process.env.VIBECODING_MACOS_IDENTITY?.trim()

  let state
  if (adhoc) state = 'adhoc'
  else if (!signer) state = 'unknown'
  else if (expected && signer !== expected) state = 'signed-by-other'
  else if (expected && signer === expected) state = 'signed'
  // 没配期望身份时：有证书只能说明"某人签了"，不能算我们的发布签名
  else state = 'signed-by-other'

  return { state, signer, teamId, hardenedRuntime }
}

/**
 * PE 的 Authenticode 签名存在 Certificate Table（数据目录第 5 项）。
 * macOS 上没有 osslsigncode，所以这里直接读 PE 头判断"有没有签名块"——
 * 只判存在性，不判证书链是否可信（那需要 Windows 或 osslsigncode）。
 */
function windowsSignature(file) {
  try {
    const buf = readFileSync(file)
    if (buf.readUInt16LE(0) !== 0x5a4d) return { state: 'not-pe', signer: null }
    const peOff = buf.readUInt32LE(0x3c)
    if (buf.toString('latin1', peOff, peOff + 4) !== 'PE\0\0') return { state: 'not-pe', signer: null }
    const optOff = peOff + 24
    const magic = buf.readUInt16LE(optOff)
    const dirOff = optOff + (magic === 0x20b ? 112 : 96)
    const certSize = buf.readUInt32LE(dirOff + 4 * 8 + 4)
    return certSize > 0 ? { state: 'signature-present', signer: null } : { state: 'unsigned', signer: null }
  } catch {
    return { state: 'unknown', signer: null }
  }
}

/**
 * 判断 JetBrains 插件 zip 是否带签名。
 *
 * 别按 ".sig 文件" 去找 —— Marketplace ZIP Signer 0.1.45 的签名不是独立条目，
 * 而是追加在最后一个文件数据之后、中央目录之前的一段签名存储块
 * （8 字节长度头 + protobuf 负载，见 zip-signer 的 SignatureStorage）。
 * 所以判断方式：中央目录偏移 与 「各条目的局部头+压缩数据」总长之差，
 * 若差值等于该处长度头的值 + 8，即为签名块。
 *
 * 只判断"有没有"，不做密码学验证——真正的验签要用官方 CLI 配证书，
 * 或由 CI 的 verifyPluginSignature 任务完成。结构不符预期时返回 unknown，
 * 不要把它当成 unsigned（那是在不知道的情况下断言"没签"）。
 */
function ideaSignature(file) {
  try {
    const buf = readFileSync(file)
    const eocd = buf.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'))
    if (eocd < 0) return { state: 'unknown', signer: null }
    const cdOffset = buf.readUInt32LE(eocd + 16)
    const cdSize = buf.readUInt32LE(eocd + 12)
    let used = 0
    let pos = cdOffset
    const cdEnd = cdOffset + cdSize
    while (pos < cdEnd - 4 && buf.readUInt32LE(pos) === 0x02014b50) {
      const compSize = buf.readUInt32LE(pos + 20)
      const nameLen = buf.readUInt16LE(pos + 28)
      const extraLen = buf.readUInt16LE(pos + 30)
      const commentLen = buf.readUInt16LE(pos + 32)
      if (compSize === 0xffffffff) return { state: 'unknown', signer: null } // zip64，不猜
      used += 30 + nameLen + extraLen + compSize
      pos += 46 + nameLen + extraLen + commentLen
    }
    const gap = cdOffset - used
    if (gap === 0) return { state: 'unsigned', signer: null }
    if (gap >= 8 && buf.readUInt32LE(used) + 8 === gap) return { state: 'signed', signer: null }
    return { state: 'unknown', signer: null }
  } catch {
    return { state: 'unknown', signer: null }
  }
}

function collect() {
  const items = []

  const coreDir = join(REPO_ROOT, 'dist', 'core')
  if (existsSync(coreDir)) {
    for (const name of readdirSync(coreDir).sort()) {
      if (!name.startsWith('vibecoding-core-')) continue
      const path = join(coreDir, name)
      if (!statSync(path).isFile()) continue
      const platform = platformOf(name)
      const signature =
        platform?.startsWith('darwin')
          ? darwinSignature(path)
          : platform?.startsWith('win32')
            ? windowsSignature(path)
            : { state: 'not-applicable', signer: null }
      items.push({ path, kind: 'core', platform, signature })
    }
  }

  const vscodeDir = join(REPO_ROOT, 'extensions', 'vscode')
  if (existsSync(vscodeDir)) {
    for (const name of readdirSync(vscodeDir).sort()) {
      if (!name.endsWith('.vsix')) continue
      const path = join(vscodeDir, name)
      items.push({ path, kind: 'vscode-vsix', platform: platformOf(name), signature: { state: 'not-checked', signer: null } })
    }
  }

  const ideaDir = join(REPO_ROOT, 'extensions', 'jetbrains', 'build', 'distributions')
  if (existsSync(ideaDir)) {
    for (const name of readdirSync(ideaDir).sort()) {
      if (!name.endsWith('.zip')) continue
      const path = join(ideaDir, name)
      items.push({ path, kind: 'idea-plugin-zip', platform: platformOf(name), signature: ideaSignature(path) })
    }
  }

  return items
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const items = collect()
  if (items.length === 0) {
    console.error('没有可登记的产物：先打包（pnpm vscode:package / jetbrains:package / core:pack）')
    process.exit(1)
  }

  const gitCommit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout?.trim() || null
  const gitDirty = spawnSync('git', ['status', '--porcelain'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout?.trim() !== ''

  const manifest = {
    generatedAt: new Date().toISOString(),
    gitCommit,
    gitDirty,
    versions: {
      core: readJsonVersion(join(REPO_ROOT, 'packages', 'core', 'package.json'), (d) => d.version),
      protocol: readJsonVersion(join(REPO_ROOT, 'packages', 'protocol', 'package.json'), (d) => d.version),
      vscode: readJsonVersion(join(REPO_ROOT, 'extensions', 'vscode', 'package.json'), (d) => d.version),
      jetbrains: readGradleProperty(join(REPO_ROOT, 'extensions', 'jetbrains', 'gradle.properties'), 'pluginVersion'),
    },
    artifacts: items.map((it) => ({
      path: relative(REPO_ROOT, it.path).replaceAll('\\', '/'),
      name: basename(it.path),
      kind: it.kind,
      platform: it.platform,
      size: statSync(it.path).size,
      sha256: sha256(it.path),
      signature: it.signature,
    })),
  }

  mkdirSync(args.out, { recursive: true })
  const sumsPath = join(args.out, 'SHA256SUMS')
  const lines = manifest.artifacts.map((a) => `${a.sha256}  ${a.path}`)
  writeFileSync(sumsPath, `${lines.join('\n')}\n`)

  // 清单放在 SHA256SUMS 旁边，便于用户一起验签
  const manifestPath = join(args.out, 'release-manifest.json')
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

  // 每个产物也拷一份清单到同目录？不做——产物量 700MB，拷来拷去只会让人搞不清哪个才是权威。

  console.log(`登记 ${manifest.artifacts.length} 个产物 → ${relative(REPO_ROOT, args.out)}/`)
  for (const a of manifest.artifacts) {
    const mb = (a.size / 1024 / 1024).toFixed(0)
    const label = {
      signed: '✅ 已签',
      'signed-by-other': '⚠️ 他人证书',
      adhoc: '⚠️ adhoc',
      unsigned: '❌ 未签',
      'signature-present': '? 有签名块(未验)',
      'not-applicable': '— 无需',
      'not-checked': '— 未查',
      unknown: '? 未知',
      'not-pe': '? 非 PE',
    }[a.signature.state] ?? a.signature.state
    const who = a.signature.signer ? `  ${a.signature.signer.slice(0, 48)}` : ''
    console.log(`  ${a.name}  ${mb}MB  ${label}${who}`)
  }
  if (gitDirty) console.log('\n⚠️ 工作区有未提交改动：此清单对应的不是干净的提交，发布前请先提交。')

  // 存在未签名的 darwin/win32 二进制时明确说清后果，别让人以为"打完包就能发"
  const unsignedNative = manifest.artifacts.filter(
    (a) =>
      (a.platform?.startsWith('darwin') || a.platform?.startsWith('win32')) &&
      a.kind === 'core' &&
      a.signature.state !== 'signed',
  )
  if (unsignedNative.length > 0) {
    console.log(`\n⚠️ ${unsignedNative.length} 个原生二进制未用真实证书签名：`)
    for (const a of unsignedNative) console.log(`   ${a.name} (${a.signature.state})`)
    console.log('   macOS 未签名/adhoc 的二进制会被 Gatekeeper 拦截，Windows 会弹 SmartScreen。')
    console.log('   签名：node scripts/sign-artifacts.mjs --require-signature（需证书）')
  }
}

main()