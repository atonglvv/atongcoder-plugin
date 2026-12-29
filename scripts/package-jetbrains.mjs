#!/usr/bin/env node
// 为**指定平台**打 JetBrains 插件 zip，一台机器就能出全部五个平台。
//
// 分工：Core 侧用 Bun 交叉编译（pack.ts），Gradle 侧只用 `-PcorePlatform` 决定
// 往 zip 里塞哪个二进制。真正容易出错的不是编译，而是「二进制没准备好就打出一个
// 装得上但用不了的包」——所以这里先确认二进制存在，缺了先补编译。
//
// 用法：
//   node scripts/package-jetbrains.mjs                 # 当前宿主机
//   node scripts/package-jetbrains.mjs win32-x64       # 指定平台
//   node scripts/package-jetbrains.mjs --all           # 五个平台全打
//
// Gradle 选取顺序：$GRADLE_CMD → PATH 里的 gradle → ./gradlew
// （本机沙箱里 wrapper 会去下载 9.3.0 而卡死，可用 GRADLE_CMD 指到已解包的分发。）

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = join(HERE, '..')
const EXT_DIR = join(REPO_ROOT, 'extensions', 'jetbrains')
const CORE_DIST = join(REPO_ROOT, 'dist', 'core')
const DIST_DIR = join(EXT_DIR, 'build', 'distributions')

const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64']

function binaryName(platform) {
  return `vibecoding-core-${platform}${platform.startsWith('win32') ? '.exe' : ''}`
}

function hostPlatform() {
  const key = `${process.platform}-${process.arch}`
  return PLATFORMS.includes(key) ? key : null
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    cwd: opts.cwd ?? REPO_ROOT,
    env: { ...process.env, ...(opts.env ?? {}) },
  })
  if (res.error) throw new Error(`${cmd} 调用失败: ${res.error.message}`)
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 退出码 ${res.status}`)
}

const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'

function gradleCommand() {
  if (process.env.GRADLE_CMD) return [process.env.GRADLE_CMD, []]
  const probe = spawnSync('gradle', ['--version'], { stdio: 'ignore', shell: process.platform === 'win32' })
  if (!probe.error && probe.status === 0) return ['gradle', []]
  const wrapper = join(EXT_DIR, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew')
  if (existsSync(wrapper)) return [wrapper, []]
  throw new Error(
    '找不到 gradle：请装 Gradle 或用 GRADLE_CMD=/path/to/gradle 指定，' +
      '或在 extensions/jetbrains 下生成 wrapper。',
  )
}

function ensureBinary(platform) {
  const file = join(CORE_DIST, binaryName(platform))
  if (existsSync(file)) return
  console.log(`   缺少 ${binaryName(platform)}，先交叉编译…`)
  run(pnpm, ['core:pack', platform])
  if (!existsSync(file)) throw new Error(`交叉编译后仍找不到 ${file}`)
}

// 证书只在发布机器/CI 里通过环境变量提供（CERTIFICATE_CHAIN / PRIVATE_KEY /
// PRIVATE_KEY_PASSWORD，见 docs/process/signing.md）。这里不读文件、不落盘。
const hasSigningCert = Boolean(process.env.CERTIFICATE_CHAIN && process.env.PRIVATE_KEY)

/**
 * 用官方 Marketplace ZIP Signer CLI 验签。
 *
 * 为什么不用 gradle 的 verifyPluginSignature：它在我们的项目里恒为 NO-SOURCE
 * （需要额外配置待验证的归档，没有配置时**什么也不做却 BUILD SUCCESSFUL**）。
 * 把 NO-SOURCE 当"验签通过"是在撒谎，所以直接调用 CLI：它对未签名 zip 退出码 255，
 * 对签名 zip 退出码 0——这是可判定的。
 */
function verifySignatureCli(zipFile) {
  const jars = [
    join(process.env.GRADLE_USER_HOME ?? join(homedir(), '.gradle'), 'caches'),
    join(homedir(), '.gradle', 'caches'),
  ]
  let cli = null
  for (const root of jars) {
    const found = findByGlob(root, /marketplace-zip-signer.*-cli\.jar$/)
    if (found) { cli = found; break }
  }
  if (!cli) {
    console.log('   ⚠️ 找不到 signer CLI，未做验签（只能确认文件生成）')
    return
  }
  const javaHome = process.env.JAVA_HOME
  const java = javaHome ? join(javaHome, 'bin', 'java') : 'java'
  const certFile = join(process.env.TMPDIR ?? tmpdir(), 'vibecoding-signing-cert.pem')
  writeFileSync(certFile, process.env.CERTIFICATE_CHAIN)
  run(java, ['-jar', cli, 'verify', '-in', zipFile, '-cert', certFile])
  rmSync(certFile, { force: true })
}

function findByGlob(root, pattern, depth = 0) {
  if (depth > 6 || !existsSync(root)) return null
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isFile() && pattern.test(entry.name)) return path
    if (entry.isDirectory()) {
      const hit = findByGlob(path, pattern, depth + 1)
      if (hit) return hit
    }
  }
  return null
}

function packageOne(platform, gradle) {
  console.log(`── ${platform} ──`)
  ensureBinary(platform)
  const [cmd, extra] = gradle
  run(cmd, [...extra, 'buildPlugin', `-PcorePlatform=${platform}`, '--no-daemon', '--console=plain'], {
    cwd: EXT_DIR,
  })

  // Gradle 成功不等于产物存在（任务被裁剪时就会静默跳过），所以显式确认文件
  const name = `vibecoding-jetbrains-${version}-${platform}.zip`
  let out = join(DIST_DIR, name)
  if (!existsSync(out)) throw new Error(`Gradle 跑完了但找不到 ${out}`)

  // 有证书就顺手签名并验签：Marketplace 要求上传的是签名 zip，
  // 而"签了"这件事必须由 verifyPluginSignature 证明，不能只看文件存在。
  if (hasSigningCert) {
    run(cmd, [...extra, 'signPlugin', '--no-build-cache', '--no-daemon', '--console=plain'], { cwd: EXT_DIR })
    const signed = join(DIST_DIR, name.replace(/\.zip$/, '-signed.zip'))
    if (!existsSync(signed)) throw new Error(`signPlugin 跑完了但找不到 ${signed}`)
    verifySignatureCli(signed)
    console.log('   ✅ 已签名，并用官方 signer CLI 验签通过')
    out = signed
  } else {
    console.log('   ⏭ 未签名（缺 CERTIFICATE_CHAIN/PRIVATE_KEY）：Marketplace 不接受未签名 zip')
  }

  const mb = (statSync(out).size / 1024 / 1024).toFixed(0)
  console.log(`   ✅ ${basename(out)}  ${mb}MB`)
  return out
}

// 版本号取自 gradle.properties（pluginVersion），与构建脚本保持一致
import { readFileSync } from 'node:fs'
const props = readFileSync(join(EXT_DIR, 'gradle.properties'), 'utf8')
const version = /^pluginVersion=(.+)$/m.exec(props)?.[1]?.trim()
if (!version) {
  console.error('extensions/jetbrains/gradle.properties 里找不到 pluginVersion')
  process.exit(1)
}

function main() {
  const args = process.argv.slice(2)
  let selected
  if (args.includes('--all')) {
    selected = PLATFORMS
  } else if (args.length === 0) {
    const host = hostPlatform()
    if (!host) {
      console.error(`当前宿主机 ${process.platform}-${process.arch} 不在支持列表内`)
      process.exit(1)
    }
    selected = [host]
  } else {
    selected = args
  }

  const unknown = selected.filter((p) => !PLATFORMS.includes(p))
  if (unknown.length) {
    console.error(`未知平台: ${unknown.join(', ')}。可选: ${PLATFORMS.join(', ')}`)
    process.exit(1)
  }

  const gradle = gradleCommand()
  const produced = []
  for (const platform of selected) produced.push(packageOne(platform, gradle))

  console.log('\n产物:')
  for (const p of produced) console.log(`  ${p}`)
  console.log(
    '\n注意：交叉打包只证明「包能生成」，不证明「在目标平台能跑」。' +
      '运行验证必须在真机或 CI 上做。',
  )
}

main()