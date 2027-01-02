import { describe, expect, it } from 'vitest'

import {
  MIN_KNOWN_SECRET_LENGTH,
  redactTerminalOutput,
  TERMINAL_REDACTED,
} from './terminal-redaction.js'
import { sensitiveEnvironmentValues } from './terminal-safety.js'

describe('redactTerminalOutput', () => {
  it('保留普通输出且不误报', () => {
    const text = 'PASS src/app.test.ts\nToken count: 42\npassword policy: required\n'
    expect(redactTerminalOutput(text)).toEqual({ text, redacted: false })
  })

  it('脱敏常见 token 前缀', () => {
    const tokens = [
      `sk-proj-${'a'.repeat(24)}`,
      `sk-ant-${'b'.repeat(24)}`,
      `ghp_${'c'.repeat(24)}`,
      `github_pat_${'d'.repeat(24)}`,
      `glpat-${'e'.repeat(20)}`,
      `xoxb-${'f'.repeat(16)}`,
      `AKIA${'A'.repeat(16)}`,
      `AIza${'g'.repeat(32)}`,
      `npm_${'h'.repeat(24)}`,
    ]
    const out = redactTerminalOutput(tokens.join('\n'))
    expect(out.redacted).toBe(true)
    for (const token of tokens) expect(out.text).not.toContain(token)
    expect(out.text).toBe(tokens.map(() => TERMINAL_REDACTED).join('\n'))
  })

  it('脱敏私钥块，且能处理被截断、没有 END 的块', () => {
    const full = 'before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nabc\n-----END RSA PRIVATE KEY-----\nafter'
    const out = redactTerminalOutput(full)
    expect(out.redacted).toBe(true)
    expect(out.text).toBe('before\n[REDACTED PRIVATE KEY]\nafter')

    const cut = 'x\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk='
    const cutOut = redactTerminalOutput(cut)
    expect(cutOut.text).toBe('x\n[REDACTED PRIVATE KEY]')
    expect(cutOut.text).not.toContain('b3BlbnNzaC1rZXk')
  })

  it('脱敏 URL 密码、认证头、Bearer 与 key=value', () => {
    const text = [
      'https://alice:hunter2@example.com/repo.git',
      'Authorization: Bearer abcdef123456',
      'Proxy-Authorization: Basic dXNlcjpwYXNz',
      'request header Bearer eyJhbGciOiJIUzI1NiJ9',
      'DEEPSEEK_API_KEY=sk-live-1234567890abcdef',
      '{"apiKey": "plain-secret-value"}',
      'password: correct-horse-battery',
      'db?token=opaque-token-123',
    ].join('\n')
    const out = redactTerminalOutput(text)
    expect(out.redacted).toBe(true)
    expect(out.text).toContain('https://alice:[REDACTED]@example.com/repo.git')
    expect(out.text).toContain(`Authorization: Bearer ${TERMINAL_REDACTED}`)
    expect(out.text).toContain(`Proxy-Authorization: Basic ${TERMINAL_REDACTED}`)
    expect(out.text).toContain(`DEEPSEEK_API_KEY=${TERMINAL_REDACTED}`)
    expect(out.text).toContain(`"apiKey": "${TERMINAL_REDACTED}"`)
    expect(out.text).toContain(`password: ${TERMINAL_REDACTED}`)
    expect(out.text).toContain(`token=${TERMINAL_REDACTED}`)
    for (const secret of ['hunter2', 'abcdef123456', 'dXNlcjpwYXNz', 'eyJhbGciOiJIUzI1NiJ9', 'sk-live', 'plain-secret-value', 'correct-horse-battery', 'opaque-token-123']) {
      expect(out.text).not.toContain(secret)
    }
  })

  it('脱敏 JWT', () => {
    const jwt = `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(12)}`
    const out = redactTerminalOutput(`jwt=${jwt}`)
    expect(out.text).toBe(`jwt=${TERMINAL_REDACTED}`)
  })

  it('按长度优先脱敏已知凭据值，忽略过短值', () => {
    const long = 'known-secret-value-123'
    const short = 'x'
    const text = `${long} and ${long.slice(0, 8)} and ${short}`
    const out = redactTerminalOutput(text, { knownSecrets: [long, long.slice(0, 8), short] })
    expect(out.redacted).toBe(true)
    expect(out.text).toBe(`${TERMINAL_REDACTED} and ${TERMINAL_REDACTED} and x`)
    expect(MIN_KNOWN_SECRET_LENGTH).toBe(8)
  })

  it('已知凭据值即使不是常见格式也会被替换（含多行值）', () => {
    const secret = 'line-one\nline-two-secret'
    const out = redactTerminalOutput(`A${secret}B`, { knownSecrets: [secret] })
    expect(out.text).toBe(`A${TERMINAL_REDACTED}B`)
  })

  it('脱敏是幂等的：第二次不再报告 redacted', () => {
    const first = redactTerminalOutput('password=top-secret\napi_key=abc123456789')
    const second = redactTerminalOutput(first.text)
    expect(first.redacted).toBe(true)
    expect(second.text).toBe(first.text)
  })

  it('空文本不变且不标记', () => {
    expect(redactTerminalOutput('')).toEqual({ text: '', redacted: false })
  })
})

describe('sensitiveEnvironmentValues', () => {
  it('只收集敏感变量名对应的非空字符串值', () => {
    expect(
      sensitiveEnvironmentValues({
        PATH: '/usr/bin',
        DEEPSEEK_API_KEY: 'sk-real-value-123',
        GITHUB_TOKEN: 'ghp_realvalue123456',
        EMPTY_TOKEN: '',
        OPTIONAL_SECRET: undefined,
        DATABASE_URL: 'postgres://user:pass@host/db',
      }).sort(),
    ).toEqual(
      ['DATABASE_URL', 'DEEPSEEK_API_KEY', 'GITHUB_TOKEN']
        .map((name) => ({
          DATABASE_URL: 'postgres://user:pass@host/db',
          DEEPSEEK_API_KEY: 'sk-real-value-123',
          GITHUB_TOKEN: 'ghp_realvalue123456',
        })[name])
        .sort(),
    )
  })
})
