import { generateKeyPairSync } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { handleRequest } from '../server/app'
import { buildSyncHeaders } from '../server/auth'
import { findListing } from '../server/config'
import {
  appStoreDeviceSnapshotForRange,
  parseAppStoreAnalyticsReport,
  parseAppStoreCredential,
  parseAppStoreSalesDeviceReport,
  parseAppStoreSalesReport,
  readAppStoreSnapshot,
  resolveAppStoreCredential,
  signAppStoreJwt,
  syncAppStoreListing,
  type AppStoreConnectCredential,
} from '../server/appstore'
import { MemoryKV } from '../server/kv'
import { readUpdateLog } from '../server/update-log'

const listing = findListing('forum-dock-ios-app-store')!
const NOW = new Date('2026-12-24T01:00:00.000Z')
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000)
const APPLE_ID = '6824755407'
const { privateKey, publicKey } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const credential: AppStoreConnectCredential = {
  issuerId: 'test-issuer',
  keyId: 'TESTKEY',
  privateKey,
}

const salesHeader = [
  'Provider', 'Provider Country', 'SKU', 'Developer', 'Title', 'Version',
  'Product Type Identifier', 'Units', 'Begin Date', 'End Date', 'Country Code',
  'Apple Identifier', 'Device',
].join('\t')

function salesTsv(rows: Array<[string, string, string, string, string]>): string {
  const lines = [salesHeader]
  for (const [sku, pti, units, country, device] of rows) {
    lines.push([
      'APPLE', 'US', sku, '晓伟 徐', '论坛坞', '0.0.26', pti, units,
      '12/22/2026', '12/22/2026', country, APPLE_ID, device,
    ].join('\t'))
  }
  return `${lines.join('\n')}\n`
}

function csv(rows: string[][]): string {
  return `${rows.map((row) => row.map((cell) => {
    if (/[",\n]/.test(cell)) return `"${cell.replaceAll('"', '""')}"`
    return cell
  }).join(',')).join('\r\n')}\r\n`
}

const analyticsHeader = [
  'Date', 'App Name', 'App Apple Identifier', 'Download Type', 'App Version',
  'Device', 'Platform Version', 'Source Type', 'Page Type', 'Pre-Order', 'Territory', 'Counts',
]

function analyticsCsv(rows: string[][]): string {
  return csv([analyticsHeader, ...rows])
}

const instances = [
  {
    id: 'instance-old',
    processingDate: '2026-12-22',
    csv: analyticsCsv([
      ['2026-12-21', '论坛坞', APPLE_ID, 'First-time Download', '0.0.26', 'iPhone 15 Pro', 'iOS 26', 'App Store search', 'Product page', '', 'CN', '1'],
      ['2026-12-22', '论坛坞', APPLE_ID, 'First-time Download', '0.0.26', 'iPhone 15 Pro', 'iOS 26', 'App Store search', 'Product page', '', 'CN', '3'],
      ['2026-12-22', '论坛坞', APPLE_ID, 'Redownload', '0.0.26', 'iPhone 15 Pro', 'iOS 26', 'App Store search', 'Product page', '', 'CN', '2'],
      ['2026-12-22', '论坛坞', APPLE_ID, 'Manual update', '0.0.26', 'iPhone 15 Pro', 'iOS 26', 'App Store search', 'Product page', '', 'CN', '1'],
      ['2026-12-22', '论坛坞', APPLE_ID, 'Auto-update', '0.0.26', 'iPhone 15 Pro', 'iOS 26', 'App Store search', 'Product page', '', 'CN', '1'],
    ]),
  },
  {
    id: 'instance-new',
    processingDate: '2026-12-23',
    csv: analyticsCsv([
      ['2026-12-21', '论坛坞', APPLE_ID, 'First-time Download', '0.0.26', 'iPhone 15 Pro', 'iOS 26', 'App Store search', 'Product page', '', 'CN', '1'],
      ['2026-12-22', '论坛坞', APPLE_ID, 'First-time Download', '0.0.26', 'iPhone 15 Pro', 'iOS 26', 'App Store search', 'Product page', '', 'CN', '3'],
      ['2026-12-22', '论坛坞', APPLE_ID, 'Redownload', '0.0.26', 'iPhone 15 Pro', 'iOS 26', 'App Store search', 'Product page', '', 'CN', '2'],
      ['2026-12-22', '论坛坞', APPLE_ID, 'Manual update', '0.0.26', 'iPhone 15 Pro', 'iOS 26', 'App Store search', 'Product page', '', 'CN', '1'],
      ['2026-12-22', '论坛坞', APPLE_ID, 'Auto-update', '0.0.26', 'iPhone 15 Pro', 'iOS 26', 'App Store search', 'Product page', '', 'CN', '1'],
      ['2026-12-22', '论坛坞', APPLE_ID, 'Restore', '0.0.26', 'iPhone 15 Pro', 'iOS 26', 'App Store search', 'Product page', '', 'CN', '9'],
    ]),
  },
]

function salesDayReport(): string {
  return salesTsv([
    ['io.xuxiaowei.www.lifetime', 'IA1', '99', 'CN', 'iPhone'],
    ['io.xuxiaowei.www', '1F', '2', 'CN', 'iPhone'],
    ['io.xuxiaowei.www', '1F', '1', 'HK', 'iPhone'],
    ['io.xuxiaowei.www', '1F', '1', 'CN', 'iPhone'],
    ['io.xuxiaowei.www', '1F', '-1', 'CN', 'iPhone'],
    ['io.xuxiaowei.www', '3F', '1', 'CN', 'Desktop'],
    ['io.xuxiaowei.www', '3F', '1', 'HK', 'iPhone'],
    ['io.xuxiaowei.www', '7F', '2', 'CN', 'iPhone'],
  ])
}

function jsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status })
}

function gzipResponse(text: string): Response {
  return new Response(new Uint8Array(gzipSync(Buffer.from(text, 'utf8'))), {
    status: 200,
    headers: { 'content-type': 'application/a-gzip' },
  })
}

function createAppleFetch(options: { noAnalytics?: boolean } = {}): {
  fetchImpl: typeof fetch
  requests: URL[]
  authorizations: string[]
} {
  const requests: URL[] = []
  const authorizations: string[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    requests.push(url)
    const authorization = new Headers(init?.headers).get('authorization')
    if (authorization !== null) authorizations.push(authorization)

    if (url.origin === 'https://segments.test') {
      if (url.pathname === '/instance-old.csv.gz') return gzipResponse(instances[0]!.csv)
      if (url.pathname === '/instance-new.csv.gz') return gzipResponse(instances[1]!.csv)
      throw new Error(`unexpected segment ${url.toString()}`)
    }
    if (url.origin !== 'https://api.test' && url.origin !== 'https://api.appstoreconnect.apple.com') {
      throw new Error(`unexpected origin ${url.origin}`)
    }
    if (url.pathname === '/v1/salesReports') {
      const date = url.searchParams.get('filter[reportDate]')
      if (date === '2026-12-21') {
        return gzipResponse(salesTsv([['io.xuxiaowei.www', '1F', '1', 'CN', 'iPhone']]))
      }
      if (date === '2026-12-22') return gzipResponse(salesDayReport())
      if (date === '2026-12-23') {
        return jsonResponse({ errors: [{ status: '404', code: 'NOT_FOUND', title: 'Not Found' }] }, 404)
      }
      throw new Error(`unexpected sales date ${date}`)
    }
    if (url.pathname === `/v1/apps/${APPLE_ID}/analyticsReportRequests`) {
      return jsonResponse({
        data: [
          { type: 'analyticsReportRequests', id: 'request-old', attributes: { accessType: 'ONE_TIME_SNAPSHOT' } },
          { type: 'analyticsReportRequests', id: 'request-new', attributes: { accessType: 'ONGOING' } },
        ],
      })
    }
    if (url.pathname === '/v1/analyticsReportRequests/request-old/reports') {
      return jsonResponse({
        data: [{ type: 'analyticsReports', id: 'report-old', attributes: { name: 'App Downloads Standard', category: 'COMMERCE' } }],
      })
    }
    if (url.pathname === '/v1/analyticsReportRequests/request-new/reports') {
      return jsonResponse({
        data: [{ type: 'analyticsReports', id: 'report-new', attributes: { name: 'App Downloads Standard', category: 'COMMERCE' } }],
      })
    }
    if (url.pathname === '/v1/analyticsReports/report-old/instances') {
      if (options.noAnalytics === true) return jsonResponse({ data: [] })
      return jsonResponse({
        data: [{
          type: 'analyticsReportInstances', id: 'instance-old',
          attributes: { granularity: 'DAILY', processingDate: '2026-12-22' },
        }],
      })
    }
    if (url.pathname === '/v1/analyticsReports/report-new/instances') {
      if (options.noAnalytics === true) return jsonResponse({ data: [] })
      return jsonResponse({
        data: [{
          type: 'analyticsReportInstances', id: 'instance-new',
          attributes: { granularity: 'DAILY', processingDate: '2026-12-23' },
        }],
      })
    }
    if (url.pathname === '/v1/analyticsReportInstances/instance-old/segments') {
      return jsonResponse({
        data: [{
          type: 'analyticsReportSegments', id: 'segment-old',
          attributes: { url: 'https://segments.test/instance-old.csv.gz', checksum: 'x', sizeInBytes: 1 },
        }],
      })
    }
    if (url.pathname === '/v1/analyticsReportInstances/instance-new/segments') {
      return jsonResponse({
        data: [{
          type: 'analyticsReportSegments', id: 'segment-new',
          attributes: { url: 'https://segments.test/instance-new.csv.gz', checksum: 'x', sizeInBytes: 1 },
        }],
      })
    }
    if (url.pathname === `/v1/apps/${APPLE_ID}/customerReviews`) {
      return jsonResponse({
        data: [
          {
            type: 'customerReviews', id: 'review-1',
            attributes: {
              rating: 5, title: '很好用', body: '界面很清爽', reviewerNickname: 'tester',
              createdDate: '2026-12-22T08:30:00.000Z', territory: 'CHN',
            },
            relationships: { response: { data: { type: 'customerReviewResponses', id: 'response-1' } } },
          },
          {
            type: 'customerReviews', id: 'review-2',
            attributes: {
              rating: 4, title: '', body: '希望增加功能', reviewerNickname: 'tester2',
              createdDate: '2026-12-21T09:00:00.000Z', territory: 'USA',
            },
          },
        ],
        included: [{
          type: 'customerReviewResponses', id: 'response-1',
          attributes: { responseBody: '谢谢支持', lastModifiedDate: '2026-12-23T02:00:00.000Z', state: 'PUBLISHED' },
        }],
      })
    }
    throw new Error(`unexpected URL ${url.toString()}`)
  }
  return { fetchImpl, requests, authorizations }
}

async function verifyJwt(token: string): Promise<Record<string, unknown>> {
  const [headerPart, claimsPart, signaturePart] = token.split('.')
  if (headerPart === undefined || claimsPart === undefined || signaturePart === undefined) {
    throw new Error('bad JWT')
  }
  const publicKeyDer = Buffer.from(
    publicKey.replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g, ''),
    'base64',
  )
  const verifyKey = await crypto.subtle.importKey(
    'spki',
    new Uint8Array(publicKeyDer),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  )
  const verified = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    verifyKey,
    new Uint8Array(Buffer.from(signaturePart, 'base64url')),
    new TextEncoder().encode(`${headerPart}.${claimsPart}`),
  )
  expect(verified).toBe(true)
  const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as Record<string, unknown>
  expect(header).toMatchObject({ alg: 'ES256', typ: 'JWT', kid: 'TESTKEY' })
  return JSON.parse(Buffer.from(claimsPart, 'base64url').toString('utf8')) as Record<string, unknown>
}

describe('iOS App Store', () => {
  it('从凭据 JSON 解析 API Key 并签发 ES256 JWT', async () => {
    const raw = JSON.stringify(credential)
    expect(parseAppStoreCredential(raw)).toMatchObject({ issuerId: 'test-issuer', keyId: 'TESTKEY' })
    expect(parseAppStoreCredential(raw).privateKey).toContain('-----BEGIN PRIVATE KEY-----')
    expect(resolveAppStoreCredential({
      APP_STORE_CONNECT_CREDENTIAL_IOS_MAIN: raw,
    }, 'ios-main')).toMatchObject({ issuerId: 'test-issuer', keyId: 'TESTKEY' })
    expect(() => resolveAppStoreCredential({}, 'ios-main'))
      .toThrow(/APP_STORE_CONNECT_CREDENTIAL_IOS_MAIN/)
    expect(() => parseAppStoreCredential('{}')).toThrow(/issuerId/)

    const token = await signAppStoreJwt(credential, NOW_SECONDS)
    const claims = await verifyJwt(token)
    expect(claims).toMatchObject({
      iss: 'test-issuer',
      aud: 'appstoreconnect-v1',
      iat: NOW_SECONDS,
      exp: NOW_SECONDS + 900,
    })
  })

  it('解析 Sales 日报：1F + 3F 为新下载、7F 为更新，负数单位按退款冲销', () => {
    expect(parseAppStoreSalesReport(salesDayReport(), 'io.xuxiaowei.www')).toEqual({
      firstDownloads: 3,
      redownloads: 2,
      updateDownloads: 2,
    })
    expect(parseAppStoreSalesReport('', 'io.xuxiaowei.www')).toEqual({
      firstDownloads: 0,
      redownloads: 0,
      updateDownloads: 0,
    })
  })

  it('解析 App Analytics：按 Download Type 归类，忽略 Restore 和其他 App', () => {
    const rows = parseAppStoreAnalyticsReport(instances[1]!.csv, APPLE_ID, '2026-12-21')
    expect(rows).toEqual([
      {
        date: '2026-12-21', device: 'iPhone 15 Pro',
        newDownloads: 1, updateDownloads: 0, totalDownloads: 1,
      },
      {
        date: '2026-12-22', device: 'iPhone 15 Pro',
        newDownloads: 5, updateDownloads: 2, totalDownloads: 7,
      },
    ])
    const other = analyticsCsv([
      ['2026-12-22', '论坛坞', '999999999', 'First-time Download', '1.0', 'iPhone', 'iOS 26', 'App Store search', 'Product page', '', 'US', '50'],
      ['2026-12-22', '论坛坞', APPLE_ID, 'Restore', '1.0', 'iPhone', 'iOS 26', 'App Store search', 'Product page', '', 'US', '50'],
    ])
    expect(parseAppStoreAnalyticsReport(other, APPLE_ID, '2026-12-21')).toEqual([])
  })

  it('解析 App Analytics 的 TSV 报告', () => {
    const rows = parseAppStoreAnalyticsReport(
      instances[1]!.csv.replaceAll(',', '\t'), APPLE_ID, '2026-12-21',
    )
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({
      date: '2026-12-22', device: 'iPhone 15 Pro',
      newDownloads: 5, updateDownloads: 2, totalDownloads: 7,
    })
  })

  it('Sales 日报 Device 字段可作为 App Analytics 生成前的设备类别回退', () => {
    const rows = parseAppStoreSalesDeviceReport(salesDayReport(), 'io.xuxiaowei.www', '2026-12-22')
    expect(rows.find((row) => row.device === 'iPhone')).toMatchObject({
      date: '2026-12-22',
      newDownloads: 4,
      updateDownloads: 2,
      totalDownloads: 6,
    })
    expect(rows.find((row) => row.device === 'Desktop')).toMatchObject({
      newDownloads: 1,
      updateDownloads: 0,
      totalDownloads: 1,
    })
  })

  it('同步 Sales、评论与 Analytics；processingDate 较新的实例覆盖旧实例而不重复累加', async () => {
    const kv = new MemoryKV()
    const mock = createAppleFetch()
    const result = await syncAppStoreListing({
      listing,
      kv,
      credential,
      now: NOW,
      fetchImpl: mock.fetchImpl,
      baseUrl: 'https://api.test',
    })
    expect(result).toMatchObject({
      listingId: listing.id,
      appleId: APPLE_ID,
      from: '2026-12-21',
      to: '2026-12-23',
      days: 2,
      devices: 1,
      reviews: 2,
      analyticsPending: false,
      networkRetries: 0,
    })
    expect(mock.authorizations.length).toBeGreaterThan(0)
    expect(mock.authorizations.every((value) => value.startsWith('Bearer '))).toBe(true)
    expect((await verifyJwt(mock.authorizations[0]!.slice('Bearer '.length))).aud).toBe('appstoreconnect-v1')

    const snapshot = await readAppStoreSnapshot(kv, listing)
    expect(snapshot.days).toEqual({
      '2026-12-21': {
        date: '2026-12-21', firstDownloads: 1, redownloads: 0,
        newDownloads: 1, updateDownloads: 0, totalDownloads: 1,
      },
      '2026-12-22': {
        date: '2026-12-22', firstDownloads: 3, redownloads: 2,
        newDownloads: 5, updateDownloads: 2, totalDownloads: 7,
      },
    })
    expect(snapshot.analyticsProcessedThrough).toBe('2026-12-23')
    expect(Object.values(snapshot.deviceDays).map((row) => [row.date, row.device, row.totalDownloads]))
      .toEqual([['2026-12-21', 'iPhone 15 Pro', 1], ['2026-12-22', 'iPhone 15 Pro', 7]])
    expect(snapshot.reviews).toHaveLength(2)
    const first = snapshot.reviews.find((review) => review.id === 'review-1')
    expect(first).toMatchObject({
      rating: 5,
      title: '很好用',
      text: '界面很清爽',
      territory: 'CHN',
      developerReply: '谢谢支持',
    })
    expect(snapshot.reviews.find((review) => review.id === 'review-2')?.developerReply).toBeNull()
    expect(snapshot.lastError).toBeNull()
    expect((await readUpdateLog(kv, listing.id))[0]).toMatchObject({
      dimension: 'appstore',
      ok: true,
      scope: 'Sales 日报 / App Analytics',
    })

    const device = appStoreDeviceSnapshotForRange(listing, snapshot, '2026-12-21', '2026-12-22')
    expect(device.totals).toEqual({ newDownloads: 6, updateDownloads: 2, totalDownloads: 8 })

    // 同一 processingDate 已处理，下一次同步不应再次下载相同实例或丢失设备数据。
    const second = createAppleFetch()
    const again = await syncAppStoreListing({
      listing,
      kv,
      credential,
      now: NOW,
      fetchImpl: second.fetchImpl,
      baseUrl: 'https://api.test',
    })
    expect(again.devices).toBe(1)
    expect(second.requests.some((url) => url.pathname.includes('/segments'))).toBe(false)
    expect(Object.keys((await readAppStoreSnapshot(kv, listing)).deviceDays)).toHaveLength(2)
  })

  it('iOS 网络错误或超时会自动重试，成功后记录网络重试次数', async () => {
    const kv = new MemoryKV()
    const mock = createAppleFetch()
    let transientFailures = 2
    let attempts = 0
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/analyticsReports/report-old/instances' && transientFailures > 0) {
        transientFailures -= 1
        attempts += 1
        throw new TypeError('temporary network')
      }
      return mock.fetchImpl(input, init)
    }
    const result = await syncAppStoreListing({
      listing, kv, credential, now: NOW,
      fetchImpl: flakyFetch, baseUrl: 'https://api.test', retryDelaysMs: [0, 0],
    })
    expect(result.networkRetries).toBe(2)
    expect(attempts).toBe(2)
    const snapshot = await readAppStoreSnapshot(kv, listing)
    expect(snapshot.lastError).toBeNull()
    expect(snapshot.analyticsProcessedThrough).toBe('2026-12-23')
    expect((await readUpdateLog(kv, listing.id))[0]?.summary).toContain('网络重试 2 次')
  })

  it('iOS 网络重试耗尽后保留成功数据并记录一次失败', async () => {
    const kv = new MemoryKV()
    await syncAppStoreListing({
      listing, kv, credential, now: NOW,
      fetchImpl: createAppleFetch().fetchImpl, baseUrl: 'https://api.test',
    })
    let attempts = 0
    const alwaysFail: typeof fetch = async () => {
      attempts += 1
      throw new TypeError('network down')
    }
    await expect(syncAppStoreListing({
      listing, kv, credential, now: new Date('2026-12-25T01:00:00.000Z'),
      from: '2026-12-21', to: '2026-12-21',
      fetchImpl: alwaysFail, baseUrl: 'https://api.test', retryDelaysMs: [0, 0],
    })).rejects.toThrow(/已自动重试 2 次/)
    expect(attempts).toBe(3)
    const snapshot = await readAppStoreSnapshot(kv, listing)
    expect(Object.keys(snapshot.days)).toHaveLength(2)
    expect(snapshot.lastError).toMatchObject({
      code: 'app_store_network_error',
      consecutiveFailures: 1,
    })
    const log = (await readUpdateLog(kv, listing.id))[0]
    expect(log).toMatchObject({ ok: false })
    expect(log?.error?.message).toContain('已自动重试 2 次')
  })

  it('同步失败时保留上次成功数据并记录错误，支持经受保护的同步入口触发', async () => {
    const kv = new MemoryKV()
    const mock = createAppleFetch()
    await syncAppStoreListing({
      listing, kv, credential, now: NOW,
      fetchImpl: mock.fetchImpl, baseUrl: 'https://api.test',
    })
    let failedCalls = 0
    const failFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/v1/salesReports') {
        failedCalls += 1
        return jsonResponse({ errors: [{ detail: 'test failure' }] }, 500)
      }
      return mock.fetchImpl(input, init)
    }
    await expect(syncAppStoreListing({
      listing, kv, credential, now: new Date('2026-12-25T01:00:00.000Z'),
      fetchImpl: failFetch, baseUrl: 'https://api.test',
    })).rejects.toThrow(/HTTP 500/)
    expect(failedCalls).toBeGreaterThan(0)
    let snapshot = await readAppStoreSnapshot(kv, listing)
    expect(Object.keys(snapshot.days)).toHaveLength(2)
    expect(snapshot.lastError).toMatchObject({ code: 'app_store_sales_error' })

    const bodyText = JSON.stringify({ listingId: listing.id, dimension: 'appstore' })
    const request = new Request('https://example.test/internal/sync', {
      method: 'POST',
      headers: new Headers(buildSyncHeaders('test-sync-secret', bodyText, NOW_SECONDS)),
      body: bodyText,
    })
    const pending: Promise<unknown>[] = []
    const okMock = createAppleFetch()
    const response = await handleRequest(request, {
      env: {
        SYNC_HMAC_SECRET: 'test-sync-secret',
        APP_STORE_CONNECT_CREDENTIAL_IOS_MAIN: JSON.stringify(credential),
      },
      kv,
      now: () => NOW,
      fetchImpl: okMock.fetchImpl,
      context: { waitUntil: (promise) => { pending.push(promise) } },
    })
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({ accepted: true })
    await Promise.all(pending)
    snapshot = await readAppStoreSnapshot(kv, listing)
    expect(snapshot.lastError).toBeNull()
  })

  it('App Analytics 暂无实例时，机型 / 设备先用 Sales 设备类别并标记待生成', async () => {
    const kv = new MemoryKV()
    const result = await syncAppStoreListing({
      listing, kv, credential, now: NOW,
      fetchImpl: createAppleFetch({ noAnalytics: true }).fetchImpl,
      baseUrl: 'https://api.test',
    })
    expect(result).toMatchObject({ analyticsPending: true, devices: 2 })
    const snapshot = await readAppStoreSnapshot(kv, listing)
    expect(snapshot.analyticsProcessedThrough).toBeNull()
    expect(new Set(Object.values(snapshot.deviceDays).map((row) => row.device)))
      .toEqual(new Set(['Desktop', 'iPhone']))
    expect((await readUpdateLog(kv, listing.id))[0]?.summary).toContain('App Analytics 待生成')
  })

  it('iOS 数据进入 /api/stats、/api/models、/api/comments 和 /api/appstore', async () => {
    const kv = new MemoryKV()
    await syncAppStoreListing({
      listing, kv, credential, now: NOW,
      fetchImpl: createAppleFetch().fetchImpl, baseUrl: 'https://api.test',
    })
    const stats = await handleRequest(
      new Request('https://example.test/api/stats?app=forum-dock&from=2026-12-21&to=2026-12-22'),
      { env: {}, kv },
    )
    expect(stats.status).toBe(200)
    const statsBody = await stats.json() as {
      listings: Array<{
        id: string
        provider: string
        days: Array<{ date: string; newDownloads: number; updateDownloads: number; totalDownloads: number }>
        totals: { totalDownloads: number }
      }>
    }
    const iosStats = statsBody.listings.find((item) => item.id === listing.id)
    expect(iosStats).toMatchObject({
      provider: 'ios-app-store',
      totals: { newDownloads: 6, updateDownloads: 2, totalDownloads: 8 },
    })
    expect(iosStats?.days.map((day) => day.date)).toEqual(['2026-12-21', '2026-12-22'])

    const models = await handleRequest(
      new Request('https://example.test/api/models?app=forum-dock&from=2026-12-21&to=2026-12-22&channels=forum-dock-ios-app-store'),
      { env: {}, kv },
    )
    const modelsBody = await models.json() as {
      listings: Array<{
        id: string
        supported: boolean
        snapshots: Array<{ from: string; to: string; rows: Array<{ deviceName: string; totalDownloads: number }>; totals: { totalDownloads: number } }>
      }>
    }
    const iosModels = modelsBody.listings.find((item) => item.id === listing.id)
    expect(iosModels?.supported).toBe(true)
    expect(iosModels?.snapshots[0]).toMatchObject({
      from: '2026-12-21', to: '2026-12-22', totals: { totalDownloads: 8 },
    })
    expect(iosModels?.snapshots[0]?.rows).toMatchObject([{ deviceName: 'iPhone 15 Pro', totalDownloads: 8 }])

    const comments = await handleRequest(
      new Request('https://example.test/api/comments?app=forum-dock'),
      { env: {}, kv },
    )
    const commentsBody = await comments.json() as {
      listings: Array<{
        id: string
        provider: string
        totalComments: number
        comments: Array<{ content: string; rating: number; countryCode?: string; replies: Array<{ content: string }>; version: string; phoneType: string }>
      }>
    }
    const iosComments = commentsBody.listings.find((item) => item.id === listing.id)
    expect(iosComments).toMatchObject({ provider: 'ios-app-store', totalComments: 2 })
    expect(iosComments?.comments.find((comment) => comment.content === '界面很清爽')).toMatchObject({
      rating: 5,
      countryCode: 'CHN',
    })
    expect(iosComments?.comments.find((comment) => comment.content === '界面很清爽')?.replies[0]?.content).toBe('谢谢支持')
    expect(iosComments?.comments[0]).toMatchObject({ version: '', phoneType: '' })

    const appstore = await handleRequest(
      new Request('https://example.test/api/appstore?app=forum-dock'),
      { env: {}, kv },
    )
    expect(appstore.status).toBe(200)
    const appstoreBody = await appstore.json() as {
      listings: Array<{ id: string; days: unknown[]; deviceDays: unknown[]; reviews: unknown[] }>
    }
    expect(appstoreBody.listings.find((item) => item.id === listing.id)).toMatchObject({
      days: expect.any(Array),
      deviceDays: expect.any(Array),
      reviews: expect.any(Array),
    })
  })
})
