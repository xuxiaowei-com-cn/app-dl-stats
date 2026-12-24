export type Dimension = 'date' | 'model' | 'comments' | 'googleplay' | 'ios' | 'github' | 'gitcode'

export const PERIOD_KEYS = ['7d', '30d', '90d', '365d', 'all'] as const
export type PeriodKey = (typeof PERIOD_KEYS)[number]
export type UpdateLogStatus = 'all' | 'ok' | 'failed'

const DIMENSION_PATHS: Record<Dimension, string> = {
  date: '/',
  model: '/models',
  comments: '/comments',
  googleplay: '/google-play',
  ios: '/ios',
  github: '/github',
  gitcode: '/gitcode',
}

const PATH_DIMENSIONS = new Map<string, Dimension>([
  ['/', 'date'],
  ['/daily', 'date'],
  ['/models', 'model'],
  ['/comments', 'comments'],
  ['/google-play', 'googleplay'],
  ['/googleplay', 'googleplay'],
  ['/ios', 'ios'],
  ['/ios-app-store', 'ios'],
  ['/app-store', 'ios'],
  ['/github', 'github'],
  ['/gitcode', 'gitcode'],
])

export interface RouteState {
  app: string | null
  dimension: Dimension | null
  period: PeriodKey | null
  /** null 表示未提供；空数组表示明确选择了“全不选”。 */
  channels: string[] | null
  from: string | null
  to: string | null
}

export interface RouteHref {
  dimension: Dimension
  appId?: string
  period?: PeriodKey | 'custom'
  channels?: readonly string[] | null
  from?: string
  to?: string
}

export interface CanonicalRouteHref {
  dimension: Dimension
  appId: string
  defaultAppId: string
  period?: PeriodKey | 'custom'
  channels: readonly string[] | null
  defaultChannels: readonly string[]
  from?: string
  to?: string
}

export function isPeriodKey(value: string | null | undefined): value is PeriodKey {
  return value !== null && value !== undefined && (PERIOD_KEYS as readonly string[]).includes(value)
}

export function dimensionFromPathname(pathname: string): Dimension | null {
  const normalized = pathname.replace(/\/+$/, '') || '/'
  return PATH_DIMENSIONS.get(normalized) ?? null
}

export function pathForDimension(dimension: Dimension): string {
  return DIMENSION_PATHS[dimension]
}

export function readRouteState(input: string | URL): RouteState {
  const url = typeof input === 'string' ? new URL(input) : input
  const app = url.searchParams.get('app')
  const period = url.searchParams.get('period')
  const rawChannels = url.searchParams.get('channels')
  return {
    app: app === null || app === '' ? null : app,
    dimension: dimensionFromPathname(url.pathname),
    period: isPeriodKey(period) ? period : null,
    channels: rawChannels === null
      ? null
      : [...new Set(rawChannels.split(',').map((channel) => channel.trim()).filter(Boolean))],
    from: url.searchParams.get('from'),
    to: url.searchParams.get('to'),
  }
}

export interface UpdateLogFilterState {
  status: UpdateLogStatus
  channel: string | null
}

export function readUpdateLogFilterState(input: string | URL): UpdateLogFilterState {
  const url = typeof input === 'string' ? new URL(input, 'https://example.invalid') : input
  const rawStatus = url.searchParams.get('status')
  const rawChannel = url.searchParams.get('channel')?.trim() ?? ''
  return {
    status: rawStatus === 'ok' || rawStatus === 'failed' ? rawStatus : 'all',
    channel: rawChannel === '' ? null : rawChannel,
  }
}

export function buildUpdateLogUrl(input: {
  app?: string | null
  status?: UpdateLogStatus
  channel?: string | null
}): string {
  const query = new URLSearchParams()
  if (input.app !== undefined && input.app !== null && input.app !== '') query.set('app', input.app)
  if (input.status === 'ok' || input.status === 'failed') query.set('status', input.status)
  if (input.channel !== undefined && input.channel !== null && input.channel !== '') {
    query.set('channel', input.channel)
  }
  const search = query.toString()
  return `/updates${search === '' ? '' : `?${search}`}`
}

export function buildRouteUrl(input: RouteHref): string {
  const query = new URLSearchParams()
  if (input.appId !== undefined && input.appId !== '') query.set('app', input.appId)
  if ((input.dimension === 'date' || input.dimension === 'model' || input.dimension === 'comments' || input.dimension === 'googleplay' || input.dimension === 'ios') &&
    input.period === 'custom' && input.from && input.to) {
    query.set('from', input.from)
    query.set('to', input.to)
  } else if (
    (input.dimension === 'date' || input.dimension === 'model' || input.dimension === 'comments' || input.dimension === 'googleplay' || input.dimension === 'ios') &&
    input.period !== undefined &&
    input.period !== 'custom'
  ) {
    query.set('period', input.period)
  }
  if (input.channels !== undefined && input.channels !== null) {
    query.set('channels', input.channels.join(','))
  }
  const search = query.toString().replaceAll('%2C', ',')
  return `${pathForDimension(input.dimension)}${search === '' ? '' : `?${search}`}`
}

function sameChannels(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((channel) => right.includes(channel))
}

/** 默认状态不写进 URL；只记录用户改过的值。 */
export function buildCanonicalRouteUrl(input: CanonicalRouteHref): string {
  const hasPeriod = input.dimension === 'date' || input.dimension === 'model' ||
    input.dimension === 'comments' || input.dimension === 'googleplay' || input.dimension === 'ios'
  const isCustom = (input.dimension === 'date' || input.dimension === 'model' || input.dimension === 'comments' || input.dimension === 'googleplay' || input.dimension === 'ios') &&
    input.period === 'custom' &&
    input.from !== undefined &&
    input.to !== undefined
  const period = hasPeriod && !isCustom && input.period !== undefined && input.period !== '30d'
    ? input.period
    : undefined
  const channels = input.channels !== null && !sameChannels(input.channels, input.defaultChannels)
    ? input.channels
    : null
  return buildRouteUrl({
    dimension: input.dimension,
    appId: input.appId === input.defaultAppId ? undefined : input.appId,
    period: isCustom ? 'custom' : period,
    from: isCustom ? input.from : undefined,
    to: isCustom ? input.to : undefined,
    channels,
  })
}
