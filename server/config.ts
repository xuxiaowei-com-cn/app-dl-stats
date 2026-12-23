import rawConfig from '../config/apps.json'
import type {
  AppConfig,
  AppsConfig,
  ListingConfig,
  MetaResponse,
  ProviderId,
  PublicApp,
  PublicListing,
} from '../shared/types'
import { isValidYmd, normalizeYmd } from '../shared/dates'
import { HARMONY_REPORT_MIN_DATE, normalizeHuaweiAppId } from './huawei'

const SAFE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SAFE_CREDENTIAL = /^[a-z0-9][a-z0-9_-]{0,63}$/
const PROVIDERS: ProviderId[] = [
  'huawei-android',
  'huawei-harmony',
  'google-play',
  'ios-app-store',
  'github-releases',
  'gitcode-repository',
]
const GITHUB_REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const ANDROID_PACKAGE_NAME = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/
const GOOGLE_PLAY_REPORT_BUCKET = /^pubsite_prod_(?:rev_)?\d{10,}$/
const APPLE_APP_ID = /^\d{6,12}$/
const APPLE_VENDOR_NUMBER = /^\d{6,12}$/

function fail(message: string): never {
  throw new Error(`config/apps.json: ${message}`)
}

function validateListing(raw: unknown, expectedProvider?: ProviderId): ListingConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('listing 必须是对象')
  const value = raw as Record<string, unknown>
  const id = value.id
  const provider = value.provider
  const label = value.label
  const appId = value.appId
  const credential = value.credential
  if (typeof id !== 'string' || !SAFE_ID.test(id)) fail('listing.id 只能是小写字母、数字、- 和 _')
  if (typeof provider !== 'string' || !PROVIDERS.includes(provider as ProviderId)) {
    fail(`listing ${id} 的 provider 暂只支持 ${PROVIDERS.join(' / ')}`)
  }
  if (expectedProvider !== undefined && provider !== expectedProvider) {
    fail(`listing ${id} 的 provider 与所在列表不一致`)
  }
  if (typeof label !== 'string' || label.trim() === '') fail(`listing ${id} 缺少 label`)
  const statsFrom = normalizeYmd(value.statsFrom)
  if (statsFrom === null || !isValidYmd(statsFrom)) {
    fail(`listing ${id} 缺少有效的 statsFrom（起始统计日期，YYYY-MM-DD）`)
  }
  if (provider === 'huawei-harmony' && statsFrom < HARMONY_REPORT_MIN_DATE) {
    fail(`listing ${id} 的 statsFrom 不能早于华为鸿蒙报表可用的 ${HARMONY_REPORT_MIN_DATE}`)
  }
  const result: ListingConfig = {
    id,
    provider: provider as ProviderId,
    label: label.trim(),
    statsFrom,
  }
  if (provider === 'ios-app-store') {
    if (value.packageName !== undefined || value.reportBucket !== undefined) {
      fail(`listing ${id} 不是 Google Play 渠道，不能配置 packageName 或 reportBucket`)
    }
    if (value.repository !== undefined) fail(`listing ${id} 的 iOS App Store 渠道不使用 repository`)
    if (value.commentCredential !== undefined) fail(`listing ${id} 的 iOS App Store 渠道不使用 commentCredential`)
    if (typeof appId !== 'string' || !APPLE_APP_ID.test(appId)) {
      fail(`listing ${id} 的 appId 必须是 App Store 的数字 Apple ID`)
    }
    if (typeof credential !== 'string' || !SAFE_CREDENTIAL.test(credential)) {
      fail(`listing ${id} 的 credential 引用格式无效`)
    }
    if (typeof value.vendorNumber !== 'string' || !APPLE_VENDOR_NUMBER.test(value.vendorNumber)) {
      fail(`listing ${id} 的 vendorNumber 必须是数字的 App Store Connect Vendor Number`)
    }
    if (typeof value.sku !== 'string' || value.sku.trim() === '' || value.sku.length > 100) {
      fail(`listing ${id} 的 sku 必须是非空的 App Store Connect SKU`)
    }
    result.appId = appId
    result.credential = credential
    result.vendorNumber = value.vendorNumber
    result.sku = value.sku.trim()
  } else if (provider === 'google-play') {
    if (value.appId !== undefined) fail(`listing ${id} 的 Google Play 渠道不使用 appId，请填 packageName`)
    if (value.repository !== undefined) fail(`listing ${id} 的 Google Play 渠道不使用 repository`)
    if (value.commentCredential !== undefined) fail(`listing ${id} 的 Google Play 渠道不使用 commentCredential`)
    if (typeof credential !== 'string' || !SAFE_CREDENTIAL.test(credential)) {
      fail(`listing ${id} 的 credential 引用格式无效`)
    }
    if (typeof value.packageName !== 'string' || !ANDROID_PACKAGE_NAME.test(value.packageName)) {
      fail(`listing ${id} 的 packageName 必须是有效的 Android 包名`)
    }
    if (typeof value.reportBucket !== 'string' || !GOOGLE_PLAY_REPORT_BUCKET.test(value.reportBucket)) {
      fail(`listing ${id} 的 reportBucket 必须是 pubsite_prod_ 开头的 Google Play 报表桶`)
    }
    result.credential = credential
    result.packageName = value.packageName
    result.reportBucket = value.reportBucket
  } else if (provider === 'github-releases' || provider === 'gitcode-repository') {
    if (value.packageName !== undefined || value.reportBucket !== undefined) {
      fail(`listing ${id} 不是 Google Play 渠道，不能配置 packageName 或 reportBucket`)
    }
    if (value.commentCredential !== undefined) {
      fail(`listing ${id} 不是华为渠道，不能配置 commentCredential`)
    }
    if (typeof value.repository !== 'string' || !GITHUB_REPOSITORY.test(value.repository)) {
      fail(`listing ${id} 的 repository 必须是 owner/repo 格式`)
    }
    result.repository = value.repository
  } else {
    if (value.packageName !== undefined || value.reportBucket !== undefined) {
      fail(`listing ${id} 不是 Google Play 渠道，不能配置 packageName 或 reportBucket`)
    }
    if (typeof appId !== 'string' || normalizeHuaweiAppId(appId) === null) {
      fail(`listing ${id} 的 appId 必须是数字或 C 开头的数字`)
    }
    if (typeof credential !== 'string' || !SAFE_CREDENTIAL.test(credential)) {
      fail(`listing ${id} 的 credential 引用格式无效`)
    }
    result.appId = normalizeHuaweiAppId(appId) as string
    result.credential = credential
    if (value.commentCredential !== undefined) {
      if (typeof value.commentCredential !== 'string' || !SAFE_CREDENTIAL.test(value.commentCredential)) {
        fail(`listing ${id} 的 commentCredential 引用格式无效`)
      }
      result.commentCredential = value.commentCredential
    }
  }
  if (value.storeUrl !== undefined) {
    if (typeof value.storeUrl !== 'string' || !/^https?:\/\//.test(value.storeUrl)) {
      fail(`listing ${id} 的 storeUrl 必须是 http(s) 地址`)
    }
    result.storeUrl = value.storeUrl
  }
  return result
}

export function validateAppsConfig(raw: unknown): AppsConfig {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('根节点必须是对象')
  const appsRaw = (raw as Record<string, unknown>).apps
  if (!Array.isArray(appsRaw) || appsRaw.length === 0) fail('apps 必须是非空数组')
  const appIds = new Set<string>()
  const listingIds = new Set<string>()
  const apps: AppConfig[] = []
  for (const rawApp of appsRaw) {
    if (rawApp === null || typeof rawApp !== 'object' || Array.isArray(rawApp)) fail('app 必须是对象')
    const value = rawApp as Record<string, unknown>
    if (typeof value.id !== 'string' || !SAFE_ID.test(value.id)) {
      fail('app.id 只能是小写字母、数字、- 和 _')
    }
    if (appIds.has(value.id)) fail(`app.id 重复：${value.id}`)
    appIds.add(value.id)
    if (typeof value.name !== 'string' || value.name.trim() === '') fail(`app ${value.id} 缺少 name`)
    if (!Array.isArray(value.listings) || value.listings.length === 0) {
      fail(`app ${value.id} 至少需要一个 listing`)
    }
    const listings = value.listings.map((listing) => validateListing(listing))
    for (const listing of listings) {
      if (listingIds.has(listing.id)) fail(`listing.id 重复：${listing.id}`)
      listingIds.add(listing.id)
    }
    const app: AppConfig = {
      id: value.id,
      name: value.name.trim(),
      listings,
    }
    for (const key of ['englishName', 'description', 'website', 'statisticsNote'] as const) {
      const field = value[key]
      if (field !== undefined) {
        if (typeof field !== 'string') fail(`app ${value.id} 的 ${key} 必须是字符串`)
        if (key === 'website' && field !== '' && !/^https?:\/\//.test(field)) {
          fail(`app ${value.id} 的 website 必须是 http(s) 地址`)
        }
        if (field !== '') app[key] = field
      }
    }
    apps.push(app)
  }
  return { apps }
}

export const APPS_CONFIG: AppsConfig = validateAppsConfig(rawConfig)

export function findApp(appId: string, config: AppsConfig = APPS_CONFIG): AppConfig | undefined {
  return config.apps.find((app) => app.id === appId)
}

export function findListing(listingId: string, config: AppsConfig = APPS_CONFIG): ListingConfig | undefined {
  for (const app of config.apps) {
    const listing = app.listings.find((item) => item.id === listingId)
    if (listing !== undefined) return listing
  }
  return undefined
}

function toPublicListing(listing: ListingConfig): PublicListing {
  const publicListing: PublicListing = {
    id: listing.id,
    provider: listing.provider,
    label: listing.label,
    statsFrom: listing.statsFrom,
  }
  if (listing.storeUrl !== undefined) publicListing.storeUrl = listing.storeUrl
  if (listing.repository !== undefined) publicListing.repository = listing.repository
  return publicListing
}

export function toPublicApp(app: AppConfig): PublicApp {
  const publicApp: PublicApp = {
    id: app.id,
    name: app.name,
    listings: app.listings.map(toPublicListing),
  }
  if (app.englishName !== undefined) publicApp.englishName = app.englishName
  if (app.description !== undefined) publicApp.description = app.description
  if (app.website !== undefined) publicApp.website = app.website
  if (app.statisticsNote !== undefined) publicApp.statisticsNote = app.statisticsNote
  return publicApp
}

export function buildMetaResponse(config: AppsConfig = APPS_CONFIG): MetaResponse {
  return {
    timezone: 'UTC',
    apps: config.apps.map(toPublicApp),
  }
}

/** 凭证引用 → ESA 加密函数变量的键名。 */
export function credentialEnvName(reference: string): string {
  if (!SAFE_CREDENTIAL.test(reference)) {
    throw new Error('凭证引用名称无效')
  }
  return `HUAWEI_CREDENTIAL_${reference.toUpperCase().replaceAll('-', '_')}`
}

/** 评论 API 客户端凭据引用 → ESA 加密函数变量的键名。 */
export function commentCredentialEnvName(reference: string): string {
  if (!SAFE_CREDENTIAL.test(reference)) {
    throw new Error('评论凭证引用名称无效')
  }
  return `HUAWEI_COMMENT_CREDENTIAL_${reference.toUpperCase().replaceAll('-', '_')}`
}

/** Google Play 服务账号凭据引用 → ESA 加密函数变量的键名。 */
export function googlePlayCredentialEnvName(reference: string): string {
  if (!SAFE_CREDENTIAL.test(reference)) {
    throw new Error('Google Play 凭证引用名称无效')
  }
  return `GOOGLE_PLAY_CREDENTIAL_${reference.toUpperCase().replaceAll('-', '_')}`
}

/** App Store Connect API 密钥引用 → ESA 加密函数变量的键名。 */
export function appStoreCredentialEnvName(reference: string): string {
  if (!SAFE_CREDENTIAL.test(reference)) {
    throw new Error('App Store Connect 凭证引用名称无效')
  }
  return `APP_STORE_CONNECT_CREDENTIAL_${reference.toUpperCase().replaceAll('-', '_')}`
}

export function safeId(value: string): string {
  if (!SAFE_ID.test(value)) throw new Error('无效的内部 ID')
  return value
}
