import { createServer } from 'node:http'

import { describe, expect, it } from 'vitest'

import {
  messagesUrl,
  streamAnthropicChat,
  toAnthropicRequest,
} from '../src/provider/anthropic.js'
import { ProviderError, type StreamChunk, type StreamOptions } from '../src/provider/openai.js'

describe('messagesUrl', () => {
  it('兼容纯域名、/v1、以及已经写完整的 /v1/messages', () => {
    expect(messagesUrl('https://api.anthropic.com')).toBe('https://api.anthropic.com/v1/messages')
    expect(messagesUrl('https://api.anthropic.com/')).toBe('https://api.anthropic.com/v1/messages')
    expect(messagesUrl('https://api.anthropic.com/v1')).toBe('https://api.anthropic.com/v1/messages')
    expect(messagesUrl('https://api.anthropic.com/v1/messages/')).toBe(
      'https://api.anthropic.com/v1/messages',
    )
  })
})

describe('toAnthropicRequest', () => {
  const baseOptions = (): StreamOptions => ({
    baseUrl: 'https://api.anthropic.com',
    apiKey: 'sk-ant-test',
    model: 'claude-sonnet-4-5',
    maxTokens: 1234,
    messages: [
      { role: 'system', content: '系统一' },
      { role: 'system', content: '系统二' },
      { role: 'user', content: '修一下登录' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"src/a.ts"}' },
          },
          {
            id: 'c2',
            type: 'function',
            function: { name: 'list_dir', arguments: '{"path":"src"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'A 的内容' },
      { role: 'tool', tool_call_id: 'c2', content: 'B 的内容' },
      { role: 'assistant', content: '看完了' },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: '读取文件',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      },
    ],
    toolChoice: 'auto',
  })

  it('system 提取为顶层字段；工具调用/结果翻译成 tool_use / tool_result 并合并连续 user', () => {
    const body = toAnthropicRequest(baseOptions()) as {
      model: string
      max_tokens: number
      stream: boolean
      system: string
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>
      tools: Array<{ name: string; description: string; input_schema: unknown }>
      tool_choice: unknown
    }
    expect(body.model).toBe('claude-sonnet-4-5')
    expect(body.max_tokens).toBe(1234)
    expect(body.stream).toBe(true)
    expect(body.system).toBe('系统一\n\n系统二')
    expect(body.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])

    expect(body.messages[0]?.content).toEqual([{ type: 'text', text: '修一下登录' }])
    expect(body.messages[1]?.content).toEqual([
      { type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'src/a.ts' } },
      { type: 'tool_use', id: 'c2', name: 'list_dir', input: { path: 'src' } },
    ])
    // 两个 tool 结果必须合并在一条 user 消息里，不能拆成两条 role=user
    expect(body.messages[2]?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'c1', content: 'A 的内容' },
      { type: 'tool_result', tool_use_id: 'c2', content: 'B 的内容' },
    ])
    expect(body.messages[3]?.content).toEqual([{ type: 'text', text: '看完了' }])

    expect(body.tools).toEqual([
      {
        name: 'read_file',
        description: '读取文件',
        input_schema: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ])
    expect(body.tool_choice).toEqual({ type: 'auto' })
  })

  it('toolChoice=none 时映射为 {type:"none"}；非法历史参数不炸整段请求', () => {
    const opts = baseOptions()
    opts.toolChoice = 'none'
    opts.messages = [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{bad json' } },
        ],
      },
    ]
    const body = toAnthropicRequest(opts) as {
      tool_choice: unknown
      messages: Array<{ role: string; content: Array<Record<string, unknown>> }>
    }
    expect(body.tool_choice).toEqual({ type: 'none' })
    expect(body.messages[1]?.content[0]?.input).toEqual({})
  })
})

async function withSseServer(
  handler: (
    req: { headers: Record<string, unknown>; url: string },
    body: string,
    res: import('node:http').ServerResponse,
  ) => void,
  run: (url: string, captured: { headers: Record<string, unknown>; body: string; url: string }) => Promise<void>,
): Promise<void> {
  const captured = { headers: {} as Record<string, unknown>, body: '', url: '' }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    req.on('end', () => {
      captured.headers = req.headers as Record<string, unknown>
      captured.body = body
      captured.url = req.url ?? ''
      handler({ headers: req.headers as Record<string, unknown>, url: req.url ?? '' }, body, res)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  try {
    await run(`http://127.0.0.1:${port}`, captured)
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    })
  }
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

describe('streamAnthropicChat', () => {
  it('解析 Anthropic 流事件为与 OpenAI 适配层同形的增量块，并带正确请求头', async () => {
    await withSseServer(
      (_req, _body, res) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          sse('message_start', {
            type: 'message_start',
            message: {
              id: 'm1',
              usage: { input_tokens: 12, cache_read_input_tokens: 3, output_tokens: 1 },
            },
          }),
        )
        res.write(
          sse('content_block_start', {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'text', text: '' },
          }),
        )
        res.write(
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: '你好' },
          }),
        )
        res.write(
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: '先想一下' },
          }),
        )
        res.write(sse('content_block_stop', { type: 'content_block_stop', index: 0 }))
        res.write(
          sse('content_block_start', {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: {} },
          }),
        )
        res.write(
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'input_json_delta', partial_json: '{"path":' },
          }),
        )
        res.write(
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'input_json_delta', partial_json: '"src/a.ts"}' },
          }),
        )
        res.write(
          sse('message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'tool_use' },
            usage: { output_tokens: 7 },
          }),
        )
        res.write(sse('message_stop', { type: 'message_stop' }))
        res.end()
      },
      async (url, captured) => {
        const chunks: StreamChunk[] = []
        for await (const chunk of streamAnthropicChat({
          baseUrl: url,
          apiKey: 'sk-ant-test',
          model: 'claude-sonnet-4-5',
          maxTokens: 100,
          messages: [
            { role: 'system', content: '系统提示' },
            { role: 'user', content: '读文件' },
          ],
          tools: [
            {
              type: 'function',
              function: {
                name: 'read_file',
                description: '读取文件',
                parameters: { type: 'object', properties: {} },
              },
            },
          ],
        })) {
          chunks.push(chunk)
        }

        expect(captured.url).toBe('/v1/messages')
        expect(captured.headers['x-api-key']).toBe('sk-ant-test')
        expect(captured.headers['anthropic-version']).toBe('2023-06-01')
        const sent = JSON.parse(captured.body) as {
          system: string
          messages: Array<{ role: string }>
          max_tokens: number
        }
        expect(sent.system).toBe('系统提示')
        expect(sent.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: '读文件' }] }])
        expect(sent.max_tokens).toBe(100)

        expect(chunks.filter((c) => c.text).map((c) => c.text).join('')).toBe('你好')
        expect(chunks.filter((c) => c.reasoning).map((c) => c.reasoning).join('')).toBe('先想一下')
        const calls = chunks.flatMap((c) => c.toolCalls ?? [])
        expect(calls[0]).toEqual({ index: 1, id: 'toolu_1', name: 'read_file', argumentsDelta: '' })
        expect(calls.filter((c) => c.argumentsDelta).map((c) => c.argumentsDelta).join('')).toBe(
          '{"path":"src/a.ts"}',
        )
        expect(chunks.find((c) => c.usage)?.usage).toEqual({ input: 12, output: 7, cacheRead: 3 })
        expect(chunks.some((c) => c.finishReason === 'stop')).toBe(true)
        expect(chunks.some((c) => c.done)).toBe(true)
      },
    )
  })

  it('HTTP 错误映射成 ProviderError（401 → PROVIDER_AUTH，带 status）', async () => {
    await withSseServer(
      (_req, _body, res) => {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'bad key' } }))
      },
      async (url) => {
        const iterate = async (): Promise<void> => {
          for await (const _chunk of streamAnthropicChat({
            baseUrl: url,
            apiKey: 'bad',
            model: 'claude-sonnet-4-5',
            messages: [{ role: 'user', content: 'ping' }],
          })) {
            // 不该产出任何块
          }
        }
        await expect(iterate()).rejects.toMatchObject({
          name: 'ProviderError',
          code: 'PROVIDER_AUTH',
          status: 401,
          retryable: false,
        })
        await expect(iterate()).rejects.toBeInstanceOf(ProviderError)
      },
    )
  })
})