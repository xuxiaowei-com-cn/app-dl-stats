import { describe, expect, it } from 'vitest'
import {
  addDays,
  eachDay,
  inclusiveDays,
  normalizeYmd,
  splitInclusiveRanges,
} from '../shared/dates'

describe('UTC 日期工具', () => {
  it('接受两种日期格式并拒绝不存在的日期', () => {
    expect(normalizeYmd('2026-12-21')).toBe('2026-12-21')
    expect(normalizeYmd('20261221')).toBe('2026-12-21')
    expect(normalizeYmd('2026-02-29')).toBeNull()
    expect(normalizeYmd('2028-02-29')).toBe('2028-02-29')
    expect(normalizeYmd('2026-13-01')).toBeNull()
  })

  it('跨月、跨年和闰日的加减以 UTC 自然日为准', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(inclusiveDays('2026-12-01', '2026-12-03')).toBe(3)
    expect(eachDay('2026-12-30', '2027-01-02')).toEqual([
      '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02',
    ])
  })

  it('≥180 天分段不重叠、不遗漏，且每段不超过上限', () => {
    const ranges = splitInclusiveRanges('2024-08-30', '2026-12-21', 180)
    expect(ranges[0]?.from).toBe('2024-08-30')
    expect(ranges.at(-1)?.to).toBe('2026-12-21')
    for (let index = 0; index < ranges.length; index += 1) {
      const range = ranges[index]!
      expect(inclusiveDays(range.from, range.to)).toBeLessThanOrEqual(180)
      if (index > 0) expect(range.from).toBe(addDays(ranges[index - 1]!.to, 1))
    }
  })
})
