import { readFileSync } from 'node:fs'
import { credentialEnvName } from '../../server/config'
import { parseHuaweiServiceAccount, type HuaweiServiceAccount } from '../../server/jwt'
import type { ListingConfig } from '../../shared/types'

/**
 * 本机脚本优先读对应凭证的加密变量名（JSON），
 * 也可用 HUAWEI_SERVICE_ACCOUNT_FILE 指向 private.json。
 * 密钥只留在进程内，不会写入 KV 或日志。
 */
export function createLocalCredentialResolver(env: NodeJS.ProcessEnv): (listing: ListingConfig) => HuaweiServiceAccount {
  const genericFile = env.HUAWEI_SERVICE_ACCOUNT_FILE
  return (listing) => {
    if (listing.credential === undefined) {
      throw new Error(`渠道 ${listing.id} 没有配置华为 credential 引用`)
    }
    const envName = credentialEnvName(listing.credential)
    const inline = env[envName]
    if (inline !== undefined && inline !== '') return parseHuaweiServiceAccount(inline)
    if (genericFile !== undefined && genericFile !== '') {
      return parseHuaweiServiceAccount(readFileSync(genericFile, 'utf8'))
    }
    throw new Error(`缺少凭证：请设置 ${envName} 或 HUAWEI_SERVICE_ACCOUNT_FILE`)
  }
}
