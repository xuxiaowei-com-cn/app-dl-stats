import type {
  AppsConfig,
  DailyDownloadCounts,
  DeviceModelRow,
  GooglePlayDay,
  GooglePlayDeviceDay,
  GooglePlayListingStats,
  GooglePlayRatingDay,
  GooglePlayResponse,
  GooglePlayReview,
  GooglePlaySnapshot,
  ListingSnapshot,
  ListingConfig,
  PublicDeviceSnapshot,
} from '../shared/types'
import { AppError } from '../shared/errors'
import { addDays } from '../shared/dates'
import { findApp, googlePlayCredentialEnvName, safeId, toPublicApp } from './config'
import { fetchWithTimeout } from './http'
import type { KVStore } from './kv'
import { MAX_SNAPSHOT_BYTES } from './store'
import { describeSyncError } from './sync'
import { appendUpdateLog } from './update-log'

export const GOOGLE_PLAY_STORAGE_BASE = 'https://storage.googleapis.com'
export const GOOGLE_PLAY_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_only'
export const GOOGLE_PLAY_RETRY_DELAYS_MS = [1000, 3000] as const

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/
const PAGE_SIZE = 1000

export interface GooglePlayServiceAccount {
  clientEmail: string
  privateKey: string
  privateKeyId: string
  tokenUri: string
}

export class GooglePlayReportError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'GooglePlayReportError'
    this.code = code
  }
}

interface GoogleNetworkRetryState {
  delaysMs: readonly number[]
  used: number
}

function wait(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function retryNote(retry: GoogleNetworkRetryState): string {
  return retry.used === 0 ? '' : `；本次同步已自动重试 ${retry.used} 次`
}

async function fetchGoogleWithRetry(
  fetchImpl: typeof fetch,
  input: URL,
  init: Omit<RequestInit, 'signal'>,
  timeoutMs: number,
  retry: GoogleNetworkRetryState,
  label: string,
): Promise<Response> {
  for (;;) {
    try {
      return await fetchWithTimeout(fetchImpl, input, init, timeoutMs)
    } catch (error) {
      const delay = retry.delaysMs[retry.used]
      if (delay === undefined) throw error
      retry.used += 1
      console.warn(`Google Play ${label} 网络请求失败，${delay}ms 后自动重试（${retry.used}/${retry.delaysMs.length}）`)
      await wait(delay)
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizePem(text: string): string {
  if (!text.includes('\n') && text.includes('\\n')) {
    return text.replaceAll('\\r\\n', '\n').replaceAll('\\n', '\n').replaceAll('\\r', '\n')
  }
  return text
}

export function parseGooglePlayServiceAccount(raw: string): GooglePlayServiceAccount {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('Google Play 服务账号密钥不是合法 JSON')
  }
  if (!isRecord(value)) {
    throw new Error('Google Play 服务账号密钥必须是一个 JSON 对象')
  }
  if (value.type !== undefined && value.type !== 'service_account') {
    throw new Error('Google Play 密钥类型必须是 service_account')
  }
  const clientEmail = value.client_email
  const privateKey = value.private_key
  const privateKeyId = value.private_key_id
  const tokenUri = value.token_uri ?? 'https://oauth2.googleapis.com/token'
  if (typeof clientEmail !== 'string' || clientEmail === '') {
    throw new Error('Google Play 服务账号密钥缺少 client_email')
  }
  if (typeof privateKey !== 'string' || privateKey === '') {
    throw new Error('Google Play 服务账号密钥缺少 private_key')
  }
  if (typeof privateKeyId !== 'string' || privateKeyId === '') {
    throw new Error('Google Play 服务账号密钥缺少 private_key_id')
  }
  if (typeof tokenUri !== 'string' || !/^https:\/\//.test(tokenUri)) {
    throw new Error('Google Play 服务账号密钥的 token_uri 无效')
  }
  return {
    clientEmail,
    privateKey: normalizePem(privateKey),
    privateKeyId,
    tokenUri,
  }
}

export function resolveGooglePlayCredential(
  env: Record<string, string | undefined>,
  reference: string | undefined,
): GooglePlayServiceAccount {
  if (reference === undefined) {
    throw new AppError('google_play_credential_not_configured', 'Google Play 渠道未配置 credential 引用', 503)
  }
  const envName = googlePlayCredentialEnvName(reference)
  const raw = env[envName]
  if (raw === undefined || raw === '') {
    throw new AppError('google_play_credential_not_configured', `Google Play 服务账号凭证未配置：${envName}`, 503)
  }
  try {
    return parseGooglePlayServiceAccount(raw)
  } catch (error) {
    throw new AppError(
      'google_play_credential_invalid',
      `Google Play 服务账号凭证不可用：${error instanceof Error ? error.message : '格式无效'}`,
      503,
    )
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function base64Url(value: string): string {
  return bytesToBase64Url(new TextEncoder().encode(value))
}

function decodePkcs8Pem(pem: string): Uint8Array<ArrayBuffer> {
  const match = /-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/.exec(pem)
  if (match === null) {
    throw new Error('Google Play 服务账号私钥必须是 PKCS#8 PEM（-----BEGIN PRIVATE KEY-----）')
  }
  const binary = atob((match[1] as string).replace(/\s+/g, ''))
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

async function signGoogleServiceAccountJwt(
  account: GooglePlayServiceAccount,
  nowSeconds: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'pkcs8',
    decodePkcs8Pem(account.privateKey),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const modulusLength = (key.algorithm as RsaHashedKeyAlgorithm).modulusLength
  if (modulusLength < 2048) {
    throw new Error('Google Play 服务账号 RSA 私钥长度必须不少于 2048 位')
  }
  const header = { alg: 'RS256', typ: 'JWT', kid: account.privateKeyId }
  const claims = {
    iss: account.clientEmail,
    scope: GOOGLE_PLAY_SCOPE,
    aud: account.tokenUri,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  }
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(signingInput),
  )
  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`
}

async function requestAccessToken(params: {
  account: GooglePlayServiceAccount
  now: Date
  fetchImpl?: typeof fetch
  timeoutMs: number
  retry: GoogleNetworkRetryState
}): Promise<string> {
  let assertion: string
  try {
    assertion = await signGoogleServiceAccountJwt(
      params.account,
      Math.floor(params.now.getTime() / 1000),
    )
  } catch (error) {
    throw new GooglePlayReportError(
      'google_play_auth_failed',
      `Google Play 服务账号签名失败：${error instanceof Error ? error.message : '格式无效'}`,
    )
  }
  let response: Response
  try {
    response = await fetchGoogleWithRetry(
      params.fetchImpl ?? fetch,
      new URL(params.account.tokenUri),
      {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion,
        }).toString(),
      },
      params.timeoutMs,
      params.retry,
      'OAuth',
    )
  } catch {
    throw new GooglePlayReportError('google_play_network_error', `请求 Google OAuth 失败（网络错误或超时${retryNote(params.retry)}）`)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new GooglePlayReportError('google_play_auth_failed', 'Google OAuth 没有返回合法 JSON')
  }
  if (!response.ok) {
    const detail = isRecord(body) && typeof body.error_description === 'string'
      ? `：${body.error_description.slice(0, 200)}`
      : ''
    throw new GooglePlayReportError('google_play_auth_failed', `获取 Google Play 访问令牌失败（HTTP ${response.status}）${detail}`)
  }
  if (!isRecord(body) || typeof body.access_token !== 'string' || body.access_token === '') {
    throw new GooglePlayReportError('google_play_auth_failed', 'Google OAuth 响应缺少 access_token')
  }
  return body.access_token
}

interface GooglePlayRequestContext {
  accessToken: string
  fetchImpl?: typeof fetch
  storageBaseUrl: string
  timeoutMs: number
  retry: GoogleNetworkRetryState
}

interface StorageObject {
  name: string
}

function googlePlayParts(listing: ListingConfig): {
  packageName: string
  reportBucket: string
} {
  if (listing.provider !== 'google-play') {
    throw new AppError('unsupported_provider', '该渠道不是 Google Play 渠道', 400)
  }
  if (typeof listing.packageName !== 'string' || listing.packageName === '') {
    throw new AppError('invalid_package_name', 'Google Play 渠道缺少 packageName', 400)
  }
  if (typeof listing.reportBucket !== 'string' || listing.reportBucket === '') {
    throw new AppError('invalid_report_bucket', 'Google Play 渠道缺少 reportBucket', 400)
  }
  return { packageName: listing.packageName, reportBucket: listing.reportBucket }
}

async function fetchStorageJson(url: URL, context: GooglePlayRequestContext): Promise<unknown> {
  let response: Response
  try {
    response = await fetchGoogleWithRetry(context.fetchImpl ?? fetch, url, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${context.accessToken}`,
      },
    }, context.timeoutMs, context.retry, '读取报表存储')
  } catch {
    throw new GooglePlayReportError('google_play_network_error', `读取 Google Play 报表存储失败（网络错误或超时${retryNote(context.retry)}）`)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok) {
    const message = isRecord(body) && isRecord(body.error) && typeof body.error.message === 'string'
      ? `：${body.error.message.slice(0, 240)}`
      : ''
    throw new GooglePlayReportError('google_play_storage_error', `Google Play 报表存储返回 HTTP ${response.status}${message}`)
  }
  if (body === null) throw new GooglePlayReportError('google_play_storage_error', 'Google Play 报表存储没有返回合法 JSON')
  return body
}

async function listReportObjects(
  bucket: string,
  context: GooglePlayRequestContext,
): Promise<StorageObject[]> {
  const objects: StorageObject[] = []
  let pageToken: string | undefined
  for (let page = 0; page < 100; page += 1) {
    const url = new URL(`/storage/v1/b/${encodeURIComponent(bucket)}/o`, context.storageBaseUrl)
    url.searchParams.set('maxResults', String(PAGE_SIZE))
    url.searchParams.set('fields', 'items(name),nextPageToken')
    if (pageToken !== undefined) url.searchParams.set('pageToken', pageToken)
    const body = await fetchStorageJson(url, context)
    if (!isRecord(body) || (body.items !== undefined && !Array.isArray(body.items))) {
      throw new GooglePlayReportError('google_play_schema_changed', 'Google Play 报表桶列表结构异常')
    }
    for (const item of body.items ?? []) {
      if (isRecord(item) && typeof item.name === 'string') objects.push({ name: item.name })
    }
    if (typeof body.nextPageToken !== 'string' || body.nextPageToken === '') return objects
    pageToken = body.nextPageToken
  }
  throw new GooglePlayReportError('google_play_storage_error', 'Google Play 报表桶对象过多，无法完成分页')
}

function decodeReportCsv(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2)).replace(/^\uFEFF/, '')
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2)).replace(/^\uFEFF/, '')
  }
  return new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '')
}

export function parseCsv(text: string, delimiter = ','): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        field += char
      }
      continue
    }
    if (char === '"') {
      quoted = true
    } else if (char === delimiter) {
      row.push(field)
      field = ''
    } else if (char === '\n') {
      row.push(field)
      if (row.some((value) => value !== '')) rows.push(row)
      row = []
      field = ''
    } else if (char !== '\r') {
      field += char
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    if (row.some((value) => value !== '')) rows.push(row)
  }
  return rows
}

function csvObjects(text: string): Array<Record<string, string>> {
  const rows = parseCsv(text)
  if (rows.length === 0) return []
  const header = (rows[0] as string[]).map((value) => value.trim())
  return rows.slice(1).map((row) => {
    const value: Record<string, string> = {}
    for (let index = 0; index < header.length; index += 1) {
      value[header[index] as string] = row[index] ?? ''
    }
    return value
  })
}

function csvInteger(row: Record<string, string>, column: string): number {
  const raw = (row[column] ?? '').replaceAll(',', '').trim()
  if (raw === '') {
    throw new GooglePlayReportError('google_play_schema_changed', `Google Play 报表缺少 ${column} 数据`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new GooglePlayReportError('google_play_schema_changed', `Google Play 报表的 ${column} 不是非负整数`)
  }
  return value
}

function csvNumber(row: Record<string, string>, column: string): number {
  const raw = (row[column] ?? '').trim()
  const value = Number(raw)
  if (raw === '' || !Number.isFinite(value)) {
    throw new GooglePlayReportError('google_play_schema_changed', `Google Play 报表的 ${column} 不是数字`)
  }
  return value
}

function csvDate(row: Record<string, string>): string {
  const date = (row.Date ?? '').trim()
  if (!DAY_PATTERN.test(date)) {
    throw new GooglePlayReportError('google_play_schema_changed', 'Google Play 报表日期格式异常')
  }
  return date
}

function parseInstallDay(row: Record<string, string>): GooglePlayDay {
  return {
    date: csvDate(row),
    installs: csvInteger(row, 'Install events'),
    updates: csvInteger(row, 'Update events'),
    uninstalls: csvInteger(row, 'Uninstall events'),
    activeDevices: csvInteger(row, 'Active Device Installs'),
  }
}

function parseDeviceDay(row: Record<string, string>): GooglePlayDeviceDay {
  if (typeof row.Device !== 'string' || row.Device === '') {
    throw new GooglePlayReportError('google_play_schema_changed', 'Google Play 设备报表缺少 Device')
  }
  return { ...parseInstallDay(row), device: row.Device }
}

function parseRatingDay(row: Record<string, string>): GooglePlayRatingDay {
  return {
    date: csvDate(row),
    dailyAverage: csvNumber(row, 'Daily Average Rating'),
    totalAverage: csvNumber(row, 'Total Average Rating'),
  }
}

function reviewIdFromLink(link: string): string | null {
  if (link === '') return null
  try {
    const value = new URL(link).searchParams.get('reviewId')
    return value === null || value === '' ? null : value
  } catch {
    return null
  }
}

function stableHash(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16)
}

function parseReview(row: Record<string, string>): GooglePlayReview {
  const submittedAt = csvInteger(row, 'Review Submit Millis Since Epoch')
  const updatedRaw = (row['Review Last Update Millis Since Epoch'] ?? '').trim()
  const updatedAt = updatedRaw === '' ? submittedAt : Number(updatedRaw)
  if (!Number.isFinite(updatedAt)) {
    throw new GooglePlayReportError('google_play_schema_changed', 'Google Play 评论更新时间无效')
  }
  const rating = csvInteger(row, 'Star Rating')
  if (rating < 1 || rating > 5) {
    throw new GooglePlayReportError('google_play_schema_changed', 'Google Play 评论星级超出 1–5 范围')
  }
  const replyAtRaw = (row['Developer Reply Millis Since Epoch'] ?? '').trim()
  const replyAt = replyAtRaw === '' ? null : Number(replyAtRaw)
  if (replyAt !== null && !Number.isFinite(replyAt)) {
    throw new GooglePlayReportError('google_play_schema_changed', 'Google Play 开发者回复时间无效')
  }
  const reply = (row['Developer Reply Text'] ?? '').trim()
  const link = (row['Review Link'] ?? '').trim()
  const reviewId = reviewIdFromLink(link)
  return {
    id: reviewId ?? `review-${submittedAt}-${stableHash(`${row['Review Text'] ?? ''}|${row.Device ?? ''}|${rating}`)}`,
    submittedAt,
    updatedAt,
    rating,
    title: (row['Review Title'] ?? '').trim(),
    text: row['Review Text'] ?? '',
    device: row.Device ?? '',
    language: row['Reviewer Language'] ?? '',
    appVersionCode: row['App Version Code'] ?? '',
    appVersionName: row['App Version Name'] ?? '',
    developerReply: reply === '' ? null : reply,
    developerReplyAt: reply === '' ? null : replyAt,
  }
}

function reportMonths(listing: ListingConfig, objects: StorageObject[]): string[] {
  const start = listing.statsFrom.slice(0, 7).replace('-', '')
  const months = new Set<string>()
  for (const object of objects) {
    const match = new RegExp(
      `^stats/installs/installs_${escapeRegExp(listing.packageName ?? '')}_(\\d{6})_overview\\.csv$`,
    ).exec(object.name)
    if (match !== null && (match[1] as string) >= start) months.add(match[1] as string)
  }
  return [...months].sort()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function downloadReport(
  bucket: string,
  name: string,
  context: GooglePlayRequestContext,
): Promise<string> {
  const url = new URL(
    `/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}`,
    context.storageBaseUrl,
  )
  url.searchParams.set('alt', 'media')
  let response: Response
  try {
    response = await fetchGoogleWithRetry(context.fetchImpl ?? fetch, url, {
      headers: { Authorization: `Bearer ${context.accessToken}` },
    }, context.timeoutMs, context.retry, '下载报表')
  } catch {
    throw new GooglePlayReportError('google_play_network_error', `下载 Google Play 报表失败（网络错误或超时${retryNote(context.retry)}）`)
  }
  if (!response.ok) {
    throw new GooglePlayReportError('google_play_storage_error', `下载 Google Play 报表失败（HTTP ${response.status}）`)
  }
  return decodeReportCsv(await response.arrayBuffer())
}

export function googlePlaySnapshotKey(listingId: string): string {
  return `dlstats_v1_${safeId(listingId)}_googleplay`
}

function emptyGooglePlaySnapshot(listing: ListingConfig): GooglePlaySnapshot {
  const { packageName } = googlePlayParts(listing)
  return {
    schemaVersion: 1,
    listingId: listing.id,
    packageName,
    days: [],
    deviceDays: [],
    reviews: [],
    ratings: [],
    reportMonths: [],
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
  }
}

function validateGooglePlaySnapshot(value: unknown, listing: ListingConfig): GooglePlaySnapshot {
  if (!isRecord(value)) throw new AppError('storage_corrupt', 'KV 中的 Google Play 数据格式无效', 500)
  const snapshot = value as unknown as GooglePlaySnapshot
  if (
    snapshot.schemaVersion !== 1 ||
    snapshot.listingId !== listing.id ||
    snapshot.packageName !== listing.packageName ||
    !Array.isArray(snapshot.days) ||
    !Array.isArray(snapshot.deviceDays) ||
    !Array.isArray(snapshot.reviews) ||
    !Array.isArray(snapshot.ratings) ||
    !Array.isArray(snapshot.reportMonths)
  ) {
    throw new AppError('storage_corrupt', 'KV 中的 Google Play 数据版本或归属不匹配', 500)
  }
  return snapshot
}

export async function readGooglePlaySnapshot(
  kv: KVStore,
  listing: ListingConfig,
): Promise<GooglePlaySnapshot> {
  const raw = await kv.get(googlePlaySnapshotKey(listing.id))
  if (raw === undefined) return emptyGooglePlaySnapshot(listing)
  try {
    return validateGooglePlaySnapshot(JSON.parse(raw), listing)
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('storage_corrupt', 'KV 中的 Google Play 数据不是合法 JSON', 500)
  }
}

export async function writeGooglePlaySnapshot(
  kv: KVStore,
  listing: ListingConfig,
  snapshot: GooglePlaySnapshot,
): Promise<void> {
  const value = JSON.stringify(snapshot)
  if (new TextEncoder().encode(value).byteLength > MAX_SNAPSHOT_BYTES) {
    throw new AppError(
      'storage_value_too_large',
      'Google Play 数据接近 ESA KV 单值上限，需要缩小同步范围后才能继续',
      500,
    )
  }
  await kv.put(googlePlaySnapshotKey(listing.id), value)
}

export interface SyncGooglePlayParams {
  listing: ListingConfig
  kv: KVStore
  credential: GooglePlayServiceAccount
  now?: Date
  fetchImpl?: typeof fetch
  storageBaseUrl?: string
  timeoutMs?: number
  retryDelaysMs?: readonly number[]
}

export interface GooglePlaySyncResult {
  listingId: string
  packageName: string
  months: number
  days: number
  devices: number
  reviews: number
  lastSuccessAt: string
  networkRetries: number
}

export async function syncGooglePlayListing(
  params: SyncGooglePlayParams,
): Promise<GooglePlaySyncResult> {
  const { listing, kv, credential } = params
  const { packageName, reportBucket } = googlePlayParts(listing)
  const now = params.now ?? new Date()
  const observedAt = now.toISOString()
  const previous = await readGooglePlaySnapshot(kv, listing)
  const retry: GoogleNetworkRetryState = {
    delaysMs: params.retryDelaysMs ?? GOOGLE_PLAY_RETRY_DELAYS_MS,
    used: 0,
  }
  try {
    const context: GooglePlayRequestContext = {
      accessToken: await requestAccessToken({
        account: credential,
        now,
        fetchImpl: params.fetchImpl,
        timeoutMs: params.timeoutMs ?? 30_000,
        retry,
      }),
      fetchImpl: params.fetchImpl,
      storageBaseUrl: (params.storageBaseUrl ?? GOOGLE_PLAY_STORAGE_BASE).replace(/\/+$/, ''),
      timeoutMs: params.timeoutMs ?? 30_000,
      retry,
    }
    const objects = await listReportObjects(reportBucket, context)
    const months = reportMonths(listing, objects)
    if (months.length === 0) {
      throw new GooglePlayReportError('google_play_no_reports', '报表桶中没有找到该包的 Google Play 安装报表')
    }
    const names = new Set(objects.map((object) => object.name))
    const dayMap = new Map<string, GooglePlayDay>()
    const deviceMap = new Map<string, GooglePlayDeviceDay>()
    const ratingMap = new Map<string, GooglePlayRatingDay>()
    const reviewMap = new Map<string, GooglePlayReview>()
    for (const month of months) {
      const overviewName = `stats/installs/installs_${packageName}_${month}_overview.csv`
      const deviceName = `stats/installs/installs_${packageName}_${month}_device.csv`
      const ratingsName = `stats/ratings/ratings_${packageName}_${month}_overview.csv`
      const reviewsName = `reviews/reviews_${packageName}_${month}.csv`

      for (const row of csvObjects(await downloadReport(reportBucket, overviewName, context))) {
        const day = parseInstallDay(row)
        if (day.date < listing.statsFrom) continue
        dayMap.set(day.date, day)
      }
      if (names.has(deviceName)) {
        for (const row of csvObjects(await downloadReport(reportBucket, deviceName, context))) {
          const day = parseDeviceDay(row)
          if (day.date < listing.statsFrom) continue
          deviceMap.set(`${day.date}:${day.device}`, day)
        }
      }
      if (names.has(ratingsName)) {
        for (const row of csvObjects(await downloadReport(reportBucket, ratingsName, context))) {
          const day = parseRatingDay(row)
          if (day.date < listing.statsFrom) continue
          ratingMap.set(day.date, day)
        }
      }
      if (names.has(reviewsName)) {
        for (const row of csvObjects(await downloadReport(reportBucket, reviewsName, context))) {
          const review = parseReview(row)
          const previousReview = reviewMap.get(review.id)
          if (previousReview === undefined || review.updatedAt >= previousReview.updatedAt) {
            reviewMap.set(review.id, review)
          }
        }
      }
    }
    const next: GooglePlaySnapshot = {
      ...previous,
      days: [...dayMap.values()].sort((left, right) => left.date.localeCompare(right.date)),
      deviceDays: [...deviceMap.values()].sort((left, right) =>
        left.date.localeCompare(right.date) || left.device.localeCompare(right.device),
      ),
      reviews: [...reviewMap.values()].sort((left, right) => right.submittedAt - left.submittedAt),
      ratings: [...ratingMap.values()].sort((left, right) => left.date.localeCompare(right.date)),
      reportMonths: months,
      lastAttemptAt: observedAt,
      lastSuccessAt: observedAt,
      lastError: null,
    }
    await writeGooglePlaySnapshot(kv, listing, next)
    await appendUpdateLog(kv, listing, {
      dimension: 'googleplay',
      at: observedAt,
      ok: true,
      scope: '月度报表',
      from: next.days[0]?.date ?? null,
      to: next.days.at(-1)?.date ?? null,
      summary: `${months.length} 个月 · ${next.days.length} 天 · 设备 ${new Set(next.deviceDays.map((item) => item.device)).size} · 评论 ${next.reviews.length}${retry.used > 0 ? ` · 网络重试 ${retry.used} 次` : ''}`,
    })
    return {
      listingId: listing.id,
      packageName,
      months: months.length,
      days: next.days.length,
      devices: new Set(next.deviceDays.map((row) => row.device)).size,
      reviews: next.reviews.length,
      lastSuccessAt: observedAt,
      networkRetries: retry.used,
    }
  } catch (error) {
    const consecutiveFailures = (previous.lastError?.consecutiveFailures ?? 0) + 1
    const record = describeSyncError(error)
    const failed: GooglePlaySnapshot = {
      ...previous,
      lastAttemptAt: observedAt,
      lastError: { at: observedAt, ...record, consecutiveFailures },
    }
    try {
      await writeGooglePlaySnapshot(kv, listing, failed)
    } catch {
      // 不遮蔽原始异常。
    }
    if (consecutiveFailures >= 2) {
      console.error(`[alert] Google Play ${listing.id} 连续 ${consecutiveFailures} 次同步失败（${record.code}）`)
    }
    await appendUpdateLog(kv, listing, {
      dimension: 'googleplay',
      at: observedAt,
      ok: false,
      scope: '月度报表',
      summary: '同步失败',
      error: record,
    })
    throw error
  }
}

export function toGooglePlayListingStats(
  listing: ListingConfig,
  snapshot: GooglePlaySnapshot,
): GooglePlayListingStats {
  const { packageName } = googlePlayParts(listing)
  return {
    id: listing.id,
    provider: listing.provider,
    label: listing.label,
    statsFrom: listing.statsFrom,
    ...(listing.storeUrl === undefined ? {} : { storeUrl: listing.storeUrl }),
    packageName,
    days: snapshot.days.filter((day) => day.date >= listing.statsFrom),
    deviceDays: snapshot.deviceDays.filter((day) => day.date >= listing.statsFrom),
    reviews: snapshot.reviews,
    ratings: snapshot.ratings.filter((day) => day.date >= listing.statsFrom),
    lastAttemptAt: snapshot.lastAttemptAt,
    lastSuccessAt: snapshot.lastSuccessAt,
    lastError: snapshot.lastError,
  }
}

/**
 * 首页按日趋势使用的统一形状。
 * Google Play 的 Install events → 首页的“新增”
 * Update events → 首页的“更新”
 * total = installs + updates。
 */
export function googlePlayListingSnapshot(
  listing: ListingConfig,
  snapshot: GooglePlaySnapshot,
): ListingSnapshot {
  const days: Record<string, DailyDownloadCounts> = {}
  for (const day of snapshot.days) {
    if (day.date < listing.statsFrom) continue
    days[day.date] = {
      date: day.date,
      newDownloads: day.installs,
      updateDownloads: day.updates,
      totalDownloads: day.installs + day.updates,
    }
  }
  return {
    schemaVersion: 1,
    listingId: listing.id,
    days,
    lastAttemptAt: snapshot.lastAttemptAt,
    lastSuccessAt: snapshot.lastSuccessAt,
    lastRange: null,
    lastError: snapshot.lastError,
    updatedAt: snapshot.lastSuccessAt,
  }
}

/**
 * Google Play 的设备报表是每日数据，机型/设备页使用与华为相同的窗口键，
 * 但每个来源按自己的最新报告日计算窗口，不能和华为共用同一个 from/to。
 */
export function googlePlayDeviceSnapshots(
  listing: ListingConfig,
  snapshot: GooglePlaySnapshot,
): PublicDeviceSnapshot[] {
  const days = snapshot.days
    .filter((day) => day.date >= listing.statsFrom)
    .sort((left, right) => left.date.localeCompare(right.date))
  if (days.length === 0) return []
  const latest = (days.at(-1) as GooglePlayDay).date
  const earliest = (days[0] as GooglePlayDay).date
  const definitions: Array<{ key: string; label: string; days: number | null }> = [
    { key: '7d', label: '近 7 天', days: 7 },
    { key: '30d', label: '近 30 天', days: 30 },
    { key: '90d', label: '近 90 天', days: 90 },
    { key: '365d', label: '近 365 天', days: 365 },
    { key: 'all', label: '全部已同步', days: null },
  ]
  return definitions.map((definition) => {
    const from = definition.days === null
      ? earliest
      : (addDays(latest, -(definition.days - 1)) < earliest
          ? earliest
          : addDays(latest, -(definition.days - 1)))
    return googlePlayDeviceSnapshotForRange(
      listing,
      snapshot,
      from,
      latest,
      definition.key,
      definition.label,
    )
  })
}

export function googlePlayDeviceSnapshotForRange(
  listing: ListingConfig,
  snapshot: GooglePlaySnapshot,
  from: string,
  to: string,
  key = 'selected',
  label = '所选日期范围',
): PublicDeviceSnapshot {
  const rowsByDevice = new Map<string, DeviceModelRow>()
  for (const deviceDay of snapshot.deviceDays) {
    if (deviceDay.date < listing.statsFrom || deviceDay.date < from || deviceDay.date > to) continue
    const row = rowsByDevice.get(deviceDay.device) ?? {
      deviceName: deviceDay.device,
      newDownloads: 0,
      updateDownloads: 0,
      totalDownloads: 0,
    }
    row.newDownloads += deviceDay.installs
    row.updateDownloads += deviceDay.updates
    row.totalDownloads += deviceDay.installs + deviceDay.updates
    rowsByDevice.set(deviceDay.device, row)
  }
  const rows = [...rowsByDevice.values()].sort(
    (left, right) =>
      right.totalDownloads - left.totalDownloads ||
      left.deviceName.localeCompare(right.deviceName),
  )
  return {
    key,
    label,
    from,
    to,
    rows,
    fetchedAt: snapshot.lastSuccessAt ?? '',
    totals: {
      newDownloads: rows.reduce((sum, row) => sum + row.newDownloads, 0),
      updateDownloads: rows.reduce((sum, row) => sum + row.updateDownloads, 0),
      totalDownloads: rows.reduce((sum, row) => sum + row.totalDownloads, 0),
    },
  }
}

export async function buildGooglePlayResponse(
  config: AppsConfig,
  appId: string,
  kv: KVStore,
  now: Date,
): Promise<GooglePlayResponse> {
  const app = findApp(appId, config)
  if (app === undefined) throw new AppError('app_not_found', '没有找到该 APP', 404)
  const listings = await Promise.all(
    app.listings
      .filter((listing) => listing.provider === 'google-play')
      .map(async (listing) =>
        toGooglePlayListingStats(listing, await readGooglePlaySnapshot(kv, listing)),
      ),
  )
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    app: toPublicApp(app),
    listings,
  }
}
