import { describe, expect, it } from 'vitest'
import { handleRequest } from '../server/app'
import { buildSyncHeaders } from '../server/auth'
import { findListing } from '../server/config'
import {
  fetchGitcodeDownloadStatistics,
  readGitcodeSnapshot,
  syncGitcodeListing,
} from '../server/gitcode'
import { MemoryKV } from '../server/kv'

const listing = findListing('forum-dock-gitcode-repository')!
const NOW = new Date('2026-12-22T11:20:00.000Z')

function payload(downloads: Array<[string, number, number]>) {
  return {
    download_statistics_detail: downloads.map(([pdate, today, total]) => ({
      pdate,
      repo_id: '11255923',
      today_dl_cnt: today,
      total_dl_cnt: total,
    })),
    download_statistics_total: downloads.reduce((sum, item) => sum + item[1], 0),
    download_statistics_history_total: Math.max(0, ...downloads.map((item) => item[2])),
  }
}

function rangeFromUrl(input: unknown): { start: string; end: string } {
  const url = new URL(input instanceof URL ? input.toString() : String(input))
  return {
    start: url.searchParams.get('start_date') ?? '',
    end: url.searchParams.get('end_date') ?? '',
  }
}

describe('GitCode 下载统计 API', () => {
  it('按日期区间读取官方统计，并返回当日新增与累计', async () => {
    const calls: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const { start, end } = rangeFromUrl(input)
      calls.push(`${start}~${end}`)
      return Response.json(payload([
        ['2026-12-21', 143, 453],
        ['2026-12-20', 11, 310],
      ]))
    }
    const result = await fetchGitcodeDownloadStatistics({
      repository: 'xuxiaowei-io/discourse-app-release',
      from: '2026-12-20',
      to: '2026-12-21',
      fetchImpl,
      baseUrl: 'https://api.gitcode.test/api/v5',
    })
    expect(calls).toEqual(['2026-12-20~2026-12-21'])
    expect(result.days).toEqual([
      { date: '2026-12-20', downloads: 11, cumulative: 310 },
      { date: '2026-12-21', downloads: 143, cumulative: 453 },
    ])
    expect(result.rangeTotal).toBe(154)
    expect(result.historyTotal).toBe(453)
  })

  it('超过官方 365 天上限时自动拆分并合并', async () => {
    const calls: string[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const { start, end } = rangeFromUrl(input)
      calls.push(`${start}~${end}`)
      return Response.json(payload([[start, 1, 1]]))
    }
    const result = await fetchGitcodeDownloadStatistics({
      repository: 'owner/repo',
      from: '2025-01-01',
      to: '2026-12-31',
      fetchImpl,
    })
    expect(calls).toEqual(['2025-01-01~2025-12-31', '2026-01-01~2026-12-31'])
    expect(result.days).toHaveLength(2)
  })

  it('GitCode API 报错时给出可读原因', async () => {
    const fetchImpl: typeof fetch = async () => Response.json(
      { error_code: 1000, error_code_name: 'PARAMETER_ERROR', error_message: 'The date interval must not exceed 365 days.' },
      { status: 400 },
    )
    await expect(fetchGitcodeDownloadStatistics({
      repository: 'owner/repo', from: '2026-01-01', to: '2026-01-02', fetchImpl,
    })).rejects.toThrow(/HTTP 400：The date interval/)
  })
})

describe('GitCode 快照与同步', () => {
  it('保存每日新增和累计，并同步历史累计值', async () => {
    const kv = new MemoryKV()
    const fetchImpl: typeof fetch = async () => Response.json(payload([
      ['2026-11-02', 5, 5],
      ['2026-12-21', 143, 453],
    ]))
    const result = await syncGitcodeListing({ listing, kv, now: NOW, fetchImpl })
    expect(result).toMatchObject({
      repository: 'xuxiaowei-io/discourse-app-release',
      rows: 2,
      totalDownloads: 148,
      historyTotal: 453,
    })
    const snapshot = await readGitcodeSnapshot(kv, listing)
    expect(snapshot.days['2026-12-21']).toEqual({ date: '2026-12-21', downloads: 143, cumulative: 453 })
    expect(snapshot.lastSuccessAt).toBe(NOW.toISOString())
    expect(snapshot.lastError).toBeNull()

    const failedFetch: typeof fetch = async () => Response.json({ error_message: 'busy' }, { status: 500 })
    await expect(syncGitcodeListing({ listing, kv, now: new Date('2026-12-23T00:00:00Z'), fetchImpl: failedFetch }))
      .rejects.toThrow(/HTTP 500/)
    const after = await readGitcodeSnapshot(kv, listing)
    expect(after.days['2026-12-21']?.downloads).toBe(143)
    expect(after.lastError?.code).toBe('gitcode_api_http_error')
  })

  it('GitCode 通过受保护的同步入口写入，API 可读且不进入华为按日列表', async () => {
    const kv = new MemoryKV()
    const bodyText = JSON.stringify({ listingId: listing.id, dimension: 'gitcode' })
    const request = new Request('https://example.test/internal/sync', {
      method: 'POST',
      headers: new Headers(buildSyncHeaders('test-sync-secret', bodyText, Math.floor(NOW.getTime() / 1000))),
      body: bodyText,
    })
    const pending: Promise<unknown>[] = []
    const fetchImpl: typeof fetch = async () => Response.json(payload([['2026-12-21', 143, 453]]))
    const response = await handleRequest(request, {
      env: { SYNC_HMAC_SECRET: 'test-sync-secret' }, kv, now: () => NOW, fetchImpl,
      context: { waitUntil: (promise) => { pending.push(promise) } },
    })
    expect(response.status).toBe(202)
    await Promise.all(pending)
    const api = await handleRequest(new Request('https://example.test/api/gitcode?app=forum-dock'), { env: {}, kv })
    expect(api.status).toBe(200)
    const body = await api.json() as {
      listings: Array<{ id: string; totalDownloads: number; historyTotal: number; days: Array<{ downloads: number }> }>
    }
    const item = body.listings.find((entry) => entry.id === listing.id)
    expect(item).toMatchObject({ totalDownloads: 143, historyTotal: 453 })
    expect(item?.days[0]?.downloads).toBe(143)

    const stats = await handleRequest(new Request('https://example.test/api/stats?app=forum-dock'), { env: {}, kv })
    const statsBody = await stats.json() as { listings: Array<{ provider: string }> }
    expect(statsBody.listings.some((entry) => entry.provider === 'gitcode-repository')).toBe(false)
  })
})
