import { describe, expect, it } from 'vitest'
import { buildSyncHeaders, syncSignature, verifySyncRequest } from '../server/auth'

const NOW = 1_797_000_000

describe('内部同步入口 HMAC', () => {
  it('正确签名可以通过，修改请求体会失败', () => {
    const body = '{"from":"2026-12-20","to":"2026-12-21"}'
    const headers = buildSyncHeaders('a-test-secret', body, NOW)
    const fields = {
      timestamp: headers['x-sync-timestamp']!,
      nonce: headers['x-sync-nonce']!,
      body,
      signature: headers['x-sync-signature']!,
    }
    expect(() => verifySyncRequest('a-test-secret', fields, NOW)).not.toThrow()
    expect(() => verifySyncRequest('a-test-secret', { ...fields, body: '{"from":"2026-12-01"}' }, NOW)).toThrow()
    expect(() => verifySyncRequest('another-secret', fields, NOW)).toThrow()
  })

  it('拒绝过期签名和缺失密钥', () => {
    const fields = {
      timestamp: String(NOW),
      nonce: '0123456789abcdef0123456789abcdef',
      body: '{}',
      signature: syncSignature('secret', { timestamp: String(NOW), nonce: '0123456789abcdef0123456789abcdef', body: '{}' }),
    }
    expect(() => verifySyncRequest('secret', fields, NOW + 301)).toThrow(/过期/)
    expect(() => verifySyncRequest('', fields, NOW)).toThrow(/尚未配置/)
  })
})
