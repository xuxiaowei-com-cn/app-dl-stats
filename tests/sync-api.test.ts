import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { handleRequest } from '../server/app'
import { buildSyncHeaders } from '../server/auth'
import { APPS_CONFIG, findListing } from '../server/config'
import { readDeviceStats, writeDeviceStats } from '../server/device-store'
import { parseHuaweiServiceAccount } from '../server/jwt'
import { MemoryKV } from '../server/kv'
import { readSnapshot, writeSnapshot } from '../server/store'
import { syncListing } from '../server/sync'

const NOW = new Date('2026-12-22T03:00:00.000Z')
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000)
const HEADER = '日期,总下载成功次数,更新下载成功次数,新下载成功次数'
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const credential = parseHuaweiServiceAccount(JSON.stringify({
  key_id: 'test-kid', sub_account: 'test-iss', private_key: privateKey,
}))
const envWithSecret = {
  SYNC_HMAC_SECRET: 'test-sync-secret',
  HUAWEI_CREDENTIAL_HUAWEI_MAIN: JSON.stringify({
    key_id: 'test-kid', sub_account: 'test-iss', private_key: privateKey,
  }),
}
const android = findListing('forum-dock-huawei-android')!
const harmony = findListing('forum-dock-huawei-harmony')!

function responseWithCsv(csv: string): typeof fetch {
  let step = 0
  return async () => {
    step += 1
    if (step % 2 === 1) {
      return Response.json({ ret: { code: 0 }, fileURL: 'https://files.example.test/report.csv?sig=test' })
    }
    return new Response(csv)
  }
}

describe('同步与 KV 合并', () => {
  it('按日期覆盖而不是累加；再次同步不会重复计数', async () => {
    const kv = new MemoryKV()
    const first = await syncListing({
      listing: android, kv, now: NOW, from: '2026-12-20', to: '2026-12-21',
      credential, fetchImpl: responseWithCsv(`${HEADER}\n2026-12-20,5,4,1\n2026-12-21,3,2,1\n`),
    })
    expect(first.totals).toEqual({ newDownloads: 2, updateDownloads: 6, totalDownloads: 8 })
    const second = await syncListing({
      listing: android, kv, now: new Date('2026-12-22T04:00:00.000Z'),
      from: '2026-12-20', to: '2026-12-21', credential,
      fetchImpl: responseWithCsv(`${HEADER}\n2026-12-20,7,6,1\n2026-12-21,3,2,1\n`),
    })
    expect(second.totals.totalDownloads).toBe(10)
    const snapshot = await readSnapshot(kv, android)
    expect(snapshot.days['2026-12-20']?.totalDownloads).toBe(7)
    expect(snapshot.days['2026-12-21']?.totalDownloads).toBe(3)
    expect(snapshot.lastSuccessAt).toBe('2026-12-22T04:00:00.000Z')
    expect(snapshot.lastError).toBeNull()
    expect(Object.keys(snapshot.days)).toHaveLength(2)
  })

  it('失败时保留最后一次成功的数据并记录错误', async () => {
    const kv = new MemoryKV()
    await syncListing({
      listing: android, kv, now: NOW, from: '2026-12-20', to: '2026-12-20',
      credential, fetchImpl: responseWithCsv(`${HEADER}\n2026-12-20,5,4,1\n`),
    })
    const fetchFailure: typeof fetch = async () => Response.json({ ret: { code: 12345, msg: 'permission denied' } })
    await expect(syncListing({
      listing: android, kv, now: new Date('2026-12-22T05:00:00.000Z'),
      from: '2026-12-20', to: '2026-12-21', credential, fetchImpl: fetchFailure,
    })).rejects.toThrow(/permission denied/)
    const snapshot = await readSnapshot(kv, android)
    expect(snapshot.days['2026-12-20']?.totalDownloads).toBe(5)
    expect(snapshot.days['2026-12-21']).toBeUndefined()
    expect(snapshot.lastSuccessAt).toBe(NOW.toISOString())
    expect(snapshot.lastAttemptAt).toBe('2026-12-22T05:00:00.000Z')
    expect(snapshot.lastError).toMatchObject({ code: 'huawei_api_error' })
  })
})

describe('看板 API', () => {
  it('meta 不泄露密钥字段；stats 返回逐日数据、最后成功同步日期和渠道覆盖', async () => {
    const kv = new MemoryKV()
    await syncListing({
      listing: android, kv, now: NOW, from: '2026-12-20', to: '2026-12-21',
      credential, fetchImpl: responseWithCsv(`${HEADER}\n2026-12-20,5,4,1\n2026-12-21,3,2,1\n`),
    })
    const metaResponse = await handleRequest(new Request('https://example.test/api/meta'), { env: {}, kv })
    const metaText = await metaResponse.text()
    expect(metaResponse.status).toBe(200)
    expect(metaText).not.toContain('credential')
    expect(metaText).not.toContain('"appId"')
    const meta = JSON.parse(metaText) as {
      apps: Array<{ statisticsNote?: string; listings: Array<Record<string, unknown>> }>
    }
    expect(meta.apps[0]?.listings[0]).not.toHaveProperty('credential')
    expect(meta.apps[0]?.listings[0]).not.toHaveProperty('appId')
    expect(meta.apps[0]?.statisticsNote).toContain('APP 内不存在遥测功能')
    const response = await handleRequest(
      new Request('https://example.test/api/stats?app=forum-dock&from=2026-12-20&to=2026-12-21'),
      { env: {}, kv },
    )
    expect(response.status).toBe(200)
    const body = await response.json() as {
      range: { from: string; to: string }; availability: { earliest: string; latest: string }
      listings: Array<{ id: string; days: unknown[]; totals: { totalDownloads: number }; lastSuccessAt: string; lastAttemptAt: string }>
    }
    expect(body.range).toEqual({ from: '2026-12-20', to: '2026-12-21', timezone: 'UTC' })
    expect(body.availability).toEqual({ earliest: '2026-12-20', latest: '2026-12-21' })
    expect(body.listings[0]?.lastSuccessAt).toBe(NOW.toISOString())
    expect(body.listings[0]?.totals.totalDownloads).toBe(8)
    expect(body.listings[0]?.days).toHaveLength(2)
    expect(body.listings[0]?.lastAttemptAt).toBe(NOW.toISOString())
    const bad = await handleRequest(
      new Request('https://example.test/api/stats?app=forum-dock&from=2026-12-21&to=2026-12-20'),
      { env: {}, kv },
    )
    expect(bad.status).toBe(400)
  })

  it('默认区间是最近有数据的 30 天，不把今天当成已经完整', async () => {
    const kv = new MemoryKV()
    await writeSnapshot(kv, android, {
      schemaVersion: 1, listingId: android.id,
      days: { '2026-12-01': { date: '2026-12-01', newDownloads: 1, updateDownloads: 2, totalDownloads: 3 } },
      lastAttemptAt: NOW.toISOString(), lastSuccessAt: NOW.toISOString(),
      lastRange: { from: '2026-12-01', to: '2026-12-01' }, lastError: null, updatedAt: NOW.toISOString(),
    })
    const response = await handleRequest(new Request('https://example.test/api/stats?app=forum-dock'), {
      env: {}, kv, now: () => NOW,
    })
    const body = await response.json() as { range: { from: string; to: string } }
    expect(body.range.to).toBe('2026-12-01')
    expect(body.range.from).toBe('2026-11-02')
  })

  it('每个渠道的 statsFrom 会过滤旧数据并拒绝早于起点的查询', async () => {
    const kv = new MemoryKV()
    await writeSnapshot(kv, android, {
      schemaVersion: 1, listingId: android.id,
      days: {
        '2026-10-31': { date: '2026-10-31', newDownloads: 100, updateDownloads: 0, totalDownloads: 100 },
        '2026-11-01': { date: '2026-11-01', newDownloads: 2, updateDownloads: 3, totalDownloads: 5 },
      },
      lastAttemptAt: NOW.toISOString(), lastSuccessAt: NOW.toISOString(),
      lastRange: { from: '2026-10-31', to: '2026-11-01' }, lastError: null, updatedAt: NOW.toISOString(),
    })
    const good = await handleRequest(
      new Request('https://example.test/api/stats?app=forum-dock&from=2026-11-01&to=2026-11-01'),
      { env: {}, kv },
    )
    expect(good.status).toBe(200)
    const body = await good.json() as {
      listings: Array<{ statsFrom: string; totals: { totalDownloads: number }; days: unknown[] }>
    }
    expect(body.listings[0]?.statsFrom).toBe('2026-11-01')
    expect(body.listings[0]?.days).toHaveLength(1)
    expect(body.listings[0]?.totals.totalDownloads).toBe(5)
    const bad = await handleRequest(
      new Request('https://example.test/api/stats?app=forum-dock&from=2026-10-31&to=2026-11-01'),
      { env: {}, kv },
    )
    expect(bad.status).toBe(400)
    expect((await bad.json() as { error: { code: string } }).error.code).toBe('range_before_stats_start')
  })

  it('models API 标记安卓不支持，并返回鸿蒙机型快照', async () => {
    const kv = new MemoryKV()
    await writeDeviceStats(kv, harmony, {
      schemaVersion: 1, listingId: harmony.id, lastAttemptAt: NOW.toISOString(),
      lastSuccessAt: NOW.toISOString(), lastError: null,
      windows: {
        '30d': {
          key: '30d', label: '近 30 天', from: '2026-11-22', to: '2026-12-21',
          fetchedAt: NOW.toISOString(),
          rows: [{ deviceName: 'Mate 60', newDownloads: 1, updateDownloads: 3, totalDownloads: 4 }],
        },
      },
    })
    const response = await handleRequest(new Request('https://example.test/api/models?app=forum-dock'), { env: {}, kv })
    expect(response.status).toBe(200)
    const body = await response.json() as {
      dimension: string
      listings: Array<{ id: string; supported: boolean; snapshots: Array<{ key: string; totals: { totalDownloads: number } }> }>
    }
    expect(body.dimension).toBe('deviceName')
    expect(body.listings.find((item) => item.id === android.id)?.supported).toBe(false)
    const modelList = body.listings.find((item) => item.id === harmony.id)
    expect(modelList?.supported).toBe(true)
    expect(modelList?.snapshots[0]?.key).toBe('30d')
    expect(modelList?.snapshots[0]?.totals.totalDownloads).toBe(4)
  })

  it('models API 支持与其他页面相同的 from/to 日期范围', async () => {
    const kv = new MemoryKV()
    await writeDeviceStats(kv, harmony, {
      schemaVersion: 1, listingId: harmony.id, lastAttemptAt: NOW.toISOString(),
      lastSuccessAt: NOW.toISOString(), lastError: null,
      windows: {
        '30d': {
          key: '30d', label: '近 30 天', from: '2026-11-22', to: '2026-12-21',
          fetchedAt: NOW.toISOString(),
          rows: [{ deviceName: 'Mate 60', newDownloads: 1, updateDownloads: 3, totalDownloads: 4 }],
        },
        '90d': {
          key: '90d', label: '近 90 天', from: '2026-11-01', to: '2026-12-21',
          fetchedAt: NOW.toISOString(),
          rows: [{ deviceName: 'Mate 60', newDownloads: 2, updateDownloads: 3, totalDownloads: 5 }],
        },
      },
    })
    const response = await handleRequest(
      new Request('https://example.test/api/models?app=forum-dock&from=2026-11-22&to=2026-12-21'),
      { env: {}, kv },
    )
    expect(response.status).toBe(200)
    const body = await response.json() as {
      listings: Array<{
        id: string
        snapshots: Array<{ from: string; to: string; totals: { totalDownloads: number } }>
      }>
    }
    const modelList = body.listings.find((item) => item.id === harmony.id)
    expect(modelList?.snapshots).toHaveLength(1)
    expect(modelList?.snapshots[0]).toMatchObject({
      from: '2026-11-22', to: '2026-12-21', totals: { totalDownloads: 4 },
    })
    const bad = await handleRequest(
      new Request('https://example.test/api/models?app=forum-dock&from=2026-11-22'),
      { env: {}, kv },
    )
    expect(bad.status).toBe(400)
  })

  it('内部同步入口接受 HMAC 签名，并以 202 接受后台任务', async () => {
    const kv = new MemoryKV()
    const bodyText = JSON.stringify({
      listingId: android.id, from: '2026-12-20', to: '2026-12-21',
    })
    const headers = new Headers(buildSyncHeaders('test-sync-secret', bodyText, NOW_SECONDS))
    const request = new Request('https://example.test/internal/sync', {
      method: 'POST', headers, body: bodyText,
    })
    const pending: Promise<unknown>[] = []
    const response = await handleRequest(request, {
      env: envWithSecret, kv, now: () => NOW,
      fetchImpl: responseWithCsv(`${HEADER}\n2026-12-20,5,4,1\n2026-12-21,3,2,1\n`),
      context: { waitUntil: (promise) => { pending.push(promise) } },
    })
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({ accepted: true })
    await Promise.all(pending)
    const snapshot = await readSnapshot(kv, android)
    expect(Object.keys(snapshot.days)).toHaveLength(2)
    expect(snapshot.days['2026-12-20']?.totalDownloads).toBe(5)
  })

  it('未签名或篡改请求返回 401', async () => {
    const response = await handleRequest(new Request('https://example.test/internal/sync', {
      method: 'POST', body: '{}',
    }), { env: envWithSecret, kv: new MemoryKV() })
    expect(response.status).toBe(401)
    expect((await response.json() as { error: { code: string } }).error.code).toBe('invalid_signature')
    expect(APPS_CONFIG.apps[0]?.id).toBe('forum-dock')
  })

  it('内部同步入口可以按固定窗口同步鸿蒙机型快照', async () => {
    const kv = new MemoryKV()
    await writeSnapshot(kv, harmony, {
      schemaVersion: 1, listingId: harmony.id,
      days: { '2026-12-21': { date: '2026-12-21', newDownloads: 1, updateDownloads: 2, totalDownloads: 3 } },
      lastAttemptAt: NOW.toISOString(), lastSuccessAt: NOW.toISOString(),
      lastRange: { from: '2026-12-21', to: '2026-12-21' }, lastError: null, updatedAt: NOW.toISOString(),
    })
    const bodyText = JSON.stringify({ listingId: harmony.id, dimension: 'model', window: '30d' })
    const request = new Request('https://example.test/internal/sync', {
      method: 'POST', headers: new Headers(buildSyncHeaders('test-sync-secret', bodyText, NOW_SECONDS)), body: bodyText,
    })
    const pending: Promise<unknown>[] = []
    const response = await handleRequest(request, {
      env: envWithSecret, kv, now: () => NOW,
      fetchImpl: responseWithCsv('机型,总下载成功次数,更新下载成功次数,新下载成功次数\nMate 60,5,2,3\n'),
      context: { waitUntil: (promise) => { pending.push(promise) } },
    })
    expect(response.status).toBe(202)
    await Promise.all(pending)
    const record = await readDeviceStats(kv, harmony)
    expect(record.windows['30d']?.rows).toEqual([
      { deviceName: 'Mate 60', newDownloads: 3, updateDownloads: 2, totalDownloads: 5 },
    ])
    expect(record.windows['30d']?.from).toBe('2026-11-22')
  })
})
