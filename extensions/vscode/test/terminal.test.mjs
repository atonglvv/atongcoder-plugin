// terminal/run 的测试：用**假进程 + 假时钟**，不真的 spawn。
//
// 为什么不用真 spawn：真进程的超时/信号/输出上限全靠"等"，在单测里就是拼运气；
// 这里要钉住的是我们自己的判定——超时先 SIGTERM 再 SIGKILL、信号退出不编 0、
// 内存有界、UTF-8 不切半个字、交互式只是启发式。那必须是确定性的。
//
// 没覆盖（诚实交代）：真 VS Code 里跑、真命令的 TTY/交互行为、Windows 上 cmd 的真实转义。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 扩展是 CJS 产物（VS Code 扩展宿主要求），测试用 createRequire 加载
const { buildSpawn, runTerminal, resolveTerminalCwd, looksInteractiveCommand, looksLikePrompt } =
  createRequire(import.meta.url)('../out/terminal.cjs')

/** 假进程：只实现 TerminalProcess 那三个方法，测试自己决定什么时候推数据/退出 */
function fakeProcess() {
  const outCbs = []
  const errCbs = []
  const exitCbs = []
  const kills = []
  return {
    kills,
    onStdout(cb) {
      outCbs.push(cb)
    },
    onStderr(cb) {
      errCbs.push(cb)
    },
    onExit(cb) {
      exitCbs.push(cb)
    },
    kill(signal) {
      kills.push(signal)
    },
    emitOut(chunk) {
      for (const cb of outCbs) cb(Buffer.from(chunk))
    },
    emitErr(chunk) {
      for (const cb of errCbs) cb(Buffer.from(chunk))
    },
    exit(code, signal = null) {
      for (const cb of exitCbs) cb(code, signal)
    },
  }
}

/**
 * 假 host：时钟与定时器都由测试推进，所以"超时 2s 后 SIGKILL"不用真等 2 秒。
 * 进程被 spawn 后挂到 host.proc 上，测试再手动 emitOut/exit。
 */
function fakeHost(options = {}) {
  const proc = fakeProcess()
  const state = {
    proc,
    spawned: [],
    clock: 0,
    timers: [],
    seq: 0,
  }
  const host = {
    platform: options.platform ?? 'darwin',
    env: options.env ?? {},
    now: () => state.clock,
    spawn(spec, spawnOptions) {
      state.spawned.push({ spec, spawnOptions })
      if (options.spawnThrows) throw options.spawnThrows
      return proc
    },
    setTimeout(cb, ms) {
      const timer = { id: ++state.seq, at: state.clock + ms, cb }
      state.timers.push(timer)
      return timer
    },
    clearTimeout(handle) {
      const i = state.timers.indexOf(handle)
      if (i >= 0) state.timers.splice(i, 1)
    },
  }
  /** 推进时钟并按到期顺序触发定时器（回调里新注册的到期定时器也会被触发） */
  state.advance = (ms) => {
    const target = state.clock + ms
    for (;;) {
      const due = state.timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)
      if (due.length === 0) break

      const t = due[0]
      state.timers.splice(state.timers.indexOf(t), 1)
      state.clock = t.at
      t.cb()
    }
    state.clock = target
  }
  return { host, state }
}

test('buildSpawn：posix 用 /bin/sh -c，命令原样作为单个参数', () => {
  const spec = buildSpawn('ls -la | head -n 1', 'linux')
  assert.equal(spec.file, '/bin/sh')
  assert.deepEqual(spec.args, ['-c', 'ls -la | head -n 1'])
  // 必须是一个参数而不是拆成 tokens：否则引号/管道会被我们提前解析掉
  assert.equal(spec.args.length, 2)
})

test('buildSpawn：win32 用 ComSpec/cmd.exe + /d /s /c，且不给含引号的命令套外层引号', () => {
  const bare = buildSpawn('echo hi', 'win32')
  assert.equal(bare.file, 'cmd.exe')
  assert.deepEqual(bare.args, ['/d', '/s', '/c', '"echo hi"'])

  const withComSpec = buildSpawn('echo hi', 'win32', { ComSpec: 'C:\\Windows\\System32\\cmd.exe' })
  assert.equal(withComSpec.file, 'C:\\Windows\\System32\\cmd.exe')

  // 命令自带引号时不再套外层：套了会被 cmd 剥错位置（已知局限，见 terminal.ts 注释）
  const quoted = buildSpawn('echo "a b"', 'win32')
  assert.equal(quoted.args[3], 'echo "a b"')

  // 管道必须整体交给 cmd，不能被预先拆开
  const piped = buildSpawn('echo hi | findstr hi', 'win32')
  assert.equal(piped.args[3], '"echo hi | findstr hi"')
})

test('空命令 / 纯空白命令直接抛错，且不 spawn', async () => {
  const { host, state } = fakeHost()
  await assert.rejects(() => runTerminal(host, { command: '', cwd: '/w' }), /命令为空/)
  await assert.rejects(() => runTerminal(host, { command: '   \n\t ', cwd: '/w' }), /命令为空/)
  assert.equal(state.spawned.length, 0)
})

test('正常退出：exitCode 透传，stdout/stderr 分流、不串流', async () => {
  const { host, state } = fakeHost()
  const promise = runTerminal(host, { command: 'echo hi', cwd: '/w' })
  state.proc.emitOut('hello\n')
  state.proc.emitErr('warn\n')
  state.proc.exit(3)
  const result = await promise
  assert.equal(result.exitCode, 3)
  assert.equal(result.stdout, 'hello\n')
  assert.equal(result.stderr, 'warn\n')
  assert.equal(result.truncated, false)
  assert.equal(result.timedOut, false)
  assert.equal(result.interactiveDetected, false)
  assert.equal(result.redacted, false)
  assert.equal(state.spawned[0].spawnOptions.cwd, '/w')
})

test('信号退出：没有 code 时 exitCode 为 null，绝不编 0', async () => {
  const { host, state } = fakeHost()
  const promise = runTerminal(host, { command: 'sleep 10', cwd: '/w' })
  state.proc.exit(null, 'SIGKILL')
  const result = await promise
  assert.equal(result.exitCode, null)
  assert.equal(result.timedOut, false)
})

test('超时：先 SIGTERM，宽限期后 SIGKILL；进程被信号收掉 → exitCode null + timedOut', async () => {
  const { host, state } = fakeHost()
  const promise = runTerminal(host, { command: 'sleep 10', cwd: '/w', timeoutMs: 1000 })
  state.advance(1000)
  assert.deepEqual(state.proc.kills, ['SIGTERM'])
  state.advance(2000)
  assert.deepEqual(state.proc.kills, ['SIGTERM', 'SIGKILL'])
  state.proc.exit(null, 'SIGKILL')
  const result = await promise
  assert.equal(result.timedOut, true)
  assert.equal(result.exitCode, null)
})

test('超时后进程在宽限期内自己退出：不再补 SIGKILL，退出码如实透传', async () => {
  const { host, state } = fakeHost()
  const promise = runTerminal(host, { command: 'shutdown-please', cwd: '/w', timeoutMs: 500 })
  state.advance(500)
  assert.deepEqual(state.proc.kills, ['SIGTERM'])
  // 进程收到 SIGTERM 后自己退了（code 0）
  state.proc.exit(0)
  const result = await promise
  assert.equal(result.timedOut, true)
  assert.equal(result.exitCode, 0)
  // 再推进时钟：已经 settled，不能再有 SIGKILL
  state.advance(10_000)
  assert.deepEqual(state.proc.kills, ['SIGTERM'])
})

test('SIGKILL 也等不到退出：按 null 收尾且标 timedOut（不让 Core 无限等）', async () => {
  const { host, state } = fakeHost()
  const promise = runTerminal(host, { command: 'stuck', cwd: '/w', timeoutMs: 1000 })
  state.advance(1000) // SIGTERM
  state.advance(2000) // SIGKILL
  state.advance(2000) // 收尾定时器
  const result = await promise
  assert.equal(result.exitCode, null)
  assert.equal(result.timedOut, true)
})

test('单流累积超过 maxOutputBytes * 4 就停止累积，并如实标 truncated', async () => {
  const { host, state } = fakeHost()
  const promise = runTerminal(host, {
    command: 'yes',
    cwd: '/w',
    maxOutputBytes: 10,
    // host 侧上限 = 10 * 4 = 40 字节（Core 还会做展示级截断，这里不重复那套）
  })
  // 分多次推，超出上限后进来的数据不能再被累积
  state.proc.emitOut('x'.repeat(30))
  state.proc.emitOut('y'.repeat(30))
  state.proc.emitOut('z'.repeat(30))
  state.proc.exit(0)
  const result = await promise
  assert.equal(result.truncated, true)
  assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= 40, 'stdout 必须被 host 侧上限兜住')
  // 截断点前的 40 字节是 x(30)+y(10)，之后的数据（y 剩余/z）一个都不能进来
  assert.equal(result.stdout, 'x'.repeat(30) + 'y'.repeat(10))
  assert.equal(result.stderr, '')
})

test('两条流各自有界：stdout 爆了不影响 stderr 正常累积', async () => {
  const { host, state } = fakeHost()
  const promise = runTerminal(host, { command: 'cmd', cwd: '/w', maxOutputBytes: 4 })
  state.proc.emitOut('a'.repeat(100))
  state.proc.emitErr('ok')
  state.proc.exit(0)
  const result = await promise
  assert.equal(result.truncated, true)
  assert.equal(result.stdout.length, 16) // 4 * 4
  assert.equal(result.stderr, 'ok')
})

test('UTF-8 多字节截断不产生乱码：截断点不落在字符中间', async () => {
  const { host, state } = fakeHost()
  const promise = runTerminal(host, {
    command: 'cat 中文.txt',
    cwd: '/w',
    maxOutputBytes: 1, // host 上限 = 4 字节
  })
  // '汉' 是 3 字节：4 字节能装下 1 个完整汉字，第 4 个字节是下一个字的前半个
  state.proc.emitOut(Buffer.from('汉汉汉', 'utf8'))
  state.proc.exit(0)
  const result = await promise
  assert.equal(result.truncated, true)
  assert.equal(result.stdout, '汉')
  assert.equal(result.stdout.includes('\uFFFD'), false, '不能出现替换字符（半个字符）')

  // 另一种边界：分块时把一个字拆到两个 chunk 里，StringDecoder 要把它拼回来
  const second = fakeHost()
  const p2 = runTerminal(second.host, { command: 'cat', cwd: '/w', maxOutputBytes: 8 })
  const bytes = Buffer.from('汉字', 'utf8')
  second.state.proc.emitOut(bytes.subarray(0, 2))
  second.state.proc.emitOut(bytes.subarray(2, 4))
  second.state.proc.emitOut(bytes.subarray(4))
  second.state.proc.exit(0)
  const r2 = await p2
  assert.equal(r2.stdout, '汉字')
  assert.equal(r2.truncated, false)
})

test('交互式启发式（一）：超时被杀 + 输出末尾像提示符 → interactiveDetected', async () => {
  for (const prompt of ['Password:', 'Continue? [y/N]', 'really delete? (y/n)', '请输入名称: ']) {
    const { host, state } = fakeHost()
    const promise = runTerminal(host, { command: 'some-tool', cwd: '/w', timeoutMs: 100, maxOutputBytes: 10 })
    state.proc.emitOut(`${prompt}\n`)
    state.advance(100)
    state.proc.exit(null, 'SIGTERM')
    const result = await promise
    assert.equal(result.timedOut, true)
    assert.equal(result.interactiveDetected, true, `没识别出提示符: ${prompt}`)
  }
})

test('交互式启发式（二）：裸交互式程序命中，带参数的非交互命令不误报', () => {
  assert.equal(looksInteractiveCommand('vim'), true)
  assert.equal(looksInteractiveCommand('/usr/bin/nano'), true)
  assert.equal(looksInteractiveCommand('ssh'), true)
  // 带参数就可能是非交互（跑脚本/连一次就退），保守不报
  assert.equal(looksInteractiveCommand('vim file.txt'), false)
  assert.equal(looksInteractiveCommand('python x.py'), false)
  assert.equal(looksInteractiveCommand('npm test'), false)

  // 命令本身是裸 vim：即便没超时也标交互式（它可能自己退，也可能在等人）
  return (async () => {
    const { host, state } = fakeHost()
    const promise = runTerminal(host, { command: 'vim', cwd: '/w' })
    state.proc.exit(0)
    const result = await promise
    assert.equal(result.interactiveDetected, true)
    assert.equal(result.timedOut, false)
  })()
})

test('交互式启发式（三）：正常退出时的 "password:" 日志不误报，超时但末尾无提示也不误报', async () => {
  // 正常退出 = 没有在等人，输出里出现 password 字样也不能报交互式
  const a = fakeHost()
  const pa = runTerminal(a.host, { command: 'some-tool', cwd: '/w' })
  a.state.proc.emitOut('password: 已写入配置\n')
  a.state.proc.exit(0)
  const ra = await pa
  assert.equal(ra.interactiveDetected, false)

  // 超时但末尾就是普通日志：漏报总比天天误报好（启发式的已知局限）
  const b = fakeHost()
  const pb = runTerminal(b.host, { command: 'slow-build', cwd: '/w', timeoutMs: 100 })
  b.state.proc.emitOut('compiling 100 files...\n')
  b.state.advance(100)
  b.state.proc.exit(null, 'SIGTERM')
  const rb = await pb
  assert.equal(rb.timedOut, true)
  assert.equal(rb.interactiveDetected, false)

  // 提示符只认末尾：早期日志里的旧提示不该长期误报
  assert.equal(looksLikePrompt('Are you sure? ...' + 'x'.repeat(3000) + '\n'), false)
  assert.equal(looksLikePrompt('x'.repeat(3000) + '\nAre you sure? [y/N] '), true)
})

test('spawn 失败（cwd 不存在/没权限）是明确失败，不是空输出成功', async () => {
  const { host } = fakeHost({ spawnThrows: new Error('spawn /bin/sh ENOENT') })
  await assert.rejects(() => runTerminal(host, { command: 'echo hi', cwd: '/nope' }), /ENOENT/)
})

test('默认值：timeoutMs 默认 120s、maxOutputBytes 默认 64KiB；不传也能跑完', async () => {
  const { host, state } = fakeHost()
  const promise = runTerminal(host, { command: 'echo hi', cwd: '/w' })
  state.advance(119_000)
  assert.equal(state.timers.length, 1, '没到 120s 不该先超时')
  state.proc.emitOut('ok')
  state.proc.exit(0)
  const result = await promise
  assert.equal(result.exitCode, 0)
  assert.equal(result.stdout, 'ok')
})


test('runTerminal：命令里的敏感路径变体由壳侧再拦一次，且不 spawn', async () => {
  const { host, state } = fakeHost()
  await assert.rejects(
    () => runTerminal(host, { command: 'cat .e"n"v', cwd: '/w' }),
    /敏感路径/,
  )
  assert.equal(state.spawned.length, 0)
})

test('runTerminal：子进程环境去掉凭据变量，普通变量保留', async () => {
  const { host, state } = fakeHost({
    env: {
      PATH: '/usr/bin',
      HOME: '/home/u',
      DEEPSEEK_API_KEY: 'should-not-leak',
      GITHUB_TOKEN: 'should-not-leak',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
    },
  })
  const pending = runTerminal(host, { command: 'env', cwd: '/w' })
  state.proc.exit(0)
  await pending
  assert.deepEqual(state.spawned[0].spawnOptions.env, {
    PATH: '/usr/bin',
    HOME: '/home/u',
  })
})

test('runTerminal：输出按常见模式和已知敏感环境值脱敏，并如实标记 redacted', async () => {
  const secret = 'env-secret-value-123456'
  const { host, state } = fakeHost({
    env: { PATH: '/usr/bin', DEEPSEEK_API_KEY: secret },
  })
  const pending = runTerminal(host, { command: 'env', cwd: '/w' })
  state.proc.emitOut(`Authorization: Bearer abcdef123456\nDEEPSEEK_API_KEY=${secret}\nok\n`)
  state.proc.emitErr(`https://alice:hunter2@example.com/repo.git\n`)
  state.proc.exit(0)
  const result = await pending
  assert.equal(result.redacted, true)
  assert.ok(result.stdout.includes('ok'))
  assert.equal(result.stdout.includes(secret), false)
  assert.equal(result.stdout.includes('abcdef123456'), false)
  assert.equal(result.stderr.includes('hunter2'), false)
  assert.ok(result.stderr.includes('https://alice:[REDACTED]@example.com/repo.git'))
})

test('runTerminal：普通输出不脱敏，不误报 redacted', async () => {
  const { host, state } = fakeHost()
  const pending = runTerminal(host, { command: 'echo ok', cwd: '/w' })
  state.proc.emitOut('PASS 3 tests\nToken count: 42\n')
  state.proc.exit(0)
  const result = await pending
  assert.equal(result.redacted, false)
  assert.equal(result.stdout, 'PASS 3 tests\nToken count: 42\n')
})

test('取消：还没 spawn 就已取消，不启动任何子进程', async () => {
  const { host, state } = fakeHost()
  const controller = new AbortController()
  controller.abort()
  const result = await runTerminal(host, { command: 'echo hi', cwd: '/w' }, { signal: controller.signal })
  assert.equal(result.cancelled, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.exitCode, null)
  assert.equal(result.stdout, '')
  assert.equal(state.spawned.length, 0)
})

test('取消：执行中取消先 SIGTERM，取消标记不掩盖真实结果', async () => {
  const { host, state } = fakeHost()
  const controller = new AbortController()
  const promise = runTerminal(host, { command: 'npm run dev', cwd: '/w' }, { signal: controller.signal })
  state.proc.emitOut('listening...\n')
  controller.abort()
  assert.deepEqual(state.proc.kills, ['SIGTERM'])
  state.proc.exit(null, 'SIGTERM')
  const result = await promise
  assert.equal(result.cancelled, true)
  assert.equal(result.timedOut, false)
  assert.equal(result.exitCode, null)
  assert.equal(result.stdout, 'listening...\n')
  // 已退出：不再补 SIGKILL
  state.advance(10_000)
  assert.deepEqual(state.proc.kills, ['SIGTERM'])
})

test('取消：进程不响应 SIGTERM 时宽限期后 SIGKILL，再等不到就按取消收尾', async () => {
  const { host, state } = fakeHost()
  const controller = new AbortController()
  const promise = runTerminal(host, { command: 'stuck', cwd: '/w', timeoutMs: 60_000 }, { signal: controller.signal })
  controller.abort()
  state.advance(2_000)
  assert.deepEqual(state.proc.kills, ['SIGTERM', 'SIGKILL'])
  state.advance(2_000)
  const result = await promise
  assert.equal(result.cancelled, true)
  assert.equal(result.exitCode, null)
  assert.equal(result.timedOut, false)
})

test('取消与超时只认先到的原因，不重复计时', async () => {
  const { host, state } = fakeHost()
  const controller = new AbortController()
  const promise = runTerminal(
    host,
    { command: 'slow', cwd: '/w', timeoutMs: 1000 },
    { signal: controller.signal },
  )
  controller.abort()
  state.advance(1000)
  assert.deepEqual(state.proc.kills, ['SIGTERM'])
  state.proc.exit(null, 'SIGTERM')
  const result = await promise
  assert.equal(result.cancelled, true)
  assert.equal(result.timedOut, false)
})

test('resolveTerminalCwd：词法越界、软链越界、不存在目录都拒绝', () => {
  const base = mkdtempSync(join(tmpdir(), 'vc-terminal-cwd-'))
  try {
    const root = join(base, 'repo')
    const outside = join(base, 'outside')
    mkdirSync(join(root, 'sub'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, join(root, 'escape'))
    symlinkSync(join(root, 'sub'), join(root, 'inside-link'))

    assert.equal(resolveTerminalCwd(root, '', realpathSync), realpathSync(root))
    assert.equal(resolveTerminalCwd(root, 'sub', realpathSync), realpathSync(join(root, 'sub')))
    assert.equal(
      resolveTerminalCwd(root, 'inside-link', realpathSync),
      realpathSync(join(root, 'sub')),
    )
    assert.throws(() => resolveTerminalCwd(root, '../outside', realpathSync), /越出工作区/)
    assert.throws(() => resolveTerminalCwd(root, 'escape', realpathSync), /符号链接越出工作区/)
    assert.throws(() => resolveTerminalCwd(root, 'missing', realpathSync), /不存在或不可访问/)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
