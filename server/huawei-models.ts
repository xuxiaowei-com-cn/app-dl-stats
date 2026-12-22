import type { DeviceModelRow } from '../shared/types'
import { splitInclusiveRanges } from '../shared/dates'
import { AppError } from '../shared/errors'
import {
  fetchHuaweiReportCsv,
  HUAWEI_REPORT_MAX_DAYS,
  HuaweiReportError,
  parseCsv,
  type FetchHuaweiReportParams,
} from './huawei'

export const UNKNOWN_DEVICE_NAME = '（未命名机型）'

const COLUMNS = {
  device: '机型',
  new: '新下载成功次数',
  update: '更新下载成功次数',
  total: '总下载成功次数',
} as const

function parseCount(value: string, column: string, rowNumber: number): number {
  const text = value.trim().replaceAll(',', '')
  if (!/^\d+$/.test(text)) {
    throw new HuaweiReportError(
      'invalid_report',
      `机型报表第 ${rowNumber} 行「${column}」不是非负整数`,
    )
  }
  const number = Number(text)
  if (!Number.isSafeInteger(number)) {
    throw new HuaweiReportError(
      'invalid_report',
      `机型报表第 ${rowNumber} 行「${column}」超出可表示范围`,
    )
  }
  return number
}

/**
 * 解析华为鸿蒙按机型汇总报表（不是按日）。
 * 华为的机型名可能出现未转义引号，parseCsv 只在字段开头识别引号，兼容该情况。
 */
export function parseDeviceReportCsv(text: string): DeviceModelRow[] {
  const table = parseCsv(text)
  if (table.length === 0) throw new HuaweiReportError('invalid_report', '华为机型报表为空')
  const header = (table[0] ?? []).map((name) => name.trim())
  const indexOf = (column: string) => header.findIndex((name) => name === column)
  const indexes = {
    device: indexOf(COLUMNS.device),
    new: indexOf(COLUMNS.new),
    update: indexOf(COLUMNS.update),
    total: indexOf(COLUMNS.total),
  }
  const missing = Object.entries(indexes)
    .filter(([, index]) => index === -1)
    .map(([key]) => COLUMNS[key as keyof typeof COLUMNS])
  if (missing.length > 0) {
    throw new HuaweiReportError('report_schema_changed', `华为机型报表缺少列：${missing.join('、')}`)
  }

  const byDevice = new Map<string, DeviceModelRow>()
  for (let offset = 1; offset < table.length; offset += 1) {
    const row = table[offset] as string[]
    const rowNumber = offset + 1
    if (row.length !== header.length) {
      throw new HuaweiReportError('invalid_report', `机型报表第 ${rowNumber} 行列数与表头不一致`)
    }
    const deviceName = (row[indexes.device] as string).trim() || UNKNOWN_DEVICE_NAME
    const newDownloads = parseCount(row[indexes.new] as string, COLUMNS.new, rowNumber)
    const updateDownloads = parseCount(row[indexes.update] as string, COLUMNS.update, rowNumber)
    const totalDownloads = parseCount(row[indexes.total] as string, COLUMNS.total, rowNumber)
    if (totalDownloads !== newDownloads + updateDownloads) {
      throw new HuaweiReportError(
        'invalid_report',
        `机型报表 ${deviceName} 的总下载成功次数不等于新下载与更新下载之和`,
      )
    }
    const existing = byDevice.get(deviceName)
    if (existing !== undefined) {
      existing.newDownloads += newDownloads
      existing.updateDownloads += updateDownloads
      existing.totalDownloads += totalDownloads
    } else {
      byDevice.set(deviceName, { deviceName, newDownloads, updateDownloads, totalDownloads })
    }
  }
  return [...byDevice.values()].sort(
    (left, right) =>
      right.totalDownloads - left.totalDownloads || left.deviceName.localeCompare(right.deviceName, 'zh-CN'),
  )
}

/** 跨多个日期分段时，同一机型的三项计数相加。曝光、转化率等比率不可相加，因此不保存。 */
export function mergeDeviceRows(parts: DeviceModelRow[][]): DeviceModelRow[] {
  const byDevice = new Map<string, DeviceModelRow>()
  for (const rows of parts) {
    for (const row of rows) {
      const existing = byDevice.get(row.deviceName)
      if (existing !== undefined) {
        existing.newDownloads += row.newDownloads
        existing.updateDownloads += row.updateDownloads
        existing.totalDownloads += row.totalDownloads
      } else {
        byDevice.set(row.deviceName, { ...row })
      }
    }
  }
  return [...byDevice.values()].sort(
    (left, right) =>
      right.totalDownloads - left.totalDownloads || left.deviceName.localeCompare(right.deviceName, 'zh-CN'),
  )
}

export async function fetchHuaweiDeviceReport(
  params: Omit<FetchHuaweiReportParams, 'groupBy'>,
): Promise<DeviceModelRow[]> {
  const csvText = await fetchHuaweiReportCsv({ ...params, groupBy: 'deviceName' })
  return parseDeviceReportCsv(csvText)
}

/**
 * 查询超过 180 天时按机型拆分并相加。只有三项下载计数字段可以跨段求和。
 */
export async function fetchHuaweiDeviceReportRange(
  params: Omit<FetchHuaweiReportParams, 'groupBy' | 'from' | 'to'> & { from: string; to: string },
): Promise<DeviceModelRow[]> {
  if (params.platform !== 'harmony') {
    throw new AppError('unsupported_dimension', '华为安卓下载安装报表不支持按机型统计', 400)
  }
  const ranges = splitInclusiveRanges(params.from, params.to, HUAWEI_REPORT_MAX_DAYS)
  const parts: DeviceModelRow[][] = []
  for (const range of ranges) {
    parts.push(await fetchHuaweiDeviceReport({ ...params, ...range }))
  }
  return mergeDeviceRows(parts)
}
