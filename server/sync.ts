import type {
  DailyDownloadCounts,
  ListingConfig,
  ListingSnapshot,
} from '../shared/types'
import { addDays, normalizeYmd } from '../shared/dates'
import { AppError } from '../shared/errors'
import {
  defaultIncrementalWindow,
  fetchHuaweiDailyReport,
  HARMONY_REPORT_MIN_DATE,
  normalizeHuaweiAppId,
  providerPlatform,
} from './huawei'
import type { HuaweiServiceAccount } from './jwt'
import type { KVStore } from './kv'
import { mergeDailyRows, readSnapshot, writeSnapshot } from './store'
import { inclusiveDays } from '../shared/dates'
import { appendUpdateLog } from './update-log'

export interface SyncListingParams {
  listing: ListingConfig
  from?: string | null
  to?: string | null
  now?: Date
  credential?: HuaweiServiceAccount
  resolveCredential?: (listing: ListingConfig) => HuaweiServiceAccount
  kv: KVStore
  fetchImpl?: typeof fetch
  baseUrl?: string
  timeoutMs?: number
}

export interface SyncResult {
  listingId: string
  from: string
  to: string
  rows: number
  daysWithData: number
  totals: {
    newDownloads: number
    updateDownloads: number
    totalDownloads: number
  }
  lastSuccessAt: string
}

export function describeSyncError(error: unknown): { code: string; message: string } {
  if (error instanceof AppError) return { code: error.code, message: error.message }
  const named = error as { code?: unknown; message?: unknown; name?: unknown }
  if (
    named?.name === 'HuaweiReportError' ||
    named?.name === 'GithubReportError' ||
    named?.name === 'GitcodeReportError' ||
    named?.name === 'CommentReportError' ||
    named?.name === 'GooglePlayReportError' ||
    named?.name === 'AppStoreReportError'
  ) {
    return {
      code: typeof named.code === 'string' ? named.code : 'huawei_report_error',
      message: typeof named.message === 'string' ? named.message.slice(0, 300) : '报表同步失败',
    }
  }
  // 未预期的异常可能带有内部路径或网络 URL，不进入可公开读取的同步状态。
  return { code: 'sync_failed', message: '同步失败，请稍后重试' }
}

function validateWindow(listing: ListingConfig, from: string, to: string): void {
  if (from > to) throw new AppError('invalid_range', '开始日期不能晚于结束日期', 400)
  if (inclusiveDays(from, to) > 180) {
    throw new AppError('range_too_large', '单次同步最多 180 天，请拆分日期范围', 400)
  }
  if (listing.provider === 'huawei-harmony' && from < HARMONY_REPORT_MIN_DATE) {
    throw new AppError(
      'report_min_date',
      `华为鸿蒙下载安装报表仅支持 ${HARMONY_REPORT_MIN_DATE} 及之后的数据`,
      400,
    )
  }
  if (from < listing.statsFrom) {
    throw new AppError('range_before_stats_start', `该渠道的起始统计日期是 ${listing.statsFrom}，不能同步更早的数据`, 400)
  }
  if (listing.appId === undefined || normalizeHuaweiAppId(listing.appId) === null) {
    throw new AppError('invalid_app_id', '华为 appId 无效', 400)
  }
}

function resolveWindow(params: SyncListingParams, now: Date): { from: string; to: string } {
  if (params.from !== undefined && params.from !== null && params.to !== undefined && params.to !== null) {
    const from = normalizeYmd(params.from)
    const to = normalizeYmd(params.to)
    if (from === null || to === null) {
      throw new AppError('invalid_date', 'from 和 to 必须是有效日期', 400)
    }
    validateWindow(params.listing, from, to)
    return { from, to }
  }
  if ((params.from ?? null) !== null || (params.to ?? null) !== null) {
    throw new AppError('invalid_range', 'from 和 to 必须同时提供，或同时省略', 400)
  }
  const natural = defaultIncrementalWindow(now)
  if (natural.to < params.listing.statsFrom) {
    throw new AppError('range_before_stats_start', `该渠道到 ${params.listing.statsFrom} 才开始统计`, 400)
  }
  const window = {
    from: natural.from < params.listing.statsFrom ? params.listing.statsFrom : natural.from,
    to: natural.to,
  }
  validateWindow(params.listing, window.from, window.to)
  return window
}

function totalsOfRows(rows: DailyDownloadCounts[]) {
  let newDownloads = 0
  let updateDownloads = 0
  let totalDownloads = 0
  for (const row of rows) {
    newDownloads += row.newDownloads
    updateDownloads += row.updateDownloads
    totalDownloads += row.totalDownloads
  }
  return { newDownloads, updateDownloads, totalDownloads }
}

/**
 * 拉取并合并一个渠道的一段时间数据。
 *
 * 成功时按“渠道 + 日期”覆盖写入，不累加，所以重叠重拉是幂等操作。
 * 失败时保留最后一次成功的 days，只更新 lastAttemptAt/lastError。
 */
export async function syncListing(params: SyncListingParams): Promise<SyncResult> {
  const now = params.now ?? new Date()
  const nowIso = now.toISOString()
  const listing = params.listing
  if (listing.provider === 'github-releases') {
    throw new AppError('unsupported_provider', 'GitHub Releases 不是按日报表，请使用 GitHub 同步入口', 400)
  }
  const appId = listing.appId
  if (appId === undefined || normalizeHuaweiAppId(appId) === null) {
    throw new AppError('invalid_app_id', '华为 appId 无效', 400)
  }
  const window = resolveWindow(params, now)
  const snapshot = await readSnapshot(params.kv, listing)

  try {
    const credential = params.credential ?? params.resolveCredential?.(listing)
    if (credential === undefined) {
      throw new AppError('credential_not_configured', '华为服务账号凭证未配置', 503)
    }
    const rows = await fetchHuaweiDailyReport({
      platform: providerPlatform(listing.provider),
      appId,
      from: window.from,
      to: window.to,
      credential,
      fetchImpl: params.fetchImpl,
      baseUrl: params.baseUrl,
      timeoutMs: params.timeoutMs,
      nowSeconds: Math.floor(now.getTime() / 1000),
    })
    const retainedDays = Object.fromEntries(
      Object.entries(snapshot.days).filter(([date]) => date >= listing.statsFrom),
    )
    const next: ListingSnapshot = {
      ...snapshot,
      days: mergeDailyRows(retainedDays, rows),
      lastAttemptAt: nowIso,
      lastSuccessAt: nowIso,
      lastRange: window,
      lastError: null,
      updatedAt: nowIso,
    }
    await writeSnapshot(params.kv, listing, next)
    const result: SyncResult = {
      listingId: listing.id,
      from: window.from,
      to: window.to,
      rows: rows.length,
      daysWithData: Object.keys(next.days).length,
      totals: totalsOfRows(rows),
      lastSuccessAt: nowIso,
    }
    await appendUpdateLog(params.kv, listing, {
      dimension: 'date',
      at: nowIso,
      ok: true,
      from: window.from,
      to: window.to,
      summary: `本次返回 ${result.rows} 天 · 新下载 ${result.totals.newDownloads} · 更新 ${result.totals.updateDownloads}`,
    })
    return result
  } catch (error) {
    const record = describeSyncError(error)
    const failed: ListingSnapshot = {
      ...snapshot,
      lastAttemptAt: nowIso,
      lastError: { at: nowIso, ...record },
      updatedAt: nowIso,
    }
    try {
      await writeSnapshot(params.kv, listing, failed)
    } catch {
      // 保留原始异常；同步状态写入失败不应遮蔽真正的根因。
    }
    await appendUpdateLog(params.kv, listing, {
      dimension: 'date',
      at: nowIso,
      ok: false,
      from: window.from,
      to: window.to,
      summary: '同步失败',
      error: record,
    })
    throw error
  }
}

export function defaultRange(now: Date): { from: string; to: string } {
  return defaultIncrementalWindow(now)
}

export { addDays }
