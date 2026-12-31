// 会话存档编解码：Core 不碰 fs，存档内容由壳的 storage/* 读写。
//
// 对外消息形状用 SessionMessage（camelCase），与模型调用内部的 OpenAI 形状
// （tool_calls / tool_call_id）隔离开；恢复时再翻译回去，避免两套协议互相污染。

import type { SessionArchive, SessionMessage } from '@vibecoding/protocol'

import type { ChatMessage, ToolCall } from './provider/openai.js'

export interface SessionRecord {
  id: string
  mode: 'plan' | 'act' | 'yolo'
  createdAt: string
  messages: ChatMessage[]
  summary: string
  model: string
  provider: string
}

export function archiveSession(session: SessionRecord): SessionArchive {
  return {
    version: 1,
    sessionId: session.id,
    mode: session.mode,
    createdAt: session.createdAt,
    messages: session.messages.map(messageToSessionMessage),
    summary: session.summary,
    model: session.model,
    provider: session.provider,
  }
}

export function restoreSession(archive: SessionArchive): SessionRecord {
  return {
    id: archive.sessionId,
    mode: archive.mode,
    createdAt: archive.createdAt,
    messages: archive.messages.map(sessionMessageToMessage),
    summary: archive.summary,
    model: archive.model,
    provider: archive.provider,
  }
}

export function sessionToLoadResult(session: SessionRecord) {
  const archive = archiveSession(session)
  const { version: _version, ...result } = archive
  return result
}

function messageToSessionMessage(message: ChatMessage): SessionMessage {
  return {
    role: message.role,
    content: message.content,
    ...(message.tool_calls === undefined
      ? {}
      : {
          toolCalls: message.tool_calls.map((call) => ({
            id: call.id,
            name: call.function.name,
            arguments: call.function.arguments,
          })),
        }),
    ...(message.tool_call_id === undefined ? {} : { toolCallId: message.tool_call_id }),
  }
}

function sessionMessageToMessage(message: SessionMessage): ChatMessage {
  const toolCalls: ToolCall[] | undefined = message.toolCalls?.map((call) => ({
    id: call.id,
    type: 'function' as const,
    function: { name: call.name, arguments: call.arguments },
  }))
  return {
    role: message.role,
    content: message.content,
    ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
    ...(message.toolCallId === undefined ? {} : { tool_call_id: message.toolCallId }),
  }
}
