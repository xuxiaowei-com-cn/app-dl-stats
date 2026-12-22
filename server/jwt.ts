export interface HuaweiServiceAccount {
  key_id: string
  sub_account: string
  private_key: string
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function base64Url(value: string): string {
  return bytesToBase64Url(new TextEncoder().encode(value))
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
function decodePkcs8Pem(pem: string): Uint8Array<ArrayBuffer> {
  const match = /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/.exec(pem)
  if (match === null) {
    throw new Error('华为服务账号私钥必须是 PKCS#8 PEM（-----BEGIN PRIVATE KEY-----）')
  }
  const binary = atob((match[1] as string).replace(/\s+/g, ''))
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

export async function signHuaweiServiceAccountJwt(
  account: HuaweiServiceAccount,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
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
  // ESA 的边缘运行时对 node:crypto 的 createPrivateKey/sign 支持不完整，
  // 因此使用运行时文档列出的 Web Crypto 标准 API 进行 PS256 签名。
  const key = await crypto.subtle.importKey(
    'pkcs8',
    decodePkcs8Pem(account.private_key),
    { name: 'RSA-PSS', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const modulusLength = (key.algorithm as RsaHashedKeyAlgorithm).modulusLength
  if (modulusLength < 2048) {
    throw new Error('华为服务账号 RSA 私钥长度必须不少于 2048 位')
  }
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`
  const signature = await crypto.subtle.sign(
    { name: 'RSA-PSS', saltLength: 32 },
    key,
    new TextEncoder().encode(signingInput),
  )
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`
}
