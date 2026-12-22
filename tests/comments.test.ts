import { describe, expect, it } from 'vitest'
import { handleRequest } from '../server/app'
import { buildSyncHeaders } from '../server/auth'
import { findListing } from '../server/config'
import {
  buildCommentsResponse,
  readCommentSnapshot,
  resolveCommentCredential,
  syncCommentsListing,
} from '../server/comments'
import { MemoryKV } from '../server/kv'

const androidListing = findListing('forum-dock-huawei-android')!
const harmonyListing = findListing('forum-dock-huawei-harmony')!
const NOW = new Date('2026-12-22T11:20:00.000Z')
const credential = { clientId: 'test-client-id', clientSecret: 'test-client-secret' }

function androidReview(overrides: Record<string, unknown> = {}) {
  return {
    content: '用起来不错',
    reviewId: 'android-review-1',
    apkVersion: '0.0.18',
    phoneType: 'HUAWEI Mate 60',
    rating: 5,
    likes: 2,
    replies: 1,
    dateline: 1796985241699,
    auditState: '1',
    devReplyContent: '谢谢支持',
    countryCode: 'CN',
    ...overrides,
  }
}

function harmonyReview(overrides: Record<string, unknown> = {}) {
  return {
    content: '鸿蒙版很顺滑',
    reviewId: 'harmony-review-1',
    appVersion: '0.0.22',
    phoneType: 'HUAWEI Pura 70 Pro+',
    rating: 4,
    likes: 1,
    replies: 0,
    dateline: 1797427927639,
    auditState: 3,
    countryCode: 'CN',
    ...overrides,
  }
}

function tokenResponse() {
  return Response.json({ access_token: 'test-token', expires_in: 172800 })
}

function androidReplyResponse() {
  return Response.json({
    ret: { rtnCode: 0, rtnDesc: 'success' },
    data: {
      review: androidReview(),
      replyList: [{
        lang: 'zh_CN',
        appId: androidListing.appId,
        reviewId: 'android-review-1',
        devReplyContent: '谢谢支持',
        replyTime: 1796985300000,
        countryCode: 'CN',
        toReplyId: 'android-review-1',
      }],
      hasNext: 0,
      total: 1,
    },
  })
}

describe('华为评论同步', () => {
  it('兼容安卓和鸿蒙两套响应结构，并保留开发者回复', async () => {
    const kv = new MemoryKV()
    const calls: string[] = []
    const headers: Array<{ clientId: string | null; authorization: string | null }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      calls.push(`${url.pathname}${url.search}`)
      const requestHeaders = new Headers(init?.headers)
      if (url.pathname !== '/api/oauth2/v1/token') {
        headers.push({
          clientId: requestHeaders.get('client_id'),
          authorization: requestHeaders.get('authorization'),
        })
      }
      if (url.pathname === '/api/oauth2/v1/token') return tokenResponse()
      if (url.pathname === '/api/reviews/v1/manage/dev/reviews') {
        return Response.json({
          ret: { rtnCode: 0, rtnDesc: 'success' },
          data: { reviewList: [androidReview()], hasNext: 0, total: 1 },
        })
      }
      if (url.pathname === '/api/reviews/v1/manage/dev/reviews/android-review-1') {
        return androidReplyResponse()
      }
      if (url.pathname === '/api/marketing-api/v2/reviews/manage/dev/reviews') {
        return Response.json({
          rtnCode: 0,
          rtnDesc: 'success',
          data: [harmonyReview()],
          hasNext: 0,
          total: 1,
        })
      }
      throw new Error(`unexpected URL: ${url.pathname}`)
    }

    const android = await syncCommentsListing({
      listing: androidListing,
      kv,
      credential,
      now: NOW,
      fetchImpl,
    })
    const harmony = await syncCommentsListing({
      listing: harmonyListing,
      kv,
      credential,
      now: NOW,
      fetchImpl,
    })
    expect(android.comments).toBe(1)
    expect(harmony.comments).toBe(1)
    expect(calls.filter((call) => call.includes('/token'))).toHaveLength(2)
    expect(calls.find((call) => call.includes('/api/reviews/v1/manage/dev/reviews?'))).toContain('appId=119327635')
    expect(calls.find((call) => call.includes('/api/reviews/v1/manage/dev/reviews?'))).toContain('countries=CN')
    expect(calls.find((call) => call.includes('/api/marketing-api/v2/reviews/manage/dev/reviews?'))).toContain('countries=CN')
    expect(headers).toEqual(expectedCommentsHeaders())

    const androidSnapshot = await readCommentSnapshot(kv, androidListing)
    const harmonySnapshot = await readCommentSnapshot(kv, harmonyListing)
    const androidComment = androidSnapshot.comments['android-review-1']
    const harmonyComment = harmonySnapshot.comments['harmony-review-1']
    expect(androidComment).toMatchObject({
      content: '用起来不错',
      version: '0.0.18',
      rating: 5,
      replyCount: 1,
      replies: [{ content: '谢谢支持', replyTime: 1796985300000, toReplyId: 'android-review-1' }],
    })
    expect(harmonyComment).toMatchObject({
      content: '鸿蒙版很顺滑',
      version: '0.0.22',
      rating: 4,
    })

    const response = await buildCommentsResponse(
      { apps: [{
        id: 'forum-dock',
        name: '论坛坞',
        listings: [androidListing, harmonyListing],
      }] },
      'forum-dock',
      kv,
      NOW,
    )
    expect(response.listings).toHaveLength(2)
    expect(response.listings.reduce((sum, listing) => sum + listing.totalComments, 0)).toBe(2)
    expect(response.listings[0]?.averageRating).toBe(5)
    expect(response.listings[1]?.ratingDistribution)
      .toEqual([
        { rating: 5, count: 0 },
        { rating: 4, count: 1 },
        { rating: 3, count: 0 },
        { rating: 2, count: 0 },
        { rating: 1, count: 0 },
      ])
  })

  it('分页拉取评论，失败时保留上次成功数据', async () => {
    const kv = new MemoryKV()
    let page = 0
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/oauth2/v1/token') return tokenResponse()
      const current = page
      page += 1
      if (current === 0) {
        return Response.json({
          rtnCode: 0,
          rtnDesc: 'success',
          data: [harmonyReview({ reviewId: 'harmony-review-1' })],
          hasNext: 1,
          total: 2,
        })
      }
      return Response.json({
        rtnCode: 0,
        rtnDesc: 'success',
        data: [harmonyReview({ reviewId: 'harmony-review-2', content: '第二页', rating: 2 })],
        hasNext: 0,
        total: 2,
      })
    }
    await syncCommentsListing({ listing: harmonyListing, kv, credential, now: NOW, fetchImpl })
    const snapshot = await readCommentSnapshot(kv, harmonyListing)
    expect(Object.keys(snapshot.comments).sort()).toEqual(['harmony-review-1', 'harmony-review-2'])
    expect(snapshot.comments['harmony-review-2']?.rating).toBe(2)

    const failed: typeof fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/oauth2/v1/token') return tokenResponse()
      return Response.json({ rtnCode: 20770002, rtnDesc: 'uid no white list permission' })
    }
    await expect(syncCommentsListing({
      listing: harmonyListing,
      kv,
      credential,
      now: new Date('2026-12-23T11:20:00.000Z'),
      fetchImpl: failed,
    })).rejects.toThrow(/20770002/)
    const after = await readCommentSnapshot(kv, harmonyListing)
    expect(Object.keys(after.comments)).toHaveLength(2)
    expect(after.lastError?.code).toBe('comment_api_error')
    expect(after.lastError?.message).toContain('20770002')
  })

  it('通过受保护的同步入口写入，评论 API 可读且凭据不进入公开响应', async () => {
    const kv = new MemoryKV()
    const bodyText = JSON.stringify({ listingId: androidListing.id, dimension: 'comments' })
    const request = new Request('https://example.test/internal/sync', {
      method: 'POST',
      headers: new Headers(buildSyncHeaders('test-sync-secret', bodyText, Math.floor(NOW.getTime() / 1000))),
      body: bodyText,
    })
    const pending: Promise<unknown>[] = []
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/oauth2/v1/token') return tokenResponse()
      if (url.pathname.endsWith('/android-review-1')) return androidReplyResponse()
      return Response.json({
        ret: { rtnCode: 0, rtnDesc: 'success' },
        data: { reviewList: [androidReview()], hasNext: 0, total: 1 },
      })
    }
    const response = await handleRequest(request, {
      env: {
        SYNC_HMAC_SECRET: 'test-sync-secret',
        HUAWEI_COMMENT_CREDENTIAL_HUAWEI_COMMENT_MAIN: JSON.stringify({
          client_id: credential.clientId,
          client_secret: credential.clientSecret,
        }),
      },
      kv,
      now: () => NOW,
      fetchImpl,
      context: { waitUntil: (promise) => { pending.push(promise) } },
    })
    expect(response.status).toBe(202)
    await Promise.all(pending)

    const api = await handleRequest(new Request('https://example.test/api/comments?app=forum-dock'), { env: {}, kv })
    expect(api.status).toBe(200)
    const apiText = await api.text()
    const body = JSON.parse(apiText) as {
      listings: Array<{ id: string; totalComments: number; comments: Array<{ content: string }> }>
    }
    expect(body.listings.find((listing) => listing.id === androidListing.id)).toMatchObject({
      totalComments: 1,
      comments: [{ content: '用起来不错' }],
    })
    expect(apiText).not.toContain('commentCredential')
    expect(apiText).not.toContain('client_secret')

    const meta = await handleRequest(new Request('https://example.test/api/meta'), { env: {}, kv })
    expect(await meta.text()).not.toContain('commentCredential')

    const stats = await handleRequest(new Request('https://example.test/api/stats?app=forum-dock'), { env: {}, kv })
    const statsBody = await stats.json() as { listings: Array<Record<string, unknown>> }
    expect(statsBody.listings.every((listing) => !('comments' in listing))).toBe(true)
  })

  it('评论凭据是独立的 JSON 变量引用', () => {
    expect(resolveCommentCredential({
      HUAWEI_COMMENT_CREDENTIAL_HUAWEI_COMMENT_MAIN: JSON.stringify({
        client_id: 'client-id',
        client_secret: 'client-secret',
      }),
    }, 'huawei-comment-main')).toEqual({ clientId: 'client-id', clientSecret: 'client-secret' })
    expect(() => resolveCommentCredential({}, 'huawei-comment-main'))
      .toThrow(/HUAWEI_COMMENT_CREDENTIAL_HUAWEI_COMMENT_MAIN/)
    expect(() => resolveCommentCredential({
      HUAWEI_COMMENT_CREDENTIAL_HUAWEI_COMMENT_MAIN: '{}',
    }, 'huawei-comment-main')).toThrow(/client_id 或 client_secret/)
  })
})

function expectedCommentsHeaders(): Array<{ clientId: string | null; authorization: string | null }> {
  return Array.from({ length: 3 }, () => ({
    clientId: 'test-client-id',
    authorization: 'Bearer test-token',
  }))
}
