import { Buffer } from 'node:buffer'
import type {
  ApiErrorBody,
  AppConfig,
  AppsConfig,
  MetaResponse,
  PublicDeviceSnapshot,
  StatsResponse,
} from '../shared/types'
import { buildSyncHeaders, verifySyncRequest } from './auth'
import {
  APPS_CONFIG,
  buildMetaResponse,
  credentialEnvName,
  findApp,
  findListing,
  toPublicApp,
} from './config'
import { inclusiveDays, normalizeYmd } from '../shared/dates'
import { AppError, errorBody } from '../shared/errors'
import { parseHuaweiServiceAccount, type HuaweiServiceAccount } from './jwt'
import { createEdgeKvStore, type KVStore } from './kv'
import {
  listingStatsFromSnapshot,
  readSnapshot,
  resolveQueryRange,
} from './store'
import {
  buildModelsResponse,
  readDeviceStats,
  standardDeviceWindows,
  syncDeviceWindow,
  toPublicDeviceSnapshot,
  type DeviceWindowInput,
} from './device-store'
import { defaultIncrementalWindow } from './huawei'
import { syncListing } from './sync'
import { buildGithubResponse, syncGithubListing } from './github'
import { buildGitcodeResponse, syncGitcodeListing } from './gitcode'
import {
  buildCommentsResponse,
  resolveCommentCredential,
  syncCommentsListing,
  type HuaweiCommentCredential,
} from './comments'
import {
  buildGooglePlayResponse,
  googlePlayListingSnapshot,
  readGooglePlaySnapshot,
  resolveGooglePlayCredential,
  syncGooglePlayListing,
  type GooglePlayServiceAccount,
} from './googleplay'
import {
  appStoreListingSnapshot,
  buildAppStoreResponse,
  readAppStoreSnapshot,
  resolveAppStoreCredential,
  syncAppStoreListing,
  type AppStoreConnectCredential,
} from './appstore'
import { buildUpdateLogResponse, UPDATE_LOG_LIMIT } from './update-log'
import { importListing, parseImportRequest } from './import'

function isHuaweiListing(listing: AppConfig['listings'][number]): boolean {
  return listing.provider === 'huawei-android' || listing.provider === 'huawei-harmony'
}

export interface EdgeContext {
  waitUntil?: (promise: Promise<unknown>) => void
}

export interface EdgeDependencies {
  env: Record<string, string | undefined>
  context?: EdgeContext
  config?: AppsConfig
  kv?: KVStore
  fetchImpl?: typeof fetch
  now?: () => Date
}

const MAX_INTERNAL_BODY_BYTES = 16_384
const MAX_IMPORT_BODY_BYTES = 262_144

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}

function errorResponse(error: unknown): Response {
  const body = errorBody(error)
  const payload: ApiErrorBody = {
    error: { code: body.code, message: body.message },
  }
  return jsonResponse(payload, body.status)
}

function getKv(deps: EdgeDependencies): KVStore {
  if (deps.kv !== undefined) return deps.kv
  const namespace = deps.env.KV_NAMESPACE ?? 'app-dl-stats'
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(namespace)) {
    throw new Error('KV_NAMESPACE 无效')
  }
  return createEdgeKvStore(namespace)
}

function resolveHuaweiCredential(
  env: Record<string, string | undefined>,
  credentialRef: string,
): HuaweiServiceAccount {
  const envName = credentialEnvName(credentialRef)
  const raw = env[envName]
  if (raw === undefined || raw === '') {
    throw new AppError('credential_not_configured', `华为服务账号凭证未配置：${envName}`, 503)
  }
  try {
    return parseHuaweiServiceAccount(raw)
  } catch (error) {
    throw new AppError(
      'credential_invalid',
      `华为服务账号凭证不可用：${error instanceof Error ? error.message : '格式无效'}`,
      503,
    )
  }
}

function resolveHuaweiCredentialForListing(
  env: Record<string, string | undefined>,
  listing: AppConfig['listings'][number],
): HuaweiServiceAccount {
  if (!isHuaweiListing(listing)) {
    throw new AppError('unsupported_provider', '该渠道不是华为渠道', 400)
  }
  if (listing.credential === undefined) {
    throw new AppError('credential_not_configured', '华为服务账号凭证未配置', 503)
  }
  return resolveHuaweiCredential(env, listing.credential)
}

async function handleMeta(config: AppsConfig): Promise<Response> {
  const meta: MetaResponse = buildMetaResponse(config)
  return jsonResponse(meta)
}

async function handleStats(
  url: URL,
  deps: EdgeDependencies,
  config: AppsConfig,
): Promise<Response> {
  const appId = url.searchParams.get('app') ?? config.apps[0]?.id
  if (appId === null || appId === undefined) {
    throw new AppError('app_not_found', '没有可用的 APP 配置', 404)
  }
  const app: AppConfig | undefined = findApp(appId, config)
  if (app === undefined) throw new AppError('app_not_found', '没有找到该 APP', 404)
  const kv = getKv(deps)
  const datedListings = app.listings.filter((listing) =>
    isHuaweiListing(listing) ||
    listing.provider === 'google-play' ||
    listing.provider === 'ios-app-store',
  )
  const snapshots = await Promise.all(datedListings.map(async (listing) => {
    if (listing.provider === 'google-play') {
      return googlePlayListingSnapshot(listing, await readGooglePlaySnapshot(kv, listing))
    }
    if (listing.provider === 'ios-app-store') {
      return appStoreListingSnapshot(listing, await readAppStoreSnapshot(kv, listing))
    }
    return await readSnapshot(kv, listing)
  }))
  const now = deps.now?.() ?? new Date()
  const range = resolveQueryRange(
    datedListings,
    snapshots,
    url.searchParams.get('from'),
    url.searchParams.get('to'),
    now,
  )
  const listings = datedListings.map((listing, index) =>
    listingStatsFromSnapshot(listing, snapshots[index] as (typeof snapshots)[number], range),
  )
  let earliest: string | null = null
  let latest: string | null = null
  for (const listing of listings) {
    if (listing.availableFrom !== null && (earliest === null || listing.availableFrom < earliest)) {
      earliest = listing.availableFrom
    }
    if (listing.availableTo !== null && (latest === null || listing.availableTo > latest)) {
      latest = listing.availableTo
    }
  }
  const body: StatsResponse = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    app: toPublicApp(app),
    range: { ...range, timezone: 'UTC' },
    rangeDays: inclusiveDays(range.from, range.to),
    availability: { earliest, latest },
    listings,
  }
  return jsonResponse(body)
}

async function handleModels(
  url: URL,
  deps: EdgeDependencies,
  config: AppsConfig,
): Promise<Response> {
  const appId = url.searchParams.get('app') ?? config.apps[0]?.id
  if (appId === null || appId === undefined) {
    throw new AppError('app_not_found', '没有可用的 APP 配置', 404)
  }
  const rawFrom = url.searchParams.get('from')
  const rawTo = url.searchParams.get('to')
  if ((rawFrom === null) !== (rawTo === null)) {
    throw new AppError('invalid_range', 'from 和 to 必须同时提供，或同时省略', 400)
  }
  let range: { from: string; to: string } | undefined
  if (rawFrom !== null && rawTo !== null) {
    const from = normalizeYmd(rawFrom)
    const to = normalizeYmd(rawTo)
    if (from === null || to === null) {
      throw new AppError('invalid_date', 'from/to 不是有效日期，应为 YYYY-MM-DD', 400)
    }
    if (from > to) throw new AppError('invalid_range', '开始日期不能晚于结束日期', 400)
    range = { from, to }
  }
  const appForRange = findApp(appId, config)
  if (appForRange === undefined) throw new AppError('app_not_found', '没有找到该 APP', 404)
  const now = deps.now?.() ?? new Date()
  let createdSnapshots: Map<string, PublicDeviceSnapshot> | undefined
  if (range !== undefined) {
    const rawChannels = url.searchParams.get('channels')
    const selectedIds = rawChannels === null
      ? null
      : new Set(rawChannels.split(',').map((id) => id.trim()).filter(Boolean))
    createdSnapshots = await ensureHuaweiModelRangeSnapshots(
      appForRange,
      range,
      deps,
      now,
      selectedIds,
    )
  }
  const response = await buildModelsResponse(
    config,
    appId,
    getKv(deps),
    now,
    range,
  )
  if (createdSnapshots !== undefined) {
    for (const listing of response.listings) {
      const snapshot = createdSnapshots.get(listing.id)
      if (snapshot === undefined) continue
      listing.snapshots = [snapshot]
      listing.lastAttemptAt = snapshot.fetchedAt
      listing.lastSuccessAt = snapshot.fetchedAt
      listing.lastError = null
    }
  }
  return jsonResponse(response)
}

async function ensureHuaweiModelRangeSnapshots(
  app: AppConfig,
  range: { from: string; to: string },
  deps: EdgeDependencies,
  now: Date,
  selectedIds: Set<string> | null,
): Promise<Map<string, PublicDeviceSnapshot>> {
  const kv = getKv(deps)
  const created = new Map<string, PublicDeviceSnapshot>()
  for (const listing of app.listings) {
    if (listing.provider !== 'huawei-harmony') continue
    if (selectedIds !== null && !selectedIds.has(listing.id)) continue
    if (range.from < listing.statsFrom) continue
    const record = await readDeviceStats(kv, listing)
    const exists = Object.values(record.windows).some(
      (window) => window.from === range.from && window.to === range.to,
    )
    if (exists) continue
    const key = `custom-${range.from.replaceAll('-', '')}-${range.to.replaceAll('-', '')}`
    try {
      const snapshot = await syncDeviceWindow({
        listing,
        kv,
        key,
        label: `${range.from} ~ ${range.to}`,
        from: range.from,
        to: range.to,
        now,
        fetchImpl: deps.fetchImpl,
        resolveCredential: (item) => resolveHuaweiCredentialForListing(deps.env, item),
      })
      created.set(listing.id, toPublicDeviceSnapshot(snapshot))
    } catch (error) {
      // 读取接口保持可用：其他来源照常展示，这次尝试已写入华为快照的 lastError 和更新日志。
      console.warn(
        `按需同步 ${listing.id} ${range.from}~${range.to} 失败：`,
        error instanceof Error ? error.message : '未知错误',
      )
    }
  }
  return created
}

async function handleUpdateLog(
  url: URL,
  deps: EdgeDependencies,
  config: AppsConfig,
): Promise<Response> {
  const appId = url.searchParams.get('app') ?? config.apps[0]?.id
  if (appId === null || appId === undefined) {
    throw new AppError('app_not_found', '没有可用的 APP 配置', 404)
  }
  const rawLimit = url.searchParams.get('limit')
  const limit = rawLimit === null ? 100 : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > UPDATE_LOG_LIMIT) {
    throw new AppError('invalid_limit', `limit 必须是 1 到 ${UPDATE_LOG_LIMIT} 的整数`, 400)
  }
  return jsonResponse(
    await buildUpdateLogResponse(config, appId, getKv(deps), deps.now?.() ?? new Date(), limit),
  )
}

async function handleGithub(
  url: URL,
  deps: EdgeDependencies,
  config: AppsConfig,
): Promise<Response> {
  const appId = url.searchParams.get('app') ?? config.apps[0]?.id
  if (appId === null || appId === undefined) {
    throw new AppError('app_not_found', '没有可用的 APP 配置', 404)
  }
  return jsonResponse(
    await buildGithubResponse(config, appId, getKv(deps), deps.now?.() ?? new Date()),
  )
}

async function handleGitcode(
  url: URL,
  deps: EdgeDependencies,
  config: AppsConfig,
): Promise<Response> {
  const appId = url.searchParams.get('app') ?? config.apps[0]?.id
  if (appId === null || appId === undefined) {
    throw new AppError('app_not_found', '没有可用的 APP 配置', 404)
  }
  return jsonResponse(
    await buildGitcodeResponse(config, appId, getKv(deps), deps.now?.() ?? new Date()),
  )
}

async function handleComments(
  url: URL,
  deps: EdgeDependencies,
  config: AppsConfig,
): Promise<Response> {
  const appId = url.searchParams.get('app') ?? config.apps[0]?.id
  if (appId === null || appId === undefined) {
    throw new AppError('app_not_found', '没有可用的 APP 配置', 404)
  }
  return jsonResponse(
    await buildCommentsResponse(config, appId, getKv(deps), deps.now?.() ?? new Date()),
  )
}

async function handleGooglePlay(
  url: URL,
  deps: EdgeDependencies,
  config: AppsConfig,
): Promise<Response> {
  const appId = url.searchParams.get('app') ?? config.apps[0]?.id
  if (appId === null || appId === undefined) {
    throw new AppError('app_not_found', '没有可用的 APP 配置', 404)
  }
  return jsonResponse(
    await buildGooglePlayResponse(config, appId, getKv(deps), deps.now?.() ?? new Date()),
  )
}

async function handleAppStore(
  url: URL,
  deps: EdgeDependencies,
  config: AppsConfig,
): Promise<Response> {
  const appId = url.searchParams.get('app') ?? config.apps[0]?.id
  if (appId === null || appId === undefined) {
    throw new AppError('app_not_found', '没有可用的 APP 配置', 404)
  }
  return jsonResponse(
    await buildAppStoreResponse(config, appId, getKv(deps), deps.now?.() ?? new Date()),
  )
}

const MODEL_WINDOW_KEYS = new Set(['7d', '30d', '90d', '365d', 'all'])

function parseSyncRequest(raw: string, config: AppsConfig): {
  targets: ReturnType<typeof listTargets>
  dimension: 'date' | 'model' | 'comments' | 'googleplay' | 'appstore' | 'github' | 'gitcode'
  from?: string
  to?: string
  window?: string
} {
  let value: unknown
  try {
    value = raw === '' ? {} : JSON.parse(raw)
  } catch {
    throw new AppError('invalid_body', '请求体必须是合法 JSON', 400)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('invalid_body', '请求体必须是 JSON 对象', 400)
  }
  const input = value as Record<string, unknown>
  for (const key of ['appId', 'listingId', 'dimension', 'window'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'string') {
      throw new AppError('invalid_body', `${key} 必须是字符串`, 400)
    }
  }
  const appId = input.appId as string | undefined
  const listingId = input.listingId as string | undefined
  if (appId !== undefined && findApp(appId, config) === undefined) {
    throw new AppError('app_not_found', '没有找到该 APP', 404)
  }
  if (listingId !== undefined && findListing(listingId, config) === undefined) {
    throw new AppError('listing_not_found', '没有找到该渠道', 404)
  }
  const targets = listTargets(config, { ...(appId === undefined ? {} : { appId }), ...(listingId === undefined ? {} : { listingId }) })
  if (targets.length === 0) throw new AppError('nothing_to_sync', '没有匹配的渠道', 400)

  const dimension: 'date' | 'model' | 'comments' | 'googleplay' | 'appstore' | 'github' | 'gitcode' =
    input.dimension === 'model'
      ? 'model'
      : input.dimension === 'comments'
        ? 'comments'
        : input.dimension === 'googleplay'
          ? 'googleplay'
        : input.dimension === 'appstore'
          ? 'appstore'
      : input.dimension === 'github'
        ? 'github'
        : input.dimension === 'gitcode'
          ? 'gitcode'
          : 'date'
  if (
    input.dimension !== undefined &&
    input.dimension !== 'date' &&
    input.dimension !== 'model' &&
    input.dimension !== 'comments' &&
    input.dimension !== 'googleplay' &&
    input.dimension !== 'appstore' &&
    input.dimension !== 'github' &&
    input.dimension !== 'gitcode'
  ) {
    throw new AppError('invalid_dimension', 'dimension 只支持 date、model、comments、googleplay、appstore、github 或 gitcode', 400)
  }
  if (dimension === 'github') {
    if (input.from !== undefined || input.to !== undefined || input.window !== undefined) {
      throw new AppError('invalid_body', 'GitHub 产物同步不接受 from/to/window，直接传 dimension=github 即可', 400)
    }
    return { targets, dimension }
  }
  if (dimension === 'gitcode') {
    if (input.from !== undefined || input.to !== undefined || input.window !== undefined) {
      throw new AppError('invalid_body', 'GitCode 同步不接受 from/to/window，直接传 dimension=gitcode 即可', 400)
    }
    return { targets, dimension }
  }
  if (dimension === 'comments') {
    if (input.from !== undefined || input.to !== undefined || input.window !== undefined) {
      throw new AppError('invalid_body', '评论同步不接受 from/to/window，直接传 dimension=comments 即可', 400)
    }
    return { targets, dimension }
  }
  if (dimension === 'googleplay') {
    if (input.from !== undefined || input.to !== undefined || input.window !== undefined) {
      throw new AppError('invalid_body', 'Google Play 同步不接受 from/to/window，直接传 dimension=googleplay 即可', 400)
    }
    return { targets, dimension }
  }
  if (dimension === 'model') {
    if (input.from !== undefined || input.to !== undefined) {
      throw new AppError('invalid_body', '机型快照使用固定窗口，不能同时传 from/to', 400)
    }
    const window = input.window ?? '30d'
    if (typeof window !== 'string' || !MODEL_WINDOW_KEYS.has(window)) {
      throw new AppError('invalid_window', 'window 只支持 7d、30d、90d、365d 或 all', 400)
    }
    return { targets, dimension, window }
  }
  if (input.window !== undefined) {
    throw new AppError('invalid_body', '按日同步和 iOS App Store 同步不能传 window，请改用 from/to', 400)
  }

  let from: string | undefined
  let to: string | undefined
  const hasFrom = input.from !== undefined
  const hasTo = input.to !== undefined
  if (hasFrom !== hasTo) throw new AppError('invalid_range', 'from 和 to 必须同时提供', 400)
  if (hasFrom) {
    if (typeof input.from !== 'string' || typeof input.to !== 'string') {
      throw new AppError('invalid_body', 'from/to 必须是字符串', 400)
    }
    const normalizedFrom = normalizeYmd(input.from)
    const normalizedTo = normalizeYmd(input.to)
    if (normalizedFrom === null || normalizedTo === null) {
      throw new AppError('invalid_date', 'from/to 不是有效日期', 400)
    }
    if (normalizedFrom > normalizedTo) {
      throw new AppError('invalid_range', '开始日期不能晚于结束日期', 400)
    }
    if (inclusiveDays(normalizedFrom, normalizedTo) > 180) {
      throw new AppError('range_too_large', '单次同步最多 180 天，请拆分日期范围', 400)
    }
    from = normalizedFrom
    to = normalizedTo
  }
  return {
    targets,
    dimension,
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
  }
}

function listTargets(
  config: AppsConfig,
  filter: { appId?: string; listingId?: string },
): Array<{ app: AppConfig; listing: AppConfig['listings'][number] }> {
  const targets: Array<{ app: AppConfig; listing: AppConfig['listings'][number] }> = []
  for (const app of config.apps) {
    if (filter.appId !== undefined && app.id !== filter.appId) continue
    for (const listing of app.listings) {
      if (filter.listingId !== undefined && listing.id !== filter.listingId) continue
      targets.push({ app, listing })
    }
  }
  return targets
}

async function handleSync(
  request: Request,
  deps: EdgeDependencies,
  config: AppsConfig,
): Promise<Response> {
  const secret = deps.env.SYNC_HMAC_SECRET ?? ''
  const rawBody = await request.text()
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_INTERNAL_BODY_BYTES) {
    throw new AppError('body_too_large', '请求体过大', 413)
  }
  verifySyncRequest(
    secret,
    {
      timestamp: request.headers.get('x-sync-timestamp') ?? '',
      nonce: request.headers.get('x-sync-nonce') ?? '',
      body: rawBody,
      signature: request.headers.get('x-sync-signature') ?? '',
    },
    Math.floor((deps.now?.() ?? new Date()).getTime() / 1000),
  )
  const now = deps.now?.() ?? new Date()
  const parsed = parseSyncRequest(rawBody, config)
  const kv = getKv(deps)
  const dateTargets = parsed.targets.filter(({ listing }) => isHuaweiListing(listing))

  const runDateJobs = async () => {
    const results: Array<Record<string, unknown>> = []
    for (const { listing } of dateTargets) {
      try {
        const result = await syncListing({
          listing,
          kv,
          now,
          from: parsed.from ?? null,
          to: parsed.to ?? null,
          fetchImpl: deps.fetchImpl,
          resolveCredential: (item) => resolveHuaweiCredentialForListing(deps.env, item),
        })
        results.push({ ok: true, ...result })
      } catch (error) {
        const body = errorBody(error)
        results.push({ ok: false, listingId: listing.id, code: body.code, message: body.message })
      }
    }
    return results
  }

  if (parsed.dimension === 'model') {
    const supportedTargets = parsed.targets.filter(
      ({ listing }) => listing.provider === 'huawei-harmony',
    )
    if (supportedTargets.length === 0) {
      throw new AppError(
        'unsupported_dimension',
        '机型维度目前只支持华为鸿蒙渠道；华为安卓下载报表没有 groupBy=deviceName',
        400,
      )
    }
    const plans: Array<{
      appId: string
      listingId: string
      listing: AppConfig['listings'][number]
      window: DeviceWindowInput
    }> = []
    for (const { app, listing } of supportedTargets) {
      const snapshot = await readSnapshot(kv, listing)
      const windows = standardDeviceWindows(snapshot, listing.statsFrom)
      if (windows === null) {
        throw new AppError(
          'no_daily_data',
          `${listing.label} 还没有按日数据，无法确定机型快照区间；请先同步日期数据`,
          409,
        )
      }
      const window = windows.find((item) => item.key === parsed.window)
      if (window === undefined) throw new AppError('invalid_window', '没有这个机型快照窗口', 400)
      plans.push({ appId: app.id, listingId: listing.id, listing, window })
    }
    const jobs = plans.map((plan) => ({
      appId: plan.appId,
      listingId: plan.listingId,
      dimension: 'model',
      window: plan.window.key,
      from: plan.window.from,
      to: plan.window.to,
    }))
    const runModelJobs = async () => {
      const results: Array<Record<string, unknown>> = []
      for (const plan of plans) {
        try {
          const snapshot = await syncDeviceWindow({
            listing: plan.listing,
            kv,
            key: plan.window.key,
            label: plan.window.label,
            from: plan.window.from,
            to: plan.window.to,
            now,
            fetchImpl: deps.fetchImpl,
            resolveCredential: (item) => resolveHuaweiCredentialForListing(deps.env, item),
          })
          results.push({
            ok: true, listingId: plan.listingId, dimension: 'model',
            window: plan.window.key, from: plan.window.from, to: plan.window.to,
            devices: snapshot.rows.length,
          })
        } catch (error) {
          const body = errorBody(error)
          results.push({
            ok: false, listingId: plan.listingId, dimension: 'model',
            window: plan.window.key, code: body.code, message: body.message,
          })
        }
      }
      return results
    }
    if (deps.context?.waitUntil !== undefined) {
      deps.context.waitUntil(runModelJobs())
      return jsonResponse({ accepted: true, startedAt: now.toISOString(), jobs }, 202)
    }
    return jsonResponse({ ok: true, startedAt: now.toISOString(), jobs, results: await runModelJobs() })
  }

  if (parsed.dimension === 'comments') {
    const commentTargets = parsed.targets.filter(({ listing }) => isHuaweiListing(listing))
    if (commentTargets.length === 0) {
      throw new AppError('unsupported_provider', '评论同步只支持华为安卓或华为鸿蒙渠道', 400)
    }
    const credentials = new Map<string, HuaweiCommentCredential>()
    for (const { listing } of commentTargets) {
      credentials.set(listing.id, resolveCommentCredential(deps.env, listing.commentCredential))
    }
    const jobs = commentTargets.map(({ app, listing }) => ({
      appId: app.id,
      listingId: listing.id,
      dimension: 'comments',
    }))
    const runCommentJobs = async () => {
      const results: Array<Record<string, unknown>> = []
      for (const { listing } of commentTargets) {
        try {
          const result = await syncCommentsListing({
            listing,
            kv,
            credential: credentials.get(listing.id) as HuaweiCommentCredential,
            now,
            fetchImpl: deps.fetchImpl,
          })
          results.push({ ok: true, ...result })
        } catch (error) {
          const body = errorBody(error)
          results.push({ ok: false, listingId: listing.id, code: body.code, message: body.message })
        }
      }
      return results
    }
    if (deps.context?.waitUntil !== undefined) {
      deps.context.waitUntil(runCommentJobs())
      return jsonResponse({ accepted: true, startedAt: now.toISOString(), jobs }, 202)
    }
    return jsonResponse({ ok: true, startedAt: now.toISOString(), jobs, results: await runCommentJobs() })
  }

  if (parsed.dimension === 'googleplay') {
    const googleTargets = parsed.targets.filter(({ listing }) => listing.provider === 'google-play')
    if (googleTargets.length === 0) {
      throw new AppError('unsupported_provider', 'Google Play 同步只支持 google-play 渠道', 400)
    }
    const credentials = new Map<string, GooglePlayServiceAccount>()
    for (const { listing } of googleTargets) {
      credentials.set(listing.id, resolveGooglePlayCredential(deps.env, listing.credential))
    }
    const jobs = googleTargets.map(({ app, listing }) => ({
      appId: app.id,
      listingId: listing.id,
      dimension: 'googleplay',
    }))
    const runGooglePlayJobs = async () => {
      const results: Array<Record<string, unknown>> = []
      for (const { listing } of googleTargets) {
        try {
          const result = await syncGooglePlayListing({
            listing,
            kv,
            credential: credentials.get(listing.id) as GooglePlayServiceAccount,
            now,
            fetchImpl: deps.fetchImpl,
          })
          results.push({ ok: true, ...result })
        } catch (error) {
          const body = errorBody(error)
          results.push({ ok: false, listingId: listing.id, code: body.code, message: body.message })
        }
      }
      return results
    }
    if (deps.context?.waitUntil !== undefined) {
      deps.context.waitUntil(runGooglePlayJobs())
      return jsonResponse({ accepted: true, startedAt: now.toISOString(), jobs }, 202)
    }
    return jsonResponse({ ok: true, startedAt: now.toISOString(), jobs, results: await runGooglePlayJobs() })
  }

  if (parsed.dimension === 'appstore') {
    const appStoreTargets = parsed.targets.filter(
      ({ listing }) => listing.provider === 'ios-app-store',
    )
    if (appStoreTargets.length === 0) {
      throw new AppError('unsupported_provider', 'iOS App Store 同步只支持 ios-app-store 渠道', 400)
    }
    const credentials = new Map<string, AppStoreConnectCredential>()
    for (const { listing } of appStoreTargets) {
      credentials.set(listing.id, resolveAppStoreCredential(deps.env, listing.credential))
    }
    const jobs = appStoreTargets.map(({ app, listing }) => ({
      appId: app.id,
      listingId: listing.id,
      dimension: 'appstore',
      ...(parsed.from === undefined ? {} : { from: parsed.from, to: parsed.to }),
    }))
    const runAppStoreJobs = async () => {
      const results: Array<Record<string, unknown>> = []
      for (const { listing } of appStoreTargets) {
        try {
          const result = await syncAppStoreListing({
            listing,
            kv,
            credential: credentials.get(listing.id) as AppStoreConnectCredential,
            now,
            ...(parsed.from === undefined ? {} : { from: parsed.from, to: parsed.to }),
            fetchImpl: deps.fetchImpl,
          })
          results.push({ ok: true, ...result })
        } catch (error) {
          const body = errorBody(error)
          results.push({ ok: false, listingId: listing.id, code: body.code, message: body.message })
        }
      }
      return results
    }
    if (deps.context?.waitUntil !== undefined) {
      deps.context.waitUntil(runAppStoreJobs())
      return jsonResponse({ accepted: true, startedAt: now.toISOString(), jobs }, 202)
    }
    return jsonResponse({ ok: true, startedAt: now.toISOString(), jobs, results: await runAppStoreJobs() })
  }

  if (parsed.dimension === 'github') {
    const githubTargets = parsed.targets.filter(({ listing }) => listing.provider === 'github-releases')
    if (githubTargets.length === 0) {
      throw new AppError('unsupported_provider', 'GitHub 同步只支持 github-releases 渠道', 400)
    }
    const jobs = githubTargets.map(({ app, listing }) => ({
      appId: app.id,
      listingId: listing.id,
      dimension: 'github',
    }))
    const runGithubJobs = async () => {
      const results: Array<Record<string, unknown>> = []
      for (const { listing } of githubTargets) {
        try {
          const result = await syncGithubListing({
            listing,
            kv,
            now,
            token: deps.env.GITHUB_TOKEN,
            fetchImpl: deps.fetchImpl,
          })
          results.push({ ok: true, ...result })
        } catch (error) {
          const body = errorBody(error)
          results.push({ ok: false, listingId: listing.id, code: body.code, message: body.message })
        }
      }
      return results
    }
    if (deps.context?.waitUntil !== undefined) {
      deps.context.waitUntil(runGithubJobs())
      return jsonResponse({ accepted: true, startedAt: now.toISOString(), jobs }, 202)
    }
    return jsonResponse({ ok: true, startedAt: now.toISOString(), jobs, results: await runGithubJobs() })
  }

  if (parsed.dimension === 'gitcode') {
    const gitcodeTargets = parsed.targets.filter(({ listing }) => listing.provider === 'gitcode-repository')
    if (gitcodeTargets.length === 0) {
      throw new AppError('unsupported_provider', 'GitCode 同步只支持 gitcode-repository 渠道', 400)
    }
    const jobs = gitcodeTargets.map(({ app, listing }) => ({
      appId: app.id,
      listingId: listing.id,
      dimension: 'gitcode',
    }))
    const runGitcodeJobs = async () => {
      const results: Array<Record<string, unknown>> = []
      for (const { listing } of gitcodeTargets) {
        try {
          const result = await syncGitcodeListing({
            listing,
            kv,
            now,
            fetchImpl: deps.fetchImpl,
          })
          results.push({ ok: true, ...result })
        } catch (error) {
          const body = errorBody(error)
          results.push({ ok: false, listingId: listing.id, code: body.code, message: body.message })
        }
      }
      return results
    }
    if (deps.context?.waitUntil !== undefined) {
      deps.context.waitUntil(runGitcodeJobs())
      return jsonResponse({ accepted: true, startedAt: now.toISOString(), jobs }, 202)
    }
    return jsonResponse({ ok: true, startedAt: now.toISOString(), jobs, results: await runGitcodeJobs() })
  }

  if (dateTargets.length === 0) {
    throw new AppError(
      'unsupported_provider',
      '按日同步只支持华为渠道；GitHub Releases 请传 dimension=github',
      400,
    )
  }
  const range = parsed.from !== undefined
    ? { from: parsed.from, to: parsed.to as string }
    : defaultIncrementalWindow(now)
  const jobs = dateTargets.map(({ app, listing }) => ({
    appId: app.id,
    listingId: listing.id,
    dimension: 'date',
    from: range.from,
    to: range.to,
  }))

  if (deps.context?.waitUntil !== undefined) {
    deps.context.waitUntil(runDateJobs())
    return jsonResponse({ accepted: true, startedAt: now.toISOString(), jobs }, 202)
  }
  return jsonResponse({ ok: true, startedAt: now.toISOString(), jobs, results: await runDateJobs() })
}

async function handleImport(
  request: Request,
  deps: EdgeDependencies,
  config: AppsConfig,
): Promise<Response> {
  const secret = deps.env.SYNC_HMAC_SECRET ?? ''
  const rawBody = await request.text()
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_IMPORT_BODY_BYTES) {
    throw new AppError('body_too_large', '请求体过大', 413)
  }
  verifySyncRequest(secret, {
    timestamp: request.headers.get('x-sync-timestamp') ?? '',
    nonce: request.headers.get('x-sync-nonce') ?? '',
    body: rawBody,
    signature: request.headers.get('x-sync-signature') ?? '',
  }, Math.floor((deps.now?.() ?? new Date()).getTime() / 1000))
  const parsed = parseImportRequest(rawBody, config)
  const now = deps.now?.() ?? new Date()
  return jsonResponse({
    ok: true,
    ...await importListing({ kv: getKv(deps), now }, parsed),
  })
}

export async function handleRequest(
  request: Request,
  deps: EdgeDependencies,
): Promise<Response> {
  try {
    const url = new URL(request.url)
    const config = deps.config ?? APPS_CONFIG
    if (request.method === 'GET' && url.pathname === '/api/meta') return await handleMeta(config)
    if (request.method === 'GET' && url.pathname === '/api/stats') {
      return await handleStats(url, deps, config)
    }
    if (request.method === 'GET' && url.pathname === '/api/models') {
      return await handleModels(url, deps, config)
    }
    if (request.method === 'GET' && url.pathname === '/api/update-log') {
      return await handleUpdateLog(url, deps, config)
    }
    if (request.method === 'GET' && url.pathname === '/api/github') {
      return await handleGithub(url, deps, config)
    }
    if (request.method === 'GET' && url.pathname === '/api/gitcode') {
      return await handleGitcode(url, deps, config)
    }
    if (request.method === 'GET' && url.pathname === '/api/comments') {
      return await handleComments(url, deps, config)
    }
    if (request.method === 'GET' && url.pathname === '/api/googleplay') {
      return await handleGooglePlay(url, deps, config)
    }
    if (request.method === 'GET' && url.pathname === '/api/appstore') {
      return await handleAppStore(url, deps, config)
    }
    if (request.method === 'GET' && url.pathname === '/api/health') {
      return jsonResponse({ ok: true, time: (deps.now?.() ?? new Date()).toISOString() })
    }
    if (request.method === 'POST' && url.pathname === '/internal/sync') {
      return await handleSync(request, deps, config)
    }
    if (request.method === 'POST' && url.pathname === '/internal/import') {
      return await handleImport(request, deps, config)
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/internal/')) {
      throw new AppError('not_found', '接口不存在', 404)
    }
    return jsonResponse({ error: { code: 'not_found', message: '未找到请求的资源' } }, 404)
  } catch (error) {
    return errorResponse(error)
  }
}

export { buildSyncHeaders }
