// 交叉编译 Core 为四平台单文件二进制。
//
// 为什么用 Bun 而不是 Node SEA：SEA 基本只能在目标平台构建，且 Windows 要 postject
// 注入再重签名、macOS 要补 entitlement。Bun 的 --target 可在一台 mac 上产出四个平台。
//
// 已知代价（实测 2026-12，Bun 1.5.0）：每个产物约 133–155MB，内含整份运行时。
// 因此发布时必须按平台分包，不能把四个二进制塞进一个 vsix。

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const CORE_ROOT = join(HERE, '..')
const REPO_ROOT = join(CORE_ROOT, '..', '..')
const OUT_DIR = join(REPO_ROOT, 'dist', 'core')
const ENTRY = join(CORE_ROOT, 'src', 'main.ts')

/** 本地交叉编译运行时缓存：避免 Bun 内置下载器偶发断连导致构建失败 */
const LOCAL_CACHE = join(REPO_ROOT, '.buncache')

interface Target {
  /** Bun 的 --target 值 */
  bun: string
  /** 协议里的 Platform，同时决定壳侧的二进制文件名 */
  platform: string
  /** 产物文件名 */
  file: string
  /** 是否需要 .exe */
  exe: boolean
  /** 是否可在当前机器上直接跑冒烟测试 */
  runnableHere: boolean
}

const TARGETS: Target[] = [
  {
    bun: 'bun-darwin-arm64',
    platform: 'darwin-arm64',
    file: 'vibecoding-core-darwin-arm64',
    exe: false,
    runnableHere: true,
  },
  {
    bun: 'bun-darwin-x64',
    platform: 'darwin-x64',
    file: 'vibecoding-core-darwin-x64',
    exe: false,
    runnableHere: true, // Rosetta 可执行，可用于冒烟
  },
  {
    bun: 'bun-linux-x64',
    platform: 'linux-x64',
    file: 'vibecoding-core-linux-x64',
    exe: false,
    runnableHere: false,
  },
  {
    // 协议里允许 linux-arm64（壳在 ARM Linux 上会探测到这个值，如 Graviton、Apple 容器、部分 CI），
    // 早先没有这个 target 会导致壳找不到二进制——补齐，避免"协议允许但发布缺失"。
    bun: 'bun-linux-arm64',
    platform: 'linux-arm64',
    file: 'vibecoding-core-linux-arm64',
    exe: false,
    runnableHere: false,
  },
  {
    bun: 'bun-windows-x64',
    platform: 'win32-x64',
    file: 'vibecoding-core-win32-x64.exe',
    exe: true,
    runnableHere: false,
  },
]

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(0)}MB`
}

/** 协议包编译产物：bun 编译 main.ts 时通过 package.json 的 main 解析到它 */
const PROTOCOL_DIST = join(REPO_ROOT, 'packages', 'protocol', 'dist', 'index.js')

/**
 * 保证协议包已构建。
 *
 * 为什么必须在这里做：pack 用 bun 把 main.ts 打包成单文件二进制，
 * bun 解析 `@vibecoding/protocol` 走的是 package.json 的 main → dist/index.js。
 * 若 dist 不存在，五个目标会一起报「Could not resolve」，而报错文案完全没提"协议包没构建"，
 * 排查成本很高（CI 首次跑就是这么挂的）。前置条件应该由脚本自己兜住。
 */
function ensureProtocolBuilt(): void {
  if (existsSync(PROTOCOL_DIST)) return

  process.stdout.write('协议包尚未构建，先构建 @vibecoding/protocol…\n')
  const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'

  // tsc -b 会读 .tsbuildinfo 判断"无需重建"，即使 dist 已被删掉。
  // 这个缓存文件是纯推导产物，删掉让 tsc 重新计算是最省事且安全的做法。
  const buildInfo = join(REPO_ROOT, 'packages', 'protocol', 'tsconfig.tsbuildinfo')
  if (existsSync(buildInfo)) {
    process.stdout.write('清掉过期的 .tsbuildinfo（它会骗 tsc 说"无需重建"）…\n')
    try {
      rmSync(buildInfo)
    } catch {
      /* 删不掉就继续，下面还有 --force 兜底 */
    }
  }

  try {
    execFileSync(pnpm, ['--filter', '@vibecoding/protocol', 'run', 'build'], { stdio: 'inherit' })
  } catch (err) {
    process.stderr.write(`❌ 协议包构建失败: ${(err as Error).message}\n`)
    process.exit(1)
  }

  // 兜底：无论缓存怎么闹，强制再跑一次增量构建
  if (!existsSync(PROTOCOL_DIST)) {
    process.stdout.write('仍未产出 dist，强制重建…\n')
    try {
      execFileSync(pnpm, ['--filter', '@vibecoding/protocol', 'exec', 'tsc', '-b', '--force'], {
        stdio: 'inherit',
      })
    } catch {
      /* 交给下面的检查统一报错 */
    }
  }

  if (!existsSync(PROTOCOL_DIST)) {
    process.stderr.write(`❌ 协议包构建后仍找不到 ${PROTOCOL_DIST}，打包中止\n`)
    process.exit(1)
  }
}

function main(): void {
  ensureProtocolBuilt()

  const only = process.argv.slice(2).filter((a) => !a.startsWith('-'))
  const selected = only.length
    ? TARGETS.filter((t) => only.includes(t.platform) || only.includes(t.bun))
    : TARGETS

  if (selected.length === 0) {
    process.stderr.write(`未匹配到目标。可选: ${TARGETS.map((t) => t.platform).join(', ')}\n`)
    process.exit(1)
  }

  mkdirSync(OUT_DIR, { recursive: true })

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (existsSync(LOCAL_CACHE)) {
    env['BUN_INSTALL_CACHE_DIR'] = LOCAL_CACHE
    process.stdout.write(`使用本地运行时缓存: ${LOCAL_CACHE}\n`)
  } else {
    process.stdout.write('⚠️  未找到 .buncache，将依赖 Bun 在线下载（可能因网络中断失败）\n')
  }

  process.stdout.write(`输出目录: ${OUT_DIR}\n\n`)

  let failed = 0
  for (const t of selected) {
    const outfile = join(OUT_DIR, t.file)
    const started = Date.now()
    process.stdout.write(`── ${t.platform} ──\n`)
    try {
      execFileSync(
        'bun',
        ['build', '--compile', `--target=${t.bun}`, '--minify', ENTRY, '--outfile', outfile],
        { stdio: ['ignore', 'pipe', 'pipe'], env },
      )
      const size = statSync(outfile).size
      const secs = ((Date.now() - started) / 1000).toFixed(1)
      process.stdout.write(`   ✅ ${t.file}  ${mb(size)}  ${secs}s\n`)
    } catch (err) {
      failed++
      const e = err as { stderr?: Buffer; message: string }
      process.stdout.write(`   ❌ 失败: ${e.stderr?.toString() ?? e.message}\n`)
    }
  }

  process.stdout.write('\n')
  if (failed > 0) {
    process.stderr.write(`❌ ${failed} 个目标失败\n`)
    process.exit(1)
  }
  process.stdout.write('✅ 全部目标编译完成\n')
  process.stdout.write(
    '注意：交叉编译只证明「产物能生成」，不证明「能运行」。' +
      '运行验证必须真机或 CI（Windows/Linux）。\n',
  )
}

main()