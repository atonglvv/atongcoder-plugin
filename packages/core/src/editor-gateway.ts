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
  sensitivePathReason,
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
  type Policy,
  type StorageReadResult,
  type StorageWriteResult,
  type TerminalResult,
} from '@vibecoding/protocol'

import { RpcError, type Peer } from './rpc.js'

export class EditorGateway {
  constructor(
    private readonly peer: Peer,
    /** 当前握手生效的策略；动态读取，initialize 之前为空 */
    private readonly policy: () => Policy | undefined = () => undefined,
  ) {}

  /** Core 侧最后一道敏感路径闸门：任何 fs 请求发出前都先拒绝敏感路径（含策略追加路径）。 */
  private assertNotSensitive(path: string): void {
    const reason = sensitivePathReason(path, this.policy()?.sensitivePaths)
    if (reason !== undefined) {
      throw new Error(`敏感路径禁止访问：${path}（${reason}）`)
    }
  }

  async fsStat(path: string): Promise<FsStatResult> {
    this.assertNotSensitive(path)
    return (await this.invoke({ op: 'fs/stat', path })) as FsStatResult
  }

  async fsRead(path: string, prefer: 'buffer' | 'disk' = 'buffer'): Promise<FsReadResult> {
    this.assertNotSensitive(path)
    return (await this.invoke({ op: 'fs/read', path, prefer })) as FsReadResult
  }

  async fsWrite(input: {
    path: string
    content: string
    baseVersion: string
    eol: '\n' | '\r\n'
  }): Promise<FsWriteResult> {
    this.assertNotSensitive(input.path)
    return (await this.invoke({ op: 'fs/write', ...input })) as FsWriteResult
  }

  async fsList(input: {
    path: string
    depth: number
    limit: number
    includeHidden: boolean
  }): Promise<FsListResult> {
    this.assertNotSensitive(input.path)
    const res = (await this.invoke({ op: 'fs/list', ...input })) as FsListResult
    // 壳若漏了过滤，Core 也不把敏感条目交给模型
    return {
      ...res,
      entries: res.entries.filter(
        (entry) => sensitivePathReason(entry.path, this.policy()?.sensitivePaths) === undefined,
      ),
    }
  }

  /**
   * 读 IDE 诊断（编译错误/警告）。paths 必填——Agent 只查自己刚动过的文件，
   * 不做全工作区扫描：IDEA 的全量高亮代价高，且"全仓有多少警告"对自纠没用。
   * 壳分析不了的文件不计入 analyzed，不会被当成"0 问题"。
   */
  async diagnostics(paths: string[]): Promise<DiagnosticsResult> {
    for (const path of paths) this.assertNotSensitive(path)
    return (await this.invoke({ op: 'diagnostics/get', paths })) as DiagnosticsResult
  }

  /**
   * 跑一条命令（`terminal/run`）。危险等级不是这条方法的责任——Core 在调它之前
   * 一定已经过了权限引擎与审批；这里只负责把结果原样取回来。
   */
  async runTerminal(input: {
    terminalId: string
    command: string
    cwd: string
    timeoutMs: number
    maxOutputBytes: number
    signal?: AbortSignal
  }): Promise<TerminalResult> {
    const notifyCancel = (): void => {
      this.peer.notify(Methods.terminalCancel, { terminalId: input.terminalId })
    }
    // 已经取消就根本不要发命令：壳侧不必去猜一条从未发出的 terminal/run。
    if (input.signal?.aborted) {
      return {
        exitCode: null,
        stdout: '',
        stderr: '',
        truncated: false,
        timedOut: false,
        interactiveDetected: false,
        redacted: false,
        cancelled: true,
      }
    }
    // 先登记监听再发请求：abort 可能发生在这次反向调用等待期间。
    // 取消是尽力而为的通知，壳仍需把 `terminal/run` 的最终结果回上来。
    input.signal?.addEventListener('abort', notifyCancel, { once: true })
    try {
      return (await this.invoke({
        op: 'terminal/run',
        terminalId: input.terminalId,
        command: input.command,
        cwd: input.cwd,
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
      })) as TerminalResult
    } finally {
      input.signal?.removeEventListener('abort', notifyCancel)
    }
  }

  /** 按 glob 列工作区文件：索引枚举文件用（壳负责尊重 .gitignore / IDE 排除规则） */
  async fsGlob(pattern: string, limit: number): Promise<FsGlobResult> {
    const res = (await this.invoke({ op: 'fs/glob', pattern, limit })) as FsGlobResult
    // 过滤后再交给索引/上下文：被截断的事实原样保留，不把敏感文件算进结果
    return {
      ...res,
      files: res.files.filter(
        (file) => sensitivePathReason(file, this.policy()?.sensitivePaths) === undefined,
      ),
    }
  }

  async fsSearch(input: {
    query: string
    isRegex: boolean
    caseSensitive: boolean
    glob?: string
    maxResults: number
  }): Promise<FsSearchResult> {
    const res = (await this.invoke({
      op: 'fs/search',
      query: input.query,
      isRegex: input.isRegex,
      caseSensitive: input.caseSensitive,
      ...(input.glob === undefined ? {} : { glob: input.glob }),
      maxResults: input.maxResults,
    })) as FsSearchResult
    return {
      ...res,
      matches: res.matches.filter(
        (m) => sensitivePathReason(m.path, this.policy()?.sensitivePaths) === undefined,
      ),
    }
  }

  async terminalRun(input: {
    terminalId: string
    command: string
    cwd: string
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<TerminalResult> {
    return await this.runTerminal({
      terminalId: input.terminalId,
      command: input.command,
      cwd: input.cwd,
      timeoutMs: input.timeoutMs ?? 120_000,
      maxOutputBytes: 65_536,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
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