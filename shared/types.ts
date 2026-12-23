export type ProviderId =
  | 'huawei-android'
  | 'huawei-harmony'
  | 'google-play'
  | 'ios-app-store'
  | 'github-releases'
  | 'gitcode-repository'

export interface ListingConfig {
  id: string
  provider: ProviderId
  label: string
  appId?: string
  credential?: string
  /** 华为 Comments API 的独立 API 客户端凭据引用。 */
  commentCredential?: string
  /** GitHub Releases 渠道的仓库，格式 owner/repo。 */
  repository?: string
  /** Google Play 渠道的安卓包名。 */
  packageName?: string
  /** Google Play Console 报表所在的 Cloud Storage 桶。 */
  reportBucket?: string
  /** App Store Connect 的 Vendor Number（Sales and Trends 报告使用）。 */
  vendorNumber?: string
  /** App Store Connect 的 SKU，用来从 Vendor Number 下的销售报告中筛选这个 App。 */
  sku?: string
  storeUrl?: string
  /** 该 APP 在该商店渠道的统计起点（UTC 日期，含）。早于该日期的数据不读取、不展示。 */
  statsFrom: string
}

export interface AppConfig {
  id: string
  name: string
  englishName?: string
  description?: string
  website?: string
  /** 页面展示的应用级统计说明。 */
  statisticsNote?: string
  listings: ListingConfig[]
}

export interface AppsConfig {
  apps: AppConfig[]
}

export interface DailyDownloadCounts {
  date: string
  newDownloads: number
  updateDownloads: number
  totalDownloads: number
}

export interface SyncErrorRecord {
  at: string
  code: string
  message: string
  /** 当前连续失败次数；成功同步后会清空 lastError。目前 Google Play 会记录。 */
  consecutiveFailures?: number
}

export type DataUpdateDimension = 'date' | 'model' | 'comments' | 'googleplay' | 'appstore' | 'github' | 'gitcode'

export interface DataUpdateLogEntry {
  id: string
  at: string
  listingId: string
  label: string
  provider: ProviderId
  dimension: DataUpdateDimension
  scope: string | null
  from: string | null
  to: string | null
  ok: boolean
  summary: string
  error: { code: string; message: string } | null
}

export interface DataUpdateLogResponse {
  schemaVersion: 1
  generatedAt: string
  app: PublicApp
  entries: DataUpdateLogEntry[]
}

/**
 * 一个渠道在 KV 中保存的一份完整快照。
 *
 * 日数据量很小，单渠道一份快照可以显著降低每次查询的 KV 读取次数。
 * 写入前会检查序列化体积，超过安全边界时明确失败，而不是截断历史。
 */
export interface ListingSnapshot {
  schemaVersion: 1
  listingId: string
  days: Record<string, DailyDownloadCounts>
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastRange: { from: string; to: string } | null
  lastError: SyncErrorRecord | null
  updatedAt: string | null
}

export interface DeviceModelRow {
  deviceName: string
  newDownloads: number
  updateDownloads: number
  totalDownloads: number
}

export interface DeviceSnapshot {
  key: string
  label: string
  from: string
  to: string
  rows: DeviceModelRow[]
  fetchedAt: string
}

/**
 * 华为鸿蒙按机型报表只提供“查询区间内的汇总”，不是每日 × 机型。
 * 因此机型快照以明确的时间区间存储，不能拆成每日数据。
 */
export interface DeviceStatsRecord {
  schemaVersion: 1
  listingId: string
  windows: Record<string, DeviceSnapshot>
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
}

export interface PublicDeviceSnapshot {
  key: string
  label: string
  from: string
  to: string
  rows: DeviceModelRow[]
  fetchedAt: string
  totals: {
    newDownloads: number
    updateDownloads: number
    totalDownloads: number
  }
}

export interface ModelListing extends PublicListing {
  supported: boolean
  supportsDeviceName: boolean
  /** iOS App Analytics 未生成前使用 Sales 日报设备类别时，日期为 PT。 */
  deviceDateBasis?: 'UTC' | 'PT'
  snapshots: PublicDeviceSnapshot[]
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
}

export interface ModelsResponse {
  schemaVersion: 1
  generatedAt: string
  app: PublicApp
  dimension: 'deviceName'
  listings: ModelListing[]
}

export interface PublicListing {
  id: string
  provider: ProviderId
  label: string
  storeUrl?: string
  statsFrom: string
  repository?: string
}

export interface PublicApp {
  id: string
  name: string
  englishName?: string
  description?: string
  website?: string
  statisticsNote?: string
  listings: PublicListing[]
}

export interface MetaResponse {
  timezone: 'UTC'
  apps: PublicApp[]
}

export interface ListingStats extends PublicListing {
  days: DailyDownloadCounts[]
  totals: {
    newDownloads: number
    updateDownloads: number
    totalDownloads: number
  }
  daysWithData: number
  availableFrom: string | null
  availableTo: string | null
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
  updatedAt: string | null
}

export interface StatsResponse {
  schemaVersion: 1
  generatedAt: string
  app: PublicApp
  range: {
    from: string
    to: string
    timezone: 'UTC'
  }
  rangeDays: number
  availability: {
    earliest: string | null
    latest: string | null
  }
  listings: ListingStats[]
}

export interface GithubReleaseAsset {
  id: number
  name: string
  size: number
  downloadCount: number
  contentType: string
  createdAt: string
  updatedAt: string
  browserDownloadUrl: string
}

export interface GithubRelease {
  id: number
  tagName: string
  name: string
  htmlUrl: string
  publishedAt: string
  createdAt: string
  prerelease: boolean
  assets: GithubReleaseAsset[]
}

export interface GithubObservation {
  date: string
  observedAt: string
  totalDownloads: number
}

export interface GithubSnapshot {
  schemaVersion: 1
  listingId: string
  repository: string
  releases: GithubRelease[]
  totalDownloads: number
  assetCount: number
  observations: GithubObservation[]
  baselineAt: string | null
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
}

export interface GithubListingStats extends PublicListing {
  repository: string
  repositoryUrl: string
  supported: boolean
  totalDownloads: number | null
  assetCount: number
  releaseCount: number
  baselineAt: string | null
  observations: GithubObservation[]
  releases: GithubRelease[]
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
}

export interface GithubResponse {
  schemaVersion: 1
  generatedAt: string
  app: PublicApp
  listings: GithubListingStats[]
}

export interface GitcodeDay {
  date: string
  downloads: number
  cumulative: number
}

export interface GitcodeSnapshot {
  schemaVersion: 1
  listingId: string
  repository: string
  days: Record<string, GitcodeDay>
  totalDownloads: number
  historyTotal: number
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
}

export interface GitcodeListingStats extends PublicListing {
  repository: string
  repositoryUrl: string
  supported: boolean
  days: GitcodeDay[]
  totalDownloads: number | null
  historyTotal: number | null
  daysWithData: number
  availableFrom: string | null
  availableTo: string | null
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
}

export interface GitcodeResponse {
  schemaVersion: 1
  generatedAt: string
  app: PublicApp
  listings: GitcodeListingStats[]
}

export interface CommentReply {
  content: string
  replyTime: number | null
  toReplyId?: string
  countryCode?: string
  language?: string
}

export interface HuaweiComment {
  id: string
  content: string
  rating: number
  likes?: number
  version: string
  phoneType: string
  countryCode?: string
  dateline: number
  auditState: string | number | null
  replyCount: number
  replies: CommentReply[]
  title?: string
  language?: string
}

export interface CommentSnapshot {
  schemaVersion: 1
  listingId: string
  comments: Record<string, HuaweiComment>
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
}

export interface CommentListingStats extends PublicListing {
  comments: HuaweiComment[]
  totalComments: number
  averageRating: number | null
  ratingDistribution: Array<{ rating: number; count: number }>
  repliedComments: number
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
}

export interface CommentsResponse {
  schemaVersion: 1
  generatedAt: string
  app: PublicApp
  listings: CommentListingStats[]
}

export interface GooglePlayDay {
  date: string
  installs: number
  updates: number
  uninstalls: number
  activeDevices: number
}

export interface GooglePlayDeviceDay extends GooglePlayDay {
  device: string
}

export interface GooglePlayReview {
  id: string
  submittedAt: number
  updatedAt: number
  rating: number
  title: string
  text: string
  device: string
  language: string
  appVersionCode: string
  appVersionName: string
  developerReply: string | null
  developerReplyAt: number | null
}

export interface GooglePlayRatingDay {
  date: string
  dailyAverage: number
  totalAverage: number
}

export interface GooglePlaySnapshot {
  schemaVersion: 1
  listingId: string
  packageName: string
  days: GooglePlayDay[]
  deviceDays: GooglePlayDeviceDay[]
  reviews: GooglePlayReview[]
  ratings: GooglePlayRatingDay[]
  reportMonths: string[]
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
}

export interface GooglePlayListingStats extends PublicListing {
  packageName: string
  days: GooglePlayDay[]
  deviceDays: GooglePlayDeviceDay[]
  reviews: GooglePlayReview[]
  ratings: GooglePlayRatingDay[]
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
}

export interface GooglePlayResponse {
  schemaVersion: 1
  generatedAt: string
  app: PublicApp
  listings: GooglePlayListingStats[]
}

export interface AppStoreDay extends DailyDownloadCounts {
  /** Product Type Identifier 以 1 开头的首次下载单位。 */
  firstDownloads: number
  /** Product Type Identifier 以 3 开头的重新下载单位。 */
  redownloads: number
}

export interface AppStoreDeviceDay {
  date: string
  device: string
  newDownloads: number
  updateDownloads: number
  totalDownloads: number
}

export interface AppStoreReview {
  id: string
  rating: number
  title: string
  text: string
  territory: string
  /** UTC 毫秒时间戳。 */
  submittedAt: number
  developerReply: string | null
  developerReplyAt: number | null
}

export interface AppStoreSnapshot {
  schemaVersion: 1
  listingId: string
  appleId: string
  days: Record<string, AppStoreDay>
  deviceDays: Record<string, AppStoreDeviceDay>
  reviews: AppStoreReview[]
  /** 已处理过的 App Analytics 报告最新 processingDate。 */
  analyticsProcessedThrough: string | null
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
  updatedAt: string | null
}

export interface AppStoreListingStats extends PublicListing {
  appleId: string
  days: AppStoreDay[]
  deviceDays: AppStoreDeviceDay[]
  reviews: AppStoreReview[]
  analyticsProcessedThrough: string | null
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastError: SyncErrorRecord | null
  updatedAt: string | null
}

export interface AppStoreResponse {
  schemaVersion: 1
  generatedAt: string
  app: PublicApp
  listings: AppStoreListingStats[]
}

export interface ApiErrorBody {
  error: {
    code: string
    message: string
  }
}
