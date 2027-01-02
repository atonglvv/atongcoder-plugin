// 跨平台运行全部 workspace 测试，并在失败时把尾部同时写进 step summary 与
// check-run annotation。公开仓库的 Actions 日志未登录不可见，但 annotation
// 会出现在 run 页面，足以判断是哪个包/哪条断言失败。
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'

const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
const child = spawn(pnpm, ['-r', '--if-present', 'run', 'test'], {
  stdio: ['ignore', 'pipe', 'pipe'],
  shell: process.platform === 'win32',
})

const tail = []
const remember = (chunk) => {
  tail.push(chunk)
  // 只保留最后约 256KB，避免大输出占内存
  while (tail.join('').length > 256 * 1024) tail.shift()
}
child.stdout.on('data', (chunk) => {
  remember(chunk)
  process.stdout.write(chunk)
})
child.stderr.on('data', (chunk) => {
  remember(chunk)
  process.stderr.write(chunk)
})

const code = await new Promise((resolve, reject) => {
  child.on('error', reject)
  child.on('close', (status, signal) => resolve(status ?? (signal ? 1 : 0)))
})

if (code !== 0) {
  const all = Buffer.concat(tail).toString('utf8')
  const brief = all.slice(-12000)
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Workspace tests failed\n\n\`\`\`\n${brief}\n\`\`\`\n`,
    )
  }
  // GitHub 只展示 annotation 消息的开头约 4KB（不是结尾），所以这里只放最后
  // 3.5KB；若放整段 60KB 尾部，真正的失败摘要反而会被截掉。
  const escaped = all
    .slice(-3500)
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A')
  console.log(`::error title=Workspace tests failed::${escaped}`)
}
process.exit(code)
