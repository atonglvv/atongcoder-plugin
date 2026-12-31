// Core → 壳 的编辑器出口封装。
//
// 硬性规则（架构第 2 条不可协商项）：Core 不直接读文件、不直接起进程。
// 所有 fs / terminal 访问都必须经过壳，理由：
//   ① 未保存的 buffer 只存在于 IDE 里，磁盘上是旧内容
//   ② 写入必须进入 IDE 的 undo 栈，否则用户一次 Ctrl+Z 就丢失全部改动
//   ③ 终端命令必须在 IDE 的可视终端里跑，用户才能看见、才能中断
// 因此 Core 里禁止出现 `import fs` / `child_process` —— 由 plain:check 强制。

import {
  Methods,
  RpcErrorCodes,
  type CheckpointInfo,
  type CheckpointRestoreResult,
  type EditorOp,
  type FsGlobResult,
  type FsListResult,
  type FsReadResult,
  type FsSearchResult,
  type FsStatResult,
  type DiagnosticsResult,
  type FsWriteResult,
  type StorageReadResult,
  type StorageWriteResult,
  type TerminalResult,
} from '@vibecoding/protocol'

import { RpcError, type Peer } from './rpc.js'

export class EditorGateway {
  constructor(private readonly peer: Peer) {}

  async fsStat(path: string): Promise<FsStatResult> {
    return (await this.invoke({ op: 'fs/stat', path })) as FsStatResult
  }

  async fsRead(path: string, prefer: 'buffer' | 'disk' = 'buffer'): Promise<FsReadResult> {
    return (await this.invoke({ op: 'fs/read', path, prefer })) as FsReadResult
  }

  async fsWrite(input: {
    path: string
    content: string
    baseVersion: string
    eol: '\n' | '\r\n'
  }): Promise<FsWriteResult> {
    return (await this.invoke({ op: 'fs/write', ...input })) as FsWriteResult
  }

  async fsList(input: {
    path: string
    depth: number
    limit: number
    includeHidden: boolean
  }): Promise<FsListResult> {
    return (await this.invoke({ op: 'fs/list', ...input })) as FsListResult
  }

  /**
   * 读 IDE 诊断（编译错误/警告）。paths 必填——Agent 只查自己刚动过的文件，
   * 不做全工作区扫描：IDEA 的全量高亮代价高，且"全仓有多少警告"对自纠没用。
   * 壳分析不了的文件不计入 analyzed，不会被当成"0 问题"。
   */
  async diagnostics(paths: string[]): Promise<DiagnosticsResult> {
    return (await this.invoke({ op: 'diagnostics/get', paths })) as DiagnosticsResult
  }

  /**
   * 跑一条命令（`terminal/run`）。危险等级不是这条方法的责任——Core 在调它之前
   * 一定已经过了权限引擎与审批；这里只负责把结果原样取回来。
   */
  async runTerminal(input: {
    command: string
    cwd: string
    timeoutMs: number
    maxOutputBytes: number
  }): Promise<TerminalResult> {
    return (await this.invoke({ op: 'terminal/run', ...input })) as TerminalResult
  }

  /** 按 glob 列工作区文件：索引枚举文件用（壳负责尊重 .gitignore / IDE 排除规则） */
  async fsGlob(pattern: string, limit: number): Promise<FsGlobResult> {
    return (await this.invoke({ op: 'fs/glob', pattern, limit })) as FsGlobResult
  }

  async fsSearch(input: {
    query: string
    isRegex: boolean
    caseSensitive: boolean
    glob?: string
    maxResults: number
  }): Promise<FsSearchResult> {
    return (await this.invoke({
      op: 'fs/search',
      query: input.query,
      isRegex: input.isRegex,
      caseSensitive: input.caseSensitive,
      ...(input.glob === undefined ? {} : { glob: input.glob }),
      maxResults: input.maxResults,
    })) as FsSearchResult
  }

  async terminalRun(input: {
    command: string
    cwd: string
    timeoutMs?: number
  }): Promise<TerminalResult> {
    return (await this.invoke({
      op: 'terminal/run',
      command: input.command,
      cwd: input.cwd,
      timeoutMs: input.timeoutMs ?? 120_000,
      maxOutputBytes: 65_536,
    })) as TerminalResult
  }

  // ── 会话存档（壳侧持久化存储）───────────────────────

  async storageRead(key: string): Promise<StorageReadResult> {
    return (await this.invoke({ op: 'storage/read', key })) as StorageReadResult
  }

  async storageWrite(key: string, content: string): Promise<StorageWriteResult> {
    return (await this.invoke({ op: 'storage/write', key, content })) as StorageWriteResult
  }

  // ── checkpoint（壳侧影子仓库）─────────────────────

  /** 给本轮建一份"动手之前"的快照 */
  async checkpointCreate(input: { turnId: string; label: string }): Promise<CheckpointInfo> {
    return (await this.invoke({ op: 'checkpoint/create', ...input })) as CheckpointInfo
  }

  /** 补拍"写完之后"的状态；没有它，回滚时分不清谁改的文件 */
  async checkpointSettle(checkpointId: string): Promise<void> {
    await this.invoke({ op: 'checkpoint/settle', checkpointId })
  }

  async checkpointList(limit: number): Promise<CheckpointInfo[]> {
    const res = (await this.invoke({ op: 'checkpoint/list', limit })) as CheckpointInfo[] | { items?: CheckpointInfo[] }
    // 壳可能直接返回数组，也可能包一层 { items }：两种都认，别让格式差异炸掉整条链
    return Array.isArray(res) ? res : (res.items ?? [])
  }

  async checkpointRestore(
    checkpointId: string,
    strategy: 'hard' | 'merge',
  ): Promise<CheckpointRestoreResult> {
    return (await this.invoke({ op: 'checkpoint/restore', checkpointId, strategy })) as CheckpointRestoreResult
  }

  private async invoke(op: EditorOp): Promise<unknown> {
    try {
      return await this.peer.call(Methods.requestEditor, op)
    } catch (err) {
      if (err instanceof RpcError) {
        // 壳明确拒绝（例如能力不支持）时，不要重试，直接把错误上抛给调用方决定
        throw new RpcError(
          RpcErrorCodes.unsupportedOp,
          `壳拒绝了编辑器操作 ${op.op}: ${err.message}`,
          err.data,
        )
      }
      throw err
    }
  }
}