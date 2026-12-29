#!/usr/bin/env node
// 探测「宿主机平台」的 Core 二进制（版本 + 握手 + 模型往返）。
//
// 为什么要在本地跑这一步：CI 的 verify job 里就有这一条，而本地 `pnpm verify`
// 之前没有——于是出现过「本地全绿、CI 三个平台全红」的情况（probe 的平台名判定被改坏）。
// 本地与 CI 的覆盖面不对齐，绿就是假绿。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// 与协议枚举一致：win32-x64 / darwin-arm64 / darwin-x64 / linux-x64 / linux-arm64
const key = `${process.platform}-${process.arch}`
const KNOWN = ['win32-x64', 'darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']
if (!KNOWN.includes(key)) {
  console.log(`跳过：宿主机平台 ${key} 不在分发目标里（${KNOWN.join(' / ')}）`)
  process.exit(0)
}

const bin = join(ROOT, 'dist', 'core', `vibecoding-core-${key}`)
if (!existsSync(bin)) {
  console.error(`找不到宿主机二进制：${bin}`)
  console.error('先跑 pnpm core:pack:host（不要跳过——缺了它这一步就等于没验）')
  process.exit(1)
}

const child = spawn(process.execPath, [join(ROOT, 'scripts', 'probe-binary.mjs'), bin], {
  stdio: 'inherit',
})
child.on('exit', (code) => process.exit(code ?? 1))
