import { describe, expect, it } from 'vitest'
import { handleRequest } from '../server/app'
import { buildSyncHeaders } from '../server/auth'
import { findListing } from '../server/config'
import {
  buildAppStoreImportPatch,
  buildGooglePlayImportPatch,
  type AppStoreImportRequest,
  type GooglePlayImportRequest,
} from '../server/import'
import { MemoryKV } from '../server/kv'
import {
  readAppStoreSnapshot,
  writeAppStoreSnapshot,
} from '../server/appstore'
import {
  readGooglePlaySnapshot,
  writeGooglePlaySnapshot,
} from '../server/googleplay'
import { readUpdateLog } from '../server/update-log'
import type {
  AppStoreDay,
  AppStoreDeviceDay,
  AppStoreReview,
  AppStoreSnapshot,
  GooglePlayDay,
  GooglePlayDeviceDay,
  GooglePlayRatingDay,
  GooglePlayReview,
  GooglePlaySnapshot,
} from '../shared/types'

const iosListing = findListing('forum-dock-ios-app-store')!
const googleListing = findListing('forum-dock-google-play')!
const SECRET = 'test-import-secret'
const NOW = new Date('2026-12-26T05:10:00.000Z')
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000)
const OLD_IOS = '2026-12-23T17:22:36.893Z'
const NEW_IOS = '2026-12-26T04:52:12.791Z'
const OLD_GOOGLE = '2026-12-24T05:29:39.306Z'
const NEW_GOOGLE = '2026-12-26T04:54:30.286Z'

function appDay(date: string, newDownloads: number, updateDownloads: number): AppStoreDay {
  return {
    date,
    firstDownloads: newDownloads,
    redownloads: 0,
    newDownloads,
    updateDownloads,
    totalDownloads: newDownloads + updateDownloads,
  }
}

function appDevice(
  date: string,
  device: string,
  newDownloads: number,
  updateDownloads = 0,
): AppStoreDeviceDay {
  return {
    date,
    device,
    newDownloads,
    updateDownloads,
    totalDownloads: newDownloads + updateDownloads,
  }
}

const appReview: AppStoreReview = {
  id: 'review-1',
  rating: 5,
  title: '好用',
  text: '界面清晰',
  territory: 'CHN',
  submittedAt: 1798044214000,
  developerReply: null,
  developerReplyAt: null,
}

const appPatchDevices = [
  appDevice('2026-12-21', 'iPhone', 3),
  appDevice('2026-12-21', 'Desktop', 1),
  appDevice('2026-12-22', 'iPhone', 4),
  appDevice('2026-12-22', 'Desktop', 1),
  appDevice('2026-12-23', 'iPhone', 1),
  appDevice('2026-12-23', 'Desktop', 1),
  appDevice('2026-12-24', 'iPhone', 2),
  appDevice('2026-12-24', 'Desktop', 1),
]

function baseIosSnapshot(): AppStoreSnapshot {
  return {
    schemaVersion: 1,
    listingId: iosListing.id,
    appleId: iosListing.appId!,
    days: {
      '2026-12-21': appDay('2026-12-21', 1, 0),
      '2026-12-22': appDay('2026-12-22', 1, 0),
    },
    deviceDays: {
      '2026-12-21|iPhone': appDevice('2026-12-21', 'iPhone', 1),
      '2026-12-22|Desktop': appDevice('2026-12-22', 'Desktop', 1),
      '2026-12-23|iPhone': appDevice('2026-12-23', 'iPhone', 9),
    },
    reviews: [],
    analyticsProcessedThrough: null,
    lastAttemptAt: '2026-12-26T04:45:03.011Z',
    lastSuccessAt: OLD_IOS,
    lastError: {
      at: '2026-12-26T04:45:03.011Z',
      code: 'app_store_network_error',
      message: '读取 App Analytics 报表目录失败',
      consecutiveFailures: 11,
    },
    updatedAt: OLD_IOS,
  }
}

const appStorePatch = {
  days: [appDay('2026-12-22', 5, 2), appDay('2026-12-24', 2, 0)],
  deviceDays: appPatchDevices,
  reviews: [appReview],
  analyticsProcessedThrough: '2026-12-25',
}

function appStoreImport(lastSuccessAt: string, baseLastSuccessAt: string | null = OLD_IOS): AppStoreImportRequest {
  return {
    listingId: iosListing.id,
    dimension: 'appstore',
    baseLastSuccessAt,
    lastSuccessAt,
    patch: appStorePatch,
  }
}

function signedImport(body: unknown): Request {
  const text = JSON.stringify(body)
  return new Request('https://example.test/internal/import', {
    method: 'POST',
    headers: new Headers(buildSyncHeaders(SECRET, text, NOW_SECONDS)),
    body: text,
  })
}

async function importFrom(request: Request, kv: MemoryKV): Promise<Response> {
  return handleRequest(request, {
    env: { SYNC_HMAC_SECRET: SECRET },
    kv,
    now: () => NOW,
  })
}

function googleDay(date: string, installs: number, updates: number, uninstalls = 0): GooglePlayDay {
  return { date, installs, updates, uninstalls, activeDevices: 100 }
}

function googleDevice(
  date: string,
  device: string,
  installs: number,
  updates: number,
): GooglePlayDeviceDay {
  return { date, device, installs, updates, uninstalls: 0, activeDevices: 10 }
}

function googleRating(date: string, dailyAverage: number, totalAverage: number): GooglePlayRatingDay {
  return { date, dailyAverage, totalAverage }
}

function googleReview(id: string, submittedAt: number, updatedAt: number): GooglePlayReview {
  return {
    id,
    submittedAt,
    updatedAt,
    rating: 4,
    title: '评论',
    text: '内容',
    device: 'Pixel 9',
    language: 'zh_CN',
    appVersionCode: '1',
    appVersionName: '1.0',
    developerReply: null,
    developerReplyAt: null,
  }
}

function baseGoogleSnapshot(): GooglePlaySnapshot {
  return {
    schemaVersion: 1,
    listingId: googleListing.id,
    packageName: googleListing.packageName!,
    days: [googleDay('2026-11-01', 1, 2), googleDay('2026-12-19', 3, 4)],
    deviceDays: [googleDevice('2026-12-19', 'Pixel 9', 3, 4)],
    reviews: [googleReview('review-old', 1790000000000, 1790000000000)],
    ratings: [googleRating('2026-12-19', 4.1, 4.2)],
    reportMonths: ['202611', '202612'],
    lastAttemptAt: '2026-12-26T04:45:43.048Z',
    lastSuccessAt: OLD_GOOGLE,
    lastError: null,
  }
}

function googleImport(lastSuccessAt: string, baseLastSuccessAt: string | null = OLD_GOOGLE): GooglePlayImportRequest {
  return {
    listingId: googleListing.id,
    dimension: 'googleplay',
    baseLastSuccessAt,
    lastSuccessAt,
    patch: {
      days: [googleDay('2026-12-19', 30, 40), googleDay('2026-12-20', 5, 6), googleDay('2026-12-21', 7, 8)],
      deviceDays: [
        googleDevice('2026-12-19', 'Pixel 9', 30, 40),
        googleDevice('2026-12-20', 'Pixel 9', 5, 6),
        googleDevice('2026-12-21', 'Pixel 9', 7, 8),
      ],
      ratings: [googleRating('2026-12-20', 4.4, 4.3), googleRating('2026-12-21', 4.5, 4.4)],
      reviews: [googleReview('review-old', 1790000000000, 1791000000000), googleReview('review-new', 1791000000000, 1791000000000)],
      reportMonths: ['202701'],
    },
  }
}

describe('本地增量导入', () => {
  it('只计算 iOS 的变化行，Analytics 首次出现时带上完整设备明细', () => {
    const base = baseIosSnapshot()
    const local: AppStoreSnapshot = {
      ...base,
      days: { ...base.days, '2026-12-22': appDay('2026-12-22', 5, 2), '2026-12-24': appDay('2026-12-24', 2, 0) },
      deviceDays: Object.fromEntries(appPatchDevices.map((row) => [`${row.date}|${row.device}`, row])),
      reviews: [appReview],
      analyticsProcessedThrough: '2026-12-25',
      lastSuccessAt: NEW_IOS,
      lastError: null,
    }
    const patch = buildAppStoreImportPatch(
      {
        days: Object.values(base.days),
        deviceDays: Object.values(base.deviceDays),
        reviews: base.reviews,
        analyticsProcessedThrough: base.analyticsProcessedThrough,
      },
      local,
    )
    expect(patch.days?.map((day) => day.date)).toEqual(['2026-12-22', '2026-12-24'])
    expect(patch.deviceDays).toHaveLength(8)
    expect(patch.deviceDays?.map((row) => row.date)).toEqual(expect.arrayContaining(['2026-12-23', '2026-12-24']))
    expect(patch.reviews).toEqual([appReview])
    expect(patch.analyticsProcessedThrough).toBe('2026-12-25')
  })

  it('iOS import 按日期合并，并用 Analytics 明细替换旧 Sales 设备回退，清空失败状态', async () => {
    const kv = new MemoryKV()
    await writeAppStoreSnapshot(kv, iosListing, baseIosSnapshot())
    const response = await importFrom(signedImport(appStoreImport(NEW_IOS)), kv)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true, listingId: iosListing.id, dimension: 'appstore',
      days: 2, deviceDays: 8, reviews: 1,
    })

    const snapshot = await readAppStoreSnapshot(kv, iosListing)
    expect(snapshot.days['2026-12-21']).toEqual(baseIosSnapshot().days['2026-12-21'])
    expect(snapshot.days['2026-12-22']?.newDownloads).toBe(5)
    expect(snapshot.days['2026-12-24']?.totalDownloads).toBe(2)
    expect(snapshot.deviceDays['2026-12-21|iPhone']?.totalDownloads).toBe(3)
    expect(snapshot.deviceDays['2026-12-23|Desktop']?.totalDownloads).toBe(1)
    expect(Object.keys(snapshot.deviceDays)).toHaveLength(8)
    expect(snapshot.reviews).toEqual([appReview])
    expect(snapshot.analyticsProcessedThrough).toBe('2026-12-25')
    expect(snapshot.lastSuccessAt).toBe(NEW_IOS)
    expect(snapshot.lastAttemptAt).toBe(NOW.toISOString())
    expect(snapshot.lastError).toBeNull()
    expect((await readUpdateLog(kv, iosListing.id))[0]).toMatchObject({
      dimension: 'appstore', ok: true, scope: '本地导入',
    })
  })

  it('Google Play import 按日期和评论 id 合并，保留未变历史并去重', async () => {
    const kv = new MemoryKV()
    await writeGooglePlaySnapshot(kv, googleListing, baseGoogleSnapshot())
    const response = await importFrom(signedImport(googleImport(NEW_GOOGLE)), kv)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true, listingId: googleListing.id, dimension: 'googleplay',
      days: 3, deviceDays: 3, reviews: 2, ratings: 2, reportMonths: 1,
    })

    const snapshot = await readGooglePlaySnapshot(kv, googleListing)
    expect(snapshot.days.map((row) => row.date)).toEqual([
      '2026-11-01', '2026-12-19', '2026-12-20', '2026-12-21',
    ])
    expect(snapshot.days[1]?.installs).toBe(30)
    expect(snapshot.deviceDays.find((row) => row.date === '2026-12-19')?.installs).toBe(30)
    expect(snapshot.ratings.map((row) => row.date)).toEqual(['2026-12-19', '2026-12-20', '2026-12-21'])
    expect(snapshot.reviews.find((row) => row.id === 'review-old')?.updatedAt).toBe(1791000000000)
    expect(snapshot.reviews).toHaveLength(2)
    expect(snapshot.reportMonths).toEqual(['202611', '202612', '202701'])
    expect(snapshot.lastSuccessAt).toBe(NEW_GOOGLE)
    expect(snapshot.lastError).toBeNull()
    expect((await readUpdateLog(kv, googleListing.id))[0]).toMatchObject({
      dimension: 'googleplay', ok: true, scope: '本地导入',
    })
  })

  it('本地快照不比云端新时拒绝覆盖，签名和维度也必须匹配', async () => {
    const kv = new MemoryKV()
    await writeAppStoreSnapshot(kv, iosListing, baseIosSnapshot())
    const stale = await importFrom(signedImport(appStoreImport(NEW_IOS, '2026-12-20T00:00:00.000Z')), kv)
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ error: { code: 'import_conflict' } })
    const staleSuccess = await importFrom(signedImport(appStoreImport(OLD_IOS)), kv)
    expect(staleSuccess.status).toBe(409)
    expect(await staleSuccess.json()).toMatchObject({ error: { code: 'import_stale' } })

    const unsigned = new Request('https://example.test/internal/import', {
      method: 'POST',
      body: JSON.stringify(appStoreImport(NEW_IOS)),
    })
    expect((await importFrom(unsigned, kv)).status).toBe(401)

    const wrongDimension = await importFrom(signedImport({
      ...appStoreImport(NEW_IOS), dimension: 'googleplay',
    }), kv)
    expect(wrongDimension.status).toBe(400)
    expect((await readAppStoreSnapshot(kv, iosListing)).lastSuccessAt).toBe(OLD_IOS)
  })

  it('Google Play diff 只包含变化行', () => {
    const base = baseGoogleSnapshot()
    const local: GooglePlaySnapshot = {
      ...base,
      days: [googleDay('2026-11-01', 1, 2), googleDay('2026-12-19', 30, 40), googleDay('2026-12-20', 5, 6)],
      deviceDays: [googleDevice('2026-12-19', 'Pixel 9', 30, 40), googleDevice('2026-12-20', 'Pixel 9', 5, 6)],
      ratings: [...base.ratings, googleRating('2026-12-20', 4.4, 4.3)],
      reviews: [googleReview('review-old', 1790000000000, 1791000000000), googleReview('review-new', 1791000000000, 1791000000000)],
      lastSuccessAt: NEW_GOOGLE,
    }
    const patch = buildGooglePlayImportPatch(
      { days: base.days, deviceDays: base.deviceDays, reviews: base.reviews, ratings: base.ratings },
      local,
    )
    expect(patch.days?.map((row) => row.date)).toEqual(['2026-12-19', '2026-12-20'])
    expect(patch.deviceDays?.map((row) => row.date)).toEqual(['2026-12-19', '2026-12-20'])
    expect(patch.ratings?.map((row) => row.date)).toEqual(['2026-12-20'])
    expect(patch.reviews?.map((row) => row.id)).toEqual(['review-old', 'review-new'])
  })
})
