// 提供方注册表：谁配了 key、用哪个模型。
//
// 一条硬规则：**密钥只存在内存里**。Core 没有 fs 权限（护栏挡着），所以它连"把 key
// 写进文件"的能力都没有——这是刻意的。持久化由壳负责（SecretStorage / PasswordSafe），
// 每次启动重新下发。好处是密钥不会因为某种"顺手写个配置文件"而落到磁盘上，
// 坏处是 Core 重启后必须重新配置，这一点由壳的启动流程保证。

import type {
  ModelInfo,
  ProviderConfigureResult,
  ProviderEntry,
  ProviderId,
  ProviderListResult,
} from '@vibecoding/protocol'

import { defaultsFor } from './catalog.js'

interface ProviderState {
  apiKey: string
  baseUrl: string
  /** 用户显式指定的模型（覆盖目录默认） */
  model?: string
  /** 用户在目录之外自己加的模型 id（自建网关常常是任意名字） */
  extraModels: ModelInfo[]
}

export class ProviderRegistry {
  private readonly states = new Map<ProviderId, ProviderState>()
  private defaultModel: string | null = null
  /** 摘要/压缩步骤的可选路由模型；null = 不路由（确定性摘要） */
  private summaryModel: string | null = null
  /** plan 模式规划步骤的可选强模型；null = 用默认模型 */
  private planModel: string | null = null
  /** L2 语义索引的 embedding 目标；null = 不启用语义检索 */
  private embedding: { provider: ProviderId; model: string } | null = null

  configure(input: {
    provider: ProviderId
    baseUrl?: string
    apiKey?: string
    model?: string
    summaryModel?: string
    planModel?: string
    embeddingModel?: string
  }): ProviderConfigureResult {
    const defaults = defaultsFor(input.provider)
    const prev = this.states.get(input.provider)

    // baseUrl 三者优先级：本次传入 > 上次设置 > 内置默认
    const baseUrl = input.baseUrl ?? prev?.baseUrl ?? defaults.baseUrl

    // apiKey: undefined = 保持不变，'' = 清除
    const apiKey = input.apiKey === undefined ? (prev?.apiKey ?? '') : input.apiKey

    const state: ProviderState = {
      apiKey,
      baseUrl,
      model: input.model ?? prev?.model,
      extraModels: prev?.extraModels ?? [],
    }
    this.states.set(input.provider, state)

    // 用户显式给了 model 就把它记成默认模型（壳点"应用"时的自然语义）
    if (input.model) this.defaultModel = input.model
    else if (!this.defaultModel) this.defaultModel = this.firstModelOf(input.provider) ?? null

    // 自建端点：把用户写的模型名登记进列表，否则列表里没有任何可选项
    if (input.model && !this.findModel(input.provider, input.model)) {
      state.extraModels = [makeUnknownModel(input.provider, input.model), ...state.extraModels]
    }
    if (input.summaryModel !== undefined) {
      const trimmed = input.summaryModel.trim()
      this.summaryModel = trimmed === '' ? null : trimmed
    }
    if (input.planModel !== undefined) {
      const trimmed = input.planModel.trim()
      this.planModel = trimmed === '' ? null : trimmed
    }
    if (input.embeddingModel !== undefined) {
      const trimmed = input.embeddingModel.trim()
      this.embedding = trimmed === '' ? null : { provider: input.provider, model: trimmed }
    }

    return { ok: true, entry: this.entryOf(input.provider) }
  }

  list(): ProviderListResult {
    // 全部列出（未配置的 hasApiKey=false），让 UI 能"点一下就配"，
    // 而不是让用户先猜我们支持哪些提供方
    const providers: ProviderEntry[] = ALL_PROVIDERS.map((id) => this.entryOf(id))
    return {
      providers,
      defaultModel: this.defaultModel,
      summaryModel: this.summaryModel,
      planModel: this.planModel,
    }
  }

  /** 摘要步骤路由目标；没配置或当前解析不了（缺 key 等）返回 null，由调用方回退确定性摘要 */
  resolveSummary(): ResolvedProvider | null {
    if (this.summaryModel === null) return null
    const resolved = this.resolve(this.summaryModel)
    return 'error' in resolved ? null : resolved
  }

  configuredSummaryModel(): string | null {
    return this.summaryModel
  }

  /**
   * 语义索引的 embedding 目标。null = 用户根本没配 embeddingModel；
   * 配了但缺 key/端点时返回 error，让上层能报告原因并降级回 L1。
   */
  resolveEmbedding(): ResolvedEmbedding | { error: string; hint: string } | null {
    if (this.embedding === null) return null
    const { provider, model } = this.embedding
    const defaults = defaultsFor(provider)
    const s = this.states.get(provider)
    const baseUrl = s?.baseUrl ?? defaults.baseUrl
    if (!baseUrl) {
      return { error: `提供方 ${provider} 没有端点地址`, hint: '配置 baseUrl 后再启用语义索引' }
    }
    if (!defaults.local && !s?.apiKey) {
      return {
        error: `${defaults.label} 还没有 API Key，无法调用 embedding`,
        hint: '填入 API Key，或清空 embeddingModel 只使用 L1 词法检索',
      }
    }
    return {
      provider,
      model,
      baseUrl,
      apiKey: s?.apiKey ?? '',
      local: defaults.local,
    }
  }

  /** plan 模式路由目标；没配置或解析不了（缺 key 等）返回 null，由调用方用默认模型 */
  resolvePlan(): ResolvedProvider | null {
    if (this.planModel === null) return null
    const resolved = this.resolve(this.planModel)
    return 'error' in resolved ? null : resolved
  }

  /** 当前所有提供方已配置的非空 API Key，仅供 Core 做终端输出脱敏，不进入日志。 */
  secretValues(): string[] {
    return [...this.states.values()].map((state) => state.apiKey).filter((key) => key !== '')
  }

  /** 有 key 或本地端点 = 可以直接用 */
  isReady(provider: ProviderId): boolean {
    const s = this.states.get(provider)
    const defaults = defaultsFor(provider)
    if (defaults.models.length === 0 && !s?.model) return false
    if (defaults.local) return true
    return Boolean(s?.apiKey)
  }

  /** 解析出一次请求需要的全部参数；缺东西时返回原因，不要抛在半路 */
  resolve(model: string | undefined): ResolvedProvider | { error: string; hint: string } {
    const target = model ?? this.defaultModel ?? undefined
    if (!target) {
      return { error: '还没有配置模型', hint: '在设置里填入 API Key 与模型，或运行 provider/probe 触发配置' }
    }

    // 同名模型可能出现在多个提供方（例如目录里的 deepseek-chat + 用户自建端点的同名模型）。
    // 优先级：已配 key / 本地可用的 > 已显式配置过的 > 目录顺序，避免把请求发给没配 key 的目录项。
    const candidates: Array<{ id: ProviderId; found: ModelInfo; score: number }> = []
    for (const id of ALL_PROVIDERS) {
      const found = this.findModel(id, target)
      if (!found) continue
      const s = this.states.get(id)
      const ready = defaultsFor(id).local || Boolean(s?.apiKey)
      candidates.push({ id, found, score: (ready ? 2 : 0) + (s ? 1 : 0) })
    }
    candidates.sort((a, b) => b.score - a.score)
    for (const { id, found } of candidates) {
      const s = this.states.get(id)
      const baseUrl = s?.baseUrl ?? defaultsFor(id).baseUrl
      if (!baseUrl) {
        if (candidates.length === 1) {
          return { error: `提供方 ${id} 没有端点地址`, hint: '配置 baseUrl' }
        }
        continue
      }
      if (!defaultsFor(id).local && !s?.apiKey) {
        if (candidates.length === 1) {
          return { error: `${defaultsFor(id).label} 还没有 API Key`, hint: '填入 API Key 后重试' }
        }
        continue
      }
      return {
        provider: id,
        model: found.id,
        baseUrl,
        apiKey: s?.apiKey ?? '',
        local: found.local,
        caps: found.caps,
        pricing: found.pricing,
      }
    }
    if (candidates.length > 0 && candidates[0]) {
      const id = candidates[0].id
      return {
        error: `${defaultsFor(id).label} 还没有 API Key`,
        hint: '填入 API Key 后重试',
      }
    }

    return {
      error: `未知模型：${target}`,
      hint: '用 provider/list 看可用模型，或在配置时显式指定 model',
    }
  }

  entryOf(provider: ProviderId): ProviderEntry {
    const defaults = defaultsFor(provider)
    const s = this.states.get(provider)
    return {
      provider,
      label: defaults.label,
      baseUrl: s?.baseUrl ?? defaults.baseUrl,
      hasApiKey: Boolean(s?.apiKey),
      models: [...defaults.models, ...(s?.extraModels ?? [])],
    }
  }

  modelInfo(provider: ProviderId, model: string): ModelInfo | undefined {
    return this.findModel(provider, model)
  }

  private findModel(provider: ProviderId, model: string): ModelInfo | undefined {
    const defaults = defaultsFor(provider)
    return (
      defaults.models.find((m) => m.id === model) ??
      this.states.get(provider)?.extraModels.find((m) => m.id === model)
    )
  }

  private firstModelOf(provider: ProviderId): string | undefined {
    return defaultsFor(provider).models[0]?.id
  }
}

export interface ResolvedEmbedding {
  provider: ProviderId
  model: string
  baseUrl: string
  apiKey: string
  local: boolean
}

export interface ResolvedProvider {
  provider: ProviderId
  model: string
  baseUrl: string
  apiKey: string
  local: boolean
  caps: ModelInfo['caps']
  pricing?: ModelInfo['pricing']
}

const ALL_PROVIDERS: ProviderId[] = [
  'deepseek',
  'openai',
  'openai-compatible',
  'ollama',
  'lmstudio',
  'anthropic',
]

/** 目录里没有的模型：能力一律按"未知/保守"处理，不要假装知道 */
function makeUnknownModel(provider: ProviderId, id: string): ModelInfo {
  return {
    id,
    provider,
    label: `${id}（自定义）`,
    local: false,
    caps: {
      streaming: true,
      toolCalling: 'none',
      vision: false,
      reasoning: false,
      maxContext: 128_000,
      maxOutput: 4096,
      jsonMode: false,
      // 关键：标成 user/auto 之外的真相——我们没有探测过，所以不能说自己知道
      source: 'auto',
    },
  }
}