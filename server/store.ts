import type {
  DailyDownloadCounts,
  ListingConfig,
  ListingSnapshot,
  ListingStats,
} from '../shared/types'
import { addDays, eachDay, inclusiveDays, normalizeYmd } from '../shared/dates'
import { AppError } from '../shared/errors'
import type { KVStore } from './kv'
import { safeId } from './config'

/** 单值上限 1.8 MB，这里留出余量；达到上限时明确失败，不截断历史。 */
export const MAX_SNAPSHOT_BYTES = 1_650_000

export function snapshotKey(listingId: string): string {
  return `dlstats_v1_${safeId(listingId)}`
}

export function emptySnapshot(listingId: string): ListingSnapshot {
  return {
    schemaVersion: 1,
    listingId,
    days: {},
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastRange: null,
    lastError: null,
    updatedAt: null,
  }
}

function isDailyRow(value: unknown): value is DailyDownloadCounts {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    normalizeYmd(row.date) === row.date &&
    typeof row.newDownloads === 'number' &&
    Number.isSafeInteger(row.newDownloads) &&
    row.newDownloads >= 0 &&
    typeof row.updateDownloads === 'number' &&
    Number.isSafeInteger(row.updateDownloads) &&
    row.updateDownloads >= 0 &&
    typeof row.totalDownloads === 'number' &&
    row.totalDownloads === row.newDownloads + row.updateDownloads
  )
}

function validateSnapshot(value: unknown, listing: ListingConfig): ListingSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('storage_corrupt', 'KV 中的渠道数据格式无效', 500)
  }
  const snapshot = value as ListingSnapshot
  if (
    snapshot.schemaVersion !== 1 ||
    snapshot.listingId !== listing.id ||
    snapshot.days === null ||
    typeof snapshot.days !== 'object' ||
    Array.isArray(snapshot.days)
  ) {
    throw new AppError('storage_corrupt', 'KV 中的渠道数据版本或归属不匹配', 500)
  }
  for (const [date, row] of Object.entries(snapshot.days)) {
    if (row?.date !== date || !isDailyRow(row)) {
      throw new AppError('storage_corrupt', 'KV 中的逐日数据格式无效', 500)
    }
  }
  return snapshot
}

export async function readSnapshot(kv: KVStore, listing: ListingConfig): Promise<ListingSnapshot> {
  const raw = await kv.get(snapshotKey(listing.id))
  if (raw === undefined) return emptySnapshot(listing.id)
  try {
    return validateSnapshot(JSON.parse(raw), listing)
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('storage_corrupt', 'KV 中的渠道数据不是合法 JSON', 500)
  }
}

export async function writeSnapshot(
  kv: KVStore,
  listing: ListingConfig,
  snapshot: ListingSnapshot,
): Promise<void> {
  const value = JSON.stringify(snapshot)
  if (new TextEncoder().encode(value).byteLength > MAX_SNAPSHOT_BYTES) {
    throw new AppError(
      'storage_value_too_large',
      '渠道历史数据已接近 ESA KV 单值上限，需要拆分存储后才能继续同步',
      500,
    )
  }
  await kv.put(snapshotKey(listing.id), value)
}

export function mergeDailyRows(
  current: Record<string, DailyDownloadCounts>,
  rows: DailyDownloadCounts[],
): Record<string, DailyDownloadCounts> {
  const merged = { ...current }
  for (const row of rows) merged[row.date] = row
  return merged
}

export function totalsOf(days: DailyDownloadCounts[]): ListingStats['totals'] {
  let newDownloads = 0
  let updateDownloads = 0
  let totalDownloads = 0
  for (const day of days) {
    newDownloads += day.newDownloads
    updateDownloads += day.updateDownloads
    totalDownloads += day.totalDownloads
  }
  return { newDownloads, updateDownloads, totalDownloads }
}

export function rangeOfSnapshot(snapshot: Pick<ListingSnapshot, 'days'>): {
  earliest: string | null
  latest: string | null
} {
  const dates = Object.keys(snapshot.days).sort()
  return {
    earliest: dates[0] ?? null,
    latest: dates.at(-1) ?? null,
  }
}

/** 统计起点之后再考虑数据；配置修改后，KV 里更早的旧数据也不会再展示。 */
export function rangeOfListingSnapshot(
  listing: ListingConfig,
  snapshot: Pick<ListingSnapshot, 'days'>,
): { earliest: string | null; latest: string | null } {
  const dates = Object.keys(snapshot.days)
    .filter((date) => date >= listing.statsFrom)
    .sort()
  return { earliest: dates[0] ?? null, latest: dates.at(-1) ?? null }
}

export function listingStatsFromSnapshot(
  listing: ListingConfig,
  snapshot: ListingSnapshot,
  range: { from: string; to: string },
): ListingStats {
  const available = rangeOfListingSnapshot(listing, snapshot)
  const days = Object.values(snapshot.days)
    .filter((day) => day.date >= range.from && day.date >= listing.statsFrom && day.date <= range.to)
    .sort((left, right) => left.date.localeCompare(right.date))
  return {
    id: listing.id,
    provider: listing.provider,
    label: listing.label,
    ...(listing.storeUrl === undefined ? {} : { storeUrl: listing.storeUrl }),
    statsFrom: listing.statsFrom,
    days,
    totals: totalsOf(days),
    daysWithData: days.length,
    availableFrom: available.earliest,
    availableTo: available.latest,
    lastAttemptAt: snapshot.lastAttemptAt,
    lastSuccessAt: snapshot.lastSuccessAt,
    lastError: snapshot.lastError,
    updatedAt: snapshot.updatedAt,
  }
}

export interface DateRange {
  from: string
  to: string
}

/**
 * 解析查询范围：
 * - from/to 都给出：使用该区间（含首尾）。
 * - 都不给：默认以所有渠道中最新有数据的日期为终点，取 30 天。
 * - 只给一个：报错，避免出现歧义。
 */
export function resolveQueryRange(
  listings: ListingConfig[],
  snapshots: ListingSnapshot[],
  rawFrom: string | null,
  rawTo: string | null,
  now: Date,
): DateRange {
  const normalizedFrom = normalizeYmd(rawFrom)
  const normalizedTo = normalizeYmd(rawTo)
  const earliestAllowed = listings.reduce(
    (earliest, listing) => listing.statsFrom < earliest ? listing.statsFrom : earliest,
    listings[0]?.statsFrom ?? '9999-12-31',
  )
  if (rawFrom !== null && normalizedFrom === null) {
    throw new AppError('invalid_date', 'from 不是有效日期，应为 YYYY-MM-DD', 400)
  }
  if (rawTo !== null && normalizedTo === null) {
    throw new AppError('invalid_date', 'to 不是有效日期，应为 YYYY-MM-DD', 400)
  }
  if ((rawFrom === null) !== (rawTo === null)) {
    throw new AppError('invalid_range', 'from 和 to 必须同时提供，或同时省略', 400)
  }
  if (normalizedFrom !== null && normalizedTo !== null) {
    if (normalizedFrom > normalizedTo) {
      throw new AppError('invalid_range', '开始日期不能晚于结束日期', 400)
    }
    if (inclusiveDays(normalizedFrom, normalizedTo) > 3660) {
      throw new AppError('range_too_large', '查询范围过大，请缩小日期范围', 400)
    }
    if (normalizedFrom < earliestAllowed) {
      throw new AppError(
        'range_before_stats_start',
        `开始日期早于已配置的最早统计起点 ${earliestAllowed}`,
        400,
      )
    }
    return { from: normalizedFrom, to: normalizedTo }
  }
  let latest: string | null = null
  for (let index = 0; index < snapshots.length; index += 1) {
    const listing = listings[index]
    if (listing === undefined) continue
    const candidate = rangeOfListingSnapshot(listing, snapshots[index] as ListingSnapshot).latest
    if (candidate !== null && (latest === null || candidate > latest)) latest = candidate
  }
  const to = latest ?? addDays(now.toISOString().slice(0, 10), -1)
  let from = addDays(to, -29)
  if (from < earliestAllowed) from = earliestAllowed
  return { from: from > to ? to : from, to }
}

/** 给看板图表用的一组连续 UTC 日期；不把缺失日自动当成 0。 */
export function dateAxis(from: string, to: string): string[] {
  return eachDay(from, to)
}

export function emptyListingForRange(listing: ListingConfig, range: DateRange): ListingStats {
  return listingStatsFromSnapshot(listing, emptySnapshot(listing.id), range)
}
