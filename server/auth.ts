import { Buffer } from 'node:buffer'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { AppError } from '../shared/errors'

export const SYNC_MAX_SKEW_SECONDS = 300

export interface SyncSignatureFields {
  timestamp: string
  nonce: string
  body: string
  signature?: string
}

export function syncSignature(
  secret: string,
  fields: { timestamp: string; nonce: string; body: string },
): string {
  return createHmac('sha256', secret)
    .update(`${fields.timestamp}\n${fields.nonce}\n${fields.body}`, 'utf8')
    .digest('hex')
}

/**
 * 定时器/运维脚本调用内部同步入口时使用的 HMAC 请求。
 * 这个签名只保护 /internal/sync，和华为服务账号私钥彼此独立。
 */
export function verifySyncRequest(
  secret: string,
  fields: SyncSignatureFields,
  nowSeconds = Math.floor(Date.now() / 1000),
): void {
  if (secret === '') throw new AppError('sync_not_configured', '同步入口尚未配置', 503)
  const timestampNumber = Number(fields.timestamp)
  if (!/^\d+$/.test(fields.timestamp) || !Number.isSafeInteger(timestampNumber)) {
    throw new AppError('invalid_signature', '同步请求签名无效', 401)
  }
  if (Math.abs(nowSeconds - timestampNumber) > SYNC_MAX_SKEW_SECONDS) {
    throw new AppError('stale_signature', '同步请求已过期', 401)
  }
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(fields.nonce)) {
    throw new AppError('invalid_signature', '同步请求签名无效', 401)
  }
  const expected = Buffer.from(syncSignature(secret, fields), 'utf8')
  const actual = Buffer.from(fields.signature ?? '', 'utf8')
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new AppError('invalid_signature', '同步请求签名无效', 401)
  }
}

/**
 * 供 Node 脚本生成调用 /internal/sync 所需的请求头，不适用于浏览器。
 */
export function buildSyncHeaders(
  secret: string,
  bodyText: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const timestamp = String(nowSeconds)
  const nonce = randomBytes(18).toString('hex')
  const signature = syncSignature(secret, { timestamp, nonce, body: bodyText })
  return {
    'content-type': 'application/json',
    'x-sync-timestamp': timestamp,
    'x-sync-nonce': nonce,
    'x-sync-signature': signature,
  }
}
