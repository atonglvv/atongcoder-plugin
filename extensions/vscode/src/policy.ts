// 企业策略文件的 VS Code 侧加载器。
//
// Core 不碰文件系统，所以读取/校验策略文件是壳的职责；Core 收到的是已经通过 schema
// 校验的策略对象，并据此裁决。读取失败必须 fail closed：绝不退回"没有策略"。
//
// 定位规则（与 JetBrains 侧保持一致）：
//   1. 环境变量 VIBECODING_POLICY_FILE 存在时只用它；相对路径相对第一个工作区根。
//   2. 否则尝试工作区默认文件 <root>/.vibecoding/policy.json。
// 环境变量路径缺失/损坏直接报错，不回退到工作区文件，避免被仓库内文件覆盖企业策略。

import { existsSync, readFileSync, statSync, unwatchFile, watchFile } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

import { Policy, type Policy as PolicyType, type PolicySummary } from '@vibecoding/protocol'

export const POLICY_ENV = 'VIBECODING_POLICY_FILE'
export const WORKSPACE_POLICY_PATH = '.vibecoding/policy.json'
/** 策略文件上限 1 MiB：配置应该很短，超大文件视为错误而不是慢慢解析 */
const MAX_POLICY_BYTES = 1024 * 1024

export interface PolicyLocation {
  path: string
  source: string
  explicit: boolean
}

export interface LoadedPolicy {
  policy?: PolicyType
  source?: string
  /** 实际读取到的策略文件绝对路径，供 Core 保护该文件不被 Agent 改写 */
  path?: string
  error?: string
}

export function locatePolicyFile(
  workspaceRoots: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): PolicyLocation | undefined {
  const root = workspaceRoots[0]
  const configured = env[POLICY_ENV]?.trim() ?? ''
  if (configured !== '') {
    if (isAbsolute(configured)) {
      return { path: resolve(configured), source: `env:${POLICY_ENV}`, explicit: true }
    }
    if (root === undefined) {
      return { path: configured, source: `env:${POLICY_ENV}`, explicit: true }
    }
    return {
      path: resolve(root, configured),
      source: `env:${POLICY_ENV}`,
      explicit: true,
    }
  }
  if (root === undefined) return undefined
  return {
    path: join(root, WORKSPACE_POLICY_PATH),
    source: `workspace:${WORKSPACE_POLICY_PATH}`,
    explicit: false,
  }
}

/** 读取并校验策略文件；没有文件时返回空对象，明确配置了却读不到/读不对时返回 error */
export function loadPolicyFile(
  workspaceRoots: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): LoadedPolicy {
  const location = locatePolicyFile(workspaceRoots, env)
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
    return { error: `策略文件不是合法 JSON ${location.path}：${(err as Error).message}`, path: location.path }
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

/**
 * 企业策略生效时，VS Code 原生 Chat 的写入/终端工具由 VS Code 自己执行，Core 无法对其裁决，
 * 因此 fail closed：不再向原生 Chat 暴露 Vibecoding 模型。
 */
export function nativeChatAllowed(summary: PolicySummary | undefined): boolean {
  return summary === undefined
}

/**
 * 轮询监听当前策略位置（环境变量指定或工作区默认文件）。文件被删除也会触发回调，
 * 由调用方决定是取消策略还是保留上一份有效策略。返回停止函数。
 */
export function watchPolicyFile(
  workspaceRoots: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  onChange: (loaded: LoadedPolicy) => void,
  intervalMs = 500,
): () => void {
  const location = locatePolicyFile(workspaceRoots, env)
  if (location === undefined) return () => {}
  const listener = (): void => onChange(loadPolicyFile(workspaceRoots, env))
  watchFile(location.path, { interval: intervalMs }, listener)
  return () => unwatchFile(location.path, listener)
}
