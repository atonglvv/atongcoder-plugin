#!/usr/bin/env node
// 给原生二进制签名（骨架 —— 能在没有证书时如实说"没签"，不要假装成功）。
//
// 背景：Core 是 Bun 打出来的单二进制，里面带 JavaScriptCore（JIT）。
//   - macOS：未签名/仅 adhoc 的二进制会被 Gatekeeper 拦；开 hardened runtime 后
//     JIT 需要 entitlements 豁免（见 config/macos-entitlements.plist），否则签完反而不启动。
//   - Windows：未签会触发 SmartScreen 蓝底警告。
//
// 用法：
//   node scripts/sign-artifacts.mjs                        # 用环境里的身份签（没有就如实跳过）
//   node scripts/sign-artifacts.mjs --adhoc                # 本地 adhoc 签名，验证脚本链路
//   node scripts/sign-artifacts.mjs --require-signature    # 要求真证书，缺失即失败（发布用）
//
// 需要的环境变量（发布机器/CI secret，**不要写进仓库**）：
//   macOS  VIBECODING_MACOS_IDENTITY="Developer ID Application: Your Name (TEAMID)"
//   公证   VIBECODING_NOTARY_APPLE_ID / VIBECODING_NOTARY_TEAM_ID / VIBECODING_NOTARY_PASSWORD
//   Windows VIBECODING_WINDOWS_PFX / VIBECODING_WINDOWS_PFX_PASSWORD（需要 osslsigncode）

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = join(HERE, '..')
const CORE_DIR = join(REPO_ROOT, 'dist', 'core')
const ENTITLEMENTS = join(REPO_ROOT, 'config', 'macos-entitlements.plist')

function parseArgs(argv) {
  return {
    adhoc: argv.includes('--adhoc'),
    requireSignature: argv.includes('--require-signature'),
    notarize: argv.includes('--notarize'),
    dryRun: argv.includes('--dry-run'),
  }
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', ...opts })
  if (res.error) throw new Error(`${cmd} 无法执行: ${res.error.message}`)
  return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim() }
}

function darwinBinaries() {
  if (!existsSync(CORE_DIR)) return []
  return readdirSync(CORE_DIR)
    .filter((n) => n.startsWith('vibecoding-core-darwin-'))
    .map((n) => join(CORE_DIR, n))
    .filter((p) => statSync(p).isFile())
}

function windowsBinaries() {
  if (!existsSync(CORE_DIR)) return []
  return readdirSync(CORE_DIR)
    .filter((n) => n.startsWith('vibecoding-core-win32-'))
    .map((n) => join(CORE_DIR, n))
    .filter((p) => statSync(p).isFile())
}

function signDarwin(file, identity, args) {
  if (args.dryRun) {
    console.log(`  [dry-run] codesign --sign ${identity} ${file}`)
    return true
  }
  // --options runtime：硬运行时（公证要求）
  // --timestamp：安全时间戳，证书过期后签名仍有效（adhoc 不支持，故放在参数分支外单独判断）
  const codesignArgs = ['--force', '--options', 'runtime', '--entitlements', ENTITLEMENTS, '--sign', identity, file]
  if (identity !== '-') codesignArgs.splice(1, 0, '--timestamp')

  const sign = run('codesign', codesignArgs)
  if (sign.status !== 0) {
    console.log(`  ❌ 签名失败：${sign.out.split('\n').slice(0, 3).join(' / ')}`)
    return false
  }
  const verify = run('codesign', ['--verify', '--strict', '--verbose=2', file])
  if (verify.status !== 0) {
    console.log(`  ❌ 签名校验失败：${verify.out.split('\n').slice(0, 3).join(' / ')}`)
    return false
  }
  // 关键一步：签名会改变二进制，必须证明它还能跑。
  // hardened runtime 缺 JIT 豁免时，现象就是"签名成功后一启动就崩"。
  const probe = run(file, ['--version'])
  if (probe.status !== 0) {
    console.log(`  ❌ 签名后无法启动（大概率是 entitlements 缺 JIT 豁免）：${probe.out.slice(0, 200)}`)
    return false
  }
  console.log(`  ✅ 已签并验证可启动：${probe.out}`)
  return true
}

function notarizeDarwin(file) {
  const appleId = process.env.VIBECODING_NOTARY_APPLE_ID
  const teamId = process.env.VIBECODING_NOTARY_TEAM_ID
  const password = process.env.VIBECODING_NOTARY_PASSWORD
  if (!appleId || !teamId || !password) {
    console.log('  ⏭ 跳过公证：缺 VIBECODING_NOTARY_APPLE_ID / _TEAM_ID / _PASSWORD')
    return null
  }
  // 公证接受 zip：Core 是裸二进制，先打包再提交（用 ditto 保留可执行位）
  const zip = `${file}.zip`
  const pack = run('ditto', ['-c', '-k', '--keepParent', file, zip])
  if (pack.status !== 0) {
    console.log(`  ❌ 打包失败：${pack.out.slice(0, 200)}`)
    return false
  }
  const submit = run('xcrun', [
    'notarytool', 'submit', zip,
    '--apple-id', appleId, '--team-id', teamId, '--password', password,
    '--wait',
  ])
  // 裸二进制不能 staple（只有 bundle/dmg 可以），所以公证结果只体现在 Apple 的票据库里
  const ok = submit.status === 0 && /status: Accepted/.test(submit.out)
  console.log(ok ? '  ✅ 公证通过' : `  ❌ 公证未通过：${submit.out.split('\n').slice(-3).join(' / ')}`)
  return ok
}

function signWindows(file, args) {
  const pfx = process.env.VIBECODING_WINDOWS_PFX
  if (!pfx) {
    console.log('  ⏭ 跳过：缺 VIBECODING_WINDOWS_PFX（Authenticode 证书）')
    return null
  }
  const probe = spawnSync('osslsigncode', ['--version'], { encoding: 'utf8' })
  if (probe.error) {
    console.log('  ⏭ 跳过：本机没有 osslsigncode（brew install osslsigncode / Windows SDK signtool）')
    return null
  }
  if (args.dryRun) {
    console.log(`  [dry-run] osslsigncode sign -pkcs12 ${pfx} ${file}`)
    return true
  }
  const signed = `${file}.signed`
  const res = run('osslsigncode', [
    'sign', '-pkcs12', pfx,
    '-pass', process.env.VIBECODING_WINDOWS_PFX_PASSWORD ?? '',
    '-h', 'sha256', '-ts', 'http://timestamp.digicert.com',
    '-in', file, '-out', signed,
  ])
  if (res.status !== 0) {
    console.log(`  ❌ 签名失败：${res.out.slice(0, 300)}`)
    return false
  }
  const verify = run('osslsigncode', ['verify', '-in', signed])
  console.log(verify.status === 0 ? '  ✅ Windows 签名完成并校验通过' : '  ❌ 校验失败')
  return verify.status === 0
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const identity = args.adhoc ? '-' : (process.env.VIBECODING_MACOS_IDENTITY?.trim() || null)

  const darwin = darwinBinaries()
  const windows = windowsBinaries()
  if (darwin.length === 0 && windows.length === 0) {
    console.error('dist/core 里没有原生二进制，先 pnpm core:pack')
    process.exit(1)
  }

  console.log(`待签：macOS ${darwin.length} 个，Windows ${windows.length} 个`)
  if (!identity) {
    const msg = '缺少 VIBECODING_MACOS_IDENTITY：macOS 侧不会签名（可用 --adhoc 做本地链路验证）'
    if (args.requireSignature) {
      console.error(`❌ ${msg}`)
      process.exit(1)
    }
    console.log(`⏭ ${msg}`)
  }

  let failed = 0
  let signedCount = 0

  for (const file of darwin) {
    console.log(`\nmacOS: ${file.split('/').pop()}`)
    if (!identity) continue
    if (identity !== '-') {
      // 真证书签名前确认身份存在，避免 codesign 报一句"no identity found"就结束
      const found = run('security', ['find-identity', '-v', '-p', 'codesigning'])
      if (!found.out.includes(identity)) {
        console.error(`❌ 钥匙串里找不到身份：${identity}`)
        failed++
        continue
      }
    }
    if (signDarwin(file, identity, args)) {
      signedCount++
      if (args.notarize && identity !== '-') {
        const ok = notarizeDarwin(file)
        if (ok === false) failed++
      }
    } else failed++
  }

  for (const file of windows) {
    console.log(`\nWindows: ${file.split('/').pop()}`)
    const ok = signWindows(file, args)
    if (ok === true) signedCount++
    else if (ok === false) failed++
    else if (args.requireSignature) {
      console.error('❌ --require-signature 要求 Windows 也签名，但缺少证书')
      failed++
    }
  }

  console.log(`\n签名完成：${signedCount} 个成功，${failed} 个失败`)
  if (failed > 0) process.exit(1)
  if (signedCount === 0) {
    console.log('⚠️ 没有任何二进制被签名——这不是"完成"，只是骨架跑通了路径。')
    console.log('   发布前必须配好证书，否则 macOS 会拦截、Windows 会弹警告。')
  }
}

main()