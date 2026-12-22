import { AppError } from './errors'

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/
const COMPACT_YMD = /^(\d{4})(\d{2})(\d{2})$/

function utcMillis(ymd: string): number {
  const [year, month, day] = ymd.split('-').map(Number) as [number, number, number]
  return Date.UTC(year, month - 1, day)
}

export function isValidYmd(value: string): boolean {
  const match = YMD.exec(value)
  if (!match) return false
  const [, year, month, day] = match
  const yearNumber = Number(year)
  const monthNumber = Number(month)
  const dayNumber = Number(day)
  if (monthNumber < 1 || monthNumber > 12 || dayNumber < 1) return false
  if (yearNumber < 1970 || yearNumber > 9999) return false
  return dayNumber <= new Date(Date.UTC(yearNumber, monthNumber, 0)).getUTCDate()
}

/** 把 YYYY-MM-DD 或 YYYYMMDD 规范为 YYYY-MM-DD。无效时返回 null。 */
export function normalizeYmd(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  let ymd: string
  if (YMD.test(text)) {
    ymd = text
  } else {
    const compact = COMPACT_YMD.exec(text)
    if (!compact) return null
    ymd = `${compact[1]}-${compact[2]}-${compact[3]}`
  }
  return isValidYmd(ymd) ? ymd : null
}

export function requireYmd(value: unknown, field: string): string {
  const ymd = normalizeYmd(value)
  if (ymd === null) {
    throw new AppError('invalid_date', `${field} 不是有效日期，应为 YYYY-MM-DD`, 400)
  }
  return ymd
}

export function toCompactYmd(ymd: string): string {
  requireYmd(ymd, 'date')
  return ymd.replaceAll('-', '')
}

export function addDays(ymd: string, days: number): string {
  if (!isValidYmd(ymd) || !Number.isInteger(days)) {
    throw new Error('addDays 需要有效日期和整数天数')
  }
  const date = new Date(utcMillis(ymd) + days * 86_400_000)
  return date.toISOString().slice(0, 10)
}

/** 含首尾的自然日数量。 */
export function inclusiveDays(from: string, to: string): number {
  if (!isValidYmd(from) || !isValidYmd(to) || from > to) {
    throw new Error('inclusiveDays 日期范围无效')
  }
  return Math.round((utcMillis(to) - utcMillis(from)) / 86_400_000) + 1
}

/** 生成含首尾的日期范围，用于给缺失日期留出空位。 */
export function eachDay(from: string, to: string): string[] {
  const count = inclusiveDays(from, to)
  const dates: string[] = []
  for (let offset = 0; offset < count; offset += 1) {
    dates.push(addDays(from, offset))
  }
  return dates
}

/**
 * 把含首尾的区间拆成互不重叠的小段。maxDays 是每段最多的日期数量。
 */
export function splitInclusiveRanges(
  from: string,
  to: string,
  maxDays: number,
): Array<{ from: string; to: string }> {
  if (!isValidYmd(from) || !isValidYmd(to) || from > to) {
    throw new AppError('invalid_range', '开始日期不能晚于结束日期', 400)
  }
  if (!Number.isInteger(maxDays) || maxDays < 1) {
    throw new Error('maxDays 必须是正整数')
  }
  const ranges: Array<{ from: string; to: string }> = []
  let cursor = from
  while (cursor <= to) {
    const proposedEnd = addDays(cursor, maxDays - 1)
    const end = proposedEnd > to ? to : proposedEnd
    ranges.push({ from: cursor, to: end })
    if (end === to) break
    cursor = addDays(end, 1)
  }
  return ranges
}

/** 给定时刻的 UTC 日期。 */
export function utcDateOf(isoOrTimestamp: string | number | Date): string {
  const date = isoOrTimestamp instanceof Date ? isoOrTimestamp : new Date(isoOrTimestamp)
  if (Number.isNaN(date.getTime())) throw new Error('无效时间')
  return date.toISOString().slice(0, 10)
}

export function yearOf(ymd: string): number {
  requireYmd(ymd, 'date')
  return Number(ymd.slice(0, 4))
}
