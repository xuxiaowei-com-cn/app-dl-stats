import type {
  AppStoreDay,
  AppStoreDeviceDay,
  AppStoreReview,
  AppStoreSnapshot,
  AppStoreListingStats,
  AppsConfig,
  GooglePlayDay,
  GooglePlayDeviceDay,
  GooglePlayListingStats,
  GooglePlayRatingDay,
  GooglePlayReview,
  GooglePlaySnapshot,
} from '../shared/types'
import { normalizeYmd } from '../shared/dates'
import { AppError } from '../shared/errors'
import { findListing } from './config'
import { readAppStoreSnapshot, writeAppStoreSnapshot } from './appstore'
import { readGooglePlaySnapshot, writeGooglePlaySnapshot } from './googleplay'
import type { KVStore } from './kv'
import { appendUpdateLog } from './update-log'

export interface AppStoreImportPatch {
  days?: AppStoreDay[]
  deviceDays?: AppStoreDeviceDay[]
  reviews?: AppStoreReview[]
  analyticsProcessedThrough?: string | null
}

export interface GooglePlayImportPatch {
  days?: GooglePlayDay[]
  deviceDays?: GooglePlayDeviceDay[]
  reviews?: GooglePlayReview[]
  ratings?: GooglePlayRatingDay[]
  reportMonths?: string[]
}

interface ImportBase {
  listingId: string
  /** 本次差异所基于的云端 lastSuccessAt，用于防止覆盖并发写入。 */
  baseLastSuccessAt: string | null
  /** 本地这次成功同步的时间，导入成功后成为新的 lastSuccessAt。 */
  lastSuccessAt: string
}

export interface AppStoreImportRequest extends ImportBase {
  dimension: 'appstore'
  patch: AppStoreImportPatch
}

export interface GooglePlayImportRequest extends ImportBase {
  dimension: 'googleplay'
  patch: GooglePlayImportPatch
}

export type ImportRequest = AppStoreImportRequest | GooglePlayImportRequest

export interface ImportResult {
  listingId: string
  dimension: 'appstore' | 'googleplay'
  lastSuccessAt: string
  days: number
  deviceDays: number
  reviews: number
  ratings: number
  reportMonths: number
}

interface ImportDependencies {
  kv: KVStore
  now: Date
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function invalid(message: string): AppError {
  return new AppError('import_invalid', message, 400)
}

function timestamp(value: unknown, field: string): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw invalid(`${field} 必须是有效的时间`)
  }
  return new Date(value).toISOString()
}

function optionalRows<T>(value: unknown, field: string): T[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw invalid(`patch.${field} 必须是数组`)
  return value as T[]
}

function optionalRecordRows<T>(value: unknown, field: string): T[] | undefined {
  const rows = optionalRows<T>(value, field)
  if (rows === undefined) return undefined
  if (rows.some((row) => !isRecord(row))) throw invalid(`patch.${field} 含有无效记录`)
  return rows
}

function optionalDate(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string' || normalizeYmd(value) !== value) {
    throw invalid(`patch.${field} 必须是 YYYY-MM-DD 或 null`)
  }
  return value
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function validateAppStorePatch(patch: Record<string, unknown>): AppStoreImportPatch {
  const days = optionalRecordRows<AppStoreDay>(patch.days, 'days')
  const deviceDays = optionalRecordRows<AppStoreDeviceDay>(patch.deviceDays, 'deviceDays')
  const reviews = optionalRecordRows<AppStoreReview>(patch.reviews, 'reviews')
  const analyticsProcessedThrough = optionalDate(
    patch.analyticsProcessedThrough,
    'analyticsProcessedThrough',
  )

  for (const day of days ?? []) {
    if (
      typeof day.date !== 'string' ||
      normalizeYmd(day.date) !== day.date ||
      !finiteNumber(day.firstDownloads) ||
      !finiteNumber(day.redownloads) ||
      !finiteNumber(day.newDownloads) ||
      !finiteNumber(day.updateDownloads) ||
      !finiteNumber(day.totalDownloads) ||
      day.totalDownloads !== day.newDownloads + day.updateDownloads
    ) {
      throw invalid('patch.days 含有无效的按日数据')
    }
  }
  for (const day of deviceDays ?? []) {
    if (
      typeof day.date !== 'string' ||
      normalizeYmd(day.date) !== day.date ||
      typeof day.device !== 'string' ||
      day.device === '' ||
      !finiteNumber(day.newDownloads) ||
      !finiteNumber(day.updateDownloads) ||
      !finiteNumber(day.totalDownloads) ||
      day.totalDownloads !== day.newDownloads + day.updateDownloads
    ) {
      throw invalid('patch.deviceDays 含有无效的设备数据')
    }
  }
  for (const review of reviews ?? []) {
    if (
      typeof review.id !== 'string' ||
      review.id === '' ||
      !finiteNumber(review.rating) ||
      typeof review.submittedAt !== 'number'
    ) {
      throw invalid('patch.reviews 含有无效的评论')
    }
  }

  return {
    ...(days === undefined ? {} : { days }),
    ...(deviceDays === undefined ? {} : { deviceDays }),
    ...(reviews === undefined ? {} : { reviews }),
    ...(analyticsProcessedThrough === undefined ? {} : { analyticsProcessedThrough }),
  }
}

function validateGooglePlayPatch(patch: Record<string, unknown>): GooglePlayImportPatch {
  const days = optionalRecordRows<GooglePlayDay>(patch.days, 'days')
  const deviceDays = optionalRecordRows<GooglePlayDeviceDay>(patch.deviceDays, 'deviceDays')
  const reviews = optionalRecordRows<GooglePlayReview>(patch.reviews, 'reviews')
  const ratings = optionalRecordRows<GooglePlayRatingDay>(patch.ratings, 'ratings')
  const reportMonths = optionalRows<string>(patch.reportMonths, 'reportMonths')

  for (const day of days ?? []) {
    if (
      typeof day.date !== 'string' ||
      normalizeYmd(day.date) !== day.date ||
      !finiteNumber(day.installs) ||
      !finiteNumber(day.updates) ||
      !finiteNumber(day.uninstalls) ||
      !finiteNumber(day.activeDevices)
    ) {
      throw invalid('patch.days 含有无效的按日数据')
    }
  }
  for (const day of deviceDays ?? []) {
    if (
      typeof day.date !== 'string' ||
      normalizeYmd(day.date) !== day.date ||
      typeof day.device !== 'string' ||
      day.device === '' ||
      !finiteNumber(day.installs) ||
      !finiteNumber(day.updates) ||
      !finiteNumber(day.uninstalls) ||
      !finiteNumber(day.activeDevices)
    ) {
      throw invalid('patch.deviceDays 含有无效的设备数据')
    }
  }
  for (const review of reviews ?? []) {
    if (
      typeof review.id !== 'string' ||
      review.id === '' ||
      !finiteNumber(review.rating) ||
      typeof review.submittedAt !== 'number' ||
      typeof review.updatedAt !== 'number'
    ) {
      throw invalid('patch.reviews 含有无效的评论')
    }
  }
  for (const day of ratings ?? []) {
    if (
      typeof day.date !== 'string' ||
      normalizeYmd(day.date) !== day.date ||
      !finiteNumber(day.dailyAverage) ||
      !finiteNumber(day.totalAverage)
    ) {
      throw invalid('patch.ratings 含有无效的评分数据')
    }
  }
  for (const month of reportMonths ?? []) {
    if (typeof month !== 'string' || !/^\d{6}$/.test(month)) {
      throw invalid('patch.reportMonths 含有无效的月份')
    }
  }

  return {
    ...(days === undefined ? {} : { days }),
    ...(deviceDays === undefined ? {} : { deviceDays }),
    ...(reviews === undefined ? {} : { reviews }),
    ...(ratings === undefined ? {} : { ratings }),
    ...(reportMonths === undefined ? {} : { reportMonths }),
  }
}

export function parseImportRequest(
  raw: string,
  config: AppsConfig,
): ImportRequest {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw invalid('JSON 格式无效')
  }
  if (!isRecord(value)) throw invalid('请求体必须是 JSON 对象')
  if (typeof value.listingId !== 'string' || value.listingId === '') throw invalid('缺少 listingId')
  const listing = findListing(value.listingId, config)
  if (listing === undefined) throw new AppError('listing_not_found', '没有找到该渠道', 404)

  const expectedDimension = listing.provider === 'ios-app-store'
    ? 'appstore'
    : listing.provider === 'google-play'
      ? 'googleplay'
      : null
  if (expectedDimension === null) {
    throw new AppError('unsupported_provider', 'import 目前只支持 iOS App Store 或 Google Play 渠道', 400)
  }
  if (value.dimension !== expectedDimension) {
    throw invalid(`该渠道的 dimension 必须是 ${expectedDimension}`)
  }
  if (!isRecord(value.patch)) throw invalid('缺少 patch')

  const baseLastSuccessAt = value.baseLastSuccessAt === null
    ? null
    : timestamp(value.baseLastSuccessAt, 'baseLastSuccessAt')
  const lastSuccessAt = timestamp(value.lastSuccessAt, 'lastSuccessAt')

  if (expectedDimension === 'appstore') {
    return {
      listingId: listing.id,
      dimension: 'appstore',
      baseLastSuccessAt,
      lastSuccessAt,
      patch: validateAppStorePatch(value.patch),
    }
  }
  return {
    listingId: listing.id,
    dimension: 'googleplay',
    baseLastSuccessAt,
    lastSuccessAt,
    patch: validateGooglePlayPatch(value.patch),
  }
}

function checkImportBase(
  previous: { lastSuccessAt: string | null },
  request: Pick<ImportRequest, 'baseLastSuccessAt' | 'lastSuccessAt'>,
): void {
  if ((previous.lastSuccessAt ?? null) !== request.baseLastSuccessAt) {
    throw new AppError('import_conflict', '云端快照已经更新，请重新获取云端数据后再导入', 409)
  }
  if (
    previous.lastSuccessAt !== null &&
    Date.parse(request.lastSuccessAt) <= Date.parse(previous.lastSuccessAt)
  ) {
    throw new AppError('import_stale', '本地快照不比云端新，无需导入', 409)
  }
}

function dayRange(days: Array<{ date: string }> | undefined): { from: string | null; to: string | null } {
  if (days === undefined || days.length === 0) return { from: null, to: null }
  const dates = days.map((day) => day.date).sort()
  return { from: dates[0] ?? null, to: dates.at(-1) ?? null }
}

function patchIsEmpty(patch: object): boolean {
  return Object.keys(patch).length === 0
}

export async function importAppStoreListing(
  deps: ImportDependencies,
  request: AppStoreImportRequest,
): Promise<ImportResult> {
  const listing = findListing(request.listingId)
  if (listing === undefined) throw new AppError('listing_not_found', '没有找到该渠道', 404)
  if (isImportPatchEmpty(request.patch)) throw invalid('patch 中没有可导入的数据')

  const previous = await readAppStoreSnapshot(deps.kv, listing)
  checkImportBase(previous, request)

  const nextDays = { ...previous.days }
  for (const day of request.patch.days ?? []) nextDays[day.date] = day

  const incomingProcessed = request.patch.analyticsProcessedThrough
  if (incomingProcessed === null && previous.analyticsProcessedThrough !== null) {
    throw new AppError('import_stale', 'App Analytics 进度不能倒退', 409)
  }
  if (
    incomingProcessed !== undefined &&
    incomingProcessed !== null &&
    previous.analyticsProcessedThrough !== null &&
    incomingProcessed < previous.analyticsProcessedThrough
  ) {
    throw new AppError('import_stale', 'App Analytics 进度不能倒退', 409)
  }

  const nextDeviceDays = { ...previous.deviceDays }
  const analyticsStarted = previous.analyticsProcessedThrough === null &&
    incomingProcessed !== undefined && incomingProcessed !== null
  if (analyticsStarted) {
    if (request.patch.deviceDays === undefined) {
      throw invalid('首次导入 App Analytics 时 patch.deviceDays 必须包含完整设备数据')
    }
    const replacedDates = new Set(request.patch.deviceDays.map((row) => row.date))
    for (const [key, row] of Object.entries(nextDeviceDays)) {
      if (replacedDates.has(row.date)) delete nextDeviceDays[key]
    }
  }
  for (const row of request.patch.deviceDays ?? []) {
    nextDeviceDays[`${row.date}|${row.device}`] = row
  }

  const reviews = new Map(previous.reviews.map((review) => [review.id, review]))
  for (const review of request.patch.reviews ?? []) {
    const current = reviews.get(review.id)
    if (
      current === undefined ||
      (review.developerReplyAt ?? 0) >= (current.developerReplyAt ?? 0)
    ) {
      reviews.set(review.id, review)
    }
  }

  const processedThrough = incomingProcessed === undefined
    ? previous.analyticsProcessedThrough
    : incomingProcessed
  const nowIso = deps.now.toISOString()
  const next: AppStoreSnapshot = {
    ...previous,
    days: nextDays,
    deviceDays: nextDeviceDays,
    reviews: [...reviews.values()].sort((left, right) => right.submittedAt - left.submittedAt),
    analyticsProcessedThrough: processedThrough,
    lastAttemptAt: nowIso,
    lastSuccessAt: request.lastSuccessAt,
    lastError: null,
    updatedAt: nowIso,
  }
  await writeAppStoreSnapshot(deps.kv, listing, next)

  const days = request.patch.days?.length ?? 0
  const range = dayRange(request.patch.days)
  await appendUpdateLog(deps.kv, listing, {
    dimension: 'appstore',
    at: nowIso,
    ok: true,
    scope: '本地导入',
    from: range.from,
    to: range.to,
    summary: `本地导入 · 日报 ${days} 条 · 设备 ${request.patch.deviceDays?.length ?? 0} 条 · 评论 ${request.patch.reviews?.length ?? 0} 条${analyticsStarted ? ' · App Analytics 已就绪' : ''}`,
  })

  return {
    listingId: listing.id,
    dimension: 'appstore',
    lastSuccessAt: request.lastSuccessAt,
    days,
    deviceDays: request.patch.deviceDays?.length ?? 0,
    reviews: request.patch.reviews?.length ?? 0,
    ratings: 0,
    reportMonths: 0,
  }
}

export async function importGooglePlayListing(
  deps: ImportDependencies,
  request: GooglePlayImportRequest,
): Promise<ImportResult> {
  const listing = findListing(request.listingId)
  if (listing === undefined) throw new AppError('listing_not_found', '没有找到该渠道', 404)
  if (isImportPatchEmpty(request.patch)) throw invalid('patch 中没有可导入的数据')

  const previous = await readGooglePlaySnapshot(deps.kv, listing)
  checkImportBase(previous, request)

  const days = new Map(previous.days.map((row) => [row.date, row]))
  for (const row of request.patch.days ?? []) days.set(row.date, row)
  const deviceDays = new Map(
    previous.deviceDays.map((row) => [`${row.date}|${row.device}`, row]),
  )
  for (const row of request.patch.deviceDays ?? []) {
    deviceDays.set(`${row.date}|${row.device}`, row)
  }
  const ratings = new Map(previous.ratings.map((row) => [row.date, row]))
  for (const row of request.patch.ratings ?? []) ratings.set(row.date, row)
  const reviews = new Map(previous.reviews.map((row) => [row.id, row]))
  for (const review of request.patch.reviews ?? []) {
    const current = reviews.get(review.id)
    if (current === undefined || review.updatedAt >= current.updatedAt) reviews.set(review.id, review)
  }
  const reportMonths = [...new Set([
    ...previous.reportMonths,
    ...(request.patch.reportMonths ?? []),
  ])].sort()

  const nowIso = deps.now.toISOString()
  const next: GooglePlaySnapshot = {
    ...previous,
    days: [...days.values()].sort((left, right) => left.date.localeCompare(right.date)),
    deviceDays: [...deviceDays.values()].sort((left, right) =>
      left.date.localeCompare(right.date) || left.device.localeCompare(right.device),
    ),
    reviews: [...reviews.values()].sort((left, right) => right.submittedAt - left.submittedAt),
    ratings: [...ratings.values()].sort((left, right) => left.date.localeCompare(right.date)),
    reportMonths,
    lastAttemptAt: nowIso,
    lastSuccessAt: request.lastSuccessAt,
    lastError: null,
  }
  await writeGooglePlaySnapshot(deps.kv, listing, next)

  const range = dayRange(request.patch.days)
  await appendUpdateLog(deps.kv, listing, {
    dimension: 'googleplay',
    at: nowIso,
    ok: true,
    scope: '本地导入',
    from: range.from,
    to: range.to,
    summary: `本地导入 · 日报 ${request.patch.days?.length ?? 0} 条 · 设备 ${request.patch.deviceDays?.length ?? 0} 条 · 评分 ${request.patch.ratings?.length ?? 0} 条 · 评论 ${request.patch.reviews?.length ?? 0} 条`,
  })

  return {
    listingId: listing.id,
    dimension: 'googleplay',
    lastSuccessAt: request.lastSuccessAt,
    days: request.patch.days?.length ?? 0,
    deviceDays: request.patch.deviceDays?.length ?? 0,
    reviews: request.patch.reviews?.length ?? 0,
    ratings: request.patch.ratings?.length ?? 0,
    reportMonths: request.patch.reportMonths?.length ?? 0,
  }
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function changedRows<T>(
  local: T[],
  remote: T[],
  key: (row: T) => string,
): T[] {
  const remoteByKey = new Map(remote.map((row) => [key(row), row]))
  return local.filter((row) => {
    const current = remoteByKey.get(key(row))
    return current === undefined || !sameValue(row, current)
  })
}

/**
 * 本地与云端 iOS 快照的差异。首次出现 App Analytics 时，必须上传完整设备明细，
 * 让云端替换之前根据 Sales 日报 Device 字段生成的设备类别回退数据。
 */
export function buildAppStoreImportPatch(
  remote: Pick<AppStoreListingStats, 'days' | 'deviceDays' | 'reviews' | 'analyticsProcessedThrough'>,
  local: AppStoreSnapshot,
): AppStoreImportPatch {
  const days = changedRows(local.days ? Object.values(local.days) : [], remote.days, (row) => row.date)
  const reviews = changedRows(local.reviews, remote.reviews, (row) => row.id)
  const analyticsProcessedThrough = local.analyticsProcessedThrough === remote.analyticsProcessedThrough
    ? undefined
    : local.analyticsProcessedThrough
  const analyticsStarted = remote.analyticsProcessedThrough === null &&
    local.analyticsProcessedThrough !== null
  const deviceDays = analyticsStarted
    ? Object.values(local.deviceDays)
    : changedRows(
        Object.values(local.deviceDays),
        remote.deviceDays,
        (row) => `${row.date}|${row.device}`,
      )

  return {
    ...(days.length === 0 ? {} : { days }),
    ...(deviceDays.length === 0 ? {} : { deviceDays }),
    ...(reviews.length === 0 ? {} : { reviews }),
    ...(analyticsProcessedThrough === undefined ? {} : { analyticsProcessedThrough }),
  }
}

export function buildGooglePlayImportPatch(
  remote: Pick<GooglePlayListingStats, 'days' | 'deviceDays' | 'reviews' | 'ratings'>,
  local: GooglePlaySnapshot,
): GooglePlayImportPatch {
  const days = changedRows(local.days, remote.days, (row) => row.date)
  const deviceDays = changedRows(
    local.deviceDays,
    remote.deviceDays,
    (row) => `${row.date}|${row.device}`,
  )
  const reviews = changedRows(local.reviews, remote.reviews, (row) => row.id)
  const ratings = changedRows(local.ratings, remote.ratings, (row) => row.date)
  return {
    ...(days.length === 0 ? {} : { days }),
    ...(deviceDays.length === 0 ? {} : { deviceDays }),
    ...(reviews.length === 0 ? {} : { reviews }),
    ...(ratings.length === 0 ? {} : { ratings }),
    ...(local.reportMonths.length === 0 ? {} : { reportMonths: local.reportMonths }),
  }
}

export function isImportPatchEmpty(
  patch: AppStoreImportPatch | GooglePlayImportPatch,
): boolean {
  const rest = { ...patch }
  delete (rest as { reportMonths?: unknown }).reportMonths
  // reportMonths 只用于补全月份列表，不能算作业务数据变化。
  return patchIsEmpty(rest)
}

export function importListing(
  deps: ImportDependencies,
  request: ImportRequest,
): Promise<ImportResult> {
  if (request.dimension === 'appstore') return importAppStoreListing(deps, request)
  return importGooglePlayListing(deps, request)
}
