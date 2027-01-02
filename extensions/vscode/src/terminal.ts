// Agent 终端执行（`terminal/run`）的实现。
//
// 为什么单独成文件、并且不 import vscode：
//   终端最容易出"假成功"——命令还在跑就说成功、被信号杀掉就编一个 exitCode 0、
//   输出把内存吃爆、等输入的地方挂到超时。这些行为必须是能被 Node 单测钉住的确定性逻辑，
//   所以进程能力全部走注入的 host（测试用假进程，不需要真 spawn）。
//
// 已知局限（诚实交代，别当成已解决）：
//   - 我们起的是**非 TTY** 的管道子进程，不是 IDE 的集成终端。交互式程序（vim/ssh/passwd）
//     在这里要么立刻退、要么等到超时；`interactiveDetected` 只是启发式，**会漏报也会误报**
//   - Windows 上走 cmd.exe，引号/管道/`^` 的转义由 cmd 自己再解析一遍，复杂命令可能被改写
//   - UTF-8 按字节上限截断，截断点靠 StringDecoder 保证不切半个字符；非 UTF-8 输出会被替换字符污染

import { isAbsolute, relative, resolve, sep } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import {
  redactTerminalOutput,
  sanitizeTerminalEnvironment,
  sensitiveEnvironmentValues,
  terminalCommandSensitiveReason,
  type TerminalResult,
} from '@vibecoding/protocol'

/** 一条命令被翻译成"可执行文件 + 参数"，纯数据，便于单测直接断言形态 */
export interface SpawnSpec {
  file: string
  args: string[]
}

/** 单流内存上限相对 maxOutputBytes 的倍数：Core 还要做展示级截断，这里只管别把内存吃爆 */
const HOST_ACCUMULATE_FACTOR = 4

/** SIGTERM 之后给进程的宽限：来不及收尾就 SIGKILL */
const GRACE_MS = 2000

/** 交互提示的判定只看输出末尾这段，避免命令早期日志里的 "Are you sure" 造成长期误报 */
const TAIL_CHARS = 2000

/**
 * 明显是交互式程序的保守名单。
 * 只用"程序名"简单匹配：带路径也会被 basename 掉（`/usr/bin/vim` 一样算），
 * 不做参数级推断——宁可漏报（少提示一次），也不要天天误报把提示变成噪音。
 * 注意 ssh/mysql 之类只在**没有任何参数**时才算交互式入口（带参数多半是执行单条命令）。
 */
const INTERACTIVE_PROGRAMS = new Set([
  'vim',
  'vi',
  'nvim',
  'nano',
  'emacs',
  'pico',
  'less',
  'more',
  'top',
  'htop',
  'watch',
  'man',
  'ssh',
  'telnet',
  'ftp',
  'sftp',
  'mysql',
  'psql',
  'redis-cli',
  'sqlite3',
  'irb',
  'python',
  'python3',
  'node',
  'bash',
  'zsh',
  'sh',
  'powershell',
  'pwsh',
])

/** 输出末尾出现这些就怀疑进程在等人输入（大小写不敏感） */
const PROMPT_PATTERNS: RegExp[] = [
  /password\s*[:：]?/i,
  /\[y\/n\]/i,
  /\(y\/n\)/i,
  /are you sure/i,
  /请输入/,
  /\(yes\/no\)/i,
  /press any key/i,
]

/**
 * 把命令字符串翻译成"可执行文件 + 参数"。
 *
 * win32：`cmd.exe /d /s /c "<command>"`。
 *   - `/d` 关掉 AutoRun，避免用户注册表里的启动脚本混进来
 *   - `/s` 让它只剥掉**最外层**那对引号，内部引号/管道原样交给命令自己解析
 *   - 命令里已经含 `"` 时不再套外层引号：套了反而会被 cmd 剥错位置，这里选择原样交给它
 * 其它平台：`/bin/sh -c <command>`（不读用户的 profile，行为比 `bash -lc` 更可预测）。
 *
 * `env` 只用来取 Windows 的 ComSpec（`buildSpawn` 仍是纯函数，由调用方喂环境）。
 */
export function buildSpawn(
  command: string,
  platform: NodeJS.Platform | string,
  env: Record<string, string | undefined> = {},
): SpawnSpec {
  if (platform === 'win32') {
    const shell = env['ComSpec'] || env['COMSPEC'] || 'cmd.exe'
    const arg = command.includes('"') ? command : `"${command}"`
    return { file: shell, args: ['/d', '/s', '/c', arg] }
  }
  return { file: '/bin/sh', args: ['-c', command] }
}

/**
 * 子进程的最小能力面。
 * 故意只有"收数据/收退出/发信号"三件事：这正好是测试假进程要实现的全部，
 * 写成完整 ChildProcess 只会逼测试去 mock 一堆用不上的字段。
 */
export interface TerminalProcess {
  onStdout(cb: (chunk: Buffer) => void): void
  onStderr(cb: (chunk: Buffer) => void): void
  /** 正常退出给 code；被信号杀掉时 code 为 null，signal 是信号名 */
  onExit(cb: (code: number | null, signal: string | null) => void): void
  kill(signal: 'SIGTERM' | 'SIGKILL'): void
}

/** 壳注入的进程/时钟能力（VS Code 实现见 coreClient.ts 的 terminalRun） */
export interface TerminalHost {
  platform: NodeJS.Platform | string
  spawn(spec: SpawnSpec, options: { cwd: string; env: Record<string, string> }): TerminalProcess
  /** 超时/宽限用的定时器；默认用真实 setTimeout */
  setTimeout?(cb: () => void, ms: number): unknown
  clearTimeout?(handle: unknown): void
  /** 当前时间，只用于"定时器提前触发"的自我纠正；默认 Date.now */
  now?(): number
  /** Windows 下取 ComSpec 用 */
  env?: Record<string, string | undefined>
}

export interface TerminalRequest {
  command: string
  cwd: string
  timeoutMs?: number | undefined
  maxOutputBytes?: number | undefined
}

export interface TerminalOptions {
  /** 覆盖宽限期（测试用），生产用 2s */
  graceMs?: number
  /** 单流累积上限的倍数覆盖（测试用） */
  accumulateFactor?: number
  /** 用户取消信号：触发后终止子进程，并如实返回 cancelled */
  signal?: AbortSignal
}

/** 有界累积器：按字节计上限，靠 StringDecoder 保证不切半个 UTF-8 字符 */
class BoundedSink {
  private readonly decoder = new StringDecoder('utf8')
  private readonly parts: string[] = []
  private bytes = 0
  /** 因为撞上限而停止累积：由 host 上报，Core 仍会按 maxOutputBytes 做展示级截断 */
  overflowed = false
  private ended = false

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    if (this.ended || this.overflowed) return
    const remaining = this.limit - this.bytes
    if (remaining <= 0) {
      this.overflowed = true
      return
    }
    if (chunk.length > remaining) {
      // 只喂能装下的前缀：StringDecoder 会把末尾不完整的多字节序列留在内部，
      // 所以 toString 出来的最后一个字符一定是完整的（不会出现半个汉字）
      this.parts.push(this.decoder.write(chunk.subarray(0, remaining)))
      this.bytes += remaining
      this.overflowed = true
      return
    }
    this.parts.push(this.decoder.write(chunk))
    this.bytes += chunk.length
  }

  end(): string {
    if (!this.ended) {
      this.ended = true
      // 截断时不 end()：把残缺的尾部字节当成"数据到此为止"，
      // 而不是补一个 U+FFFD 让 Agent 以为输出里真有乱码
      if (!this.overflowed) this.parts.push(this.decoder.end())
    }
    return this.parts.join('')
  }
}

/** 取命令的"程序名"：去掉引号与路径前缀，便于和交互式名单比对 */
function programName(command: string): string {
  const first = command.trim().split(/\s+/)[0] ?? ''
  const unquoted = first.replace(/^["']|["']$/g, '')
  const base = unquoted.split('/').pop() ?? unquoted
  return base.replace(/\.(exe|cmd|bat)$/i, '').toLowerCase()
}

/**
 * 命令本身就是明显交互式程序（且没带参数）→ 认为会等人输入。
 * 这是启发式：`vim -u NONE file.txt` 之类带参数的会被漏掉，
 * 而 `node script.js`（其实非交互）会因为我们只看程序名而误报？——不会：
 * 带参数就不算，所以真正的 REPL（裸 `python`）命中、跑脚本（`python x.py`）不命中。
 */
export function looksInteractiveCommand(command: string): boolean {
  const tokens = command.trim().split(/\s+/).filter(Boolean)
  if (tokens.length !== 1) return false
  return INTERACTIVE_PROGRAMS.has(programName(command))
}

/** 输出末尾是否像在等输入（只看末尾，避免长日志里的旧提示长期误报） */
export function looksLikePrompt(output: string): boolean {
  const tail = output.slice(-TAIL_CHARS)
  return PROMPT_PATTERNS.some((re) => re.test(tail))
}

/**
 * 把 cwd 收口到工作区根内，并解析符号链接后再做一次边界检查。
 *
 * 为什么不能只做字符串归一：根目录里一个指向 `/` 或 home 的软链接，词法上仍在工作区里，
 * 但子进程实际会在外部目录执行。realpath 由壳注入（VS Code 用 node:fs 的 realpathSync），
 * 保持本文件不碰 fs、可单测。检查与实际 spawn 之间仍有 TOCTOU 窗口，这不是内核级隔离。
 */
export function resolveTerminalCwd(
  root: string,
  requested: string,
  realpath: (path: string) => string,
): string {
  if (requested.startsWith('file:')) {
    throw new Error(`terminal/run: cwd 必须是路径而不是 URI：${requested}`)
  }
  const lexicalRoot = resolve(root)
  const abs = requested === '' || requested === '.' ? lexicalRoot : resolve(lexicalRoot, requested)
  const lexicalRel = relative(lexicalRoot, abs)
  if (lexicalRel === '..' || lexicalRel.startsWith(`..${sep}`) || isAbsolute(lexicalRel)) {
    throw new Error(`terminal/run: cwd 越出工作区，已拒绝执行：${requested}`)
  }

  let canonicalRoot: string
  let canonical: string
  try {
    canonicalRoot = realpath(lexicalRoot)
    canonical = realpath(abs)
  } catch {
    throw new Error(`terminal/run: cwd 不存在或不可访问：${requested}`)
  }
  const canonicalRel = relative(canonicalRoot, canonical)
  if (canonicalRel === '..' || canonicalRel.startsWith(`..${sep}`) || isAbsolute(canonicalRel)) {
    throw new Error(`terminal/run: cwd 经符号链接越出工作区，已拒绝执行：${requested}`)
  }
  return canonical
}

/**
 * 跑一条命令。
 *
 * 诚实性约定：
 *   - stdout/stderr 分流累积，单流超过 `maxOutputBytes * 4` 就停止累积并标 `truncated`
 *   - 超时到点先 SIGTERM，宽限后 SIGKILL；SIGKILL 也没等到退出就按 `exitCode: null` 收尾，
 *     不能让 Core 无限等一个假死的进程
 *   - 被信号杀掉不编造 0：`exitCode` 为 null
 *   - 空命令直接抛错，不 spawn（否则 sh -c "" 会"成功"返回 0，像是在骗人）
 */
export async function runTerminal(
  host: TerminalHost,
  request: TerminalRequest,
  options: TerminalOptions = {},
): Promise<TerminalResult> {
  const command = request.command ?? ''
  if (command.trim() === '') throw new Error('terminal/run: 命令为空')
  // Core 已经拦过；壳侧再拦一次，防止有人绕开 Core 直接发 terminal/run
  const sensitiveReason = terminalCommandSensitiveReason(command)
  if (sensitiveReason !== undefined) {
    throw new Error(`terminal/run: 命令直接引用敏感路径（${sensitiveReason}），已拒绝执行`)
  }

  const timeoutMs = withMin(request.timeoutMs ?? 120_000, 1)
  const maxOutputBytes = withMin(request.maxOutputBytes ?? 65_536, 1)
  const graceMs = withMin(options.graceMs ?? GRACE_MS, 0)
  const factor = options.accumulateFactor ?? HOST_ACCUMULATE_FACTOR
  const limit = maxOutputBytes * factor

  const setTimer = host.setTimeout ?? ((cb: () => void, ms: number) => setTimeout(cb, ms))
  const clearTimer = host.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout))
  const now = host.now ?? (() => Date.now())

  const stdout = new BoundedSink(limit)
  const stderr = new BoundedSink(limit)

  // 凭据类环境变量不交给子进程：`env` / `printenv` 也不能把 IDE 进程里的 key 打出来。
  // 注意这只清理环境变量，不能阻止命令读取磁盘上的凭据文件（终端不是沙箱）。
  const originalEnv = host.env ?? {}
  const env = sanitizeTerminalEnvironment(originalEnv)
  const knownSecrets = sensitiveEnvironmentValues(originalEnv)
  const spec = buildSpawn(command, host.platform, env)

  // 还没 spawn 就已经取消：一条命令都不要起
  if (options.signal?.aborted) {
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

  return await new Promise<TerminalResult>((resolve) => {
    let settled = false
    let timedOut = false
    let cancelled = false
    let stopping = false
    let abortListener: (() => void) | undefined
    const timers: unknown[] = []

    const clearAll = (): void => {
      for (const t of timers) clearTimer(t)
      timers.length = 0
    }

    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearAll()
      if (abortListener !== undefined) {
        options.signal?.removeEventListener('abort', abortListener)
      }
      const rawOut = stdout.end()
      const rawErr = stderr.end()
      // 壳侧先脱敏再交给 Core：已知环境凭据值只有壳知道，不能为了脱敏把它们发给 Core。
      // Core 还会再做一次模式/模型密钥脱敏；这里不保证覆盖任意编码或自定义格式。
      const out = redactTerminalOutput(rawOut, { knownSecrets })
      const err = redactTerminalOutput(rawErr, { knownSecrets })
      // 交互式判定：① 超时被杀且末尾像提示符 ② 命令本身就是裸交互式程序。
      // 两者都是启发式——不是 TTY 检测，真 TTY 检测需要 pty，本实现没有
      const interactiveDetected =
        looksInteractiveCommand(command) || (timedOut && looksLikePrompt(out.text + err.text))
      resolve({
        // 被我们因取消/超时杀掉时，退出码不再有意义：尤其别把 shell 的 0 当成成功
        exitCode: cancelled ? null : code,
        stdout: out.text,
        stderr: err.text,
        truncated: stdout.overflowed || stderr.overflowed,
        timedOut,
        interactiveDetected,
        redacted: out.redacted || err.redacted,
        cancelled,
      })
    }

    let child: TerminalProcess
    try {
      child = host.spawn(spec, { cwd: request.cwd, env })
    } catch (err) {
      // spawn 失败（cwd 不存在/没权限）必须是明确的失败，不能伪装成空输出成功。
      // 这里不能先 resolve 再 throw：Promise 一旦 resolve，后面的 throw 会被静默吞掉
      settled = true
      clearAll()
      throw err
    }

    child.onStdout((chunk) => stdout.push(chunk))
    child.onStderr((chunk) => stderr.push(chunk))
    child.onExit((code, _signal) => {
      // 被信号杀掉时 code 为 null：绝不拿 0 冒充成功
      finish(typeof code === 'number' ? code : null)
    })

    // 到点或用户取消都先礼后兵：SIGTERM 让它有机会自己收尾，宽限期后再 SIGKILL。
    // 超时与取消只认先到的那个原因，避免重复计时/重复 kill。
    const stop = (reason: 'timeout' | 'cancel'): void => {
      if (settled || stopping) return
      stopping = true
      if (reason === 'timeout') timedOut = true
      else cancelled = true
      safeKill(child, 'SIGTERM')
      const termAt = now()
      const graceHandle = setTimer(() => {
        if (settled) return
        // 定时器可能被合并/提前触发：没走满宽限期就补一次，别误杀
        const spent = now() - termAt
        if (spent < graceMs) {
          timers.push(setTimer(() => safeKill(child, 'SIGKILL'), graceMs - spent))
          return
        }
        safeKill(child, 'SIGKILL')
        // 连 SIGKILL 都没等来 exit（进程假死/停在不可中断状态）：按 null 收尾
        timers.push(setTimer(() => finish(null), graceMs))
      }, graceMs)
      timers.push(graceHandle)
    }

    const timeoutHandle = setTimer(() => stop('timeout'), timeoutMs)
    timers.push(timeoutHandle)

    abortListener = () => stop('cancel')
    if (options.signal !== undefined) {
      if (options.signal.aborted) abortListener()
      else options.signal.addEventListener('abort', abortListener, { once: true })
    }
  })
}

function safeKill(child: TerminalProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    child.kill(signal)
  } catch {
    // 进程已经退出（ESRCH）：忽略，退出事件会照常到达
  }
}

function withMin(value: number, min: number): number {
  const n = Math.floor(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, n)
}