import type { DailyDownloadCounts, ListingStats } from '../../shared/types'
import { addDays, eachDay, normalizeYmd } from '../../shared/dates'

export interface Totals {
  newDownloads: number
  updateDownloads: number
  totalDownloads: number
  daysWithData: number
}

export interface DailyPoint {
  date: string
  newDownloads: number
  updateDownloads: number
  totalDownloads: number
  listingsWithData: number
  selectedListings: number
  hasData: boolean
}

export interface ChartPoint {
  key: string
  startDate: string
  endDate: string
  label: string
  longLabel: string
  newDownloads: number
  updateDownloads: number
  totalDownloads: number
  hasData: boolean
  missingDays: number
}

export type ChartGranularity = 'day' | 'week' | 'month'

function dayMap(listing: ListingStats): Map<string, DailyDownloadCounts> {
  return new Map(listing.days.map((day) => [day.date, day]))
}

/**
 * 按连续 UTC 日期对齐已选渠道的数据。
 * 某天没有任何已选渠道的数据时 hasData=false；绝不补成 0。
 */
export function buildDailyPoints(listings: ListingStats[], from: string, to: string): DailyPoint[] {
  if (normalizeYmd(from) === null || normalizeYmd(to) === null || from > to) return []
  const maps = listings.map(dayMap)
  return eachDay(from, to).map((date) => {
    let newDownloads = 0
    let updateDownloads = 0
    let totalDownloads = 0
    let listingsWithData = 0
    for (const map of maps) {
      const day = map.get(date)
      if (day === undefined) continue
      listingsWithData += 1
      newDownloads += day.newDownloads
      updateDownloads += day.updateDownloads
      totalDownloads += day.totalDownloads
    }
    return {
      date,
      newDownloads,
      updateDownloads,
      totalDownloads,
      listingsWithData,
      selectedListings: listings.length,
      hasData: listingsWithData > 0,
    }
  })
}

function monthLabel(month: string, includeYear: boolean): string {
  const [year, monthNumber] = month.split('-') as [string, string]
  return includeYear ? `${year}.${monthNumber}` : `${Number(monthNumber)}月`
}

export function aggregateChart(
  daily: DailyPoint[],
  granularity: ChartGranularity,
): ChartPoint[] {
  if (granularity === 'day') {
    return daily.map((point) => ({
      key: point.date,
      startDate: point.date,
      endDate: point.date,
      label: point.date.slice(5).replace('-', '.'),
      longLabel: point.date,
      newDownloads: point.newDownloads,
      updateDownloads: point.updateDownloads,
      totalDownloads: point.totalDownloads,
      hasData: point.hasData,
      missingDays: point.hasData ? 0 : 1,
    }))
  }
  const buckets = new Map<string, DailyPoint[]>()
  for (const point of daily) {
    const key = granularity === 'week' ? weekStart(point.date) : point.date.slice(0, 7)
    const bucket = buckets.get(key)
    if (bucket === undefined) buckets.set(key, [point])
    else bucket.push(point)
  }
  const differentYears = new Set(daily.map((point) => point.date.slice(0, 4))).size > 1
  return [...buckets.entries()].map(([key, points]) => {
    let newDownloads = 0
    let updateDownloads = 0
    let totalDownloads = 0
    let missingDays = 0
    for (const point of points) {
      newDownloads += point.newDownloads
      updateDownloads += point.updateDownloads
      totalDownloads += point.totalDownloads
      if (!point.hasData) missingDays += 1
    }
    const startDate = points[0]?.date as string
    const endDate = points.at(-1)?.date as string
    const label = granularity === 'month'
      ? monthLabel(key, differentYears)
      : key.slice(5).replace('-', '.')
    const longLabel = granularity === 'month' && startDate === endDate
      ? key
      : startDate === endDate
        ? startDate
        : `${startDate} 至 ${endDate}`
    return {
      key,
      startDate,
      endDate,
      label,
      longLabel,
      newDownloads,
      updateDownloads,
      totalDownloads,
      hasData: points.some((point) => point.hasData),
      missingDays,
    }
  })
}

function weekStart(date: string): string {
  const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay()
  return addDays(date, -((weekday + 6) % 7))
}

export function computeTotals(
  listings: ListingStats[],
  from: string,
  to: string,
): Totals {
  const daily = buildDailyPoints(listings, from, to)
  let newDownloads = 0
  let updateDownloads = 0
  let totalDownloads = 0
  let daysWithData = 0
  for (const point of daily) {
    newDownloads += point.newDownloads
    updateDownloads += point.updateDownloads
    totalDownloads += point.totalDownloads
    if (point.hasData) daysWithData += 1
  }
  return { newDownloads, updateDownloads, totalDownloads, daysWithData }
}

export function autoGranularity(dayCount: number): 'day' | 'month' {
  return dayCount <= 120 ? 'day' : 'month'
}

export function shiftDays(ymd: string, days: number): string {
  return addDays(ymd, days)
}
