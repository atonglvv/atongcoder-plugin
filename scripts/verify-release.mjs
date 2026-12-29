#!/usr/bin/env node
// 校验发布清单：重算 SHA256，与清单逐项比对。
//
// 用户侧用法（下载完产物后）：
//   node scripts/verify-release.mjs            # 从 dist/release/ 读清单
//   node scripts/verify-release.mjs --dir <发布目录>
//
// 这不只是"作者自查"工具，也是文档里给用户的那条命令——两边用同一份代码，
// 才不会出现"作者验的和你验的不是一回事"。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = join(HERE, '..')

function parseArgs(argv) {
  const out = { dir: join(REPO_ROOT, 'dist', 'release'), manifest: null }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir') out.dir = resolve(argv[++i])
    if (argv[i] === '--manifest') out.manifest = resolve(argv[++i])
  }
  return out
}

function sha256(file) {
  const hash = createHash('sha256')
  hash.update(readFileSync(file))
  return hash.digest('hex')
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  const manifestPath = args.manifest ?? join(args.dir, 'release-manifest.json')

  if (!existsSync(manifestPath)) {
    console.error(`找不到清单：${manifestPath}（先跑 node scripts/release-manifest.mjs）`)
    process.exit(1)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) {
    console.error('清单里没有产物，视为校验失败（空清单等于什么都没保证）')
    process.exit(1)
  }

  let ok = 0
  const problems = []

  for (const a of manifest.artifacts) {
    const abs = resolve(REPO_ROOT, a.path)
    if (!existsSync(abs)) {
      problems.push(`缺失: ${a.path}`)
      continue
    }
    const actual = sha256(abs)
    if (actual !== a.sha256) {
      problems.push(`校验和不符: ${a.path}\n    清单 ${a.sha256}\n    实得 ${actual}`)
      continue
    }
    ok++
  }

  // SHA256SUMS 也要对着核一遍：它是用户真正会拿去跑的那份文件
  const sumsPath = join(args.dir, 'SHA256SUMS')
  if (existsSync(sumsPath)) {
    const lines = readFileSync(sumsPath, 'utf8').split('\n').filter((l) => l.trim() !== '')
    const byPath = new Map(manifest.artifacts.map((a) => [a.path, a.sha256]))
    for (const line of lines) {
      const m = /^([0-9a-f]{64})\s{1,2}(.+)$/.exec(line)
      if (!m) {
        problems.push(`SHA256SUMS 格式不对: ${line.slice(0, 60)}`)
        continue
      }
      const [, hash, path] = m
      if (!byPath.has(path)) problems.push(`SHA256SUMS 里有清单没有的文件: ${path}`)
      else if (byPath.get(path) !== hash) problems.push(`SHA256SUMS 与清单不一致: ${path}`)
    }
    if (lines.length !== manifest.artifacts.length) {
      problems.push(`SHA256SUMS 行数 ${lines.length} ≠ 清单产物数 ${manifest.artifacts.length}`)
    }
  } else {
    problems.push(`缺少 SHA256SUMS：${sumsPath}`)
  }

  console.log(`清单：${relative(REPO_ROOT, manifestPath)}`)
  console.log(`  commit ${manifest.gitCommit ?? '(未知)'}  生成于 ${manifest.generatedAt}`)
  console.log(`  产物 ${manifest.artifacts.length} 个，通过 ${ok} 个`)

  if (problems.length > 0) {
    console.log('\n❌ 校验失败：')
    for (const p of problems) console.log(`  - ${p}`)
    process.exit(1)
  }
  console.log('\n✅ 全部产物校验和一致（含 SHA256SUMS 自身格式与内容）')
}

main()