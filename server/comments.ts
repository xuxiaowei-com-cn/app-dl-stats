import type {
  AppsConfig,
  CommentListingStats,
  CommentReply,
  CommentsResponse,
  CommentSnapshot,
  AppStoreReview,
  AppStoreSnapshot,
  GooglePlayReview,
  GooglePlaySnapshot,
  HuaweiComment,
  ListingConfig,
} from '../shared/types'
import { AppError } from '../shared/errors'
import { commentCredentialEnvName, findApp, safeId, toPublicApp } from './config'
import { fetchWithTimeout } from './http'
import type { KVStore } from './kv'
import { MAX_SNAPSHOT_BYTES } from './store'
import { describeSyncError } from './sync'
import { readGooglePlaySnapshot } from './googleplay'
import { readAppStoreSnapshot } from './appstore'
import { appendUpdateLog } from './update-log'

export const HUAWEI_COMMENTS_BASE = 'https://connect-api.cloud.huawei.com'
export const HUAWEI_COMMENT_COUNTRIES = 'CN'

const COMMENT_PATHS = {
  'huawei-android': '/api/reviews/v1/manage/dev/reviews',
  'huawei-harmony': '/api/marketing-api/v2/reviews/manage/dev/reviews',
} as const

type CommentProvider = keyof typeof COMMENT_PATHS
const COMMENT_PAGE_LIMIT = 100
const COMMENT_RANGE_MS = 150 * 24 * 60 * 60 * 1000
const MAX_COMMENT_PAGES = 1000

export interface HuaweiCommentCredential {
  clientId: string
  clientSecret: string
}

export class CommentReportError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'CommentReportError'
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseCredential(raw: string): HuaweiCommentCredential {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new AppError('comment_credential_invalid', '评论 API 客户端凭据不是合法 JSON', 503)
  }
  if (!isRecord(value)) {
    throw new AppError('comment_credential_invalid', '评论 API 客户端凭据必须是 JSON 对象', 503)
  }
  const clientId = value.client_id ?? value.clientId
  const clientSecret = value.client_secret ?? value.clientSecret
  if (typeof clientId !== 'string' || clientId === '' || typeof clientSecret !== 'string' || clientSecret === '') {
    throw new AppError('comment_credential_invalid', '评论 API 客户端凭据缺少 client_id 或 client_secret', 503)
  }
  return { clientId, clientSecret }
}

export function resolveCommentCredential(
  env: Record<string, string | undefined>,
  reference: string | undefined,
): HuaweiCommentCredential {
  if (reference === undefined) {
    throw new AppError('comment_credential_not_configured', '该应用未配置评论 API 客户端凭据引用', 503)
  }
  const envName = commentCredentialEnvName(reference)
  const raw = env[envName]
  if (raw === undefined || raw === '') {
    throw new AppError('comment_credential_not_configured', `评论 API 客户端凭据未配置：${envName}`, 503)
  }
  return parseCredential(raw)
}

function commentProvider(listing: ListingConfig): CommentProvider {
  if (listing.provider !== 'huawei-android' && listing.provider !== 'huawei-harmony') {
    throw new AppError('unsupported_provider', '评论同步只支持华为安卓或华为鸿蒙渠道', 400)
  }
  return listing.provider
}

function requiredString(value: unknown, field: string, optional = false): string {
  if (value === undefined && optional) return ''
  if (typeof value !== 'string') {
    throw new CommentReportError('comment_schema_changed', `华为评论 API 返回的 ${field} 无效`)
  }
  return value
}

function integer(value: unknown, field: string, optional = false): number {
  if (value === undefined && optional) return 0
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new CommentReportError('comment_schema_changed', `华为评论 API 返回的 ${field} 无效`)
  }
  return value
}

function responseMessage(provider: CommentProvider, body: unknown): string {
  if (!isRecord(body)) return ''
  if (provider === 'huawei-android') {
    const ret = body.ret
    if (isRecord(ret)) {
      const code = ret.rtnCode ?? ret.code
      const message = ret.rtnDesc ?? ret.msg ?? ret.message
      if (code !== undefined && Number(code) !== 0) {
        return `code=${String(code)}${typeof message === 'string' ? ` ${message}` : ''}`
      }
      return ''
    }
    return ''
  }
  return body.rtnCode !== undefined && Number(body.rtnCode) !== 0
    ? `code=${String(body.rtnCode)}${typeof body.rtnDesc === 'string' ? ` ${body.rtnDesc}` : ''}`
    : ''
}

async function readJson(response: Response, label: string): Promise<unknown> {
  const text = await response.text()
  if (!response.ok) {
    throw new CommentReportError('comment_api_http_error', `${label} 请求失败：HTTP ${response.status}`)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new CommentReportError('comment_api_invalid_json', `${label} 没有返回合法 JSON`)
  }
}

interface RequestContext {
  baseUrl: string
  clientId: string
  accessToken: string
  fetchImpl?: typeof fetch
  timeoutMs: number
}

async function requestAccessToken(params: {
  credential: HuaweiCommentCredential
  baseUrl: string
  fetchImpl?: typeof fetch
  timeoutMs: number
}): Promise<string> {
  let response: Response
  try {
    response = await fetchWithTimeout(params.fetchImpl ?? fetch, new URL(`${params.baseUrl}/api/oauth2/v1/token`), {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: params.credential.clientId,
        client_secret: params.credential.clientSecret,
      }),
    }, params.timeoutMs)
  } catch {
    throw new CommentReportError('comment_api_network_error', '获取华为评论 API Token 失败（网络错误或超时）')
  }
  const body = await readJson(response, '华为评论 API Token')
  if (isRecord(body) && typeof body.access_token === 'string' && body.access_token !== '') {
    return body.access_token
  }
  const ret = isRecord(body) && isRecord(body.ret) ? body.ret : body
  const code = isRecord(ret) ? (ret.rtnCode ?? ret.code) : undefined
  const message = isRecord(ret) ? (ret.rtnDesc ?? ret.msg ?? ret.message) : undefined
  throw new CommentReportError(
    'comment_auth_failed',
    `获取华为评论 API Token 失败${code === undefined ? '' : `：code=${String(code)}`}${typeof message === 'string' ? ` ${message.slice(0, 200)}` : ''}`,
  )
}

function parseReply(raw: unknown): CommentReply {
  if (!isRecord(raw)) {
    throw new CommentReportError('comment_schema_changed', '华为评论回复结构异常')
  }
  const content = typeof raw.devReplyContent === 'string'
    ? raw.devReplyContent
    : typeof raw.content === 'string'
      ? raw.content
      : null
  if (content === null) {
    throw new CommentReportError('comment_schema_changed', '华为评论回复缺少正文')
  }
  const replyTime = typeof raw.replyTime === 'number' && Number.isFinite(raw.replyTime)
    ? raw.replyTime
    : null
  return {
    content,
    replyTime,
    ...(typeof raw.toReplyId === 'string' && raw.toReplyId !== '' ? { toReplyId: raw.toReplyId } : {}),
    ...(typeof raw.countryCode === 'string' && raw.countryCode !== '' ? { countryCode: raw.countryCode } : {}),
    ...(typeof raw.lang === 'string' && raw.lang !== '' ? { language: raw.lang } : {}),
  }
}

function parseComment(raw: unknown, provider: CommentProvider): HuaweiComment {
  if (!isRecord(raw)) {
    throw new CommentReportError('comment_schema_changed', '华为评论数据结构异常')
  }
  const rating = integer(raw.rating, 'rating')
  if (rating < 1 || rating > 5) {
    throw new CommentReportError('comment_schema_changed', '华为评论评分超出 1–5 范围')
  }
  const dateline = raw.dateline
  if (typeof dateline !== 'number' || !Number.isFinite(dateline)) {
    throw new CommentReportError('comment_schema_changed', '华为评论时间无效')
  }
  const auditState = raw.auditState
  if (
    auditState !== undefined &&
    auditState !== null &&
    typeof auditState !== 'string' &&
    typeof auditState !== 'number'
  ) {
    throw new CommentReportError('comment_schema_changed', '华为评论审核状态无效')
  }
  return {
    id: requiredString(raw.reviewId, 'reviewId'),
    content: requiredString(raw.content, 'content', true),
    rating,
    likes: integer(raw.likes, 'likes', true),
    version: provider === 'huawei-android'
      ? requiredString(raw.apkVersion, 'apkVersion', true)
      : requiredString(raw.appVersion, 'appVersion', true),
    phoneType: requiredString(raw.phoneType, 'phoneType', true),
    countryCode: requiredString(raw.countryCode, 'countryCode', true),
    dateline,
    auditState: auditState === undefined ? null : auditState as string | number,
    replyCount: integer(raw.replies, 'replies', true),
    replies: [],
  }
}

interface CommentPage {
  reviews: unknown[]
  hasNext: boolean
  total: number | null
}

function pageHasNext(value: unknown): boolean {
  return value === true || value === 1 || value === '1'
}

async function fetchCommentPage(params: {
  provider: CommentProvider
  context: RequestContext
  appId: string
  beginTime: number
  endTime: number
  page: number
}): Promise<CommentPage> {
  const url = new URL(`${params.context.baseUrl}${COMMENT_PATHS[params.provider]}`)
  url.searchParams.set('appId', params.appId)
  url.searchParams.set('beginTime', String(params.beginTime))
  url.searchParams.set('endTime', String(params.endTime))
  url.searchParams.set('countries', HUAWEI_COMMENT_COUNTRIES)
  url.searchParams.set('page', String(params.page))
  url.searchParams.set('limit', String(COMMENT_PAGE_LIMIT))
  let response: Response
  try {
    response = await fetchWithTimeout(params.context.fetchImpl ?? fetch, url, {
      headers: {
        Accept: 'application/json',
        client_id: params.context.clientId,
        Authorization: `Bearer ${params.context.accessToken}`,
      },
    }, params.context.timeoutMs)
  } catch {
    throw new CommentReportError('comment_api_network_error', '请求华为评论 API 失败（网络错误或超时）')
  }
  const body = await readJson(response, '华为评论列表 API')
  const errorMessage = responseMessage(params.provider, body)
  if (errorMessage !== '') {
    throw new CommentReportError('comment_api_error', `华为评论 API 返回错误：${errorMessage}`)
  }
  if (!isRecord(body)) {
    throw new CommentReportError('comment_schema_changed', '华为评论 API 返回格式异常')
  }
  if (params.provider === 'huawei-android') {
    if (!isRecord(body.data) || !Array.isArray(body.data.reviewList)) {
      throw new CommentReportError('comment_schema_changed', '华为安卓评论列表结构异常')
    }
    return {
      reviews: body.data.reviewList,
      hasNext: pageHasNext(body.data.hasNext),
      total: typeof body.data.total === 'number' ? body.data.total : null,
    }
  }
  if (!Array.isArray(body.data)) {
    throw new CommentReportError('comment_schema_changed', '华为鸿蒙评论列表结构异常')
  }
  return {
    reviews: body.data,
    hasNext: pageHasNext(body.hasNext),
    total: typeof body.total === 'number' ? body.total : null,
  }
}

async function fetchCommentReplies(params: {
  provider: CommentProvider
  context: RequestContext
  appId: string
  reviewId: string
}): Promise<{ replies: CommentReply[]; total: number | null }> {
  const replies: CommentReply[] = []
  let total: number | null = null
  for (let page = 1; page <= 100; page += 1) {
    const url = new URL(`${params.context.baseUrl}${COMMENT_PATHS[params.provider]}/${encodeURIComponent(params.reviewId)}`)
    url.searchParams.set('appId', params.appId)
    url.searchParams.set('page', String(page))
    url.searchParams.set('limit', String(COMMENT_PAGE_LIMIT))
    let response: Response
    try {
      response = await fetchWithTimeout(params.context.fetchImpl ?? fetch, url, {
        headers: {
          Accept: 'application/json',
          client_id: params.context.clientId,
          Authorization: `Bearer ${params.context.accessToken}`,
        },
      }, params.context.timeoutMs)
    } catch {
      throw new CommentReportError('comment_api_network_error', '请求华为评论详情 API 失败（网络错误或超时）')
    }
    const body = await readJson(response, '华为评论详情 API')
    const errorMessage = responseMessage(params.provider, body)
    if (errorMessage !== '') {
      throw new CommentReportError('comment_api_error', `华为评论详情 API 返回错误：${errorMessage}`)
    }
    if (!isRecord(body)) {
      throw new CommentReportError('comment_schema_changed', '华为评论详情 API 返回格式异常')
    }
    const data = params.provider === 'huawei-android' ? body.data : body
    if (!isRecord(data) || !Array.isArray(data.replyList)) {
      throw new CommentReportError('comment_schema_changed', '华为评论详情缺少回复列表')
    }
    replies.push(...data.replyList.map(parseReply))
    if (typeof data.total === 'number') total = data.total
    if (!pageHasNext(data.hasNext)) return { replies, total }
  }
  throw new CommentReportError('comment_too_many_replies', '单条评论的开发者回复超过分页上限')
}

export function commentSnapshotKey(listingId: string): string {
  return `dlstats_v1_${safeId(listingId)}_comments`
}

function emptyCommentSnapshot(listing: ListingConfig): CommentSnapshot {
  return {
    schemaVersion: 1,
    listingId: listing.id,
    comments: {},
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
  }
}

function validateCommentSnapshot(value: unknown, listing: ListingConfig): CommentSnapshot {
  if (!isRecord(value)) throw new AppError('storage_corrupt', 'KV 中的评论数据格式无效', 500)
  const snapshot = value as unknown as CommentSnapshot
  if (
    snapshot.schemaVersion !== 1 ||
    snapshot.listingId !== listing.id ||
    !isRecord(snapshot.comments)
  ) {
    throw new AppError('storage_corrupt', 'KV 中的评论数据版本或归属不匹配', 500)
  }
  return snapshot
}

export async function readCommentSnapshot(
  kv: KVStore,
  listing: ListingConfig,
): Promise<CommentSnapshot> {
  const raw = await kv.get(commentSnapshotKey(listing.id))
  if (raw === undefined) return emptyCommentSnapshot(listing)
  try {
    return validateCommentSnapshot(JSON.parse(raw), listing)
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('storage_corrupt', 'KV 中的评论数据不是合法 JSON', 500)
  }
}

export async function writeCommentSnapshot(
  kv: KVStore,
  listing: ListingConfig,
  snapshot: CommentSnapshot,
): Promise<void> {
  const value = JSON.stringify(snapshot)
  if (new TextEncoder().encode(value).byteLength > MAX_SNAPSHOT_BYTES) {
    throw new AppError(
      'storage_value_too_large',
      '评论数据接近 ESA KV 单值上限，需要缩小同步日期范围后才能继续',
      500,
    )
  }
  await kv.put(commentSnapshotKey(listing.id), value)
}

export interface SyncCommentsParams {
  listing: ListingConfig
  kv: KVStore
  credential: HuaweiCommentCredential
  now?: Date
  fetchImpl?: typeof fetch
  baseUrl?: string
  timeoutMs?: number
}

export interface CommentSyncResult {
  listingId: string
  provider: CommentProvider
  comments: number
  pages: number
  lastSuccessAt: string
}

export async function syncCommentsListing(params: SyncCommentsParams): Promise<CommentSyncResult> {
  const { listing, kv, credential } = params
  const provider = commentProvider(listing)
  const now = params.now ?? new Date()
  const nowIso = now.toISOString()
  const previous = await readCommentSnapshot(kv, listing)
  const context: RequestContext = {
    baseUrl: (params.baseUrl ?? HUAWEI_COMMENTS_BASE).replace(/\/+$/, ''),
    clientId: credential.clientId,
    accessToken: '',
    fetchImpl: params.fetchImpl,
    timeoutMs: params.timeoutMs ?? 30_000,
  }
  try {
    context.accessToken = await requestAccessToken({
      credential,
      baseUrl: context.baseUrl,
      fetchImpl: params.fetchImpl,
      timeoutMs: context.timeoutMs,
    })
    const startTime = Date.parse(`${listing.statsFrom}T00:00:00Z`)
    const endTime = now.getTime()
    if (!Number.isFinite(startTime)) throw new AppError('invalid_range', '评论同步起点无效', 400)
    const comments = new Map<string, HuaweiComment>()
    let pages = 0
    for (let begin = startTime; begin <= endTime; begin += COMMENT_RANGE_MS + 1) {
      const chunkEnd = Math.min(endTime, begin + COMMENT_RANGE_MS)
      for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
        const result = await fetchCommentPage({
          provider,
          context,
          appId: listing.appId ?? '',
          beginTime: begin,
          endTime: chunkEnd,
          page,
        })
        pages += 1
        for (const raw of result.reviews) {
          const comment = parseComment(raw, provider)
          comments.set(comment.id, comment)
        }
        if (!result.hasNext) break
        if (page === MAX_COMMENT_PAGES) {
          throw new CommentReportError('comment_list_too_large', '评论列表超过分页上限，请缩小同步范围')
        }
      }
    }
    for (const comment of comments.values()) {
      if (comment.replyCount <= 0) continue
      const detail = await fetchCommentReplies({
        provider,
        context,
        appId: listing.appId ?? '',
        reviewId: comment.id,
      })
      comment.replies = detail.replies
      comment.replyCount = detail.total ?? comment.replyCount
    }
    const next: CommentSnapshot = {
      ...previous,
      comments: Object.fromEntries(comments),
      lastAttemptAt: nowIso,
      lastSuccessAt: nowIso,
      lastError: null,
    }
    await writeCommentSnapshot(kv, listing, next)
    await appendUpdateLog(kv, listing, {
      dimension: 'comments',
      at: nowIso,
      ok: true,
      from: listing.statsFrom,
      to: nowIso.slice(0, 10),
      summary: `${comments.size} 条评论 · ${pages} 页`,
    })
    return {
      listingId: listing.id,
      provider,
      comments: comments.size,
      pages,
      lastSuccessAt: nowIso,
    }
  } catch (error) {
    const errorRecord = describeSyncError(error)
    const failed: CommentSnapshot = {
      ...previous,
      lastAttemptAt: nowIso,
      lastError: { at: nowIso, ...errorRecord },
    }
    try {
      await writeCommentSnapshot(kv, listing, failed)
    } catch {
      // 不遮蔽原始异常。
    }
    await appendUpdateLog(kv, listing, {
      dimension: 'comments',
      at: nowIso,
      ok: false,
      from: listing.statsFrom,
      to: nowIso.slice(0, 10),
      summary: '同步失败',
      error: errorRecord,
    })
    throw error
  }
}

export function toCommentListingStats(
  listing: ListingConfig,
  snapshot: CommentSnapshot,
): CommentListingStats {
  const comments = Object.values(snapshot.comments).sort((left, right) => right.dateline - left.dateline)
  return buildCommentListingStats(
    listing,
    comments,
    snapshot.lastAttemptAt,
    snapshot.lastSuccessAt,
    snapshot.lastError,
  )
}

function buildCommentListingStats(
  listing: ListingConfig,
  comments: HuaweiComment[],
  lastAttemptAt: string | null,
  lastSuccessAt: string | null,
  lastError: CommentListingStats['lastError'],
): CommentListingStats {
  const ratingCounts = new Map<number, number>()
  for (const comment of comments) {
    ratingCounts.set(comment.rating, (ratingCounts.get(comment.rating) ?? 0) + 1)
  }
  const ratingDistribution = [5, 4, 3, 2, 1].map((rating) => ({
    rating,
    count: ratingCounts.get(rating) ?? 0,
  }))
  return {
    id: listing.id,
    provider: listing.provider,
    label: listing.label,
    statsFrom: listing.statsFrom,
    ...(listing.storeUrl === undefined ? {} : { storeUrl: listing.storeUrl }),
    comments,
    totalComments: comments.length,
    averageRating: comments.length === 0
      ? null
      : Math.round((comments.reduce((sum, comment) => sum + comment.rating, 0) / comments.length) * 10) / 10,
    ratingDistribution,
    repliedComments: comments.filter((comment) => comment.replyCount > 0).length,
    lastAttemptAt,
    lastSuccessAt,
    lastError,
  }
}

function googleReviewToComment(review: GooglePlayReview): HuaweiComment {
  const reply = review.developerReply
  return {
    id: review.id,
    content: review.text,
    rating: review.rating,
    version: review.appVersionName || review.appVersionCode,
    phoneType: review.device,
    dateline: review.submittedAt,
    auditState: null,
    replyCount: reply === null ? 0 : 1,
    replies: reply === null
      ? []
      : [{ content: reply, replyTime: review.developerReplyAt }],
    ...(review.title === '' ? {} : { title: review.title }),
    ...(review.language === '' ? {} : { language: review.language }),
  }
}

export function toGooglePlayCommentListingStats(
  listing: ListingConfig,
  snapshot: GooglePlaySnapshot,
): CommentListingStats {
  return buildCommentListingStats(
    listing,
    snapshot.reviews
      .map(googleReviewToComment)
      .sort((left, right) => right.dateline - left.dateline),
    snapshot.lastAttemptAt,
    snapshot.lastSuccessAt,
    snapshot.lastError,
  )
}

function appleReviewToComment(review: AppStoreReview): HuaweiComment {
  const reply = review.developerReply
  return {
    id: review.id,
    content: review.text,
    rating: review.rating,
    version: '',
    phoneType: '',
    dateline: review.submittedAt,
    auditState: null,
    replyCount: reply === null ? 0 : 1,
    replies: reply === null
      ? []
      : [{ content: reply, replyTime: review.developerReplyAt }],
    ...(review.title === '' ? {} : { title: review.title }),
    ...(review.territory === '' ? {} : { countryCode: review.territory }),
  }
}

export function toAppStoreCommentListingStats(
  listing: ListingConfig,
  snapshot: AppStoreSnapshot,
): CommentListingStats {
  return buildCommentListingStats(
    listing,
    snapshot.reviews
      .map(appleReviewToComment)
      .sort((left, right) => right.dateline - left.dateline),
    snapshot.lastAttemptAt,
    snapshot.lastSuccessAt,
    snapshot.lastError,
  )
}

export async function buildCommentsResponse(
  config: AppsConfig,
  appId: string,
  kv: KVStore,
  now: Date,
): Promise<CommentsResponse> {
  const app = findApp(appId, config)
  if (app === undefined) throw new AppError('app_not_found', '没有找到该 APP', 404)
  const listings = await Promise.all(
    app.listings
      .filter((listing) =>
        listing.provider === 'huawei-android' ||
        listing.provider === 'huawei-harmony' ||
        listing.provider === 'google-play' ||
        listing.provider === 'ios-app-store',
      )
      .map(async (listing) => listing.provider === 'google-play'
        ? toGooglePlayCommentListingStats(listing, await readGooglePlaySnapshot(kv, listing))
        : listing.provider === 'ios-app-store'
          ? toAppStoreCommentListingStats(listing, await readAppStoreSnapshot(kv, listing))
        : toCommentListingStats(listing, await readCommentSnapshot(kv, listing))),
  )
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    app: toPublicApp(app),
    listings,
  }
}
