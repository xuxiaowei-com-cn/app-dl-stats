import { Buffer } from 'node:buffer'
import { constants, createPrivateKey, sign as cryptoSign } from 'node:crypto'

export interface HuaweiServiceAccount {
  key_id: string
  sub_account: string
  private_key: string
}

function base64Url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

function normalizePem(text: string): string {
  if (!text.includes('\n') && text.includes('\\n')) {
    return text.replaceAll('\\r\\n', '\n').replaceAll('\\n', '\n').replaceAll('\\r', '\n')
  }
  return text
}

export function parseHuaweiServiceAccount(raw: string): HuaweiServiceAccount {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw new Error('华为服务账号密钥不是合法 JSON')
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('华为服务账号密钥必须是一个 JSON 对象')
  }
  const value = data as Record<string, unknown>
  if (typeof value.key_id !== 'string' || value.key_id === '') {
    throw new Error('华为服务账号密钥缺少 key_id')
  }
  if (typeof value.sub_account !== 'string' || value.sub_account === '') {
    throw new Error('华为服务账号密钥缺少 sub_account')
  }
  if (typeof value.private_key !== 'string' || value.private_key === '') {
    throw new Error('华为服务账号密钥缺少 private_key')
  }
  return {
    key_id: value.key_id,
    sub_account: value.sub_account,
    private_key: normalizePem(value.private_key),
  }
}

/**
 * 华为服务账号 JWT：PS256，aud 为 v3 token 地址，有效期一小时。
 * 文档：https://developer.huawei.com/consumer/cn/doc/doccenter-connect-api/agc-help-connect-api-obtain-server-auth-0000002271134661
 */
export function signHuaweiServiceAccountJwt(
  account: HuaweiServiceAccount,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const header = {
    alg: 'PS256',
    typ: 'JWT',
    kid: account.key_id,
  }
  const claims = {
    iss: account.sub_account,
    aud: 'https://oauth-login.cloud.huawei.com/oauth2/v3/token',
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  }
  const key = createPrivateKey(account.private_key)
  if (key.asymmetricKeyType !== 'rsa' && key.asymmetricKeyType !== 'rsa-pss') {
    throw new Error('华为服务账号需要 RSA 私钥')
  }
  if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
    throw new Error('华为服务账号 RSA 私钥长度必须不少于 2048 位')
  }
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`
  const signature = cryptoSign(
    'sha256',
    Buffer.from(signingInput, 'utf8'),
    {
      key,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    },
  )
  return `${signingInput}.${signature.toString('base64url')}`
}
