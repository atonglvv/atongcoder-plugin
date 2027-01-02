// VS Code LanguageModelChatProvider：把 Core 里已配置的模型暴露给 VS Code 原生 Chat。
//
// 这一层刻意只做翻译：消息/工具定义转成协议，Core 走 provider 流式返回，
// 文本增量经 modelDelta 事件转发给 progress，工具调用交给 VS Code 自己执行。
// 不实现（也不使用）已废弃的 Chat Participant API，不复制 provider 协议细节。

import * as vscode from 'vscode'

import type { ModelCompleteMessage } from '@vibecoding/protocol'

import type { CoreClient } from './coreClient'

export const LM_VENDOR = 'vibecoding'

function contentText(part: unknown): string {
  if (part instanceof vscode.LanguageModelTextPart) return part.value
  if (typeof part === 'string') return part
  return ''
}

function toolResultText(part: vscode.LanguageModelToolResultPart): string {
  return part.content
    .map((item) => {
      if (item instanceof vscode.LanguageModelTextPart) return item.value
      if (typeof item === 'string') return item
      try {
        return JSON.stringify(item)
      } catch {
        return String(item)
      }
    })
    .join('')
}

/** 把 VS Code 的消息数组翻译成 Core 的模型补全消息（尽量保留工具调用历史） */
export function toModelMessages(
  messages: readonly vscode.LanguageModelChatRequestMessage[],
): ModelCompleteMessage[] {
  const out: ModelCompleteMessage[] = []
  for (const msg of messages) {
    const role: 'user' | 'assistant' =
      msg.role === vscode.LanguageModelChatMessageRole.Assistant ? 'assistant' : 'user'
    let text = ''
    const calls: Array<{ id: string; name: string; arguments: string }> = []
    const toolResults: Array<{ callId: string; text: string }> = []
    for (const part of msg.content) {
      if (part instanceof vscode.LanguageModelTextPart) {
        text += part.value
      } else if (part instanceof vscode.LanguageModelToolCallPart) {
        let args = '{}'
        try {
          args = JSON.stringify(part.input)
        } catch {
          args = '{}'
        }
        calls.push({ id: part.callId, name: part.name, arguments: args })
      } else if (part instanceof vscode.LanguageModelToolResultPart) {
        toolResults.push({ callId: part.callId, text: toolResultText(part) })
      } else if (typeof part === 'string') {
        text += part
      }
    }
    if (text !== '' || calls.length > 0 || role === 'assistant') {
      out.push({
        role,
        content: text === '' ? null : text,
        ...(calls.length > 0 ? { toolCalls: calls } : {}),
      })
    }
    for (const r of toolResults) {
      out.push({ role: 'tool', content: r.text, toolCallId: r.callId })
    }
  }
  // 极端情况下（只有未知 content part）也不要发空数组给 Core
  if (out.length === 0) out.push({ role: 'user', content: '' })
  return out
}

function flattenMessageText(message: string | vscode.LanguageModelChatRequestMessage): string {
  if (typeof message === 'string') return message
  return message.content
    .map((part) => contentText(part))
    .join('')
}

export class VibecodingLanguageModelProvider implements vscode.LanguageModelChatProvider {
  private readonly changeListeners = new Set<(value: void) => void>()
  // 不用 vscode.EventEmitter：部分宿主/测试替身没有这个构造器，手写事件更稳
  readonly onDidChangeLanguageModelChatInformation = (
    listener: (value: void) => void,
    thisArgs?: unknown,
    disposables?: vscode.Disposable[],
  ): vscode.Disposable => {
    const bound = thisArgs ? listener.bind(thisArgs) : listener
    this.changeListeners.add(bound)
    const disposable = { dispose: () => this.changeListeners.delete(bound) }
    disposables?.push(disposable)
    return disposable
  }
  /** LM 侧模型 id → Core 原始模型 id（避免不同 provider 同名冲突） */
  private modelIds = new Map<string, string>()

  constructor(private readonly getClient: () => CoreClient | undefined) {}

  refresh(): void {
    for (const listener of [...this.changeListeners]) listener()
  }

  private async ensureClient(): Promise<CoreClient> {
    const client = this.getClient()
    if (!client) throw new Error('Vibecoding Core 未初始化')
    if (client.isRunning()) return client
    const roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)
    await client.ensureStarted(roots)
    return client
  }

  async provideLanguageModelChatInformation(): Promise<vscode.LanguageModelChatInformation[]> {
    try {
      // 原生 Chat 第一次列模型时懒启动 Core；用户不需要先去面板里发一条消息
      const client = await this.ensureClient()
      // 企业策略无法约束 VS Code 原生 Chat 自己执行的写入/终端工具：隐藏 Vibecoding 模型，避免绕过。
      if (!client.nativeChatAllowed()) {
        this.modelIds = new Map()
        return []
      }
      const list = await client.listProviders()
      const models: vscode.LanguageModelChatInformation[] = []
      const next = new Map<string, string>()
      for (const entry of list.providers) {
        // 本地端点无需 key；未知/未配置 key 的远端 provider 不暴露，避免模型选中后必然失败
        const usable = entry.hasApiKey || entry.provider === 'ollama' || entry.provider === 'lmstudio'
        if (!usable) continue
        for (const model of entry.models) {
          const id = `${LM_VENDOR}:${entry.provider}:${model.id}`
          next.set(id, model.id)
          models.push({
            id,
            name: model.label || model.id,
            family: entry.provider,
            version: '1',
            maxInputTokens: model.caps.maxContext,
            maxOutputTokens: model.caps.maxOutput,
            detail: entry.label,
            tooltip: `${entry.label} · ${model.id}`,
            capabilities: {
              imageInput: model.caps.vision,
              toolCalling: model.caps.toolCalling !== 'none',
            },
          })
        }
      }
      this.modelIds = next
      return models
    } catch {
      return []
    }
  }

  async provideLanguageModelChatResponse(
    model: vscode.LanguageModelChatInformation,
    messages: readonly vscode.LanguageModelChatRequestMessage[],
    options: vscode.ProvideLanguageModelChatResponseOptions,
    progress: vscode.Progress<vscode.LanguageModelResponsePart>,
    token: vscode.CancellationToken,
  ): Promise<void> {
    let client: CoreClient
    try {
      client = await this.ensureClient()
    } catch (err) {
      throw new Error(err instanceof Error ? err.message : String(err))
    }
    if (!client.nativeChatAllowed()) {
      throw new Error(
        '企业策略已生效：Vibecoding 原生 Chat 通道已禁用（无法对其自有写入/终端工具施加策略），请在 Vibecoding 面板中使用',
      )
    }

    const completionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
    let streamedText = ''
    const subscribed = client.onEvent((evt) => {
      if (evt.type === 'modelDelta' && evt.completionId === completionId && evt.text !== '') {
        streamedText += evt.text
        progress.report(new vscode.LanguageModelTextPart(evt.text))
      }
    })
    const cancel = token.onCancellationRequested(() => {
      void client.cancelModel(completionId).catch(() => {
        /* Core 可能已断开，不影响取消语义 */
      })
    })
    try {
      const result = await client.completeModel(
        {
          completionId,
          model: this.modelIds.get(model.id) ?? model.id,
          messages: toModelMessages(messages),
          ...(options.tools && options.tools.length > 0
            ? {
                tools: options.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  inputSchema:
                    (t.inputSchema as Record<string, unknown> | undefined) ?? {
                      type: 'object',
                      properties: {},
                    },
                })),
                toolChoice: options.toolMode === vscode.LanguageModelChatToolMode.Required ? 'required' : 'auto',
              }
            : {}),
        },
        // 订阅在事件回调里同步收到增量；这里用累计值判断是否需要补发
        // （事件先于 request response 到达，正常情况下 streamedText === result.text）
        300_000,
      )
      // 如果 Core/事件通道没有送出增量（例如连接抖动），至少把最终文本交出去
      if (result.text !== '' && streamedText === '') {
        progress.report(new vscode.LanguageModelTextPart(result.text))
      }
      for (const call of result.toolCalls) {
        let input: Record<string, unknown> = {}
        try {
          const parsed = JSON.parse(call.arguments)
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            input = parsed as Record<string, unknown>
          }
        } catch {
          input = {}
        }
        progress.report(new vscode.LanguageModelToolCallPart(call.id, call.name, input))
      }
    } finally {
      subscribed.dispose()
      cancel.dispose()
    }
  }

  async provideTokenCount(
    _model: vscode.LanguageModelChatInformation,
    text: string | vscode.LanguageModelChatRequestMessage,
  ): Promise<number> {
    // 没有各家的 tokenizer，按 4 字符/token 估算；仅用于 VS Code 的窗口管理
    return Math.max(1, Math.ceil(flattenMessageText(text).length / 4))
  }
}
