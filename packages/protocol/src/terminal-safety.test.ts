import { describe, expect, it } from 'vitest'

import {
  isSensitiveEnvironmentVariable,
  sanitizeTerminalEnvironment,
  terminalCommandSensitiveReason,
} from './terminal-safety.js'

describe('terminalCommandSensitiveReason', () => {
  it.each([
    'cat .env',
    'cat config/.env.local',
    'cat ~/.ssh/id_rsa',
    'cat .aws/credentials',
    'sed -n 1p .git/config',
    'cat .env*',
    'cat .*',
    'cat .e*',
    'cat .e"n"v',
    "cat .e'n'v",
    'cat .en\\v',
    'cat ".env"',
    'cat .{env,env.local}',
    'cat id_*',
    'echo $(cat .env)',
    "python -c \"open('.env').read()\"",
    'FOO=.env true',
    'cat --file=.env',
    'type .env',
    'Get-Content ".env"',
  ])('拒绝敏感路径变体：%s', (command) => {
    expect(terminalCommandSensitiveReason(command)).toBeDefined()
  })

  it.each([
    'git status',
    'pnpm test',
    'cat .editorconfig',
    'ls .github',
    'cat README.md',
    'grep -r foo src',
    'cat src/credential-less.ts',
    'echo environment.txt',
  ])('不误杀普通命令：%s', (command) => {
    expect(terminalCommandSensitiveReason(command)).toBeUndefined()
  })
})

describe('terminal environment sanitization', () => {
  it.each([
    'DEEPSEEK_API_KEY',
    'OPENAI_API_KEY',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_ACCESS_KEY_ID',
    'AWS_SESSION_TOKEN',
    'GITHUB_TOKEN',
    'NPM_TOKEN',
    'DATABASE_URL',
    'SSH_AUTH_SOCK',
    'MY_SECRET',
    'SOME_PASSWORD',
    'TLS_KEY',
  ])('把凭据变量 %s 视为敏感', (name) => {
    expect(isSensitiveEnvironmentVariable(name)).toBe(true)
  })

  it.each(['PATH', 'HOME', 'LANG', 'CI', 'GIT_AUTHOR_NAME', 'TERM', 'SystemRoot'])(
    '保留普通变量 %s',
    (name) => {
      expect(isSensitiveEnvironmentVariable(name)).toBe(false)
    },
  )

  it('sanitize 去掉敏感值与 undefined，保留普通值且不改原对象', () => {
    const env = {
      PATH: '/usr/bin',
      HOME: '/home/u',
      DEEPSEEK_API_KEY: 'secret',
      GITHUB_TOKEN: 'secret',
      UNSET: undefined,
    }
    const out = sanitizeTerminalEnvironment(env)
    expect(out).toEqual({ PATH: '/usr/bin', HOME: '/home/u' })
    expect(env.DEEPSEEK_API_KEY).toBe('secret')
  })
})
