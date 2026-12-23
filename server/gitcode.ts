import type {
  AppsConfig,
  GitcodeDay,
  GitcodeListingStats,
  GitcodeResponse,
  GitcodeSnapshot,
  ListingConfig,
} from '../shared/types'
import { AppError } from '../shared/errors'
import { normalizeYmd, splitInclusiveRanges } from '../shared/dates'
import { findApp, safeId, toPublicApp } from './config'
import { fetchWithTimeout } from './http'
import type { KVStore } from './kv'
import { MAX_SNAPSHOT_BYTES } from './store'
import { describeSyncError } from './sync'
import { appendUpdateLog } from './update-log'

export const GITCODE_API_BASE = 'https://api.gitcode.com/api/v5'
export const GITCODE_MAX_RANGE_DAYS = 365

export class GitcodeReportError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'GitcodeReportError'
    this.code = code
  }
}

export function parseGitcodeRepository(value: string): { owner: string; name: string; fullName: string } {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value.trim())
  if (match === null) throw new AppError('invalid_repository', 'GitCode 仓库必须是 owner/repo 格式', 400)
  return {
    owner: match[1] as string,
    name: match[2] as string,
    fullName: `${match[1] as string}/${match[2] as string}`,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function count(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new GitcodeReportError('gitcode_schema_changed', `GitCode API 返回的 ${field} 无效`)
  }
  return value
}

export interface GitcodeStatisticsResponse {
  days: GitcodeDay[]
  rangeTotal: number
  historyTotal: number
}

async function fetchGitcodeRange(params: {
  repository: string
  from: string
  to: string
  fetchImpl?: typeof fetch
  baseUrl?: string
  timeoutMs?: number
}): Promise<GitcodeStatisticsResponse> {
  const repo = parseGitcodeRepository(params.repository)
  const fetchImpl = params.fetchImpl ?? fetch
  const baseUrl = (params.baseUrl ?? GITCODE_API_BASE).replace(/\/+$/, '')
  const url = new URL(`${baseUrl}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/download_statistics`)
  url.searchParams.set('start_date', params.from)
  url.searchParams.set('end_date', params.to)
  let response: Response
  try {
    response = await fetchWithTimeout(fetchImpl, url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }, params.timeoutMs ?? 30_000)
  } catch {
    throw new GitcodeReportError('gitcode_api_network_error', '请求 GitCode API 失败（网络错误或超时）')
  }
  const text = await response.text()
  if (!response.ok) {
    let detail = ''
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed) && typeof parsed.error_message === 'string') {
        detail = `：${parsed.error_message.slice(0, 200)}`
      }
    } catch {
      // 错误响应不是 JSON 时不记录原始响应体。
    }
    throw new GitcodeReportError('gitcode_api_http_error', `GitCode API 请求失败：HTTP ${response.status}${detail}`)
  }
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new GitcodeReportError('gitcode_api_invalid_json', 'GitCode API 没有返回合法 JSON')
  }
  if (!isRecord(data) || !Array.isArray(data.download_statistics_detail)) {
    throw new GitcodeReportError('gitcode_schema_changed', 'GitCode API 返回的统计结构异常')
  }
  const days: GitcodeDay[] = []
  for (const raw of data.download_statistics_detail) {
    if (!isRecord(raw)) throw new GitcodeReportError('gitcode_schema_changed', 'GitCode 日统计行格式异常')
    const date = normalizeYmd(raw.pdate)
    if (date === null || date < params.from || date > params.to) {
      throw new GitcodeReportError('gitcode_schema_changed', 'GitCode 日统计返回了查询范围外的日期')
    }
    days.push({
      date,
      downloads: count(raw.today_dl_cnt, 'today_dl_cnt'),
      cumulative: count(raw.total_dl_cnt, 'total_dl_cnt'),
    })
  }
  days.sort((left, right) => left.date.localeCompare(right.date))
  return {
    days,
    rangeTotal: count(data.download_statistics_total, 'download_statistics_total'),
    historyTotal: count(data.download_statistics_history_total, 'download_statistics_history_total'),
  }
}

/**
 * 按日期区间拉取 GitCode 仓库下载统计。官方单次上限为 365 天。
 * 该指标包含 Clone、Pull、源码 ZIP 和 Release 下载，不能拆到 Release 或产物。
 */
export async function fetchGitcodeDownloadStatistics(params: {
  repository: string
  from: string
  to: string
  fetchImpl?: typeof fetch
  baseUrl?: string
  timeoutMs?: number
}): Promise<GitcodeStatisticsResponse> {
  const from = normalizeYmd(params.from)
  const to = normalizeYmd(params.to)
  if (from === null || to === null || from > to) {
    throw new AppError('invalid_range', 'GitCode 统计日期范围无效', 400)
  }
  const ranges = splitInclusiveRanges(from, to, GITCODE_MAX_RANGE_DAYS)
  const days: GitcodeDay[] = []
  let rangeTotal = 0
  let historyTotal = 0
  for (const range of ranges) {
    const result = await fetchGitcodeRange({
      repository: params.repository,
      from: range.from,
      to: range.to,
      fetchImpl: params.fetchImpl,
      baseUrl: params.baseUrl,
      timeoutMs: params.timeoutMs,
    })
    days.push(...result.days)
    rangeTotal += result.rangeTotal
    historyTotal = Math.max(historyTotal, result.historyTotal)
  }
  days.sort((left, right) => left.date.localeCompare(right.date))
  for (let index = 1; index < days.length; index += 1) {
    if (days[index - 1]?.date === days[index]?.date) {
      throw new GitcodeReportError('gitcode_schema_changed', 'GitCode 日统计存在重复日期')
    }
  }
  return { days, rangeTotal, historyTotal }
}

export function gitcodeSnapshotKey(listingId: string): string {
  return `dlstats_v1_${safeId(listingId)}_gitcode`
}

function repositoryOf(listing: ListingConfig): string {
  if (listing.provider !== 'gitcode-repository') {
    throw new AppError('unsupported_provider', '该渠道不是 GitCode 仓库渠道', 400)
  }
  if (typeof listing.repository !== 'string') {
    throw new AppError('invalid_repository', 'GitCode 渠道缺少 repository', 400)
  }
  parseGitcodeRepository(listing.repository)
  return listing.repository
}

export function emptyGitcodeSnapshot(listing: ListingConfig): GitcodeSnapshot {
  return {
    schemaVersion: 1,
    listingId: listing.id,
    repository: repositoryOf(listing),
    days: {},
    totalDownloads: 0,
    historyTotal: 0,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
  }
}

function validateGitcodeSnapshot(value: unknown, listing: ListingConfig): GitcodeSnapshot {
  if (!isRecord(value)) throw new AppError('storage_corrupt', 'KV 中的 GitCode 数据格式无效', 500)
  const snapshot = value as unknown as GitcodeSnapshot
  if (
    snapshot.schemaVersion !== 1 ||
    snapshot.listingId !== listing.id ||
    snapshot.repository !== repositoryOf(listing) ||
    !isRecord(snapshot.days) ||
    typeof snapshot.totalDownloads !== 'number' ||
    typeof snapshot.historyTotal !== 'number'
  ) {
    throw new AppError('storage_corrupt', 'KV 中的 GitCode 数据版本或归属不匹配', 500)
  }
  for (const [date, day] of Object.entries(snapshot.days)) {
    if (day?.date !== date || typeof day.downloads !== 'number' || typeof day.cumulative !== 'number') {
      throw new AppError('storage_corrupt', 'KV 中的 GitCode 日统计格式无效', 500)
    }
  }
  return snapshot
}

export async function readGitcodeSnapshot(
  kv: KVStore,
  listing: ListingConfig,
): Promise<GitcodeSnapshot> {
  const raw = await kv.get(gitcodeSnapshotKey(listing.id))
  if (raw === undefined) return emptyGitcodeSnapshot(listing)
  try {
    return validateGitcodeSnapshot(JSON.parse(raw), listing)
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('storage_corrupt', 'KV 中的 GitCode 数据不是合法 JSON', 500)
  }
}

export async function writeGitcodeSnapshot(
  kv: KVStore,
  listing: ListingConfig,
  snapshot: GitcodeSnapshot,
): Promise<void> {
  const value = JSON.stringify(snapshot)
  if (new TextEncoder().encode(value).byteLength > MAX_SNAPSHOT_BYTES) {
    throw new AppError(
      'storage_value_too_large',
      'GitCode 渠道数据接近 ESA KV 单值上限，需要拆分后才能继续同步',
      500,
    )
  }
  await kv.put(gitcodeSnapshotKey(listing.id), value)
}

export interface SyncGitcodeParams {
  listing: ListingConfig
  kv: KVStore
  now?: Date
  fetchImpl?: typeof fetch
  baseUrl?: string
  timeoutMs?: number
}

export interface GitcodeSyncResult {
  listingId: string
  repository: string
  rows: number
  daysWithData: number
  totalDownloads: number
  historyTotal: number
  lastSuccessAt: string
}

export async function syncGitcodeListing(params: SyncGitcodeParams): Promise<GitcodeSyncResult> {
  const { listing, kv } = params
  const repository = repositoryOf(listing)
  const now = params.now ?? new Date()
  const nowIso = now.toISOString()
  const previous = await readGitcodeSnapshot(kv, listing)
  try {
    const to = nowIso.slice(0, 10)
    if (to < listing.statsFrom) {
      throw new AppError('range_before_stats_start', `该渠道到 ${listing.statsFrom} 才开始统计`, 400)
    }
    const fetched = await fetchGitcodeDownloadStatistics({
      repository,
      from: listing.statsFrom,
      to,
      fetchImpl: params.fetchImpl,
      baseUrl: params.baseUrl,
      timeoutMs: params.timeoutMs,
    })
    const retainedDays: Record<string, GitcodeDay> = {}
    for (const day of fetched.days) {
      if (day.date >= listing.statsFrom) retainedDays[day.date] = day
    }
    const totalDownloads = Object.values(retainedDays).reduce((sum, day) => sum + day.downloads, 0)
    const next: GitcodeSnapshot = {
      ...previous,
      repository,
      days: retainedDays,
      totalDownloads,
      historyTotal: fetched.historyTotal,
      lastAttemptAt: nowIso,
      lastSuccessAt: nowIso,
      lastError: null,
    }
    await writeGitcodeSnapshot(kv, listing, next)
    await appendUpdateLog(kv, listing, {
      dimension: 'gitcode',
      at: nowIso,
      ok: true,
      from: listing.statsFrom,
      to,
      summary: `${Object.keys(retainedDays).length} 天有数据 · 下载合计 ${totalDownloads}`,
    })
    return {
      listingId: listing.id,
      repository,
      rows: Object.keys(retainedDays).length,
      daysWithData: Object.keys(retainedDays).length,
      totalDownloads,
      historyTotal: fetched.historyTotal,
      lastSuccessAt: nowIso,
    }
  } catch (error) {
    const errorRecord = describeSyncError(error)
    const failed: GitcodeSnapshot = {
      ...previous,
      lastAttemptAt: nowIso,
      lastError: { at: nowIso, ...errorRecord },
    }
    try {
      await writeGitcodeSnapshot(kv, listing, failed)
    } catch {
      // 不遮蔽原始异常。
    }
    const logTo = nowIso.slice(0, 10)
    await appendUpdateLog(kv, listing, {
      dimension: 'gitcode',
      at: nowIso,
      ok: false,
      from: listing.statsFrom,
      to: logTo >= listing.statsFrom ? logTo : null,
      summary: '同步失败',
      error: errorRecord,
    })
    throw error
  }
}

export function toGitcodeListingStats(
  listing: ListingConfig,
  snapshot: GitcodeSnapshot,
): GitcodeListingStats {
  const repository = repositoryOf(listing)
  const days = Object.values(snapshot.days)
    .filter((day) => day.date >= listing.statsFrom)
    .sort((left, right) => left.date.localeCompare(right.date))
  return {
    id: listing.id,
    provider: listing.provider,
    label: listing.label,
    statsFrom: listing.statsFrom,
    ...(listing.storeUrl === undefined ? {} : { storeUrl: listing.storeUrl }),
    repository,
    repositoryUrl: `https://gitcode.com/${repository}`,
    supported: true,
    days,
    totalDownloads: snapshot.lastSuccessAt === null ? null : snapshot.totalDownloads,
    historyTotal: snapshot.lastSuccessAt === null ? null : snapshot.historyTotal,
    daysWithData: days.length,
    availableFrom: days[0]?.date ?? null,
    availableTo: days.at(-1)?.date ?? null,
    lastAttemptAt: snapshot.lastAttemptAt,
    lastSuccessAt: snapshot.lastSuccessAt,
    lastError: snapshot.lastError,
  }
}

export async function buildGitcodeResponse(
  config: AppsConfig,
  appId: string,
  kv: KVStore,
  now: Date,
): Promise<GitcodeResponse> {
  const app = findApp(appId, config)
  if (app === undefined) throw new AppError('app_not_found', '没有找到该 APP', 404)
  const listings = await Promise.all(
    app.listings
      .filter((listing) => listing.provider === 'gitcode-repository')
      .map(async (listing) => toGitcodeListingStats(listing, await readGitcodeSnapshot(kv, listing))),
  )
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    app: toPublicApp(app),
    listings,
  }
}
