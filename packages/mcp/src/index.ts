#!/usr/bin/env node
// MCP stdio 入口：一行一个 JSON-RPC 帧（MCP stdio transport 的换行分隔格式）。
// 日志只允许写 stderr；stdout 只能输出协议帧。
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'

import { safeFallbackPolicy } from '@vibecoding/protocol'

import { MCP_SERVER_VERSION, McpServer } from './server.js'
import { loadPolicyFile, watchPolicyFile } from './policy.js'

interface Args {
  workspace: string
  allowWrite: boolean
  help: boolean
  version: boolean
}

function parseArgs(argv: string[]): Args {
  let workspace = process.cwd()
  let allowWrite = false
  let help = false
  let version = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--workspace' && argv[i + 1]) {
      workspace = argv[++i] ?? workspace
    } else if (a?.startsWith('--workspace=')) {
      workspace = a.slice('--workspace='.length)
    } else if (a === '--allow-write') {
      allowWrite = true
    } else if (a === '--help' || a === '-h') {
      help = true
    } else if (a === '--version' || a === '-v') {
      version = true
    }
  }
  return { workspace, allowWrite, help, version }
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    process.stderr.write(
      [
        'vibecoding-mcp —— Vibecoding MCP server（stdio）',
        '',
        '用法: vibecoding-mcp --workspace <dir> [--allow-write]',
        '  --workspace <dir>  工作区根目录（默认当前目录）',
        '  --allow-write      暴露 write_file（需 baseVersion 乐观锁；默认只读）',
        '  --version          打印版本',
        '',
      ].join('\n'),
    )
    process.exit(0)
  }
  if (args.version) {
    process.stdout.write(`${MCP_SERVER_VERSION}\n`)
    process.exit(0)
  }

  const workspace = resolve(args.workspace)
  const loadedPolicy = loadPolicyFile(workspace)
  if (loadedPolicy.error !== undefined) {
    process.stderr.write(`[mcp] 企业策略加载失败：${loadedPolicy.error}\n`)
    process.exit(1)
  }

  let server: McpServer
  try {
    server = new McpServer({
      workspace,
      allowWrite: args.allowWrite,
      policy: loadedPolicy.policy,
      policySource: loadedPolicy.source,
      policyPath: loadedPolicy.path,
    })
  } catch (err) {
    process.stderr.write(`[mcp] 无法打开工作区：${(err as Error).message}\n`)
    process.exit(1)
  }

  process.stderr.write(
    `[mcp] 启动 v${MCP_SERVER_VERSION}，workspace=${workspace}，` +
      `allowWrite=${args.allowWrite ? 'true' : 'false'}` +
      (loadedPolicy.policy === undefined ? '' : `，policy=${loadedPolicy.source ?? 'unknown'}`) +
      '\n',
  )

  const stopPolicyWatch = watchPolicyFile(workspace, process.env, (loaded) => {
    if (loaded.error !== undefined) {
      if (server.hasPolicy()) {
        process.stderr.write(
          `[mcp] 企业策略热更新无效，继续使用上一份有效策略：${loaded.error}\n`,
        )
        return
      }
      process.stderr.write(
        `[mcp] 企业策略热更新无效且此前没有有效策略，已切换到只读安全兜底：${loaded.error}\n`,
      )
      server.setPolicy(safeFallbackPolicy(), 'fallback:invalid-policy', loaded.path)
      return
    }
    server.setPolicy(loaded.policy, loaded.source, loaded.path)
    process.stderr.write(
      loaded.policy === undefined
        ? '[mcp] 策略文件已移除，已取消企业策略\n'
        : `[mcp] 企业策略已热更新 source=${loaded.source ?? 'unknown'}\n`,
    )
  })

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const write = (obj: unknown): void => {
    process.stdout.write(`${JSON.stringify(obj)}\n`)
  }
  rl.on('line', (line) => {
    if (line.trim() === '') return
    let msg: unknown
    try {
      msg = JSON.parse(line)
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    void server
      .handle(msg)
      .then((res) => {
        if (res) write(res)
      })
      .catch((err) => {
        process.stderr.write(`[mcp] 处理失败：${(err as Error).message}\n`)
      })
  })
  process.stdin.on('end', () => {
    stopPolicyWatch()
    rl.close()
  })
}

main()
