import { describe, expect, it } from 'vitest'
import { handleRequest } from '../server/app'
import { buildSyncHeaders } from '../server/auth'
import { findListing } from '../server/config'
import {
  fetchGithubReleases,
  parseGithubRepository,
  readGithubSnapshot,
  syncGithubListing,
} from '../server/github'
import { MemoryKV } from '../server/kv'
import { githubAssetPlatform, githubAssetType } from '../src/lib/github'

const githubListing = findListing('forum-dock-github-releases')!
const NOW = new Date('2026-12-22T11:00:00.000Z')

function rawRelease(id: number, tag: string, counts: number[], draft = false) {
  return {
    id,
    tag_name: tag,
    name: tag,
    html_url: `https://github.com/xuxiaowei-io/discourse-app-release/releases/tag/${tag}`,
    created_at: '2026-12-20T10:00:00Z',
    published_at: '2026-12-20T10:05:00Z',
    prerelease: false,
    draft,
    assets: counts.map((count, index) => ({
      id: id * 100 + index,
      name: `app-${tag}-${index}.apk`,
      size: 1024 + index,
      download_count: count,
      content_type: 'application/vnd.android.package-archive',
      created_at: '2026-12-20T10:06:00Z',
      updated_at: '2026-12-21T10:06:00Z',
      browser_download_url: `https://github.com/xuxiaowei-io/discourse-app-release/releases/download/${tag}/app-${index}.apk`,
    })),
  }
}

function githubFetch(pages: unknown[][]): { fetchImpl: typeof fetch; calls: Array<{ url: string; headers: Headers }> } {
  const calls: Array<{ url: string; headers: Headers }> = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof URL ? input.toString() : String(input)
    const headers = new Headers(init?.headers)
    calls.push({ url, headers })
    const index = calls.length - 1
    const next = index + 1 < pages.length
      ? `<https://api.github.com/repositories/1415319918/releases?per_page=100&page=${index + 2}>; rel="next"`
      : ''
    return new Response(JSON.stringify(pages[index] ?? []), {
      headers: next === '' ? {} : { link: next, 'content-type': 'application/json' },
    })
  }
  return { fetchImpl, calls }
}

describe('GitHub Releases API', () => {
  it('按产物名归入安卓 / 鸿蒙 / 其他平台', () => {
    expect(githubAssetPlatform('app-1.2.3-arm64-v8a.apk')).toBe('android')
    expect(githubAssetPlatform('app-1.2.3-release.aab')).toBe('android')
    expect(githubAssetPlatform('app-1.2.3-signed.hap')).toBe('harmony')
    expect(githubAssetPlatform('app-1.2.3-signed.app.zip')).toBe('harmony')
    expect(githubAssetPlatform('hap_installer-Mac-3.1.0.zip')).toBe('other')
    expect(githubAssetType('app-1.2.3-signed.app.zip')).toBe('APP')
    expect(githubAssetType('hap_installer-Mac-3.1.0.zip')).toBe('ZIP')
  })

  it('校验 owner/repo 格式', () => {
    expect(parseGithubRepository('xuxiaowei-io/discourse-app-release')).toMatchObject({
      owner: 'xuxiaowei-io',
      name: 'discourse-app-release',
    })
    expect(() => parseGithubRepository('not a repo')).toThrow(/owner\/repo/)
    expect(() => parseGithubRepository('https://github.com/a/b')).toThrow(/owner\/repo/)
  })

  it('翻页拉取 Release，排除草稿，带上 User-Agent 和可选 Token', async () => {
    const { fetchImpl, calls } = githubFetch([
      [rawRelease(1, 'v1', [2, 3]), rawRelease(3, 'draft', [99], true)],
      [rawRelease(2, 'v2', [5])],
    ])
    const result = await fetchGithubReleases({
      repository: 'xuxiaowei-io/discourse-app-release',
      token: 'test-token',
      fetchImpl,
    })
    expect(calls).toHaveLength(2)
    expect(calls[0]?.url).toContain('/repos/xuxiaowei-io/discourse-app-release/releases?per_page=100')
    expect(calls[0]?.headers.get('user-agent')).toBe('app-dl-stats')
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer test-token')
    expect(calls[0]?.headers.get('accept')).toBe('application/vnd.github+json')
    expect(result.releases.map((release) => release.tagName).sort()).toEqual(['v1', 'v2'])
    expect(result.totalDownloads).toBe(10)
    expect(result.releases.find((release) => release.tagName === 'v1')?.assets[1]?.downloadCount).toBe(3)
    expect(result.releases.find((release) => release.tagName === 'v1')?.assets[1]?.browserDownloadUrl)
      .toBe('https://github.com/xuxiaowei-io/discourse-app-release/releases/download/v1/app-1.apk')
  })

  it('GitHub API 出错时给出可读错误且不吐出未知响应体', async () => {
    const fetchImpl: typeof fetch = async () => Response.json(
      { message: 'API rate limit exceeded' },
      { status: 403, statusText: 'Forbidden' },
    )
    await expect(fetchGithubReleases({ repository: 'owner/repo', fetchImpl }))
      .rejects.toThrow(/HTTP 403：API rate limit exceeded/)
  })
})

describe('GitHub 快照与同步', () => {
  it('首次保存当前累计值，后续同一天更新观测，跨天增加观测', async () => {
    const kv = new MemoryKV()
    let count = 10
    const fetchImpl: typeof fetch = async () => Response.json([rawRelease(1, 'v1', [count])])
    await syncGithubListing({ listing: githubListing, kv, now: new Date('2026-12-22T10:00:00Z'), fetchImpl })
    let snapshot = await readGithubSnapshot(kv, githubListing)
    expect(snapshot.totalDownloads).toBe(10)
    expect(snapshot.assetCount).toBe(1)
    expect(snapshot.observations).toEqual([
      { date: '2026-12-22', observedAt: '2026-12-22T10:00:00.000Z', totalDownloads: 10 },
    ])
    expect(snapshot.baselineAt).toBe('2026-12-22T10:00:00.000Z')

    count = 17
    await syncGithubListing({ listing: githubListing, kv, now: new Date('2026-12-22T12:00:00Z'), fetchImpl })
    snapshot = await readGithubSnapshot(kv, githubListing)
    expect(snapshot.observations).toHaveLength(1)
    expect(snapshot.observations[0]?.totalDownloads).toBe(17)

    count = 21
    await syncGithubListing({ listing: githubListing, kv, now: new Date('2026-12-23T00:10:00Z'), fetchImpl })
    snapshot = await readGithubSnapshot(kv, githubListing)
    expect(snapshot.observations.map((item) => item.totalDownloads)).toEqual([17, 21])
    expect(snapshot.baselineAt).toBe('2026-12-22T10:00:00.000Z')
  })

  it('GitHub 失败时保留上次成功快照并记录错误', async () => {
    const kv = new MemoryKV()
    const okFetch: typeof fetch = async () => Response.json([rawRelease(1, 'v1', [8])])
    await syncGithubListing({ listing: githubListing, kv, now: NOW, fetchImpl: okFetch })
    const failedFetch: typeof fetch = async () => Response.json({ message: 'rate limit' }, { status: 403 })
    await expect(syncGithubListing({ listing: githubListing, kv, now: new Date('2026-12-22T12:00:00Z'), fetchImpl: failedFetch }))
      .rejects.toThrow(/HTTP 403/)
    const snapshot = await readGithubSnapshot(kv, githubListing)
    expect(snapshot.totalDownloads).toBe(8)
    expect(snapshot.lastSuccessAt).toBe(NOW.toISOString())
    expect(snapshot.lastError?.code).toBe('github_api_http_error')
  })

  it('GitHub API 通过受保护的同步入口执行，并可通过只读接口读取', async () => {
    const kv = new MemoryKV()
    const bodyText = JSON.stringify({ listingId: githubListing.id, dimension: 'github' })
    const request = new Request('https://example.test/internal/sync', {
      method: 'POST',
      headers: new Headers(buildSyncHeaders('test-sync-secret', bodyText, Math.floor(NOW.getTime() / 1000))),
      body: bodyText,
    })
    const pending: Promise<unknown>[] = []
    const fetchImpl: typeof fetch = async (input) => {
      if (String(input).includes('/api/github')) throw new Error('不应通过 GitHub API 请求自身')
      return Response.json([rawRelease(1, 'v1', [4, 6])])
    }
    const response = await handleRequest(request, {
      env: { SYNC_HMAC_SECRET: 'test-sync-secret' }, kv, now: () => NOW, fetchImpl,
      context: { waitUntil: (promise) => { pending.push(promise) } },
    })
    expect(response.status).toBe(202)
    await Promise.all(pending)
    const api = await handleRequest(new Request('https://example.test/api/github?app=forum-dock'), { env: {}, kv })
    expect(api.status).toBe(200)
    const body = await api.json() as {
      listings: Array<{ id: string; provider: string; totalDownloads: number; assetCount: number; releases: Array<{ tagName: string }> }>
    }
    const item = body.listings.find((listing) => listing.id === githubListing.id)
    expect(item).toMatchObject({ provider: 'github-releases', totalDownloads: 10, assetCount: 2 })
    expect(item?.releases[0]?.tagName).toBe('v1')

    const stats = await handleRequest(new Request('https://example.test/api/stats?app=forum-dock'), { env: {}, kv })
    const statsBody = await stats.json() as { listings: Array<{ provider: string }>; app: { listings: Array<{ provider: string }> } }
    expect(statsBody.app.listings.some((listing) => listing.provider === 'github-releases')).toBe(true)
    expect(statsBody.listings.some((listing) => listing.provider === 'github-releases')).toBe(false)
  })
})
