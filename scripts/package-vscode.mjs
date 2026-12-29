#!/usr/bin/env node
// 为**指定平台**打包 VS Code 扩展（.vsix），并把该平台的 Core 自动放进 extension/bin/。
//
// 为什么需要这个脚本：之前 bin/ 里的 Core 靠手工 `cp dist/core/... extensions/vscode/bin/`，
// 打出来的 vsix 也只覆盖当时那一个平台。手工步骤有两个真实后果：
//   1. 忘了复制 → 打出个「装得上但用不了」的包（IDEA 侧就是被这个问题坑过一轮）；
//   2. 只打单平台 → Windows/Linux 用户装了跑不起来，而包名看不出区别。
//
// vsce 的 `--target` 只决定**清单里声明的目标平台**，它不会替我们放二进制，
// 所以「选平台 → 放对应二进制 → 清掉其它平台二进制」这三步必须由本脚本负责。
//
// 用法：
//   node scripts/package-vscode.mjs                 # 当前宿主机
//   node scripts/package-vscode.mjs linux-x64       # 指定平台
//   node scripts/package-vscode.mjs --all           # 五个平台全打
//
// 前置：dist/core/ 里要有对应二进制。缺了会自动跑 `pnpm core:pack <平台>` 交叉编译。

import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = join(HERE, '..')
const EXT_DIR = join(REPO_ROOT, 'extensions', 'vscode')
const CORE_DIST = join(REPO_ROOT, 'dist', 'core')
const BIN_DIR = join(EXT_DIR, 'bin')
const NPM_CACHE = join(REPO_ROOT, '.cache', 'npm')

/** 与 packages/core/scripts/pack.ts 的 TARGETS 保持一致；vsce 的 --target 取值同样如此。 */
const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64']

function binaryName(platform) {
  return `vibecoding-core-${platform}${platform.startsWith('win32') ? '.exe' : ''}`
}

function hostPlatform() {
  const os = process.platform // darwin | linux | win32
  const arch = process.arch // arm64 | x64
  const key = `${os}-${arch}`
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

function ensureBinary(platform) {
  const file = join(CORE_DIST, binaryName(platform))
  if (existsSync(file)) {
    console.log(`   使用已有 Core: ${file}`)
    return file
  }
  console.log(`   缺少 ${binaryName(platform)}，开始交叉编译…`)
  run(pnpm, ['core:pack', platform])
  if (!existsSync(file)) {
    throw new Error(`交叉编译后仍找不到 ${file}`)
  }
  return file
}

/** 把 bin/ 清空后只留本平台的二进制：避免一个 vsix 里塞进多份 130MB+ 的运行时。 */
function stageBinary(platform) {
  rmSync(BIN_DIR, { recursive: true, force: true })
  mkdirSync(BIN_DIR, { recursive: true })
  const src = ensureBinary(platform)
  const dest = join(BIN_DIR, binaryName(platform))
  copyFileSync(src, dest)
  console.log(`   已放入 extension/bin/${binaryName(platform)}`)
  return dest
}

function packageOne(platform) {
  const version = JSON.parse(readFileSync(join(EXT_DIR, 'package.json'), 'utf8')).version
  const out = join(EXT_DIR, `vibecoding-vscode-${version}-${platform}.vsix`)

  console.log(`── ${platform} ──`)
  stageBinary(platform)

  // 重新构建一次 extension 产物，保证 vsix 里的代码是当前源码
  run(pnpm, ['--filter', 'vibecoding-vscode', 'run', 'build'])

  run(
    'npx',
    [
      '--yes',
      '@vscode/vsce',
      'package',
      '--no-dependencies',
      '--target',
      platform,
      '--out',
      out,
    ],
    { cwd: EXT_DIR, env: { npm_config_cache: NPM_CACHE } },
  )

  if (!existsSync(out)) throw new Error(`vsce 未产出 ${out}`)
  const mb = (statSync(out).size / 1024 / 1024).toFixed(1)
  console.log(`   ✅ ${out}  ${mb}MB`)
  return out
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

  mkdirSync(NPM_CACHE, { recursive: true })

  const produced = []
  try {
    for (const platform of selected) produced.push(packageOne(platform))
  } finally {
    // 不管成功失败都清掉 bin/：它是纯构建中间产物，留在工作区会让人误以为是源码
    rmSync(BIN_DIR, { recursive: true, force: true })
  }

  console.log('\n产物:')
  for (const p of produced) console.log(`  ${p}`)
  console.log(
    '\n注意：交叉打包只证明「包能生成」，不证明「在目标平台能跑」。' +
      '运行验证必须在真机或 CI 上做。',
  )
}

main()
