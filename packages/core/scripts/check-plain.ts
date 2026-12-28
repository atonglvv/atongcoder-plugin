// 架构护栏：Core 必须保持「纯 JS，零原生模块」。
//
// 为什么这条要写成脚本而不是写在文档里：
//   一旦有人 import 了 better-sqlite3 / keyring / tree-sitter，
//   macOS 公证、Windows 签名、Linux glibc 三个分发噩梦会同时爆发，
//   而那时通常已经离发布只有几天。护栏必须在 CI 里挡住。
//
// 同样的理由禁止 Core 直接 import fs / child_process：一切副作用走壳。

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const CORE_ROOT = join(HERE, '..')
const SRC = join(CORE_ROOT, 'src')

/** 命中即失败的模块（含原生绑定的一律列出） */
const FORBIDDEN_MODULES = [
  'better-sqlite3',
  'sqlite3',
  '@napi-rs/keyring',
  'keytar',
  'node-keytar',
  'tree-sitter',
  'web-tree-sitter',
  'sharp',
  'canvas',
  'node-gyp',
]

/** 禁止 Core 直接使用的副作用通道：必须经壳 */
const FORBIDDEN_IMPORTS = ['node:fs', 'node:child_process', 'node:net', 'node:dgram']

/** @vibecoding/protocol/... 之类不算违规 */

interface Violation {
  file: string
  line: number
  rule: string
  text: string
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts')) out.push(full)
  }
  return out
}

function checkImports(): Violation[] {
  const violations: Violation[] = []
  const importRe = /(?:^|\s)(?:import|export)[^'"\n]*['"]([^'"]+)['"]/g
  const requireRe = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g

  for (const file of walk(SRC)) {
    const lines = readFileSync(file, 'utf8').split('\n')
    lines.forEach((line, i) => {
      for (const re of [importRe, requireRe]) {
        re.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = re.exec(line)) !== null) {
          const spec = m[1] ?? ''
          const forbiddenMod = FORBIDDEN_MODULES.find(
            (mod) => spec === mod || spec.startsWith(`${mod}/`),
          )
          if (forbiddenMod) {
            violations.push({
              file: relative(CORE_ROOT, file),
              line: i + 1,
              rule: `禁止依赖原生模块 ${forbiddenMod}`,
              text: line.trim(),
            })
          }
          const forbiddenImport = FORBIDDEN_IMPORTS.find(
            (mod) => spec === mod || spec.startsWith(`${mod}/`),
          )
          if (forbiddenImport) {
            violations.push({
              file: relative(CORE_ROOT, file),
              line: i + 1,
              rule: `禁止直接使用 ${forbiddenImport}（副作用必须经壳）`,
              text: line.trim(),
            })
          }
        }
      }
    })
  }
  return violations
}

function checkPackageJson(): Violation[] {
  const pkg = JSON.parse(readFileSync(join(CORE_ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
  }
  const violations: Violation[] = []
  for (const section of ['dependencies', 'optionalDependencies'] as const) {
    for (const name of Object.keys(pkg[section] ?? {})) {
      const hit = FORBIDDEN_MODULES.find((mod) => name === mod || name.startsWith(`${mod}/`))
      if (hit) {
        violations.push({
          file: 'package.json',
          line: 0,
          rule: `${section} 含原生模块 ${hit}`,
          text: name,
        })
      }
    }
  }
  return violations
}

function checkVersionSync(): Violation[] {
  const pkg = JSON.parse(readFileSync(join(CORE_ROOT, 'package.json'), 'utf8')) as {
    version: string
  }
  const src = readFileSync(join(SRC, 'version.ts'), 'utf8')
  const m = /CORE_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(src)
  if (m?.[1] !== pkg.version) {
    return [
      {
        file: 'src/version.ts',
        line: 0,
        rule: `CORE_VERSION (${m?.[1]}) 与 package.json (${pkg.version}) 不一致`,
        text: '',
      },
    ]
  }
  return []
}

function main(): void {
  const violations = [...checkImports(), ...checkPackageJson(), ...checkVersionSync()]

  if (violations.length === 0) {
    process.stdout.write('✅ plain:check 通过：Core 无原生模块、无直接 fs/子进程、版本一致\n')
    return
  }

  process.stderr.write('❌ plain:check 失败：Core 违反了「纯 JS + 零副作用」约束\n\n')
  for (const v of violations) {
    process.stderr.write(`  ${v.file}:${v.line}  ${v.rule}\n`)
    if (v.text) process.stderr.write(`      ${v.text}\n`)
  }
  process.stderr.write(
    '\n修复方向：原生能力做成可选插件包，通过壳的 request/editor 或独立子进程暴露给 Core。\n',
  )
  process.exit(1)
}

main()