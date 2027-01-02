// 提供方配置的 VS Code 侧取数：设置项 + SecretStorage + 环境变量。
//
// 密钥的唯一合法落点是 SecretStorage（操作系统钥匙串），**不进设置文件**。
// 设置项是纯文本、会被同步、会被截图，绝不能放 key——这条不靠自觉，靠类型：
// 这里的 apiKey 只从 secrets 或 env 取，没有第三个来源。
//
// Core 侧只把 key 放在内存里（它没有 fs 权限），所以每次启动都要重新下发，
// 这个函数就是那个"下发"动作的唯一入口。

import type { ProviderId } from '@vibecoding/protocol'
import * as vscode from 'vscode'

import type { CoreClient } from './coreClient'

export const API_KEY_SECRET = 'vibecoding.apiKey'

const PROVIDER_IDS: ProviderId[] = [
  'deepseek',
  'openai',
  'openai-compatible',
  'ollama',
  'lmstudio',
  'anthropic',
]

export interface ProviderSettings {
  provider: ProviderId
  baseUrl?: string
  model?: string
  apiKey?: string
  /** 可选：历史压缩/摘要路由模型 id（留空走确定性摘要） */
  summaryModel?: string
  /** 可选：plan 模式规划路由强模型 id（留空用默认模型） */
  planModel?: string
  /** 可选：L2 语义索引的 embedding 模型 id（留空关闭语义检索，仅用 L1 词法） */
  embeddingModel?: string
}

/**
 * 环境变量兜底：CI / 临时试用时不想动钥匙串。
 * 顺序：DEEPSEEK_API_KEY（最常用）→ VIBECODING_API_KEY（通用）。
 */
export function apiKeyFromEnv(): string | undefined {
  const v = process.env.DEEPSEEK_API_KEY || process.env.VIBECODING_API_KEY
  return v && v.trim() !== '' ? v.trim() : undefined
}

export async function readProviderSettings(
  context: vscode.ExtensionContext,
): Promise<ProviderSettings> {
  const cfg = vscode.workspace.getConfiguration('vibecoding')
  const rawProvider = cfg.get<string>('provider', 'deepseek')
  const provider = (PROVIDER_IDS as string[]).includes(rawProvider)
    ? (rawProvider as ProviderId)
    : 'deepseek'

  const stored = await context.secrets.get(API_KEY_SECRET)
  const apiKey = stored && stored.trim() !== '' ? stored.trim() : apiKeyFromEnv()

  const baseUrl = cfg.get<string>('baseUrl', '').trim()
  const model = cfg.get<string>('model', '').trim()
  const summaryModel = cfg.get<string>('summaryModel', '').trim()
  const planModel = cfg.get<string>('planModel', '').trim()
  const embeddingModel = cfg.get<string>('embeddingModel', '').trim()

  return {
    provider,
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
    // 始终下发（空串 = 清除 Core 侧旧值），否则用户清空设置后 Core 仍保留旧路由模型
    summaryModel,
    planModel,
    // 始终下发（空串 = 清除 Core 侧旧值，关闭语义索引并丢弃内存向量）
    embeddingModel,
    ...(apiKey ? { apiKey } : {}),
  }
}

/**
 * 把当前设置下发给 Core。返回是否真的下发了（没 key 也没本地端点时不下发，
 * 让 Core 老老实实报"没配置"，而不是收到一个空配置后行为不明）。
 */
export async function applyProviderSettings(
  client: CoreClient,
  context: vscode.ExtensionContext,
  log: (line: string) => void,
): Promise<boolean> {
  const s = await readProviderSettings(context)
  if (!s.apiKey && s.provider !== 'ollama' && s.provider !== 'lmstudio' && !s.baseUrl) {
    log('[provider] 未配置 API Key，跳过下发（面板会提示如何配置）')
    return false
  }
  const res = await client.configureProvider(s)
  // 只记录"有没有 key"，绝不把 key 打到日志里
  log(
    `[provider] 已下发 provider=${res.provider} baseUrl=${res.baseUrl} ` +
      `hasApiKey=${res.hasApiKey} models=${res.models.length}`,
  )
  return true
}
