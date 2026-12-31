// 内置模型目录：端点默认值 + 能力/价格。
//
// 这里的 caps 与价格**是抄来的事实，会过期**。所以：
//   - 每一条都标 source:'builtin'，UI 要能显示"这是内置猜测，不是探测到的"
//   - 真实上限以服务端报错为准（超长了就要能降级，见 openai.ts 的 CONTEXT_OVERFLOW）
//   - 不要在这里编造没验证过的数字：不确定的写保守值，宁可少报

import type { ModelInfo, ProviderId } from '@vibecoding/protocol'

export interface ProviderDefaults {
  label: string
  baseUrl: string
  /** 没有 key 也能用的本地端点 */
  local: boolean
  models: ModelInfo[]
}

const zero = { inputPerMTok: 0, outputPerMTok: 0 }

export const CATALOG: Record<Exclude<ProviderId, 'openai-compatible'>, ProviderDefaults> = {
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    local: false,
    models: [
      {
        id: 'deepseek-chat',
        provider: 'deepseek',
        label: 'DeepSeek Chat',
        local: false,
        // 上下文 128K / 输出 8K：官方文档口径，若服务端拒绝就是真上限更高或更低，
        // 以返回的报错为准
        caps: {
          streaming: true,
          toolCalling: 'serial',
          vision: false,
          reasoning: false,
          maxContext: 128_000,
          maxOutput: 8_192,
          jsonMode: true,
          source: 'builtin',
        },
        // 2026 年初口径的缓存未命中价，仅用于成本估算展示
        pricing: { inputPerMTok: 0.28, outputPerMTok: 0.42, cacheReadPerMTok: 0.028 },
      },
      {
        id: 'deepseek-reasoner',
        provider: 'deepseek',
        label: 'DeepSeek Reasoner',
        local: false,
        caps: {
          streaming: true,
          // 推理模型当前不接受 tools，报了也没用，所以写 none 而不是 serial
          toolCalling: 'none',
          vision: false,
          reasoning: true,
          maxContext: 128_000,
          maxOutput: 8_192,
          jsonMode: false,
          source: 'builtin',
        },
        pricing: { inputPerMTok: 0.28, outputPerMTok: 0.42, cacheReadPerMTok: 0.028 },
      },
    ],
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    local: false,
    models: [
      {
        id: 'gpt-4o-mini',
        provider: 'openai',
        label: 'GPT-4o mini',
        local: false,
        caps: {
          streaming: true,
          toolCalling: 'parallel',
          vision: true,
          reasoning: false,
          maxContext: 128_000,
          maxOutput: 16_384,
          jsonMode: true,
          source: 'builtin',
        },
      },
    ],
  },
  ollama: {
    label: 'Ollama（本地）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    local: true,
    models: [
      {
        id: 'qwen2.5-coder:7b',
        provider: 'ollama',
        label: 'Qwen2.5 Coder 7B（本地）',
        local: true,
        caps: {
          streaming: true,
          toolCalling: 'serial',
          vision: false,
          reasoning: false,
          maxContext: 32_768,
          maxOutput: 4_096,
          jsonMode: false,
          source: 'builtin',
        },
        pricing: zero,
      },
    ],
  },
  lmstudio: {
    label: 'LM Studio（本地）',
    baseUrl: 'http://127.0.0.1:1234/v1',
    local: true,
    models: [
      {
        id: 'local-model',
        provider: 'lmstudio',
        label: '本地已加载模型',
        local: true,
        caps: {
          streaming: true,
          toolCalling: 'none',
          vision: false,
          reasoning: false,
          maxContext: 32_768,
          maxOutput: 4_096,
          jsonMode: false,
          source: 'builtin',
        },
        pricing: zero,
      },
    ],
  },
  anthropic: {
    label: 'Anthropic',
    // 原生协议不是 OpenAI 兼容的（/v1/messages + x-api-key），由 provider/anthropic.ts 适配
    baseUrl: 'https://api.anthropic.com',
    local: false,
    models: [
      {
        id: 'claude-sonnet-4-5',
        provider: 'anthropic',
        label: 'Claude Sonnet 4.5',
        local: false,
        caps: {
          streaming: true,
          toolCalling: 'parallel',
          vision: true,
          reasoning: true,
          // 官方口径 200K；输出上限这里取保守值，以服务端报错为准
          maxContext: 200_000,
          maxOutput: 16_384,
          jsonMode: false,
          source: 'builtin',
        },
      },
    ],
  },
}

/** openai-compatible 没有默认端点：必须由用户提供 baseUrl，否则我们就是在猜 */
export const OPENAI_COMPATIBLE_DEFAULT: ProviderDefaults = {
  label: 'OpenAI 兼容端点',
  baseUrl: '',
  local: false,
  models: [],
}

export function defaultsFor(provider: ProviderId): ProviderDefaults {
  if (provider === 'openai-compatible') return OPENAI_COMPATIBLE_DEFAULT
  return CATALOG[provider]
}

/** 拼接 /chat/completions。用户给的 baseUrl 可能带或不带 /v1、可能带尾斜杠 */
export function chatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  if (/\/chat\/completions$/.test(trimmed)) return trimmed
  return `${trimmed}/chat/completions`
}