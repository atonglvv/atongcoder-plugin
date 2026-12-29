#!/usr/bin/env node
// 查 CI 上「当前 HEAD」这一提交的真实结论。
//
// 存在理由：本地 `pnpm verify` 通过 ≠ CI 通过。实打实的例子：我改坏了
// probe-binary 的平台名判定，本地绿、CI 三个平台的 verify（它也会探一次宿主机二进制）
// 和 smoke-binary 全红，而我当时以为"验证过了"。CI 是唯一能证明 Windows/Linux
// 真的能跑的机器，所以推送后必须看它的结论，而不是靠"应该没问题"。
//
// 只用公开 REST API（本仓库 public，无需 token；私有仓库需要带 token）。
// 退出码：0 = 成功；1 = 失败/取消；2 = 仍在跑或尚未触发。

import { execSync } from 'node:child_process'

const REPO = process.env.CI_STATUS_REPO ?? 'atonglvv/atongcoder-plugin'
const SHA = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim()
const MESSAGE = execSync('git log -1 --pretty=%s', { encoding: 'utf8' }).trim()

async function getJson(url) {
  const res = await fetch(url, { headers: { accept: 'application/vnd.github+json' } })
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`)
  return res.json()
}

const { workflow_runs: runs } = await getJson(
  `https://api.github.com/repos/${REPO}/actions/runs?per_page=20`,
)

const run = runs.find((r) => r.head_sha === SHA)
if (!run) {
  console.log(`⏳ HEAD ${SHA.slice(0, 7)}「${MESSAGE}」还没有 CI run（可能刚推送，或只跑了部分流程）`)
  process.exit(2)
}

const jobs = await getJson(run.jobs_url)

console.log(`HEAD ${SHA.slice(0, 7)}「${MESSAGE}」`)
console.log(`  运行：${run.html_url}`)
console.log(`  状态：${run.status}${run.conclusion ? ` / ${run.conclusion}` : ''}`)
for (const job of jobs.jobs) {
  const mark = job.conclusion === 'success' ? '✓' : job.conclusion === 'failure' ? '✗' : '·'
  console.log(`  ${mark} ${job.name} — ${job.conclusion ?? job.status}`)
}

if (run.status !== 'completed') {
  console.log('\n⏳ 还在跑，稍后再查（不要当成通过）')
  process.exit(2)
}
if (run.conclusion !== 'success') {
  console.log(`\n❌ 这次提交的 CI 结论是 ${run.conclusion}——本地绿不代表这里绿`)
  process.exit(1)
}
console.log('\n✅ 这次提交的 CI 全绿')
