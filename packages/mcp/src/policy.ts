// MCP server 的企业策略加载器。
//
// MCP server 独立于 Core 运行，因此自己读取同一份策略文件；定位/校验规则与双端壳保持一致。
// 显式指定文件缺失/非法、默认文件非法或超限时都由调用方 fail closed（退出，不启动服务器）。

import { existsSync, readFileSync, statSync, unwatchFile, watchFile } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

import { Policy, type Policy as PolicyType } from '@vibecoding/protocol'

export const POLICY_ENV = 'VIBECODING_POLICY_FILE'
export const WORKSPACE_POLICY_PATH = '.vibecoding/policy.json'
const MAX_POLICY_BYTES = 1024 * 1024

export interface PolicyLocation {
  path: string
  source: string
  explicit: boolean
}

export interface LoadedPolicy {
  policy?: PolicyType
  source?: string
  path?: string
  error?: string
}

export function locatePolicyFile(
  workspace: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): PolicyLocation | undefined {
  const configured = env[POLICY_ENV]?.trim() ?? ''
  if (configured !== '') {
    return {
      path: isAbsolute(configured) ? resolve(configured) : resolve(workspace, configured),
      source: `env:${POLICY_ENV}`,
      explicit: true,
    }
  }
  return {
    path: join(workspace, WORKSPACE_POLICY_PATH),
    source: `workspace:${WORKSPACE_POLICY_PATH}`,
    explicit: false,
  }
}

export function loadPolicyFile(
  workspace: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): LoadedPolicy {
  const location = locatePolicyFile(workspace, env)
  if (location === undefined) return {}
  if (!existsSync(location.path)) {
    if (location.explicit) return { error: `策略文件不存在：${location.path}`, path: location.path }
    return {}
  }
  let text: string
  try {
    const stat = statSync(location.path)
    if (!stat.isFile()) return { error: `策略文件不是普通文件：${location.path}`, path: location.path }
    if (stat.size > MAX_POLICY_BYTES) {
      return { error: `策略文件超过 1 MiB 上限：${location.path}`, path: location.path }
    }
    text = readFileSync(location.path, 'utf8')
  } catch (err) {
    return { error: `无法读取策略文件 ${location.path}：${(err as Error).message}`, path: location.path }
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (err) {
    return {
      error: `策略文件不是合法 JSON ${location.path}：${(err as Error).message}`,
      path: location.path,
    }
  }
  const parsed = Policy.safeParse(json)
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'policy'}: ${issue.message}`)
      .join('; ')
    return { error: `策略文件不合法 ${location.path}：${detail}`, path: location.path }
  }
  return { policy: parsed.data, source: location.source, path: location.path }
}

/** 监听当前策略位置；文件被删除也会回调，由入口决定取消策略或保留上一份有效策略。 */
export function watchPolicyFile(
  workspace: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  onChange: (loaded: LoadedPolicy) => void,
  intervalMs = 500,
): () => void {
  const location = locatePolicyFile(workspace, env)
  if (location === undefined) return () => {}
  const listener = (): void => onChange(loadPolicyFile(workspace, env))
  watchFile(location.path, { interval: intervalMs }, listener)
  return () => unwatchFile(location.path, listener)
}
