import type {
  AppsConfig,
  GithubListingStats,
  GithubObservation,
  GithubRelease,
  GithubReleaseAsset,
  GithubResponse,
  GithubSnapshot,
  ListingConfig,
} from '../shared/types'
import { AppError } from '../shared/errors'
import { findApp, safeId, toPublicApp } from './config'
import { fetchWithTimeout } from './http'
import type { KVStore } from './kv'
import { MAX_SNAPSHOT_BYTES } from './store'
import { describeSyncError } from './sync'
import { appendUpdateLog } from './update-log'

export const GITHUB_API_BASE = 'https://api.github.com'

export class GithubReportError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'GithubReportError'
    this.code = code
  }
}

export function parseGithubRepository(value: string): {
  owner: string
  name: string
  fullName: string
  url: string
} {
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(value.trim())
  if (match === null) {
    throw new AppError('invalid_repository', 'GitHub 仓库必须是 owner/repo 格式', 400)
  }
  const owner = match[1] as string
  const name = match[2] as string
  return { owner, name, fullName: `${owner}/${name}`, url: `https://github.com/${owner}/${name}` }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new GithubReportError('github_schema_changed', `GitHub API 返回的 ${field} 字段格式异常`)
  }
  return value
}

function requireNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new GithubReportError('github_schema_changed', `GitHub API 返回的 ${field} 字段格式异常`)
  }
  return value
}

function normalizeAsset(raw: unknown): GithubReleaseAsset {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GithubReportError('github_schema_changed', 'GitHub API 返回的 asset 结构异常')
  }
  const asset = raw as Record<string, unknown>
  const downloadCount = requireNumber(asset.download_count, 'asset.download_count')
  if (!Number.isSafeInteger(downloadCount) || downloadCount < 0) {
    throw new GithubReportError('github_schema_changed', 'GitHub 产物的 download_count 无效')
  }
  return {
    id: requireNumber(asset.id, 'asset.id'),
    name: requireString(asset.name, 'asset.name'),
    size: requireNumber(asset.size, 'asset.size'),
    downloadCount,
    contentType: typeof asset.content_type === 'string' ? asset.content_type : '',
    createdAt: requireString(asset.created_at, 'asset.created_at'),
    updatedAt: requireString(asset.updated_at, 'asset.updated_at'),
    browserDownloadUrl: requireString(asset.browser_download_url, 'asset.browser_download_url'),
  }
}

function normalizeRelease(raw: unknown): GithubRelease | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GithubReportError('github_schema_changed', 'GitHub API 返回的 release 结构异常')
  }
  const release = raw as Record<string, unknown>
  if (release.draft === true) return null
  const tagName = requireString(release.tag_name, 'release.tag_name')
  const createdAt = requireString(release.created_at, 'release.created_at')
  const publishedAt = typeof release.published_at === 'string' ? release.published_at : createdAt
  if (!Array.isArray(release.assets)) {
    throw new GithubReportError('github_schema_changed', 'GitHub release 缺少 assets 数组')
  }
  return {
    id: requireNumber(release.id, 'release.id'),
    tagName,
    name: typeof release.name === 'string' && release.name !== '' ? release.name : tagName,
    htmlUrl: requireString(release.html_url, 'release.html_url'),
    publishedAt,
    createdAt,
    prerelease: release.prerelease === true,
    assets: release.assets.map(normalizeAsset),
  }
}

function nextLink(header: string | null): URL | null {
  if (header === null) return null
  for (const part of header.split(',')) {
    if (!part.includes('rel="next"')) continue
    const match = /<([^>]+)>/.exec(part)
    if (match !== null) return new URL(match[1] as string)
  }
  return null
}

export interface FetchGithubReleasesParams {
  repository: string
  token?: string
  fetchImpl?: typeof fetch
  baseUrl?: string
  timeoutMs?: number
}

/**
 * 拉取仓库全部非草稿 Release 及其产物累计下载次数。
 * GitHub 的 download_count 是产物上传以来的累计值，不是按日数据。
 */
export async function fetchGithubReleases(
  params: FetchGithubReleasesParams,
): Promise<{ releases: GithubRelease[]; totalDownloads: number }> {
  const repository = parseGithubRepository(params.repository)
  const fetchImpl = params.fetchImpl ?? fetch
  const baseUrl = (params.baseUrl ?? GITHUB_API_BASE).replace(/\/+$/, '')
  const timeoutMs = params.timeoutMs ?? 30_000
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'app-dl-stats',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (params.token !== undefined && params.token !== '') {
    headers.Authorization = `Bearer ${params.token}`
  }

  let next: URL | null = new URL(
    `${baseUrl}/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/releases?per_page=100`,
  )
  const byId = new Map<number, GithubRelease>()
  let pages = 0
  while (next !== null) {
    pages += 1
    if (pages > 20) {
      throw new GithubReportError('github_pagination_limit', 'GitHub Release 分页超过 20 页，已停止同步')
    }
    let response: Response
    try {
      response = await fetchWithTimeout(fetchImpl, next, { method: 'GET', headers }, timeoutMs)
    } catch {
      throw new GithubReportError('github_api_network_error', '请求 GitHub API 失败（网络错误或超时）')
    }
    const text = await response.text()
    if (!response.ok) {
      let detail = ''
      try {
        const parsed = JSON.parse(text) as { message?: unknown }
        if (typeof parsed.message === 'string') detail = `：${parsed.message.slice(0, 200)}`
      } catch {
        // 错误响应不是 JSON 时不写响应体，避免无关信息进入公开状态。
      }
      throw new GithubReportError(
        'github_api_http_error',
        `GitHub API 请求失败：HTTP ${response.status}${detail}`,
      )
    }
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      throw new GithubReportError('github_api_invalid_json', 'GitHub API 没有返回合法 JSON')
    }
    if (!Array.isArray(data)) {
      throw new GithubReportError('github_schema_changed', 'GitHub API 返回的 releases 不是数组')
    }
    for (const raw of data) {
      const release = normalizeRelease(raw)
      if (release !== null) byId.set(release.id, release)
    }
    next = nextLink(response.headers.get('link'))
  }

  const releases = [...byId.values()].sort((left, right) =>
    right.publishedAt.localeCompare(left.publishedAt) || right.id - left.id,
  )
  let totalDownloads = 0
  for (const release of releases) {
    for (const asset of release.assets) totalDownloads += asset.downloadCount
  }
  return { releases, totalDownloads }
}

export function githubSnapshotKey(listingId: string): string {
  return `dlstats_v1_${safeId(listingId)}_github`
}

function repositoryOf(listing: ListingConfig): string {
  if (listing.provider !== 'github-releases') {
    throw new AppError('unsupported_provider', '该渠道不是 GitHub Releases 渠道', 400)
  }
  if (typeof listing.repository !== 'string') {
    throw new AppError('invalid_repository', 'GitHub 渠道缺少 repository', 400)
  }
  parseGithubRepository(listing.repository)
  return listing.repository
}

export function emptyGithubSnapshot(listing: ListingConfig): GithubSnapshot {
  return {
    schemaVersion: 1,
    listingId: listing.id,
    repository: repositoryOf(listing),
    releases: [],
    totalDownloads: 0,
    assetCount: 0,
    observations: [],
    baselineAt: null,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
  }
}

function validateGithubSnapshot(value: unknown, listing: ListingConfig): GithubSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('storage_corrupt', 'KV 中的 GitHub 数据格式无效', 500)
  }
  const snapshot = value as GithubSnapshot
  if (
    snapshot.schemaVersion !== 1 ||
    snapshot.listingId !== listing.id ||
    snapshot.repository !== repositoryOf(listing) ||
    !Array.isArray(snapshot.releases) ||
    !Array.isArray(snapshot.observations) ||
    typeof snapshot.totalDownloads !== 'number'
  ) {
    throw new AppError('storage_corrupt', 'KV 中的 GitHub 数据版本或归属不匹配', 500)
  }
  return snapshot
}

export async function readGithubSnapshot(
  kv: KVStore,
  listing: ListingConfig,
): Promise<GithubSnapshot> {
  const raw = await kv.get(githubSnapshotKey(listing.id))
  if (raw === undefined) return emptyGithubSnapshot(listing)
  try {
    return validateGithubSnapshot(JSON.parse(raw), listing)
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('storage_corrupt', 'KV 中的 GitHub 数据不是合法 JSON', 500)
  }
}

export async function writeGithubSnapshot(
  kv: KVStore,
  listing: ListingConfig,
  snapshot: GithubSnapshot,
): Promise<void> {
  const value = JSON.stringify(snapshot)
  if (new TextEncoder().encode(value).byteLength > MAX_SNAPSHOT_BYTES) {
    throw new AppError(
      'storage_value_too_large',
      'GitHub 渠道数据接近 ESA KV 单值上限，需要拆分后才能继续同步',
      500,
    )
  }
  await kv.put(githubSnapshotKey(listing.id), value)
}

export interface SyncGithubParams {
  listing: ListingConfig
  kv: KVStore
  now?: Date
  token?: string
  fetchImpl?: typeof fetch
  baseUrl?: string
  timeoutMs?: number
}

export interface GithubSyncResult {
  listingId: string
  repository: string
  totalDownloads: number
  assetCount: number
  releaseCount: number
  lastSuccessAt: string
}

export async function syncGithubListing(params: SyncGithubParams): Promise<GithubSyncResult> {
  const { listing, kv } = params
  const repository = repositoryOf(listing)
  const now = params.now ?? new Date()
  const observedAt = now.toISOString()
  const previous = await readGithubSnapshot(kv, listing)
  try {
    const fetched = await fetchGithubReleases({
      repository,
      token: params.token,
      fetchImpl: params.fetchImpl,
      baseUrl: params.baseUrl,
      timeoutMs: params.timeoutMs,
    })
    const date = observedAt.slice(0, 10)
    const observations: GithubObservation[] = [
      ...previous.observations.filter((item) => item.date !== date),
      { date, observedAt, totalDownloads: fetched.totalDownloads },
    ].sort((left, right) => left.date.localeCompare(right.date))
    const assetCount = fetched.releases.reduce((sum, release) => sum + release.assets.length, 0)
    const next: GithubSnapshot = {
      ...previous,
      repository,
      releases: fetched.releases,
      totalDownloads: fetched.totalDownloads,
      assetCount,
      observations,
      baselineAt: previous.baselineAt ?? observedAt,
      lastAttemptAt: observedAt,
      lastSuccessAt: observedAt,
      lastError: null,
    }
    await writeGithubSnapshot(kv, listing, next)
    await appendUpdateLog(kv, listing, {
      dimension: 'github',
      at: observedAt,
      ok: true,
      scope: '累计快照',
      summary: `总下载 ${fetched.totalDownloads} · 产物 ${assetCount} · Release ${fetched.releases.length}`,
    })
    return {
      listingId: listing.id,
      repository,
      totalDownloads: fetched.totalDownloads,
      assetCount,
      releaseCount: fetched.releases.length,
      lastSuccessAt: observedAt,
    }
  } catch (error) {
    const errorRecord = describeSyncError(error)
    const failed: GithubSnapshot = {
      ...previous,
      lastAttemptAt: observedAt,
      lastError: { at: observedAt, ...errorRecord },
    }
    try {
      await writeGithubSnapshot(kv, listing, failed)
    } catch {
      // 不遮蔽原始异常。
    }
    await appendUpdateLog(kv, listing, {
      dimension: 'github',
      at: observedAt,
      ok: false,
      scope: '累计快照',
      summary: '同步失败',
      error: errorRecord,
    })
    throw error
  }
}

export function toGithubListingStats(
  listing: ListingConfig,
  snapshot: GithubSnapshot,
): GithubListingStats {
  const repository = repositoryOf(listing)
  const observations = snapshot.observations
    .filter((item) => item.date >= listing.statsFrom)
    .map((item) => ({ ...item }))
  return {
    id: listing.id,
    provider: listing.provider,
    label: listing.label,
    statsFrom: listing.statsFrom,
    ...(listing.storeUrl === undefined ? {} : { storeUrl: listing.storeUrl }),
    repository,
    repositoryUrl: parseGithubRepository(repository).url,
    supported: true,
    totalDownloads: snapshot.lastSuccessAt === null ? null : snapshot.totalDownloads,
    assetCount: snapshot.assetCount,
    releaseCount: snapshot.releases.length,
    baselineAt: snapshot.baselineAt,
    observations,
    releases: snapshot.releases,
    lastAttemptAt: snapshot.lastAttemptAt,
    lastSuccessAt: snapshot.lastSuccessAt,
    lastError: snapshot.lastError,
  }
}

export async function buildGithubResponse(
  config: AppsConfig,
  appId: string,
  kv: KVStore,
  now: Date,
): Promise<GithubResponse> {
  const app = findApp(appId, config)
  if (app === undefined) throw new AppError('app_not_found', '没有找到该 APP', 404)
  const listings = await Promise.all(
    app.listings
      .filter((listing) => listing.provider === 'github-releases')
      .map(async (listing) => toGithubListingStats(listing, await readGithubSnapshot(kv, listing))),
  )
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    app: toPublicApp(app),
    listings,
  }
}
