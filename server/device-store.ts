import type {
  AppsConfig,
  DeviceModelRow,
  DeviceSnapshot,
  DeviceStatsRecord,
  ListingConfig,
  ListingSnapshot,
  ModelListing,
  ModelsResponse,
  PublicDeviceSnapshot,
} from '../shared/types'
import { addDays, inclusiveDays, normalizeYmd } from '../shared/dates'
import { AppError } from '../shared/errors'
import { findApp, safeId, toPublicApp } from './config'
import type { KVStore } from './kv'
import { MAX_SNAPSHOT_BYTES, rangeOfSnapshot } from './store'
import { describeSyncError } from './sync'
import type { HuaweiServiceAccount } from './jwt'
import {
  fetchHuaweiDeviceReportRange,
} from './huawei-models'
import { HARMONY_REPORT_MIN_DATE, normalizeHuaweiAppId } from './huawei'
import {
  googlePlayDeviceSnapshotForRange,
  googlePlayDeviceSnapshots,
  readGooglePlaySnapshot,
} from './googleplay'
import {
  appStoreDeviceSnapshotForRange,
  appStoreDeviceSnapshots,
  readAppStoreSnapshot,
} from './appstore'
import { appendUpdateLog } from './update-log'

export function deviceStatsKey(listingId: string): string {
  return `dlstats_v1_${safeId(listingId)}_devices`
}

export function emptyDeviceStats(listingId: string): DeviceStatsRecord {
  return {
    schemaVersion: 1,
    listingId,
    windows: {},
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
  }
}

function isDeviceRow(value: unknown): value is DeviceModelRow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    typeof row.deviceName === 'string' &&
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

function validateDeviceStats(value: unknown, listing: ListingConfig): DeviceStatsRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('storage_corrupt', 'KV 中的机型数据格式无效', 500)
  }
  const record = value as DeviceStatsRecord
  if (
    record.schemaVersion !== 1 ||
    record.listingId !== listing.id ||
    record.windows === null ||
    typeof record.windows !== 'object' ||
    Array.isArray(record.windows)
  ) {
    throw new AppError('storage_corrupt', 'KV 中的机型数据版本或归属不匹配', 500)
  }
  for (const [key, window] of Object.entries(record.windows)) {
    if (
      window?.key !== key ||
      typeof window.label !== 'string' ||
      normalizeYmd(window.from) !== window.from ||
      normalizeYmd(window.to) !== window.to ||
      window.from > window.to ||
      typeof window.fetchedAt !== 'string' ||
      !Array.isArray(window.rows) ||
      !window.rows.every(isDeviceRow)
    ) {
      throw new AppError('storage_corrupt', 'KV 中的机型快照格式无效', 500)
    }
  }
  return record
}

export async function readDeviceStats(
  kv: KVStore,
  listing: ListingConfig,
): Promise<DeviceStatsRecord> {
  const raw = await kv.get(deviceStatsKey(listing.id))
  if (raw === undefined) return emptyDeviceStats(listing.id)
  try {
    return validateDeviceStats(JSON.parse(raw), listing)
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('storage_corrupt', 'KV 中的机型数据不是合法 JSON', 500)
  }
}

export async function writeDeviceStats(
  kv: KVStore,
  listing: ListingConfig,
  record: DeviceStatsRecord,
): Promise<void> {
  const value = JSON.stringify(record)
  if (new TextEncoder().encode(value).byteLength > MAX_SNAPSHOT_BYTES) {
    throw new AppError(
      'storage_value_too_large',
      '机型快照接近 ESA KV 单值上限，需要清理或拆分快照',
      500,
    )
  }
  await kv.put(deviceStatsKey(listing.id), value)
}

export function sumDeviceRows(rows: DeviceModelRow[]): {
  newDownloads: number
  updateDownloads: number
  totalDownloads: number
} {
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

export function toPublicDeviceSnapshot(snapshot: DeviceSnapshot): PublicDeviceSnapshot {
  return {
    key: snapshot.key,
    label: snapshot.label,
    from: snapshot.from,
    to: snapshot.to,
    rows: snapshot.rows,
    fetchedAt: snapshot.fetchedAt,
    totals: sumDeviceRows(snapshot.rows),
  }
}

export function sortedSnapshots(record: DeviceStatsRecord): PublicDeviceSnapshot[] {
  return Object.values(record.windows)
    .sort(
      (left, right) =>
        inclusiveDays(left.from, left.to) - inclusiveDays(right.from, right.to) ||
        left.key.localeCompare(right.key),
    )
    .map(toPublicDeviceSnapshot)
}

export interface SyncDeviceWindowParams {
  listing: ListingConfig
  kv: KVStore
  key: string
  label: string
  from: string
  to: string
  now?: Date
  credential?: HuaweiServiceAccount
  resolveCredential?: (listing: ListingConfig) => HuaweiServiceAccount
  fetchImpl?: typeof fetch
  baseUrl?: string
  timeoutMs?: number
}

export interface DeviceWindowInput {
  key: '7d' | '30d' | '90d' | '365d' | 'all'
  label: string
  from: string
  to: string
}

const CUSTOM_WINDOW_PREFIX = 'custom-'
const MAX_CUSTOM_DEVICE_WINDOWS = 4

function limitCustomDeviceWindows(windows: DeviceStatsRecord['windows']): DeviceStatsRecord['windows'] {
  const custom = Object.values(windows)
    .filter((window) => window.key.startsWith(CUSTOM_WINDOW_PREFIX))
    .sort((left, right) => right.fetchedAt.localeCompare(left.fetchedAt))
  if (custom.length <= MAX_CUSTOM_DEVICE_WINDOWS) return windows
  const keep = new Set(custom.slice(0, MAX_CUSTOM_DEVICE_WINDOWS).map((window) => window.key))
  return Object.fromEntries(
    Object.entries(windows).filter(([key]) => !key.startsWith(CUSTOM_WINDOW_PREFIX) || keep.has(key)),
  )
}

/**
 * 用于看板的 5 个机型快照窗口，终点都是“当前每日数据的最新日期”。
 * 这些窗口是固定快照，不是随浏览器当前时间滚动的实时区间。
 */
export function standardDeviceWindows(
  snapshot: Pick<ListingSnapshot, 'days'>,
  statsFrom = '2000-01-01',
): DeviceWindowInput[] | null {
  const available = rangeOfSnapshot(snapshot)
  if (available.earliest === null || available.latest === null || statsFrom > available.latest) return null
  const latest = available.latest
  const startAt = (naturalFrom: string) => naturalFrom < statsFrom ? statsFrom : naturalFrom
  return [
    { key: '7d', label: '近 7 天', from: startAt(addDays(latest, -6)), to: latest },
    { key: '30d', label: '近 30 天', from: startAt(addDays(latest, -29)), to: latest },
    { key: '90d', label: '近 90 天', from: startAt(addDays(latest, -89)), to: latest },
    { key: '365d', label: '近 365 天', from: startAt(addDays(latest, -364)), to: latest },
    { key: 'all', label: '全部已同步', from: startAt(available.earliest), to: latest },
  ]
}

/**
 * 获取并存储一个日期区间的机型快照。
 * 该接口只对华为鸿蒙渠道生效，失败时保留旧快照并记录错误。
 */
export async function syncDeviceWindow(params: SyncDeviceWindowParams): Promise<DeviceSnapshot> {
  const { listing, kv } = params
  if (listing.provider !== 'huawei-harmony') {
    throw new AppError('unsupported_dimension', '华为安卓下载安装报表不支持按机型统计', 400)
  }
  const now = params.now ?? new Date()
  const nowIso = now.toISOString()
  const from = normalizeYmd(params.from)
  const to = normalizeYmd(params.to)
  if (from === null || to === null) throw new AppError('invalid_date', '机型快照日期无效', 400)
  if (from > to) throw new AppError('invalid_range', '开始日期不能晚于结束日期', 400)
  if (from < HARMONY_REPORT_MIN_DATE) {
    throw new AppError(
      'report_min_date',
      `华为鸿蒙下载安装报表仅支持 ${HARMONY_REPORT_MIN_DATE} 及之后的数据`,
      400,
    )
  }
  if (from < listing.statsFrom) {
    throw new AppError(
      'range_before_stats_start',
      `该渠道的起始统计日期是 ${listing.statsFrom}，不能同步更早的机型数据`,
      400,
    )
  }
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(params.key)) {
    throw new AppError('invalid_window_key', '机型快照 key 格式无效', 400)
  }
  if (params.label.trim() === '') throw new AppError('invalid_window_label', '机型快照名称不能为空', 400)
  const appId = listing.appId
  if (appId === undefined || normalizeHuaweiAppId(appId) === null) {
    throw new AppError('invalid_app_id', '华为 appId 无效', 400)
  }
  const record = await readDeviceStats(kv, listing)
  try {
    const credential = params.credential ?? params.resolveCredential?.(listing)
    if (credential === undefined) {
      throw new AppError('credential_not_configured', '华为服务账号凭证未配置', 503)
    }
    const rows = await fetchHuaweiDeviceReportRange({
      platform: 'harmony',
      appId,
      from,
      to,
      credential,
      fetchImpl: params.fetchImpl,
      baseUrl: params.baseUrl,
      timeoutMs: params.timeoutMs,
      nowSeconds: Math.floor(now.getTime() / 1000),
    })
    const snapshot: DeviceSnapshot = {
      key: params.key,
      label: params.label.trim(),
      from,
      to,
      rows,
      fetchedAt: nowIso,
    }
    const next: DeviceStatsRecord = {
      ...record,
      windows: limitCustomDeviceWindows({ ...record.windows, [params.key]: snapshot }),
      lastAttemptAt: nowIso,
      lastSuccessAt: nowIso,
      lastError: null,
    }
    await writeDeviceStats(kv, listing, next)
    await appendUpdateLog(kv, listing, {
      dimension: 'model',
      at: nowIso,
      ok: true,
      scope: params.key.startsWith(CUSTOM_WINDOW_PREFIX) ? null : snapshot.label,
      from,
      to,
      summary: `${rows.length} 个机型 / 设备 · 总下载 ${sumDeviceRows(rows).totalDownloads}`,
    })
    return snapshot
  } catch (error) {
    const errorRecord = describeSyncError(error)
    const failed: DeviceStatsRecord = {
      ...record,
      lastAttemptAt: nowIso,
      lastError: { at: nowIso, ...errorRecord },
    }
    try {
      await writeDeviceStats(kv, listing, failed)
    } catch {
      // 不覆盖原始错误。
    }
    await appendUpdateLog(kv, listing, {
      dimension: 'model',
      at: nowIso,
      ok: false,
      scope: params.key.startsWith(CUSTOM_WINDOW_PREFIX) ? null : params.label.trim(),
      from,
      to,
      summary: '同步失败',
      error: errorRecord,
    })
    throw error
  }
}

export async function buildModelsResponse(
  config: AppsConfig,
  appId: string,
  kv: KVStore,
  now: Date,
  range?: { from: string; to: string },
): Promise<ModelsResponse> {
  const app = findApp(appId, config)
  if (app === undefined) throw new AppError('app_not_found', '没有找到该 APP', 404)
  const listings: ModelListing[] = await Promise.all(
    app.listings.map(async (listing): Promise<ModelListing> => {
      const publicListing = {
        id: listing.id,
        provider: listing.provider,
        label: listing.label,
        statsFrom: listing.statsFrom,
        ...(listing.storeUrl === undefined ? {} : { storeUrl: listing.storeUrl }),
      }
      if (listing.provider === 'google-play') {
        const snapshot = await readGooglePlaySnapshot(kv, listing)
        return {
          ...publicListing,
          supported: true,
          supportsDeviceName: true,
          snapshots: range === undefined
            ? googlePlayDeviceSnapshots(listing, snapshot)
            : [googlePlayDeviceSnapshotForRange(listing, snapshot, range.from, range.to)],
          lastAttemptAt: snapshot.lastAttemptAt,
          lastSuccessAt: snapshot.lastSuccessAt,
          lastError: snapshot.lastError,
        }
      }
      if (listing.provider === 'ios-app-store') {
        const snapshot = await readAppStoreSnapshot(kv, listing)
        const hasDeviceData = Object.keys(snapshot.deviceDays).length > 0
        return {
          ...publicListing,
          supported: true,
          supportsDeviceName: true,
          deviceDateBasis: snapshot.analyticsProcessedThrough === null ? 'PT' : 'UTC',
          snapshots: !hasDeviceData
            ? []
            : range === undefined
              ? appStoreDeviceSnapshots(listing, snapshot)
              : [appStoreDeviceSnapshotForRange(listing, snapshot, range.from, range.to)],
          lastAttemptAt: snapshot.lastAttemptAt,
          lastSuccessAt: snapshot.lastSuccessAt,
          lastError: snapshot.lastError,
        }
      }
      if (listing.provider !== 'huawei-harmony') {
        return {
          ...publicListing,
          supported: false,
          supportsDeviceName: false,
          snapshots: [],
          lastAttemptAt: null,
          lastSuccessAt: null,
          lastError: null,
        }
      }
      const record = await readDeviceStats(kv, listing)
      const snapshots = sortedSnapshots(record).filter((snapshot) => snapshot.from >= listing.statsFrom)
      return {
        ...publicListing,
        supported: true,
        supportsDeviceName: true,
        snapshots: range === undefined
          ? snapshots
          : snapshots
              .filter((snapshot) => snapshot.from === range.from && snapshot.to === range.to)
              .slice(0, 1),
        lastAttemptAt: record.lastAttemptAt,
        lastSuccessAt: record.lastSuccessAt,
        lastError: record.lastError,
      }
    }),
  )
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    app: toPublicApp(app),
    dimension: 'deviceName',
    listings,
  }
}
