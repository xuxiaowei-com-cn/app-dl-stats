import { describe, expect, it } from 'vitest'
import { handleRequest } from '../server/app'
import { findListing } from '../server/config'
import { MemoryKV } from '../server/kv'
import {
  appendUpdateLog,
  readUpdateLog,
  UPDATE_LOG_LIMIT,
} from '../server/update-log'

const android = findListing('forum-dock-huawei-android')!

describe('数据更新日志', () => {
  it('按时间倒序返回更新记录，并限制 API 返回数量', async () => {
    const kv = new MemoryKV()
    await appendUpdateLog(kv, android, {
      dimension: 'date',
      at: '2026-12-22T11:00:00.000Z',
      ok: true,
      from: '2026-12-16',
      to: '2026-12-22',
      summary: '本次返回 7 天',
    })
    await appendUpdateLog(kv, android, {
      dimension: 'date',
      at: '2026-12-23T00:00:00.000Z',
      ok: false,
      from: '2026-12-17',
      to: '2026-12-23',
      summary: '同步失败',
      error: { code: 'network_error', message: '网络错误' },
    })
    const response = await handleRequest(
      new Request('https://example.test/api/update-log?app=forum-dock&limit=1'),
      { env: {}, kv },
    )
    expect(response.status).toBe(200)
    const body = await response.json() as {
      entries: Array<{
        listingId: string
        dimension: string
        ok: boolean
        from: string | null
        to: string | null
        error: { code: string; message: string } | null
      }>
    }
    expect(body.entries).toHaveLength(1)
    expect(body.entries[0]).toMatchObject({
      listingId: android.id,
      dimension: 'date',
      ok: false,
      from: '2026-12-17',
      to: '2026-12-23',
      error: { code: 'network_error', message: '网络错误' },
    })
    const bad = await handleRequest(
      new Request('https://example.test/api/update-log?app=forum-dock&limit=0'),
      { env: {}, kv },
    )
    expect(bad.status).toBe(400)
  })

  it('每渠道只保留最近 200 条记录', async () => {
    const kv = new MemoryKV()
    for (let index = 0; index < UPDATE_LOG_LIMIT + 3; index += 1) {
      await appendUpdateLog(kv, android, {
        dimension: 'date',
        at: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
        ok: true,
        summary: `第 ${index} 条`,
      })
    }
    const entries = await readUpdateLog(kv, android.id)
    expect(entries).toHaveLength(UPDATE_LOG_LIMIT)
    expect(entries[0]?.summary).toBe(`第 ${UPDATE_LOG_LIMIT + 2} 条`)
    expect(entries.at(-1)?.summary).toBe('第 3 条')
  })
})
