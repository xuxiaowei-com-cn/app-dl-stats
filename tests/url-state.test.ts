import { describe, expect, it } from 'vitest'
import {
  buildCanonicalRouteUrl,
  buildRouteUrl,
  buildUpdateLogUrl,
  dimensionFromPathname,
  pathForDimension,
  readUpdateLogFilterState,
  readRouteState,
} from '../src/lib/url-state'

describe('页面 URL 状态', () => {
  it('统计维度映到独立路径', () => {
    expect(dimensionFromPathname('/')).toBe('date')
    expect(dimensionFromPathname('/models')).toBe('model')
    expect(dimensionFromPathname('/comments')).toBe('comments')
    expect(dimensionFromPathname('/google-play')).toBe('googleplay')
    expect(dimensionFromPathname('/googleplay')).toBe('googleplay')
    expect(dimensionFromPathname('/ios')).toBe('ios')
    expect(dimensionFromPathname('/ios-app-store')).toBe('ios')
    expect(dimensionFromPathname('/app-store')).toBe('ios')
    expect(dimensionFromPathname('/github')).toBe('github')
    expect(dimensionFromPathname('/gitcode')).toBe('gitcode')
    expect(dimensionFromPathname('/models/')).toBe('model')
    expect(dimensionFromPathname('/daily')).toBe('date')
    expect(pathForDimension('date')).toBe('/')
    expect(pathForDimension('comments')).toBe('/comments')
    expect(pathForDimension('googleplay')).toBe('/google-play')
    expect(pathForDimension('ios')).toBe('/ios')
  })

  it('默认应用、默认周期和全部渠道不写进 URL', () => {
    const channels = ['forum-dock-huawei-android', 'forum-dock-huawei-harmony']
    expect(buildCanonicalRouteUrl({
      dimension: 'date', appId: 'forum-dock', defaultAppId: 'forum-dock',
      period: '30d', channels, defaultChannels: channels,
    })).toBe('/')
    expect(buildCanonicalRouteUrl({
      dimension: 'model', appId: 'forum-dock', defaultAppId: 'forum-dock',
      period: '30d', channels, defaultChannels: channels,
    })).toBe('/models')
    expect(buildCanonicalRouteUrl({
      dimension: 'comments', appId: 'forum-dock', defaultAppId: 'forum-dock',
      period: '30d', channels, defaultChannels: channels,
    })).toBe('/comments')
    expect(buildCanonicalRouteUrl({
      dimension: 'googleplay', appId: 'forum-dock', defaultAppId: 'forum-dock',
      period: '30d', channels, defaultChannels: channels,
    })).toBe('/google-play')
    expect(buildCanonicalRouteUrl({
      dimension: 'github', appId: 'forum-dock', defaultAppId: 'forum-dock',
      channels: ['forum-dock-github-releases'], defaultChannels: ['forum-dock-github-releases'],
    })).toBe('/github')
  })

  it('只记录修改过的周期、渠道和应用', () => {
    const channels = ['forum-dock-huawei-android', 'forum-dock-huawei-harmony']
    expect(buildCanonicalRouteUrl({
      dimension: 'date', appId: 'forum-dock', defaultAppId: 'forum-dock',
      period: '7d', channels, defaultChannels: channels,
    })).toBe('/?period=7d')
    expect(buildCanonicalRouteUrl({
      dimension: 'date', appId: 'forum-dock', defaultAppId: 'forum-dock',
      period: '30d', channels: ['forum-dock-huawei-harmony'], defaultChannels: channels,
    })).toBe('/?channels=forum-dock-huawei-harmony')
    expect(buildCanonicalRouteUrl({
      dimension: 'date', appId: 'another-app', defaultAppId: 'forum-dock',
      period: '30d', channels, defaultChannels: channels,
    })).toBe('/?app=another-app')
  })

  it('读取应用、周期和渠道参数', () => {
    const route = readRouteState(
      'https://app.xuxiaowei.com.cn/models?app=forum-dock&period=7d&channels=forum-dock-huawei-android,forum-dock-huawei-harmony',
    )
    expect(route).toMatchObject({
      app: 'forum-dock',
      dimension: 'model',
      period: '7d',
    })
    expect(route.channels).toEqual(['forum-dock-huawei-android', 'forum-dock-huawei-harmony'])
  })

  it('区分未提供渠道和全不选，非法周期视为未提供', () => {
    expect(readRouteState('https://example.test/').channels).toBeNull()
    expect(readRouteState('https://example.test/?channels=').channels).toEqual([])
    expect(readRouteState('https://example.test/?period=2w').period).toBeNull()
  })

  it('生成规范 URL，渠道保留配置顺序并编码逗号', () => {
    expect(buildRouteUrl({
      dimension: 'date',
      appId: 'forum-dock',
      period: '30d',
      channels: ['forum-dock-huawei-android', 'forum-dock-huawei-harmony'],
    })).toBe('/?app=forum-dock&period=30d&channels=forum-dock-huawei-android,forum-dock-huawei-harmony')
    expect(buildRouteUrl({
      dimension: 'model',
      appId: 'forum-dock',
      period: '365d',
      channels: ['forum-dock-huawei-harmony'],
    })).toBe('/models?app=forum-dock&period=365d&channels=forum-dock-huawei-harmony')
  })

  it('自定义日期使用 from/to，与 period 互斥', () => {
    expect(buildRouteUrl({
      dimension: 'date',
      appId: 'forum-dock',
      period: 'custom',
      from: '2026-11-22',
      to: '2026-12-21',
      channels: [],
    })).toBe('/?app=forum-dock&from=2026-11-22&to=2026-12-21&channels=')
  })

  it('GitHub / GitCode 路由不带周期参数', () => {
    expect(buildRouteUrl({
      dimension: 'github',
      appId: 'forum-dock',
      period: '7d',
      channels: ['forum-dock-github-releases'],
    })).toBe('/github?app=forum-dock&channels=forum-dock-github-releases')
    expect(buildRouteUrl({
      dimension: 'gitcode',
      appId: 'forum-dock',
      channels: ['forum-dock-gitcode-repository'],
    })).toBe('/gitcode?app=forum-dock&channels=forum-dock-gitcode-repository')
  })

  it('评论路由支持周期筛选和自定义日期', () => {
    expect(buildCanonicalRouteUrl({
      dimension: 'comments', appId: 'forum-dock', defaultAppId: 'forum-dock',
      period: '7d', channels: ['forum-dock-huawei-android'], defaultChannels: ['forum-dock-huawei-android'],
    })).toBe('/comments?period=7d')
    expect(buildRouteUrl({
      dimension: 'comments', appId: 'forum-dock', period: 'custom',
      from: '2026-11-22', to: '2026-12-21', channels: [],
    })).toBe('/comments?app=forum-dock&from=2026-11-22&to=2026-12-21&channels=')
  })

  it('Google Play 路由支持周期筛选和自定义日期', () => {
    expect(buildCanonicalRouteUrl({
      dimension: 'googleplay', appId: 'forum-dock', defaultAppId: 'forum-dock',
      period: '7d', channels: ['forum-dock-google-play'], defaultChannels: ['forum-dock-google-play'],
    })).toBe('/google-play?period=7d')
    expect(buildRouteUrl({
      dimension: 'googleplay', appId: 'forum-dock', period: 'custom',
      from: '2026-11-22', to: '2026-12-21', channels: [],
    })).toBe('/google-play?app=forum-dock&from=2026-11-22&to=2026-12-21&channels=')
  })

  it('iOS App Store 路由支持周期筛选和自定义日期', () => {
    expect(buildCanonicalRouteUrl({
      dimension: 'ios', appId: 'forum-dock', defaultAppId: 'forum-dock',
      period: '7d', channels: ['forum-dock-ios-app-store'], defaultChannels: ['forum-dock-ios-app-store'],
    })).toBe('/ios?period=7d')
    expect(buildRouteUrl({
      dimension: 'ios', appId: 'forum-dock', period: 'custom',
      from: '2026-12-21', to: '2026-12-22', channels: [],
    })).toBe('/ios?app=forum-dock&from=2026-12-21&to=2026-12-22&channels=')
    expect(readRouteState('https://example.test/ios?from=2026-12-21&to=2026-12-22')).toMatchObject({
      dimension: 'ios', from: '2026-12-21', to: '2026-12-22',
    })
  })

  it('机型 / 设备路由支持自定义日期', () => {
    expect(buildRouteUrl({
      dimension: 'model', appId: 'forum-dock', period: 'custom',
      from: '2026-12-10', to: '2026-12-12', channels: [],
    })).toBe('/models?app=forum-dock&from=2026-12-10&to=2026-12-12&channels=')
    expect(buildCanonicalRouteUrl({
      dimension: 'model', appId: 'forum-dock', defaultAppId: 'forum-dock',
      period: 'custom', from: '2026-12-10', to: '2026-12-12',
      channels: ['forum-dock-huawei-android'], defaultChannels: ['forum-dock-huawei-android'],
    })).toBe('/models?from=2026-12-10&to=2026-12-12')
    expect(readRouteState('https://example.test/models?from=2026-12-10&to=2026-12-12')).toMatchObject({
      dimension: 'model', from: '2026-12-10', to: '2026-12-12',
    })
  })

  it('数据更新日志的成功、失败和渠道筛选可以从 URL 读取并生成链接', () => {
    expect(buildUpdateLogUrl({
      app: 'forum-dock', status: 'failed', channel: 'forum-dock-ios-app-store',
    })).toBe('/updates?app=forum-dock&status=failed&channel=forum-dock-ios-app-store')
    expect(buildUpdateLogUrl({ app: 'forum-dock', status: 'all', channel: null }))
      .toBe('/updates?app=forum-dock')
    expect(buildUpdateLogUrl({})).toBe('/updates')

    expect(readUpdateLogFilterState(
      '/updates?app=forum-dock&status=ok&channel=forum-dock-google-play',
    )).toEqual({ status: 'ok', channel: 'forum-dock-google-play' })
    expect(readUpdateLogFilterState(
      'https://example.test/updates?status=failed&channel=forum-dock-huawei-android',
    )).toEqual({ status: 'failed', channel: 'forum-dock-huawei-android' })
    expect(readUpdateLogFilterState('/updates?status=other&channel='))
      .toEqual({ status: 'all', channel: null })
  })
})
