import { Buffer } from 'node:buffer'
import { addDays, inclusiveDays, isValidYmd, normalizeYmd, toCompactYmd } from '../shared/dates'
import { AppError } from '../shared/errors'
import {
  parseHuaweiServiceAccount,
  signHuaweiServiceAccountJwt,
  type HuaweiServiceAccount,
} from './jwt'
import type { DailyDownloadCounts, ProviderId } from '../shared/types'

export const HUAWEI_API_BASE = 'https://connect-api.cloud.huawei.com'
export const HUAWEI_REPORT_MAX_DAYS = 180
/**
 * 鸿蒙下载安装报表的可用起点。参考项目实测更早日期会返回全 0 行，
 * 这些 0 不能当作真实下载量。
 */
export const HARMONY_REPORT_MIN_DATE = '2024-08-30'

export const HUAWEI_REPORT_PATHS: Record<'android' | 'harmony', string> = {
  android: '/api/report/distribution-operation-quality/v1/appDownloadExport',
  harmony: '/api/report/harmony-report/v1/harmony/appDownloadAnalysisExport',
}

const CSV_COLUMNS = {
  date: '日期',
  new: '新下载成功次数',
  update: '更新下载成功次数',
  total: '总下载成功次数',
} as const

export class HuaweiReportError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'HuaweiReportError'
    this.code = code
  }
}

export function providerPlatform(provider: ProviderId): 'android' | 'harmony' {
  return provider === 'huawei-harmony' ? 'harmony' : 'android'
}

/** 华为控制台可能展示 C119327635，Reports API 需要纯数字。 */
export function normalizeHuaweiAppId(value: string): string | null {
  const normalized = value.trim().replace(/^C/i, '')
  return /^\d{1,32}$/.test(normalized) ? normalized : null
}

/** CSV 中允许带千分位逗号，例如 "1,234"。 */
function parseCount(value: string, column: string, rowNumber: number): number {
  const text = value.trim().replaceAll(',', '')
  if (!/^\d+$/.test(text)) {
    throw new HuaweiReportError(
      'invalid_report',
      `报表第 ${rowNumber} 行「${column}」不是非负整数`,
    )
  }
  const number = Number(text)
  if (!Number.isSafeInteger(number)) {
    throw new HuaweiReportError(
      'invalid_report',
      `报表第 ${rowNumber} 行「${column}」超出可表示范围`,
    )
  }
  return number
}

/**
 * 华为 CSV 的常用子集解析：支持 BOM、CRLF、跨行字段、双引号转义。
 * 部分机型名中有未转义的引号（如 11.5"S），这里只在字段开头把引号当作引号语法。
 */
export function parseCsv(text: string): string[][] {
  if (typeof text !== 'string') throw new Error('CSV 必须是字符串')
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  const endField = () => {
    row.push(field)
    field = ''
  }
  const endRow = () => {
    endField()
    if (row.length > 1 || row[0] !== '') rows.push(row)
    row = []
  }

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] as string
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          inQuotes = false
        }
      } else {
        field += char
      }
      continue
    }
    if (char === '"') {
      if (field === '') inQuotes = true
      else field += char
    } else if (char === ',') {
      endField()
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && source[index + 1] === '\n') index += 1
      endRow()
    } else {
      field += char
    }
  }
  if (inQuotes) throw new HuaweiReportError('invalid_report', 'CSV 引号未闭合')
  if (field !== '' || row.length > 0) endRow()
  return rows
}

/** 解析华为按日分组的下载安装报表，并校验列、日期、重复行和计数关系。 */
export function parseDownloadReportCsv(text: string): DailyDownloadCounts[] {
  const rows = parseCsv(text)
  if (rows.length === 0) throw new HuaweiReportError('invalid_report', '华为报表为空')
  const header = (rows[0] ?? []).map((name) => name.trim())
  const columnIndex = (name: string) => header.findIndex((item) => item === name)
  const indexes = {
    date: columnIndex(CSV_COLUMNS.date),
    new: columnIndex(CSV_COLUMNS.new),
    update: columnIndex(CSV_COLUMNS.update),
    total: columnIndex(CSV_COLUMNS.total),
  }
  const missing = Object.entries(indexes)
    .filter(([, index]) => index === -1)
    .map(([key]) => CSV_COLUMNS[key as keyof typeof CSV_COLUMNS])
  if (missing.length > 0) {
    throw new HuaweiReportError('report_schema_changed', `华为报表缺少列：${missing.join('、')}`)
  }

  const seen = new Set<string>()
  const result: DailyDownloadCounts[] = []
  for (let offset = 1; offset < rows.length; offset += 1) {
    const row = rows[offset] as string[]
    const rowNumber = offset + 1
    if (row.length !== header.length) {
      throw new HuaweiReportError('invalid_report', `报表第 ${rowNumber} 行列数与表头不一致`)
    }
    const date = normalizeYmd(row[indexes.date])
    if (date === null) {
      throw new HuaweiReportError('invalid_report', `报表第 ${rowNumber} 行日期无效`)
    }
    if (seen.has(date)) {
      throw new HuaweiReportError('invalid_report', `报表存在重复日期 ${date}`)
    }
    seen.add(date)
    const newDownloads = parseCount(row[indexes.new] as string, CSV_COLUMNS.new, rowNumber)
    const updateDownloads = parseCount(row[indexes.update] as string, CSV_COLUMNS.update, rowNumber)
    const totalDownloads = parseCount(row[indexes.total] as string, CSV_COLUMNS.total, rowNumber)
    if (totalDownloads !== newDownloads + updateDownloads) {
      throw new HuaweiReportError(
        'invalid_report',
        `报表 ${date} 的总下载成功次数不等于新下载与更新下载之和`,
      )
    }
    result.push({ date, newDownloads, updateDownloads, totalDownloads })
  }
  return result.sort((left, right) => left.date.localeCompare(right.date))
}

function validReportDateRange(platform: 'android' | 'harmony', from: string, to: string): void {
  if (!isValidYmd(from) || !isValidYmd(to)) {
    throw new AppError('invalid_date', '报表日期无效', 400)
  }
  if (from > to) throw new AppError('invalid_range', '开始日期不能晚于结束日期', 400)
  if (inclusiveDays(from, to) > HUAWEI_REPORT_MAX_DAYS) {
    throw new AppError(
      'range_too_large',
      `华为单次下载安装报表最多查询 ${HUAWEI_REPORT_MAX_DAYS} 天，请拆分日期范围`,
      400,
    )
  }
  if (platform === 'harmony' && from < HARMONY_REPORT_MIN_DATE) {
    throw new AppError(
      'report_min_date',
      `华为鸿蒙下载安装报表仅支持 ${HARMONY_REPORT_MIN_DATE} 及之后的数据`,
      400,
    )
  }
}

function parseAgcResponse(response: Response, text: string, target: string): Record<string, unknown> {
  if (!response.ok) {
    let detail = ''
    try {
      const parsed = JSON.parse(text) as { ret?: { code?: unknown; msg?: unknown } }
      if (parsed.ret?.code !== undefined) {
        detail = `（ret.code=${String(parsed.ret.code)} ${String(parsed.ret.msg ?? '')}）`
      }
    } catch {
      // 失败响应可能不是 JSON；绝不把可能回显的签名 URL 写进错误。
    }
    throw new HuaweiReportError(
      'huawei_api_http_error',
      `华为报表接口请求失败：HTTP ${response.status}${detail} @ ${target}`,
    )
  }
  if (text === '') throw new HuaweiReportError('huawei_api_empty', '华为报表接口返回了空响应')
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new HuaweiReportError('huawei_api_invalid_json', '华为报表接口没有返回合法 JSON')
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new HuaweiReportError('huawei_api_invalid_json', '华为报表接口返回的 JSON 结构异常')
  }
  const result = data as Record<string, unknown>
  const ret = result.ret as { code?: unknown; msg?: unknown } | undefined
  if (ret?.code !== undefined && ret.code !== 0 && ret.code !== '0') {
    throw new HuaweiReportError(
      'huawei_api_error',
      `华为报表接口返回错误：${String(ret.code)} ${String(ret.msg ?? '')}`.trim(),
    )
  }
  return result
}

export interface FetchHuaweiReportParams {
  platform: 'android' | 'harmony'
  appId: string
  from: string
  to: string
  credential: HuaweiServiceAccount
  groupBy?: 'date' | 'deviceName'
  fetchImpl?: typeof fetch
  baseUrl?: string
  nowSeconds?: number
  timeoutMs?: number
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: URL,
  init: Omit<RequestInit, 'signal'>,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 拉取一个 ≤180 天的华为官方下载安装报表 CSV 原文。
 * 华为接口先返回带签名的 fileURL，再下载 CSV；签名地址绝不放进错误信息。
 */
export async function fetchHuaweiReportCsv(
  params: FetchHuaweiReportParams,
): Promise<string> {
  const platform = params.platform
  const groupBy = params.groupBy ?? 'date'
  const appId = normalizeHuaweiAppId(params.appId)
  if (appId === null) throw new AppError('invalid_app_id', '华为 appId 必须是数字或 C 开头的数字', 400)
  const from = normalizeYmd(params.from)
  const to = normalizeYmd(params.to)
  if (from === null || to === null) throw new AppError('invalid_date', '报表日期无效', 400)
  validReportDateRange(platform, from, to)
  if (groupBy === 'deviceName' && platform !== 'harmony') {
    throw new AppError(
      'unsupported_dimension',
      '华为安卓 / HarmonyOS 3.1/4.0 及以下的下载安装报表不支持按机型分组',
      400,
    )
  }

  const fetchImpl = params.fetchImpl ?? fetch
  const baseUrl = (params.baseUrl ?? HUAWEI_API_BASE).replace(/\/+$/, '')
  const timeoutMs = params.timeoutMs ?? 30_000
  const token = await signHuaweiServiceAccountJwt(params.credential, params.nowSeconds)

  const url = new URL(`${baseUrl}${HUAWEI_REPORT_PATHS[platform]}/${appId}`)
  url.searchParams.set('startTime', toCompactYmd(from))
  url.searchParams.set('endTime', toCompactYmd(to))
  if (platform === 'harmony') url.searchParams.set('timeType', 'day')
  url.searchParams.set('groupBy', groupBy)
  url.searchParams.set('language', 'zh-CN')
  url.searchParams.set('exportType', 'CSV')

  let reportUrlResponse: Response
  try {
    reportUrlResponse = await fetchWithTimeout(fetchImpl, url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    }, timeoutMs)
  } catch {
    throw new HuaweiReportError('huawei_api_network_error', '请求华为报表接口失败（网络错误或超时）')
  }
  const reportUrlText = await reportUrlResponse.text()
  const reportData = parseAgcResponse(
    reportUrlResponse,
    reportUrlText,
    `${url.origin}${url.pathname}`,
  )
  if (typeof reportData.fileURL !== 'string' || reportData.fileURL === '') {
    throw new HuaweiReportError('huawei_api_missing_file_url', '华为报表响应中缺少 fileURL')
  }
  let fileUrl: URL
  try {
    fileUrl = new URL(reportData.fileURL)
  } catch {
    throw new HuaweiReportError('huawei_invalid_file_url', '华为报表 fileURL 不是有效地址')
  }
  if (fileUrl.protocol !== 'https:' && fileUrl.protocol !== 'http:') {
    throw new HuaweiReportError('huawei_invalid_file_url', '华为报表 fileURL 使用了不支持的协议')
  }

  let csvResponse: Response
  try {
    csvResponse = await fetchWithTimeout(fetchImpl, fileUrl, {
      method: 'GET',
      headers: { Accept: 'text/csv, text/plain, */*' },
    }, timeoutMs)
  } catch {
    throw new HuaweiReportError('huawei_report_download_failed', '下载华为报表文件失败（网络错误或超时）')
  }
  if (!csvResponse.ok) {
    // 不记录响应体：对象存储的错误页有可能回显带签名的请求地址。
    throw new HuaweiReportError(
      'huawei_report_download_failed',
      `下载华为报表文件失败：HTTP ${csvResponse.status} @ ${fileUrl.origin}${fileUrl.pathname}`,
    )
  }
  return await csvResponse.text()
}

/**
 * 拉取并解析 ≤180 天的按日下载安装报表。
 */
export async function fetchHuaweiDailyReport(
  params: FetchHuaweiReportParams,
): Promise<DailyDownloadCounts[]> {
  const from = normalizeYmd(params.from)
  const to = normalizeYmd(params.to)
  if (from === null || to === null) throw new AppError('invalid_date', '报表日期无效', 400)
  const csvText = await fetchHuaweiReportCsv({ ...params, groupBy: 'date' })
  const rows = parseDownloadReportCsv(csvText)
  for (const row of rows) {
    if (row.date < from || row.date > to) {
      throw new HuaweiReportError('invalid_report', `华为报表返回了查询日期范围外的数据：${row.date}`)
    }
  }
  // 防止测试或异常接口只换行不换日期（上述重复校验已在 CSV 解析中完成）。
  if (new Set(rows.map((row) => row.date)).size !== rows.length) {
    throw new HuaweiReportError('invalid_report', '华为报表存在重复日期')
  }
  return rows
}

/** 默认的 7 天增量窗口：结束于 UTC 昨天，包含今天往前第 2 至第 8 天。 */
export function defaultIncrementalWindow(now = new Date()): { from: string; to: string } {
  const today = now.toISOString().slice(0, 10)
  const to = addDays(today, -1)
  return { from: addDays(to, -6), to }
}

export { parseHuaweiServiceAccount }
