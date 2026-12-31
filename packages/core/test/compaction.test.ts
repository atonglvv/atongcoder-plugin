import { describe, expect, it } from 'vitest'

import {
  clipToolResults,
  compactHistory,
  historyBudgetForModel,
  isSmallContext,
  mergeSummary,
  MAX_SUMMARY_CHARS,
  messageChars,
  summarySystemMessage,
} from '../src/compaction.js'
import type { ChatMessage } from '../src/provider/openai.js'

const user = (text: string): ChatMessage => ({ role: 'user', content: text })
const assistant = (text: string): ChatMessage => ({ role: 'assistant', content: text })
const toolTurn = (id: string, name: string, args: string, result: string): ChatMessage[] => [
  {
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: args } }],
  },
  { role: 'tool', tool_call_id: id, content: result },
]

describe('historyBudgetForModel', () => {
  it('普通模型按窗口 65% 估算（夹 8k–160k），未知窗口按 32k token', () => {
    expect(historyBudgetForModel(undefined)).toBe(83_200)
    expect(historyBudgetForModel(64_000)).toBe(160_000)
    expect(historyBudgetForModel(1_000_000)).toBe(160_000)
  })

  it('小上下文模型（≤32k，典型本地模型）更早压缩：35% 且夹 4k–16k', () => {
    expect(isSmallContext(32_768)).toBe(true)
    expect(isSmallContext(32_769)).toBe(false)
    expect(isSmallContext(undefined)).toBe(false)
    expect(historyBudgetForModel(1_000)).toBe(4_000)
    expect(historyBudgetForModel(8_192)).toBe(11_468)
    expect(historyBudgetForModel(32_768)).toBe(16_000)
  })

  it('小上下文模型把历史工具结果截短并明确标注，仍保留配对', () => {
    const long = 'r'.repeat(800)
    const messages = [user('u'), ...toolTurn('c1', 'read_file', '{}', long)]
    const clipped = clipToolResults(messages, 500)
    expect(clipped).toHaveLength(3)
    expect(clipped[1]?.tool_calls?.[0]?.id).toBe('c1')
    expect(clipped[2]?.tool_call_id).toBe('c1')
    expect(String(clipped[2]?.content)).toContain('工具结果已截断，原长 800 字符')
    expect(String(clipped[2]?.content).length).toBeLessThan(600)
    expect(clipToolResults(messages, 1000)).toBe(messages)
  })
})

describe('compactHistory', () => {
  it('预算内原样保留，不摘要、不改内容', () => {
    const messages = [user('u1'), assistant('a1')]
    const res = compactHistory(messages, '', { budgetChars: 10_000 })
    expect(res.changed).toBe(false)
    expect(res.messages).toEqual(messages)
    expect(res.summary).toBe('')
    expect(res.beforeChars).toBe(res.afterChars)
  })

  it('超预算时丢掉最老的完整单元，摘要包含用户/助手/工具信息，且不拆散工具配对', () => {
    const messages: ChatMessage[] = [
      user('第一轮：修 login 的空指针'),
      ...toolTurn('c1', 'read_file', '{"path":"src/login.ts"}', '登录实现源码'.repeat(10)),
      assistant('已经修好登录问题'),
      user('第二轮：补测试'),
      assistant('测试写好了'),
      user('第三轮：跑一遍'),
      assistant('已经跑过'),
    ]
    const res = compactHistory(messages, '', { budgetChars: 300, keepUnits: 2 })
    expect(res.changed).toBe(true)
    expect(res.summarizedMessages).toBe(4)
    expect(res.summary).toContain('第一轮：修 login 的空指针')
    expect(res.summary).toContain('read_file')
    expect(res.summary).toContain('已经修好登录问题')

    // 保留最近两轮：最后一条 user 是第三轮；第二轮完整保留
    expect(res.messages[0]).toEqual(user('第二轮：补测试'))
    expect(res.messages.at(-1)).toEqual(assistant('已经跑过'))
    // 没有任何孤立的 tool 消息（assistant 调用与结果成对保留或成对丢弃）
    expect(res.messages.some((m) => m.role === 'tool')).toBe(false)
    expect(res.afterChars).toBeLessThanOrEqual(300)
  })

  it('保留单元里的工具配对不被拆散', () => {
    const messages: ChatMessage[] = [
      user('u1'),
      assistant('a1'),
      user('u2'),
      ...toolTurn('c2', 'read_file', '{"path":"a.ts"}', '内容'.repeat(500)),
      assistant('a2'),
      user('u3'),
      assistant('a3'),
    ]
    const res = compactHistory(messages, '', { budgetChars: 500, keepUnits: 2 })
    expect(res.changed).toBe(true)
    expect(res.messages[0]).toEqual(user('u2'))
    expect(res.messages.some((m) => m.role === 'tool')).toBe(true)
    expect(res.summary).toContain('u1')
  })

  it('最近的单元即使超预算也不丢；至少保留 keepUnits 个完整单元', () => {
    const big = 'x'.repeat(5_000)
    const messages: ChatMessage[] = [user(big), assistant('a'), user(big), assistant('b')]
    const res = compactHistory(messages, '', { budgetChars: 100, keepUnits: 2 })
    expect(res.changed).toBe(false)
    expect(res.messages).toHaveLength(4)
  })

  it('旧摘要与新摘要合并；超出摘要上限保留最新部分并写明省略', () => {
    const oldSummary = '旧摘要'.repeat(1_000)
    const messages: ChatMessage[] = [
      user('第一轮'),
      assistant('a1'),
      user('第二轮'),
      assistant('a2'),
      user('第三轮'),
      assistant('a3'),
    ]
    const res = compactHistory(messages, oldSummary, {
      budgetChars: 100,
      keepUnits: 2,
      maxSummaryChars: 2_000,
    })
    expect(res.changed).toBe(true)
    expect(res.summary.length).toBeLessThanOrEqual(2_000)
    expect(res.summary).toContain('更早的摘要已省略')
    expect(res.summary).toContain('第一轮')
    expect(res.summaryChars).toBe(res.summary.length)
  })

  it('摘要作为 system 消息随请求发送，且单条消息字符估算包含工具调用', () => {
    const msg = summarySystemMessage('摘要')
    expect(msg.role).toBe('system')
    expect(msg.content).toContain('压缩摘要')
    const withCall: ChatMessage = {
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
      ],
    }
    expect(messageChars(withCall)).toBeGreaterThan(messageChars(assistant('')))
    expect(MAX_SUMMARY_CHARS).toBe(6_000)
  })
})