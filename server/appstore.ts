import type {
  AppStoreDay,
  AppStoreDeviceDay,
  AppStoreListingStats,
  AppStoreResponse,
  AppStoreReview,
  AppStoreSnapshot,
  AppsConfig,
  DeviceModelRow,
  ListingConfig,
  ListingSnapshot,
  PublicDeviceSnapshot,
} from '../shared/types'
import { addDays, eachDay, inclusiveDays, normalizeYmd, utcDateOf } from '../shared/dates'
import { AppError } from '../shared/errors'
import { appStoreCredentialEnvName, findApp, safeId, toPublicApp } from './config'
import { fetchWithTimeout } from './http'
import type { KVStore } from './kv'
import { MAX_SNAPSHOT_BYTES } from './store'
import { describeSyncError } from './sync'
import { appendUpdateLog } from './update-log'
import { parseCsv } from './googleplay'

export const APP_STORE_CONNECT_API_BASE = 'https://api.appstoreconnect.apple.com'
export const APP_STORE_ANALYTICS_REPORT_NAME = 'App Downloads Standard'
export const APP_STORE_ANALYTICS_GRANULARITY = 'DAILY'
export const APP_STORE_RETRY_DELAYS_MS = [1000, 3000] as const

const APP_STORE_TIMEOUT_MS = 30_000
const SALES_REPORT_BATCH_SIZE = 4
const MAX_ANALYTICS_PAGES = 100
const MAX_REVIEW_PAGES = 100
const REVIEW_PAGE_SIZE = 200
const ANALYTICS_PAGE_SIZE = 200

export interface AppStoreConnectCredential {
  issuerId: string
  keyId: string
  privateKey: string
}

export class AppStoreReportError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'AppStoreReportError'
    this.code = code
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

export function parseAppStoreCredential(raw: string): AppStoreConnectCredential {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('App Store Connect API 密钥不是合法 JSON')
  }
  if (!isRecord(value)) throw new Error('App Store Connect API 密钥必须是一个 JSON 对象')
  const issuerId = value.issuerId
  const keyId = value.keyId
  const privateKey = value.privateKey
  if (typeof issuerId !== 'string' || issuerId.trim() === '') {
    throw new Error('App Store Connect API 密钥缺少 issuerId')
  }
  if (typeof keyId !== 'string' || keyId.trim() === '') {
    throw new Error('App Store Connect API 密钥缺少 keyId')
  }
  if (typeof privateKey !== 'string' || privateKey.trim() === '') {
    throw new Error('App Store Connect API 密钥缺少 privateKey')
  }
  return {
    issuerId: issuerId.trim(),
    keyId: keyId.trim(),
    privateKey: normalizePem(privateKey),
  }
}

export function resolveAppStoreCredential(
  env: Record<string, string | undefined>,
  reference: string | undefined,
): AppStoreConnectCredential {
  if (reference === undefined) {
    throw new AppError('app_store_credential_not_configured', 'iOS App Store 渠道未配置 credential 引用', 503)
  }
  const envName = appStoreCredentialEnvName(reference)
  const raw = env[envName]
  if (raw === undefined || raw === '') {
    throw new AppError('app_store_credential_not_configured', `App Store Connect API 凭证未配置：${envName}`, 503)
  }
  try {
    return parseAppStoreCredential(raw)
  } catch (error) {
    throw new AppError(
      'app_store_credential_invalid',
      `App Store Connect API 凭证不可用：${error instanceof Error ? error.message : '格式无效'}`,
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
    throw new Error('App Store Connect 私钥必须是 PKCS#8 PEM（-----BEGIN PRIVATE KEY-----）')
  }
  const binary = atob((match[1] as string).replace(/\s+/g, ''))
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** 生成 App Store Connect API 的 ES256 JWT；Apple 限制有效期最长 20 分钟。 */
export async function signAppStoreJwt(
  credential: AppStoreConnectCredential,
  nowSeconds: number,
): Promise<string> {
  try {
    const key = await crypto.subtle.importKey(
      'pkcs8',
      decodePkcs8Pem(credential.privateKey),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    )
    const header = { alg: 'ES256', kid: credential.keyId, typ: 'JWT' }
    const claims = {
      iss: credential.issuerId,
      iat: nowSeconds,
      exp: nowSeconds + 900,
      aud: 'appstoreconnect-v1',
    }
    const input = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      new TextEncoder().encode(input),
    )
    return `${input}.${bytesToBase64Url(new Uint8Array(signature))}`
  } catch (error) {
    throw new AppStoreReportError(
      'app_store_auth_failed',
      `App Store Connect API 密钥签名失败：${error instanceof Error ? error.message : '格式无效'}`,
    )
  }
}

interface AppStoreNetworkRetryState {
  delaysMs: readonly number[]
  used: number
}

interface AppStoreRequestContext {
  token: string
  fetchImpl: typeof fetch
  baseUrl: string
  timeoutMs: number
  retry: AppStoreNetworkRetryState
}

function wait(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function retryNote(retry: AppStoreNetworkRetryState): string {
  return retry.used === 0 ? '' : `；本次同步已自动重试 ${retry.used} 次`
}

async function fetchAppStoreWithRetry(
  context: AppStoreRequestContext,
  input: URL,
  init: Omit<RequestInit, 'signal'>,
  label: string,
): Promise<Response> {
  for (;;) {
    try {
      return await fetchWithTimeout(context.fetchImpl, input, init, context.timeoutMs)
    } catch (error) {
      const delay = context.retry.delaysMs[context.retry.used]
      if (delay === undefined) throw error
      context.retry.used += 1
      console.warn(`iOS App Store ${label} 网络请求失败，${delay}ms 后自动重试（${context.retry.used}/${context.retry.delaysMs.length}）`)
      await wait(delay)
    }
  }
}

function appStoreParts(listing: ListingConfig): {
  appleId: string
  vendorNumber: string
  sku: string
} {
  if (listing.provider !== 'ios-app-store') {
    throw new AppError('unsupported_provider', '该渠道不是 iOS App Store 渠道', 400)
  }
  if (typeof listing.appId !== 'string' || !/^\d{6,12}$/.test(listing.appId)) {
    throw new AppError('invalid_app_id', 'iOS App Store 渠道缺少有效的数字 Apple ID', 400)
  }
  if (typeof listing.vendorNumber !== 'string' || listing.vendorNumber === '') {
    throw new AppError('invalid_vendor_number', 'iOS App Store 渠道缺少 vendorNumber', 400)
  }
  if (typeof listing.sku !== 'string' || listing.sku === '') {
    throw new AppError('invalid_sku', 'iOS App Store 渠道缺少 sku', 400)
  }
  return { appleId: listing.appId, vendorNumber: listing.vendorNumber, sku: listing.sku }
}

function appleErrorDetail(body: unknown): string {
  if (!isRecord(body) || !Array.isArray(body.errors)) return ''
  const first = body.errors[0]
  if (!isRecord(first)) return ''
  return typeof first.detail === 'string'
    ? first.detail.slice(0, 240)
    : typeof first.title === 'string'
      ? first.title.slice(0, 160)
      : ''
}

async function fetchAppleJson(
  context: AppStoreRequestContext,
  pathOrUrl: string,
  label: string,
): Promise<unknown> {
  const url = new URL(pathOrUrl, `${context.baseUrl}/`)
  let response: Response
  try {
    response = await fetchAppStoreWithRetry(
      context,
      url,
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${context.token}`,
        },
      },
      label,
    )
  } catch {
    throw new AppStoreReportError('app_store_network_error', `${label}失败（网络错误或超时${retryNote(context.retry)}）`)
  }
  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    // 下方统一处理非 JSON 响应。
  }
  if (!response.ok) {
    const detail = appleErrorDetail(body)
    throw new AppStoreReportError(
      'app_store_api_error',
      `${label}失败（HTTP ${response.status}）${detail === '' ? '' : `：${detail}`}`,
    )
  }
  if (body === null) throw new AppStoreReportError('app_store_api_error', `${label}没有返回合法 JSON`)
  return body
}

async function fetchApplePages(
  context: AppStoreRequestContext,
  firstPath: string,
  label: string,
  maxPages = MAX_ANALYTICS_PAGES,
): Promise<unknown[]> {
  const items: unknown[] = []
  const seen = new Set<string>()
  let next: string | null = firstPath
  for (let page = 0; page < maxPages && next !== null; page += 1) {
    if (seen.has(next)) throw new AppStoreReportError('app_store_paging_error', `${label}分页出现循环`)
    seen.add(next)
    const body = await fetchAppleJson(context, next, label)
    if (!isRecord(body) || !Array.isArray(body.data)) {
      throw new AppStoreReportError('app_store_schema_changed', `${label}的分页结构异常`)
    }
    items.push(...body.data)
    const links = isRecord(body.links) ? body.links : null
    const linkNext = links !== null && typeof links.next === 'string' ? links.next : null
    next = linkNext
  }
  if (next !== null) {
    throw new AppStoreReportError('app_store_paging_limit', `${label}分页数量超过上限`)
  }
  return items
}

function tableRows(text: string, delimiter = ','): {
  header: string[]
  rows: Array<Record<string, string>>
} {
  const rows = parseCsv(text, delimiter)
  if (rows.length === 0) return { header: [], rows: [] }
  const header = (rows[0] as string[]).map((value) => value.trim())
  return {
    header,
    rows: rows.slice(1).map((row) => {
      const object: Record<string, string> = {}
      for (let index = 0; index < header.length; index += 1) {
        object[header[index] as string] = (row[index] ?? '').trim()
      }
      return object
    }),
  }
}

function requiredColumn(header: string[], column: string, reportName: string): number {
  const index = header.indexOf(column)
  if (index < 0) {
    throw new AppStoreReportError('app_store_schema_changed', `${reportName} 缺少列：${column}`)
  }
  return index
}

function integerCell(raw: string, reportName: string, column: string, allowNegative = false): number {
  const value = Number(raw.replaceAll(',', ''))
  if (raw === '' || !Number.isSafeInteger(value) || (!allowNegative && value < 0)) {
    throw new AppStoreReportError(
      'app_store_schema_changed',
      `${reportName} 的 ${column} 不是${allowNegative ? '' : '非负'}整数`,
    )
  }
  return value
}

export interface AppStoreSalesCounts {
  firstDownloads: number
  redownloads: number
  updateDownloads: number
}

/** 解析 Sales and Trends DAILY / SUMMARY 的 TSV，只统计指定 SKU 的 App 单位。 */
export function parseAppStoreSalesReport(text: string, sku: string): AppStoreSalesCounts {
  const { header, rows } = tableRows(text, '\t')
  if (header.length === 0) return { firstDownloads: 0, redownloads: 0, updateDownloads: 0 }
  requiredColumn(header, 'SKU', 'Sales Report')
  requiredColumn(header, 'Product Type Identifier', 'Sales Report')
  requiredColumn(header, 'Units', 'Sales Report')
  let firstDownloads = 0
  let redownloads = 0
  let updateDownloads = 0
  for (const row of rows) {
    if (row.SKU !== sku) continue
    const identifier = (row['Product Type Identifier'] ?? '').toUpperCase()
    // Apple 的 Sales 日报会用负 Units 表示退款/冲销，需要按净额累加。
    const units = integerCell(row.Units ?? '', 'Sales Report', 'Units', true)
    if (/^1[FT]?$/.test(identifier)) firstDownloads += units
    else if (/^3[FT]?$/.test(identifier)) redownloads += units
    else if (/^7[FT]?$/.test(identifier)) updateDownloads += units
  }
  return { firstDownloads, redownloads, updateDownloads }
}

/**
 * Sales 日报的 Device 字段只有设备类别（例如 iPhone、Desktop）。
 * 在 App Analytics 报告尚未生成时，用它作为机型 / 设备页的临时回退数据。
 */
export function parseAppStoreSalesDeviceReport(
  text: string,
  sku: string,
  date: string,
): AppStoreDeviceDay[] {
  const { header, rows } = tableRows(text, '\t')
  if (header.length === 0) return []
  requiredColumn(header, 'SKU', 'Sales Report')
  requiredColumn(header, 'Product Type Identifier', 'Sales Report')
  requiredColumn(header, 'Units', 'Sales Report')
  requiredColumn(header, 'Device', 'Sales Report')
  const byDevice = new Map<string, AppStoreDeviceDay>()
  for (const row of rows) {
    if (row.SKU !== sku) continue
    const identifier = (row['Product Type Identifier'] ?? '').toUpperCase()
    const units = integerCell(row.Units ?? '', 'Sales Report', 'Units', true)
    const device = (row.Device ?? '').trim() || '未知设备'
    const current = byDevice.get(device) ?? {
      date,
      device,
      newDownloads: 0,
      updateDownloads: 0,
      totalDownloads: 0,
    }
    if (/^[13][FT]?$/.test(identifier)) current.newDownloads += units
    else if (/^7[FT]?$/.test(identifier)) current.updateDownloads += units
    else continue
    current.totalDownloads = current.newDownloads + current.updateDownloads
    byDevice.set(device, current)
  }
  return [...byDevice.values()]
}

function appStoreDay(
  date: string,
  counts: AppStoreSalesCounts,
): AppStoreDay {
  const newDownloads = counts.firstDownloads + counts.redownloads
  return {
    date,
    firstDownloads: counts.firstDownloads,
    redownloads: counts.redownloads,
    newDownloads,
    updateDownloads: counts.updateDownloads,
    totalDownloads: newDownloads + counts.updateDownloads,
  }
}

async function decodeMaybeGzip(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Response(bytes).body
    if (stream === null) throw new AppStoreReportError('app_store_report_error', '无法读取压缩报表内容')
    try {
      return await new Response(stream.pipeThrough(new DecompressionStream('gzip'))).text()
    } catch {
      throw new AppStoreReportError('app_store_report_error', 'Apple 报表 gzip 解压失败')
    }
  }
  return new TextDecoder().decode(bytes).replace(/^\uFEFF/, '')
}

function salesReportUrl(
  context: AppStoreRequestContext,
  listing: ListingConfig,
  date: string,
): URL {
  const { vendorNumber } = appStoreParts(listing)
  const url = new URL('/v1/salesReports', `${context.baseUrl}/`)
  url.searchParams.set('filter[frequency]', 'DAILY')
  url.searchParams.set('filter[reportSubType]', 'SUMMARY')
  url.searchParams.set('filter[reportType]', 'SALES')
  url.searchParams.set('filter[vendorNumber]', vendorNumber)
  url.searchParams.set('filter[version]', '1_0')
  url.searchParams.set('filter[reportDate]', date)
  return url
}

async function fetchAppStoreSalesDay(
  context: AppStoreRequestContext,
  listing: ListingConfig,
  date: string,
): Promise<{ day: AppStoreDay; devices: AppStoreDeviceDay[] } | null> {
  const { sku } = appStoreParts(listing)
  const url = salesReportUrl(context, listing, date)
  let response: Response
  try {
    response = await fetchAppStoreWithRetry(
      context,
      url,
      {
        headers: {
          Accept: 'application/a-gzip',
          Authorization: `Bearer ${context.token}`,
        },
      },
      '读取 Sales and Trends 日报',
    )
  } catch {
    throw new AppStoreReportError('app_store_network_error', `读取 Sales and Trends 日报失败（网络错误或超时${retryNote(context.retry)}）`)
  }
  if (response.status === 404) {
    await response.arrayBuffer()
    return null
  }
  if (!response.ok) {
    const text = await response.text()
    let body: unknown = null
    try {
      body = JSON.parse(text)
    } catch {
      // 非 JSON 错误页只需保留 HTTP 状态。
    }
    const detail = appleErrorDetail(body)
    throw new AppStoreReportError(
      'app_store_sales_error',
      `读取 Sales and Trends 日报失败（HTTP ${response.status}）${detail === '' ? '' : `：${detail}`}`,
    )
  }
  const text = await decodeMaybeGzip(new Uint8Array(await response.arrayBuffer()))
  const counts = parseAppStoreSalesReport(text, sku)
  return {
    day: appStoreDay(date, counts),
    devices: parseAppStoreSalesDeviceReport(text, sku, date),
  }
}

async function fetchAppStoreSalesDays(
  context: AppStoreRequestContext,
  listing: ListingConfig,
  from: string,
  to: string,
): Promise<{ days: AppStoreDay[]; devices: AppStoreDeviceDay[] }> {
  const dates = eachDay(from, to)
  const fetchedDays: AppStoreDay[] = []
  const fetchedDevices: AppStoreDeviceDay[] = []
  for (let index = 0; index < dates.length; index += SALES_REPORT_BATCH_SIZE) {
    const batch = await Promise.all(
      dates.slice(index, index + SALES_REPORT_BATCH_SIZE).map(async (date) => ({
        date,
        day: await fetchAppStoreSalesDay(context, listing, date),
      })),
    )
    for (const item of batch) {
      if (item.day === null) continue
      fetchedDays.push(item.day.day)
      fetchedDevices.push(...item.day.devices)
    }
  }
  return { days: fetchedDays, devices: fetchedDevices }
}

function analyticsDownloadClass(value: string): 'new' | 'update' | null {
  const normalized = value.trim().toLowerCase().replaceAll('\u2011', '-').replace(/\s+/g, ' ')
  if (normalized === 'first-time download' || normalized === 'first time download' || normalized === 'redownload') {
    return 'new'
  }
  if (normalized === 'manual update' || normalized === 'auto-update' || normalized === 'auto update') {
    return 'update'
  }
  return null
}

/**
 * App Store Connect App Analytics「App Downloads」的 TSV / CSV。
 * 同一个日期可能在多个实例中出现，由调用方按 processingDate 覆盖旧值，避免重复累加。
 */
export function parseAppStoreAnalyticsReport(
  text: string,
  appleId: string,
  statsFrom: string,
): AppStoreDeviceDay[] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ''
  const delimiter = firstLine.includes('\t') ? '\t' : ','
  const { header, rows } = tableRows(text, delimiter)
  if (header.length === 0) return []
  requiredColumn(header, 'Date', 'App Downloads')
  requiredColumn(header, 'App Apple Identifier', 'App Downloads')
  requiredColumn(header, 'Download Type', 'App Downloads')
  requiredColumn(header, 'Device', 'App Downloads')
  requiredColumn(header, 'Counts', 'App Downloads')
  const byDevice = new Map<string, AppStoreDeviceDay>()
  for (const row of rows) {
    if ((row['App Apple Identifier'] ?? '').trim() !== appleId) continue
    const date = normalizeYmd((row.Date ?? '').slice(0, 10))
    if (date === null || date < statsFrom) continue
    const kind = analyticsDownloadClass(row['Download Type'] ?? '')
    if (kind === null) continue
    const count = integerCell(row.Counts ?? '', 'App Downloads', 'Counts')
    const device = (row.Device ?? '').trim() || '未知设备'
    const key = `${date}|${device}`
    const current = byDevice.get(key) ?? {
      date,
      device,
      newDownloads: 0,
      updateDownloads: 0,
      totalDownloads: 0,
    }
    if (kind === 'new') current.newDownloads += count
    else current.updateDownloads += count
    current.totalDownloads = current.newDownloads + current.updateDownloads
    byDevice.set(key, current)
  }
  return [...byDevice.values()]
}

function replaceDeviceDates(
  deviceDays: Record<string, AppStoreDeviceDay>,
  rows: AppStoreDeviceDay[],
): Record<string, AppStoreDeviceDay> {
  const dates = new Set(rows.map((row) => row.date))
  const next: Record<string, AppStoreDeviceDay> = {}
  for (const [key, value] of Object.entries(deviceDays)) {
    if (!dates.has(value.date)) next[key] = value
  }
  for (const row of rows) next[`${row.date}|${row.device}`] = row
  return next
}

interface AnalyticsFetchState {
  deviceDays: Record<string, AppStoreDeviceDay>
  processedThrough: string | null
  instances: number
}

function analyticsProcessingDate(value: unknown): string | null {
  if (!isRecord(value) || typeof value.processingDate !== 'string') return null
  return normalizeYmd(value.processingDate)
}

async function fetchAppStoreAnalytics(
  context: AppStoreRequestContext,
  listing: ListingConfig,
  previous: Pick<AppStoreSnapshot, 'deviceDays' | 'analyticsProcessedThrough'>,
): Promise<AnalyticsFetchState> {
  const { appleId } = appStoreParts(listing)
  const requests = await fetchApplePages(
    context,
    `/v1/apps/${encodeURIComponent(appleId)}/analyticsReportRequests?limit=50`,
    '读取 App Analytics 报告请求',
  )
  const reportIds: string[] = []
  for (const request of requests) {
    if (!isRecord(request) || typeof request.id !== 'string') continue
    const reports = await fetchApplePages(
      context,
      `/v1/analyticsReportRequests/${encodeURIComponent(request.id)}/reports?limit=${ANALYTICS_PAGE_SIZE}`,
      '读取 App Analytics 报表目录',
    )
    for (const report of reports) {
      if (!isRecord(report) || typeof report.id !== 'string' || !isRecord(report.attributes)) continue
      if (report.attributes.name === APP_STORE_ANALYTICS_REPORT_NAME) reportIds.push(report.id)
    }
  }

  const instances: Array<{ id: string; processingDate: string }> = []
  for (const reportId of reportIds) {
    const raw = await fetchApplePages(
      context,
      `/v1/analyticsReports/${encodeURIComponent(reportId)}/instances?filter%5Bgranularity%5D=${APP_STORE_ANALYTICS_GRANULARITY}&limit=${ANALYTICS_PAGE_SIZE}`,
      '读取 App Analytics 报表实例',
    )
    for (const item of raw) {
      if (!isRecord(item) || typeof item.id !== 'string' || !isRecord(item.attributes)) continue
      const processingDate = analyticsProcessingDate(item.attributes)
      if (processingDate === null) {
        throw new AppStoreReportError('app_store_schema_changed', 'App Analytics 报表实例缺少 processingDate')
      }
      if (
        previous.analyticsProcessedThrough !== null &&
        processingDate <= previous.analyticsProcessedThrough
      ) {
        continue
      }
      instances.push({ id: item.id, processingDate })
    }
  }

  const sorted = instances.sort(
    (left, right) =>
      left.processingDate.localeCompare(right.processingDate) || left.id.localeCompare(right.id),
  )
  let deviceDays = { ...previous.deviceDays }
  let processedThrough = previous.analyticsProcessedThrough
  for (const instance of sorted) {
    const segments = await fetchApplePages(
      context,
      `/v1/analyticsReportInstances/${encodeURIComponent(instance.id)}/segments?limit=${ANALYTICS_PAGE_SIZE}`,
      '读取 App Analytics 报表片段',
    )
    const combined = new Map<string, AppStoreDeviceDay>()
    for (const segment of segments) {
      if (!isRecord(segment) || !isRecord(segment.attributes)) continue
      const segmentUrl = segment.attributes.url
      if (typeof segmentUrl !== 'string' || segmentUrl === '') continue
      let response: Response
      try {
        response = await fetchAppStoreWithRetry(
          context,
          new URL(segmentUrl),
          { headers: { Accept: '*/*' } },
          '下载 App Analytics 报表片段',
        )
      } catch {
        throw new AppStoreReportError('app_store_network_error', `下载 App Analytics 报表片段失败（网络错误或超时${retryNote(context.retry)}）`)
      }
      if (!response.ok) {
        throw new AppStoreReportError(
          'app_store_analytics_error',
          `下载 App Analytics 报表片段失败（HTTP ${response.status}）`,
        )
      }
      const text = await decodeMaybeGzip(new Uint8Array(await response.arrayBuffer()))
      for (const row of parseAppStoreAnalyticsReport(text, appleId, listing.statsFrom)) {
        const key = `${row.date}|${row.device}`
        const current = combined.get(key) ?? {
          date: row.date,
          device: row.device,
          newDownloads: 0,
          updateDownloads: 0,
          totalDownloads: 0,
        }
        current.newDownloads += row.newDownloads
        current.updateDownloads += row.updateDownloads
        current.totalDownloads = current.newDownloads + current.updateDownloads
        combined.set(key, current)
      }
    }
    deviceDays = replaceDeviceDates(deviceDays, [...combined.values()])
    if (processedThrough === null || instance.processingDate > processedThrough) {
      processedThrough = instance.processingDate
    }
  }
  return { deviceDays, processedThrough, instances: sorted.length }
}

function appleTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || value === '') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function appleReview(
  item: unknown,
  included: Map<string, Record<string, unknown>>,
): AppStoreReview | null {
  if (!isRecord(item) || typeof item.id !== 'string' || !isRecord(item.attributes)) return null
  const attributes = item.attributes
  const rating = attributes.rating
  const submittedAt = appleTimestamp(attributes.createdDate)
  if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5 || submittedAt === null) {
    return null
  }
  let developerReply: string | null = null
  let developerReplyAt: number | null = null
  if (isRecord(item.relationships) && isRecord(item.relationships.response)) {
    const responseData = item.relationships.response.data
    if (isRecord(responseData) && typeof responseData.id === 'string') {
      const response = included.get(`customerReviewResponses:${responseData.id}`)
      if (response !== undefined && isRecord(response.attributes)) {
        const body = response.attributes.responseBody
        if (typeof body === 'string' && body !== '') {
          developerReply = body
          developerReplyAt = appleTimestamp(response.attributes.lastModifiedDate)
        }
      }
    }
  }
  return {
    id: item.id,
    rating,
    title: typeof attributes.title === 'string' ? attributes.title : '',
    text: typeof attributes.body === 'string' ? attributes.body : '',
    territory: typeof attributes.territory === 'string' ? attributes.territory : '',
    submittedAt,
    developerReply,
    developerReplyAt,
  }
}

async function fetchAppStoreReviews(
  context: AppStoreRequestContext,
  listing: ListingConfig,
): Promise<AppStoreReview[]> {
  const { appleId } = appStoreParts(listing)
  const query = new URLSearchParams({
    limit: String(REVIEW_PAGE_SIZE),
    sort: '-createdDate',
    include: 'response',
  })
  const reviews = new Map<string, AppStoreReview>()
  let next: string | null = `/v1/apps/${encodeURIComponent(appleId)}/customerReviews?${query.toString()}`
  const seen = new Set<string>()
  for (let page = 0; page < MAX_REVIEW_PAGES && next !== null; page += 1) {
    if (seen.has(next)) throw new AppStoreReportError('app_store_paging_error', '客户评论分页出现循环')
    seen.add(next)
    const body = await fetchAppleJson(context, next, '读取 App Store 客户评论')
    if (!isRecord(body) || !Array.isArray(body.data)) {
      throw new AppStoreReportError('app_store_schema_changed', 'App Store 客户评论的结构异常')
    }
    const included = new Map<string, Record<string, unknown>>()
    if (Array.isArray(body.included)) {
      for (const resource of body.included) {
        if (isRecord(resource) && typeof resource.type === 'string' && typeof resource.id === 'string') {
          included.set(`${resource.type}:${resource.id}`, resource)
        }
      }
    }
    for (const item of body.data) {
      const review = appleReview(item, included)
      if (review !== null) reviews.set(review.id, review)
    }
    const links = isRecord(body.links) ? body.links : null
    next = links !== null && typeof links.next === 'string' ? links.next : null
  }
  if (next !== null) {
    throw new AppStoreReportError('app_store_paging_limit', 'App Store 客户评论分页超过上限')
  }
  return [...reviews.values()].sort((left, right) => right.submittedAt - left.submittedAt)
}

export function appStoreSnapshotKey(listingId: string): string {
  return `dlstats_v1_${safeId(listingId)}_appstore`
}

function emptyAppStoreSnapshot(listing: ListingConfig): AppStoreSnapshot {
  const { appleId } = appStoreParts(listing)
  return {
    schemaVersion: 1,
    listingId: listing.id,
    appleId,
    days: {},
    deviceDays: {},
    reviews: [],
    analyticsProcessedThrough: null,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
    updatedAt: null,
  }
}

function validateAppStoreSnapshot(value: unknown, listing: ListingConfig): AppStoreSnapshot {
  if (!isRecord(value)) throw new AppError('storage_corrupt', 'KV 中的 iOS App Store 数据格式无效', 500)
  const snapshot = value as unknown as AppStoreSnapshot
  if (
    snapshot.schemaVersion !== 1 ||
    snapshot.listingId !== listing.id ||
    snapshot.appleId !== listing.appId ||
    !isRecord(snapshot.days) ||
    !isRecord(snapshot.deviceDays) ||
    !Array.isArray(snapshot.reviews) ||
    (snapshot.analyticsProcessedThrough !== null && typeof snapshot.analyticsProcessedThrough !== 'string')
  ) {
    throw new AppError('storage_corrupt', 'KV 中的 iOS App Store 数据版本或归属不匹配', 500)
  }
  for (const [date, day] of Object.entries(snapshot.days)) {
    if (
      !isRecord(day) ||
      day.date !== date ||
      typeof day.newDownloads !== 'number' ||
      typeof day.updateDownloads !== 'number' ||
      typeof day.totalDownloads !== 'number' ||
      day.totalDownloads !== day.newDownloads + day.updateDownloads
    ) {
      throw new AppError('storage_corrupt', 'KV 中的 iOS App Store 每日数据格式无效', 500)
    }
  }
  for (const [key, day] of Object.entries(snapshot.deviceDays)) {
    if (
      !isRecord(day) ||
      key !== `${day.date}|${day.device}` ||
      typeof day.newDownloads !== 'number' ||
      typeof day.updateDownloads !== 'number' ||
      typeof day.totalDownloads !== 'number' ||
      day.totalDownloads !== day.newDownloads + day.updateDownloads
    ) {
      throw new AppError('storage_corrupt', 'KV 中的 iOS App Store 设备数据格式无效', 500)
    }
  }
  return snapshot
}

export async function readAppStoreSnapshot(
  kv: KVStore,
  listing: ListingConfig,
): Promise<AppStoreSnapshot> {
  const raw = await kv.get(appStoreSnapshotKey(listing.id))
  if (raw === undefined) return emptyAppStoreSnapshot(listing)
  try {
    return validateAppStoreSnapshot(JSON.parse(raw), listing)
  } catch (error) {
    if (error instanceof AppError) throw error
    throw new AppError('storage_corrupt', 'KV 中的 iOS App Store 数据不是合法 JSON', 500)
  }
}

export async function writeAppStoreSnapshot(
  kv: KVStore,
  listing: ListingConfig,
  snapshot: AppStoreSnapshot,
): Promise<void> {
  const value = JSON.stringify(snapshot)
  if (new TextEncoder().encode(value).byteLength > MAX_SNAPSHOT_BYTES) {
    throw new AppError(
      'storage_value_too_large',
      'iOS App Store 数据接近 ESA KV 单值上限，需要缩小同步范围后才能继续',
      500,
    )
  }
  await kv.put(appStoreSnapshotKey(listing.id), value)
}

export interface SyncAppStoreParams {
  listing: ListingConfig
  kv: KVStore
  credential: AppStoreConnectCredential
  now?: Date
  from?: string
  to?: string
  fetchImpl?: typeof fetch
  baseUrl?: string
  timeoutMs?: number
  retryDelaysMs?: readonly number[]
}

export interface AppStoreSyncResult {
  listingId: string
  appleId: string
  from: string
  to: string
  days: number
  devices: number
  reviews: number
  analyticsPending: boolean
  lastSuccessAt: string
  networkRetries: number
}

function resolveAppStoreWindow(
  listing: ListingConfig,
  from: string | undefined,
  to: string | undefined,
  now: Date,
): { from: string; to: string } {
  if (from !== undefined || to !== undefined) {
    if (from === undefined || to === undefined) {
      throw new AppError('invalid_range', 'from 和 to 必须同时提供，或同时省略', 400)
    }
    const normalizedFrom = normalizeYmd(from)
    const normalizedTo = normalizeYmd(to)
    if (normalizedFrom === null || normalizedTo === null) {
      throw new AppError('invalid_date', 'from 和 to 必须是有效日期', 400)
    }
    if (normalizedFrom > normalizedTo) {
      throw new AppError('invalid_range', '开始日期不能晚于结束日期', 400)
    }
    if (inclusiveDays(normalizedFrom, normalizedTo) > 180) {
      throw new AppError('range_too_large', '单次同步最多 180 天，请拆分日期范围', 400)
    }
    if (normalizedFrom < listing.statsFrom) {
      throw new AppError(
        'range_before_stats_start',
        `该渠道的起始统计日期是 ${listing.statsFrom}，不能同步更早的数据`,
        400,
      )
    }
    return { from: normalizedFrom, to: normalizedTo }
  }
  const naturalTo = addDays(utcDateOf(now), -1)
  if (naturalTo < listing.statsFrom) {
    throw new AppError('range_before_stats_start', `该渠道到 ${listing.statsFrom} 才开始统计`, 400)
  }
  const naturalFrom = addDays(naturalTo, -6)
  return {
    from: naturalFrom < listing.statsFrom ? listing.statsFrom : naturalFrom,
    to: naturalTo,
  }
}

function appStoreDayTotals(days: AppStoreDay[]): {
  newDownloads: number
  updateDownloads: number
  totalDownloads: number
} {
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

/**
 * 拉取 iOS App Store 的 Sales 日报、客户评论和 App Analytics 设备数据。
 * 失败时保留上次成功的数据，并记录公开错误。
 */
export async function syncAppStoreListing(params: SyncAppStoreParams): Promise<AppStoreSyncResult> {
  const { listing, kv, credential } = params
  const now = params.now ?? new Date()
  const nowIso = now.toISOString()
  const { appleId } = appStoreParts(listing)
  const previous = await readAppStoreSnapshot(kv, listing)
  const retry: AppStoreNetworkRetryState = {
    delaysMs: params.retryDelaysMs ?? APP_STORE_RETRY_DELAYS_MS,
    used: 0,
  }
  let range: { from: string; to: string } | undefined
  try {
    range = resolveAppStoreWindow(listing, params.from, params.to, now)
    const context: AppStoreRequestContext = {
      token: await signAppStoreJwt(credential, Math.floor(now.getTime() / 1000)),
      fetchImpl: params.fetchImpl ?? fetch,
      baseUrl: params.baseUrl ?? APP_STORE_CONNECT_API_BASE,
      timeoutMs: params.timeoutMs ?? APP_STORE_TIMEOUT_MS,
      retry,
    }
    const sales = await fetchAppStoreSalesDays(context, listing, range.from, range.to)
    const reviews = await fetchAppStoreReviews(context, listing)
    const analyticsBase = previous.analyticsProcessedThrough === null
      ? { deviceDays: {}, analyticsProcessedThrough: null }
      : previous
    const analytics = await fetchAppStoreAnalytics(context, listing, analyticsBase)
    const fallbackDeviceDays = Object.fromEntries(
      sales.devices.map((row) => [`${row.date}|${row.device}`, row]),
    )
    const deviceDays = analytics.processedThrough === null
      ? fallbackDeviceDays
      : analytics.deviceDays
    const nextDays: Record<string, AppStoreDay> = { ...previous.days }
    for (const day of sales.days) nextDays[day.date] = day
    const next: AppStoreSnapshot = {
      ...previous,
      days: nextDays,
      deviceDays,
      reviews,
      analyticsProcessedThrough: analytics.processedThrough,
      lastAttemptAt: nowIso,
      lastSuccessAt: nowIso,
      lastError: null,
      updatedAt: nowIso,
    }
    await writeAppStoreSnapshot(kv, listing, next)
    const totals = appStoreDayTotals(sales.days)
    const devices = new Set(Object.values(next.deviceDays).map((row) => row.device)).size
    const analyticsPending = analytics.instances === 0 && previous.analyticsProcessedThrough === null
    await appendUpdateLog(kv, listing, {
      dimension: 'appstore',
      at: nowIso,
      ok: true,
      scope: 'Sales 日报 / App Analytics',
      from: range.from,
      to: range.to,
      summary: `${sales.days.length} 个报告日 · 新下载 ${totals.newDownloads} · 更新 ${totals.updateDownloads} · 评论 ${reviews.length} · 设备 ${devices}${analyticsPending ? ' · App Analytics 待生成' : ''}${retry.used > 0 ? ` · 网络重试 ${retry.used} 次` : ''}`,
    })
    return {
      listingId: listing.id,
      appleId,
      from: range.from,
      to: range.to,
      days: sales.days.length,
      devices,
      reviews: reviews.length,
      analyticsPending,
      lastSuccessAt: nowIso,
      networkRetries: retry.used,
    }
  } catch (error) {
    const consecutiveFailures = (previous.lastError?.consecutiveFailures ?? 0) + 1
    const record = describeSyncError(error)
    const failed: AppStoreSnapshot = {
      ...previous,
      lastAttemptAt: nowIso,
      lastError: { at: nowIso, ...record, consecutiveFailures },
      updatedAt: nowIso,
    }
    try {
      await writeAppStoreSnapshot(kv, listing, failed)
    } catch {
      // 不遮蔽原始异常。
    }
    if (consecutiveFailures >= 2) {
      console.error(`[alert] iOS App Store ${listing.id} 连续 ${consecutiveFailures} 次同步失败（${record.code}）`)
    }
    await appendUpdateLog(kv, listing, {
      dimension: 'appstore',
      at: nowIso,
      ok: false,
      scope: 'Sales 日报 / App Analytics',
      ...(range === undefined ? {} : { from: range.from, to: range.to }),
      summary: '同步失败',
      error: record,
    })
    throw error
  }
}

export function appStoreListingSnapshot(
  listing: ListingConfig,
  snapshot: AppStoreSnapshot,
): ListingSnapshot {
  return {
    schemaVersion: 1,
    listingId: listing.id,
    days: snapshot.days,
    lastAttemptAt: snapshot.lastAttemptAt,
    lastSuccessAt: snapshot.lastSuccessAt,
    lastRange: null,
    lastError: snapshot.lastError,
    updatedAt: snapshot.updatedAt,
  }
}

export function toAppStoreListingStats(
  listing: ListingConfig,
  snapshot: AppStoreSnapshot,
): AppStoreListingStats {
  const { appleId } = appStoreParts(listing)
  const days = Object.values(snapshot.days)
    .filter((day) => day.date >= listing.statsFrom)
    .sort((left, right) => left.date.localeCompare(right.date))
  return {
    id: listing.id,
    provider: listing.provider,
    label: listing.label,
    statsFrom: listing.statsFrom,
    ...(listing.storeUrl === undefined ? {} : { storeUrl: listing.storeUrl }),
    appleId,
    days,
    deviceDays: Object.values(snapshot.deviceDays)
      .filter((day) => day.date >= listing.statsFrom)
      .sort((left, right) =>
        left.date.localeCompare(right.date) || left.device.localeCompare(right.device),
      ),
    reviews: snapshot.reviews
      .filter((review) => review.submittedAt >= Date.parse(`${listing.statsFrom}T00:00:00Z`))
      .sort((left, right) => right.submittedAt - left.submittedAt),
    analyticsProcessedThrough: snapshot.analyticsProcessedThrough,
    lastAttemptAt: snapshot.lastAttemptAt,
    lastSuccessAt: snapshot.lastSuccessAt,
    lastError: snapshot.lastError,
    updatedAt: snapshot.updatedAt,
  }
}

/** 机型 / 设备页统一按页面日期范围从每日 Analytics 设备数据汇总。 */
export function appStoreDeviceSnapshotForRange(
  listing: ListingConfig,
  snapshot: AppStoreSnapshot,
  from: string,
  to: string,
  key = 'selected',
  label = '所选日期范围',
): PublicDeviceSnapshot {
  const rowsByDevice = new Map<string, DeviceModelRow>()
  for (const day of Object.values(snapshot.deviceDays)) {
    if (day.date < listing.statsFrom || day.date < from || day.date > to) continue
    const row = rowsByDevice.get(day.device) ?? {
      deviceName: day.device,
      newDownloads: 0,
      updateDownloads: 0,
      totalDownloads: 0,
    }
    row.newDownloads += day.newDownloads
    row.updateDownloads += day.updateDownloads
    row.totalDownloads += day.totalDownloads
    rowsByDevice.set(day.device, row)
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

export function appStoreDeviceSnapshots(
  listing: ListingConfig,
  snapshot: AppStoreSnapshot,
): PublicDeviceSnapshot[] {
  const days = Object.values(snapshot.deviceDays)
    .filter((day) => day.date >= listing.statsFrom)
    .sort((left, right) => left.date.localeCompare(right.date))
  if (days.length === 0) return []
  const latest = (days.at(-1) as AppStoreDeviceDay).date
  const earliest = (days[0] as AppStoreDeviceDay).date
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
    return appStoreDeviceSnapshotForRange(
      listing,
      snapshot,
      from,
      latest,
      definition.key,
      definition.label,
    )
  })
}

export async function buildAppStoreResponse(
  config: AppsConfig,
  appId: string,
  kv: KVStore,
  now: Date,
): Promise<AppStoreResponse> {
  const app = findApp(appId, config)
  if (app === undefined) throw new AppError('app_not_found', '没有找到该 APP', 404)
  const listings = await Promise.all(
    app.listings
      .filter((listing) => listing.provider === 'ios-app-store')
      .map(async (listing) =>
        toAppStoreListingStats(listing, await readAppStoreSnapshot(kv, listing)),
      ),
  )
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    app: toPublicApp(app),
    listings,
  }
}
