#!/usr/bin/env node
// Core 入口。两种运行方式：
//   ① 开发：tsx src/main.ts --stdio
//   ② 分发：Bun 编译成单文件二进制，壳直接 spawn 它
// 任何情况下协议都走 stdin/stdout，日志走 stderr —— 绝不能往 stdout 打日志，
// 否则会污染 JSON-RPC 流（这是最常见的自定义协议 bug）。

import { AgentServer } from './server.js'
import { Peer } from './rpc.js'
import { CORE_VERSION } from './version.js'
import { PROTOCOL_VERSION } from '@vibecoding/protocol'

interface CliArgs {
  mode: 'stdio'
  version: boolean
}

function parseArgs(argv: string[]): CliArgs {
  let version = false
  let mode: 'stdio' = 'stdio'
  for (const a of argv) {
    if (a === '--version' || a === '-v') version = true
    else if (a === '--stdio') mode = 'stdio'
    else if (a === '--help' || a === '-h') {
      process.stderr.write(
        [
          'vibecoding-core —— agent 内核',
          '',
          '用法: vibecoding-core [--stdio] [--version]',
          '  --stdio     通过 stdin/stdout 提供 JSON-RPC（默认）',
          '  --version   打印版本后退出',
          '',
          `协议版本: ${PROTOCOL_VERSION}`,
        ].join('\n') + '\n',
      )
      process.exit(0)
    } else {
      process.stderr.write(`[core] 未知参数: ${a}（忽略）\n`)
    }
  }
  return { mode, version }
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))

  if (args.version) {
    // 只有在 --version 时才允许写 stdout（壳用它探测二进制可用性）
    process.stdout.write(`${CORE_VERSION}\n`)
    process.exit(0)
  }

  process.stderr.write(`[core] 启动 v${CORE_VERSION}，协议 ${PROTOCOL_VERSION}，stdio 模式\n`)

  const peer = new Peer({
    input: process.stdin,
    output: process.stdout,
    callTimeoutMs: 60_000,
    onFatal: (err) => {
      process.stderr.write(`[core] 致命错误: ${err.stack ?? err.message}\n`)
      process.exit(70) // EX_SOFTWARE
    },
  })

  const server = new AgentServer(peer)

  peer.onRequest((params, method) => server.handle(method, params))
  peer.onNotification((params, method) => server.handleNotification(method, params))

  // 壳断开时优雅退出。不这么做会留下孤儿进程，用户关 IDE 后 Core 还在跑。
  const bye = (): void => {
    peer.dispose()
    process.exit(0)
  }
  process.on('SIGTERM', bye)
  process.on('SIGINT', bye)
  process.stdin.on('end', bye)

  // 未捕获异常必须写 stderr 并退出，绝不吞掉
  process.on('uncaughtException', (err) => {
    process.stderr.write(`[core] uncaughtException: ${err.stack ?? err.message}\n`)
    process.exit(70)
  })
  process.on('unhandledRejection', (reason) => {
    process.stderr.write(`[core] unhandledRejection: ${String(reason)}\n`)
  })
}

main()