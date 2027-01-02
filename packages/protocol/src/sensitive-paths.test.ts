import { describe, expect, it } from 'vitest'

import { isSensitivePath, sensitivePathReason } from './sensitive-paths.js'

describe('敏感路径策略', () => {
  it.each([
    '.env',
    'config/.env.local',
    'apps/web/.env.production',
    '.envrc',
    '.ssh/config',
    'home/.ssh/id_rsa',
    'keys/id_ed25519',
    'certs/server.pem',
    'certs/server.key',
    'deploy/app.p12',
    'secrets/credentials.json',
    'config/.npmrc',
    '.aws/credentials',
    '.kube/config',
    '.docker/config.json',
    '.config/gcloud/application_default_credentials.json',
    '.config/gh/hosts.yml',
    '.git/config',
    '.git-credentials',
    'certs/keystore.jks',
    'deploy/service-account-prod.json',
  ])('拦截：%s', (path) => {
    expect(isSensitivePath(path)).toBe(true)
    expect(sensitivePathReason(path)).toBeTruthy()
  })

  it.each([
    'src/env.ts',
    'src/environment.ts',
    'docs/.environment.md',
    'src/credentials.ts',
    'public/id_rsa.pub.txt',
    'config/application.yml',
    'src/secrets/provider.ts',
    '.github/workflows/ci.yml',
    'pnpm-lock.yaml',
    'README.md',
  ])('放行：%s', (path) => {
    expect(sensitivePathReason(path)).toBeUndefined()
  })

  it('统一分隔符与大小写', () => {
    expect(isSensitivePath('config\\.SSH\\id_rsa')).toBe(true)
    expect(isSensitivePath('config/.ENV.Local')).toBe(true)
    expect(isSensitivePath('C:\\repo\\certs\\Server.KEY')).toBe(true)
  })

  it('带 . / .. 的路径仍按真实路径段判断', () => {
    expect(isSensitivePath('src/../.env')).toBe(true)
    expect(isSensitivePath('./.ssh/id_ed25519')).toBe(true)
    expect(isSensitivePath('src/../src/index.ts')).toBe(false)
  })
})
