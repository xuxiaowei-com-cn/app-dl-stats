import { describe, expect, it } from 'vitest'
import type { ListingStats } from '../shared/types'
import { aggregateChart, buildDailyPoints, computeTotals, autoGranularity } from '../src/lib/stats'

function listing(
  id: string,
  days: Array<[string, number, number]>,
): ListingStats {
  return {
    id,
    provider: 'huawei-harmony',
    label: id,
    statsFrom: '2020-01-01',
    days: days.map(([date, newDownloads, updateDownloads]) => ({
      date,
      newDownloads,
      updateDownloads,
      totalDownloads: newDownloads + updateDownloads,
    })),
    totals: { newDownloads: 0, updateDownloads: 0, totalDownloads: 0 },
    daysWithData: days.length,
    availableFrom: days[0]?.[0] ?? null,
    availableTo: days.at(-1)?.[0] ?? null,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
    updatedAt: null,
  }
}

describe('页面统计聚合', () => {
  it('按日对齐多个来源，缺失日期保留 hasData=false 而不是 0', () => {
    const a = listing('android', [['2026-12-01', 2, 3]])
    const b = listing('harmony', [['2026-12-02', 1, 4]])
    const points = buildDailyPoints([a, b], '2026-12-01', '2026-12-03')
    expect(points.map((point) => point.hasData)).toEqual([true, true, false])
    expect(points.map((point) => point.totalDownloads)).toEqual([5, 5, 0])
    expect(points[2]?.listingsWithData).toBe(0)
    expect(computeTotals([a, b], '2026-12-01', '2026-12-03')).toEqual({
      newDownloads: 3, updateDownloads: 7, totalDownloads: 10, daysWithData: 2,
    })
  })

  it('按月只在桶内聚合实际有数据的日期，并提示缺失天数', () => {
    const points = buildDailyPoints(
      [listing('android', [['2026-12-01', 1, 2], ['2026-12-03', 3, 4]])],
      '2026-12-01', '2026-12-04',
    )
    const [month] = aggregateChart(points, 'month')
    expect(month).toMatchObject({
      key: '2026-12', startDate: '2026-12-01', endDate: '2026-12-04',
      newDownloads: 4, updateDownloads: 6, totalDownloads: 10,
      hasData: true, missingDays: 2,
    })
    expect(aggregateChart(points, 'day')).toHaveLength(4)
    expect(autoGranularity(30)).toBe('day')
    expect(autoGranularity(365)).toBe('month')
  })
})
