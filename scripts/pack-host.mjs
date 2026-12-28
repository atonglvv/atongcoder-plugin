#!/usr/bin/env node
// 只编译「当前机器」对应平台的 Core 二进制。
//
// 为什么需要：CI 的 verify job 要在 Windows / Linux / macOS 上跑壳的冒烟测试，
// 而冒烟测试会去找 dist/core/ 里属于本平台的二进制。全量 core:pack 会为四个平台
// 各下载一份运行时（约 150MB × 4），在三个平台各跑一遍纯属浪费。
//
// 用法: node scripts/pack-host.mjs

import { spawnSync } from 'node:child_process'

const MAP = {
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64',
  'win32-x64': 'win32-x64',
}

const key = `${process.platform}-${process.arch}`
const target = MAP[key]

if (!target) {
  console.error(`当前宿主机 ${key} 没有对应的 Core 目标。已支持: ${Object.keys(MAP).join(', ')}`)
  process.exit(1)
}

console.log(`按宿主机编译单个目标: ${target}`)
const result = spawnSync(
  'pnpm',
  ['--filter', '@vibecoding/core', 'run', 'pack', target],
  { stdio: 'inherit', shell: process.platform === 'win32' },
)

if (result.error) {
  console.error('调用失败:', result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)