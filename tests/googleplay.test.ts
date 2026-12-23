import { describe, expect, it } from 'vitest'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { handleRequest } from '../server/app'
import { buildSyncHeaders } from '../server/auth'
import { findListing } from '../server/config'
import {
  buildGooglePlayResponse,
  googlePlayDeviceSnapshotForRange,
  parseCsv,
  parseGooglePlayServiceAccount,
  readGooglePlaySnapshot,
  resolveGooglePlayCredential,
  syncGooglePlayListing,
  type GooglePlayServiceAccount,
} from '../server/googleplay'
import { MemoryKV } from '../server/kv'
import { readUpdateLog } from '../server/update-log'

const listing = findListing('forum-dock-google-play')!
const NOW = new Date('2026-12-22T11:20:00.000Z')
const PACKAGE_NAME = 'io.xuxiaowei.android'
const BUCKET = 'pubsite_prod_5347494684247700783'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
const account: GooglePlayServiceAccount = {
  clientEmail: 'test-google-play@example.test',
  privateKey,
  privateKeyId: 'test-key-id',
  tokenUri: 'https://oauth.test/token',
}
const accountJson = JSON.stringify({
  type: 'service_account',
  client_email: account.clientEmail,
  private_key: account.privateKey,
  private_key_id: account.privateKeyId,
  token_uri: account.tokenUri,
})

const installHeader = [
  'Date', 'Package name', 'Daily Device Installs', 'Daily Device Uninstalls',
  'Daily Device Upgrades', 'Total User Installs', 'Daily User Installs',
  'Daily User Uninstalls', 'Active Device Installs', 'Install events',
  'Update events', 'Uninstall events',
]
const deviceHeader = [installHeader[0]!, installHeader[1]!, 'Device', ...installHeader.slice(2)]
const ratingHeader = ['Date', 'Package Name', 'Daily Average Rating', 'Total Average Rating']
const reviewHeader = [
  'Package Name', 'App Version Code', 'App Version Name', 'Reviewer Language',
  'Device', 'Review Submit Date and Time', 'Review Submit Millis Since Epoch',
  'Review Last Update Date and Time', 'Review Last Update Millis Since Epoch',
  'Star Rating', 'Review Title', 'Review Text', 'Developer Reply Date and Time',
  'Developer Reply Millis Since Epoch', 'Developer Reply Text', 'Review Link',
]

function csv(rows: string[][]): string {
  return `${rows.map((row) => row.map((cell) => {
    if (/[",\n]/.test(cell)) return `"${cell.replaceAll('"', '""')}"`
    return cell
  }).join(',')).join('\r\n')}\r\n`
}

function installRow(date: string, installs: number, updates: number, uninstalls: number, active: number): string[] {
  return [date, PACKAGE_NAME, '0', '0', '0', '0', '0', '0', String(active), String(installs), String(updates), String(uninstalls)]
}

function deviceRow(date: string, device: string, installs: number, updates: number, uninstalls: number, active: number): string[] {
  return [date, PACKAGE_NAME, device, '0', '0', '0', '0', '0', '0', String(active), String(installs), String(updates), String(uninstalls)]
}

function reviewRow(params: {
  id: string
  submittedAt: number
  rating: number
  text: string
  reply?: string
}): string[] {
  const submitted = new Date(params.submittedAt).toISOString().replace('.000Z', 'Z')
  const replyAt = params.reply ? params.submittedAt + 60_000 : 0
  return [
    PACKAGE_NAME, '12', '0.1.2', 'zh-Hans', 'pudding',
    submitted, String(params.submittedAt), submitted, String(params.submittedAt),
    String(params.rating), 'A title', params.text,
    params.reply ? new Date(replyAt).toISOString().replace('.000Z', 'Z') : '',
    params.reply ? String(replyAt) : '', params.reply ?? '',
    `https://play.google.com/console/developers/5347494684247700783/app/1/user-feedback/review-details?reviewId=${params.id}&corpus=PUBLIC_REVIEWS`,
  ]
}

const reportObjects = [
  `stats/installs/installs_${PACKAGE_NAME}_202610_overview.csv`,
  `stats/installs/installs_${PACKAGE_NAME}_202611_overview.csv`,
  `stats/installs/installs_${PACKAGE_NAME}_202611_device.csv`,
  `stats/installs/installs_${PACKAGE_NAME}_202612_overview.csv`,
  `stats/installs/installs_${PACKAGE_NAME}_202612_device.csv`,
  `stats/ratings/ratings_${PACKAGE_NAME}_202611_overview.csv`,
  `stats/ratings/ratings_${PACKAGE_NAME}_202612_overview.csv`,
  `reviews/reviews_${PACKAGE_NAME}_202612.csv`,
]

const reports: Record<string, string> = {
  [`stats/installs/installs_${PACKAGE_NAME}_202611_overview.csv`]: csv([
    installHeader,
    installRow('2026-10-31', 99, 99, 99, 99),
    installRow('2026-11-01', 1, 2, 0, 8),
    installRow('2026-11-30', 0, 4, 1, 7),
  ]),
  [`stats/installs/installs_${PACKAGE_NAME}_202611_device.csv`]: csv([
    deviceHeader,
    deviceRow('2026-11-01', 'pudding', 1, 0, 0, 3),
    deviceRow('2026-11-30', 'unknown', 0, 4, 1, 2),
  ]),
  [`stats/installs/installs_${PACKAGE_NAME}_202612_overview.csv`]: csv([
    installHeader,
    installRow('2026-12-01', 2, 3, 0, 10),
    installRow('2026-12-02', 1, 0, 1, 9),
  ]),
  [`stats/installs/installs_${PACKAGE_NAME}_202612_device.csv`]: csv([
    deviceHeader,
    deviceRow('2026-12-01', 'pudding', 1, 1, 0, 5),
    deviceRow('2026-12-01', 'houji', 1, 2, 0, 4),
    deviceRow('2026-12-02', 'pudding', 1, 0, 0, 6),
  ]),
  [`stats/ratings/ratings_${PACKAGE_NAME}_202611_overview.csv`]: csv([
    ratingHeader,
    ['2026-11-30', PACKAGE_NAME, '4.5', '4.8'],
  ]),
  [`stats/ratings/ratings_${PACKAGE_NAME}_202612_overview.csv`]: csv([
    ratingHeader,
    ['2026-12-01', PACKAGE_NAME, '5.0', '4.9'],
    ['2026-12-02', PACKAGE_NAME, '0.0', '4.9'],
  ]),
  [`reviews/reviews_${PACKAGE_NAME}_202612.csv`]: csv([
    reviewHeader,
    reviewRow({
      id: 'review-1',
      submittedAt: Date.UTC(2026, 11, 8, 4, 41, 35),
      rating: 5,
      text: '很方便, "好用"',
      reply: '谢谢支持',
    }),
    reviewRow({
      id: 'review-2',
      submittedAt: Date.UTC(2026, 11, 7, 7, 0, 0),
      rating: 4,
      text: '第一行\n第二行',
    }),
  ]),
}

function utf16Response(text: string): Response {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
  return new Response(new Uint8Array(bytes), { status: 200 })
}

function createGoogleFetch(options: { failReports?: boolean } = {}): {
  fetchImpl: typeof fetch
  requests: Array<{ url: string; method: string; authorization: string | null }>
  tokenAssertions: string[]
} {
  const requests: Array<{ url: string; method: string; authorization: string | null }> = []
  const tokenAssertions: string[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const headers = new Headers(init?.headers)
    const method = init?.method ?? 'GET'
    requests.push({ url: `${url.origin}${url.pathname}`, method, authorization: headers.get('authorization') })
    if (url.origin === 'https://oauth.test') {
      const form = new URLSearchParams(String(init?.body ?? ''))
      tokenAssertions.push(form.get('assertion') ?? '')
      return Response.json({ access_token: 'test-google-token', expires_in: 3600, token_type: 'Bearer' })
    }
    if (url.origin !== 'https://storage.test' && url.origin !== 'https://storage.googleapis.com') {
      throw new Error(`unexpected origin ${url.origin}`)
    }
    if (url.pathname === `/storage/v1/b/${BUCKET}/o`) {
      return Response.json({ items: reportObjects.map((name) => ({ name })) })
    }
    const marker = `/storage/v1/b/${BUCKET}/o/`
    if (url.pathname.startsWith(marker)) {
      if (options.failReports === true) {
        return Response.json({ error: { message: 'permission denied' } }, { status: 403 })
      }
      const objectName = decodeURIComponent(url.pathname.slice(marker.length))
      const text = reports[objectName]
      if (text === undefined) throw new Error(`unexpected object ${objectName}`)
      return utf16Response(text)
    }
    throw new Error(`unexpected URL ${url.toString()}`)
  }
  return { fetchImpl, requests, tokenAssertions }
}

function verifyJwt(assertion: string): Record<string, unknown> {
  const [headerPart, claimsPart, signaturePart] = assertion.split('.')
  if (headerPart === undefined || claimsPart === undefined || signaturePart === undefined) {
    throw new Error('bad JWT')
  }
  const verified = createVerify('RSA-SHA256')
    .update(`${headerPart}.${claimsPart}`)
    .verify(publicKey, Buffer.from(signaturePart, 'base64url'))
  expect(verified).toBe(true)
  const header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8')) as Record<string, unknown>
  expect(header).toMatchObject({ alg: 'RS256', typ: 'JWT', kid: 'test-key-id' })
  return JSON.parse(Buffer.from(claimsPart, 'base64url').toString('utf8')) as Record<string, unknown>
}

describe('Google Play 报表', () => {
  it('将 UTF-16 CSV 解析为对象，并处理引号、逗号和换行', () => {
    expect(parseCsv('A,B\r\n"带,逗号","第一行\n第二行"\r\n"带""引号",x\r\n')).toEqual([
      ['A', 'B'],
      ['带,逗号', '第一行\n第二行'],
      ['带"引号', 'x'],
    ])
  })

  it('用服务账号签发 RS256 JWT，读取安装/设备/评分/评论并保存快照', async () => {
    const kv = new MemoryKV()
    const mock = createGoogleFetch()
    const result = await syncGooglePlayListing({
      listing,
      kv,
      credential: account,
      now: NOW,
      fetchImpl: mock.fetchImpl,
      storageBaseUrl: 'https://storage.test',
    })
    expect(result).toMatchObject({
      listingId: listing.id,
      packageName: PACKAGE_NAME,
      months: 2,
      days: 4,
      reviews: 2,
    })
    expect(mock.tokenAssertions).toHaveLength(1)
    const claims = verifyJwt(mock.tokenAssertions[0]!)
    expect(claims.iss).toBe('test-google-play@example.test')
    expect(claims.aud).toBe('https://oauth.test/token')
    expect(String(claims.scope)).toContain('devstorage.read_only')
    expect(mock.requests.some((request) => request.url.endsWith('/storage/v1/b/' + BUCKET + '/o'))).toBe(true)
    expect(mock.requests
      .filter((request) =>
        request.url.startsWith('https://storage.test') ||
        request.url.startsWith('https://storage.googleapis.com'),
      )
      .every((request) => request.authorization === 'Bearer test-google-token')).toBe(true)

    const snapshot = await readGooglePlaySnapshot(kv, listing)
    expect(snapshot.days.map((day) => day.date)).toEqual([
      '2026-11-01', '2026-11-30', '2026-12-01', '2026-12-02',
    ])
    expect(snapshot.days[2]).toEqual({
      date: '2026-12-01', installs: 2, updates: 3, uninstalls: 0, activeDevices: 10,
    })
    expect(snapshot.deviceDays).toHaveLength(5)
    expect(new Set(snapshot.deviceDays.map((day) => day.device))).toEqual(new Set(['pudding', 'houji', 'unknown']))
    expect(snapshot.reviews.map((review) => review.id).sort()).toEqual(['review-1', 'review-2'])
    const first = snapshot.reviews.find((review) => review.id === 'review-1')
    expect(first).toMatchObject({
      rating: 5,
      text: '很方便, "好用"',
      developerReply: '谢谢支持',
      developerReplyAt: Date.UTC(2026, 11, 8, 4, 42, 35),
    })
    expect(snapshot.reviews.find((review) => review.id === 'review-2')?.text).toBe('第一行\n第二行')
    expect(snapshot.ratings.at(-1)?.totalAverage).toBe(4.9)
    expect(snapshot.lastError).toBeNull()
    expect((await readUpdateLog(kv, listing.id))[0]).toMatchObject({
      dimension: 'googleplay',
      ok: true,
      scope: '月度报表',
    })
    const ranged = googlePlayDeviceSnapshotForRange(listing, snapshot, '2026-11-30', '2026-12-01')
    expect(ranged).toMatchObject({
      from: '2026-11-30',
      to: '2026-12-01',
      totals: { newDownloads: 2, updateDownloads: 7, totalDownloads: 9 },
    })

    const response = await buildGooglePlayResponse(
      { apps: [{ id: 'forum-dock', name: '论坛坞', listings: [listing] }] },
      'forum-dock',
      kv,
      NOW,
    )
    expect(response.listings[0]?.days).toHaveLength(4)
    expect(response.listings[0]?.reviews).toHaveLength(2)
  })

  it('OAuth 与存储网络错误会重试，成功后清空连续失败次数', async () => {
    const kv = new MemoryKV()
    let oauthCalls = 0
    const alwaysFailOAuth: typeof fetch = async (input) => {
      if (new URL(String(input)).origin === 'https://oauth.test') {
        oauthCalls += 1
        throw new TypeError('network down')
      }
      throw new Error('unexpected request')
    }
    await expect(syncGooglePlayListing({
      listing,
      kv,
      credential: account,
      now: NOW,
      fetchImpl: alwaysFailOAuth,
      storageBaseUrl: 'https://storage.test',
      retryDelaysMs: [0, 0],
    })).rejects.toThrow(/已自动重试 2 次/)
    expect(oauthCalls).toBe(3)
    let snapshot = await readGooglePlaySnapshot(kv, listing)
    expect(snapshot.lastError).toMatchObject({
      code: 'google_play_network_error',
      consecutiveFailures: 1,
    })

    await expect(syncGooglePlayListing({
      listing,
      kv,
      credential: account,
      now: NOW,
      fetchImpl: alwaysFailOAuth,
      storageBaseUrl: 'https://storage.test',
      retryDelaysMs: [0, 0],
    })).rejects.toThrow(/network down|网络错误/)
    snapshot = await readGooglePlaySnapshot(kv, listing)
    expect(snapshot.lastError?.consecutiveFailures).toBe(2)

    const mock = createGoogleFetch()
    let oauthAttempts = 0
    let listCalls = 0
    const flaky: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.origin === 'https://oauth.test') {
        oauthAttempts += 1
        if (oauthAttempts === 1) throw new TypeError('oauth transient')
      }
      if (url.pathname === `/storage/v1/b/${BUCKET}/o`) {
        listCalls += 1
        if (listCalls === 1) throw new TypeError('storage transient')
      }
      return mock.fetchImpl(input, init)
    }
    const result = await syncGooglePlayListing({
      listing,
      kv,
      credential: account,
      now: NOW,
      fetchImpl: flaky,
      storageBaseUrl: 'https://storage.test',
      retryDelaysMs: [0, 0],
    })
    expect(result.networkRetries).toBe(2)
    expect(oauthAttempts).toBe(2)
    expect(listCalls).toBe(2)
    snapshot = await readGooglePlaySnapshot(kv, listing)
    expect(snapshot.lastError).toBeNull()
    expect(snapshot.days).toHaveLength(4)
  })

  it('同步失败时保留成功数据，并记录公开错误', async () => {
    const kv = new MemoryKV()
    await syncGooglePlayListing({
      listing,
      kv,
      credential: account,
      now: NOW,
      fetchImpl: createGoogleFetch().fetchImpl,
      storageBaseUrl: 'https://storage.test',
    })
    await expect(syncGooglePlayListing({
      listing,
      kv,
      credential: account,
      now: new Date('2026-12-23T11:20:00.000Z'),
      fetchImpl: createGoogleFetch({ failReports: true }).fetchImpl,
      storageBaseUrl: 'https://storage.test',
    })).rejects.toThrow(/HTTP 403/)
    const snapshot = await readGooglePlaySnapshot(kv, listing)
    expect(snapshot.days).toHaveLength(4)
    expect(snapshot.lastError).toMatchObject({ code: 'google_play_storage_error' })
    expect(snapshot.lastError?.message).not.toContain('test-google-token')
  })

  it('通过受保护的同步入口写入，公开 API 不泄露服务账号私钥', async () => {
    const kv = new MemoryKV()
    const bodyText = JSON.stringify({ listingId: listing.id, dimension: 'googleplay' })
    const request = new Request('https://example.test/internal/sync', {
      method: 'POST',
      headers: new Headers(buildSyncHeaders('test-sync-secret', bodyText, Math.floor(NOW.getTime() / 1000))),
      body: bodyText,
    })
    const pending: Promise<unknown>[] = []
    const mock = createGoogleFetch()
    const response = await handleRequest(request, {
      env: {
        SYNC_HMAC_SECRET: 'test-sync-secret',
        GOOGLE_PLAY_CREDENTIAL_GOOGLE_PLAY_REPORTS_READER: accountJson,
      },
      kv,
      now: () => NOW,
      fetchImpl: mock.fetchImpl,
      context: { waitUntil: (promise) => { pending.push(promise) } },
    })
    expect(response.status).toBe(202)
    await Promise.all(pending)

    const api = await handleRequest(new Request('https://example.test/api/googleplay?app=forum-dock'), { env: {}, kv })
    expect(api.status).toBe(200)
    const apiText = await api.text()
    const body = JSON.parse(apiText) as {
      listings: Array<{
        id: string
        days: Array<{ date: string }>
        reviews: unknown[]
        lastError: { code: string; message: string } | null
      }>
    }
    expect(body.listings[0]).toMatchObject({ id: listing.id })
    expect(body.listings[0]?.lastError).toBeNull()
    expect(body.listings[0]?.days).toHaveLength(4)
    expect(body.listings[0]?.reviews).toHaveLength(2)
    expect(apiText).not.toContain('private_key')
    expect(apiText).not.toContain('test-google-play@example.test')
    expect(apiText).not.toContain('googlePlayCredential')

    const meta = await handleRequest(new Request('https://example.test/api/meta'), { env: {}, kv })
    const metaText = await meta.text()
    expect(metaText).toContain('forum-dock-google-play')
    expect(metaText).not.toContain('private_key')
    expect(metaText).not.toContain('GOOGLE_PLAY_CREDENTIAL')

    const stats = await handleRequest(
      new Request('https://example.test/api/stats?app=forum-dock&from=2026-11-01&to=2026-12-02'),
      { env: {}, kv },
    )
    const statsBody = await stats.json() as {
      listings: Array<{
        id: string
        provider: string
        days: Array<{ date: string; newDownloads: number; updateDownloads: number; totalDownloads: number }>
        totals: { newDownloads: number; updateDownloads: number; totalDownloads: number }
      }>
    }
    const googleStats = statsBody.listings.find((item) => item.id === listing.id)
    expect(googleStats).toMatchObject({
      provider: 'google-play',
      totals: { newDownloads: 4, updateDownloads: 9, totalDownloads: 13 },
    })
    expect(googleStats?.days).toHaveLength(4)
    expect(googleStats?.days[0]).toEqual({
      date: '2026-11-01', newDownloads: 1, updateDownloads: 2, totalDownloads: 3,
    })

    const models = await handleRequest(new Request('https://example.test/api/models?app=forum-dock'), { env: {}, kv })
    const modelsBody = await models.json() as {
      listings: Array<{
        id: string
        supported: boolean
        snapshots: Array<{ key: string; rows: Array<{ deviceName: string }>; totals: { totalDownloads: number } }>
      }>
    }
    const googleModels = modelsBody.listings.find((item) => item.id === listing.id)
    expect(googleModels?.supported).toBe(true)
    expect(googleModels?.snapshots.map((snapshot) => snapshot.key))
      .toEqual(['7d', '30d', '90d', '365d', 'all'])
    expect(googleModels?.snapshots.find((snapshot) => snapshot.key === 'all')?.totals.totalDownloads).toBe(11)

    const comments = await handleRequest(new Request('https://example.test/api/comments?app=forum-dock'), { env: {}, kv })
    const commentsBody = await comments.json() as {
      listings: Array<{
        id: string
        provider: string
        totalComments: number
        comments: Array<{ title?: string; likes?: number; replies: Array<{ content: string }> }>
      }>
    }
    const googleComments = commentsBody.listings.find((item) => item.id === listing.id)
    expect(googleComments).toMatchObject({ provider: 'google-play', totalComments: 2 })
    expect(googleComments?.comments.find((comment) => comment.title === 'A title')?.likes).toBeUndefined()
    expect(googleComments?.comments.find((comment) => comment.title === 'A title')?.replies[0]?.content).toBe('谢谢支持')
  })

  it('凭据引用缺失时报出明确的未配置错误', () => {
    expect(resolveGooglePlayCredential({
      GOOGLE_PLAY_CREDENTIAL_GOOGLE_PLAY_REPORTS_READER: accountJson,
    }, 'google-play-reports-reader')).toMatchObject({
      clientEmail: account.clientEmail,
      privateKeyId: account.privateKeyId,
      tokenUri: account.tokenUri,
    })
    expect(() => resolveGooglePlayCredential({}, 'google-play-reports-reader'))
      .toThrow(/GOOGLE_PLAY_CREDENTIAL_GOOGLE_PLAY_REPORTS_READER/)
    expect(() => parseGooglePlayServiceAccount('{}')).toThrow(/client_email/)
  })
})
