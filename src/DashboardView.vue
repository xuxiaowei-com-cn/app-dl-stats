<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import DownloadChart from './components/DownloadChart.vue'
import ModelStatsView from './components/ModelStatsView.vue'
import CommentsView from './components/CommentsView.vue'
import GooglePlayStatsView from './components/GooglePlayStatsView.vue'
import AppStoreStatsView from './components/AppStoreStatsView.vue'
import GithubStatsView from './components/GithubStatsView.vue'
import GitcodeStatsView from './components/GitcodeStatsView.vue'
import type { ApiErrorBody, ListingStats, MetaResponse, PublicApp, PublicListing, StatsResponse } from '../shared/types'
import { inclusiveDays, normalizeYmd } from '../shared/dates'
import {
  buildCanonicalRouteUrl,
  isPeriodKey,
  readRouteState,
  type Dimension,
  type PeriodKey,
} from './lib/url-state'
import {
  aggregateChart,
  autoGranularity,
  buildDailyPoints,
  computeTotals,
  shiftDays,
  type ChartGranularity,
} from './lib/stats'

type Preset = PeriodKey | 'custom'
type GranularityMode = 'auto' | ChartGranularity

const route = useRoute()
const router = useRouter()
const meta = ref<MetaResponse | null>(null)
const stats = ref<StatsResponse | null>(null)
const selectedAppId = ref('')
const selectedListingIds = ref<string[]>([])
const preset = ref<Preset>('30d')
const granularityMode = ref<GranularityMode>('auto')
const dimension = ref<Dimension>('date')
const modelView = ref<InstanceType<typeof ModelStatsView> | null>(null)
const modelsLoading = ref(false)
const commentsView = ref<InstanceType<typeof CommentsView> | null>(null)
const commentsLoading = ref(false)
const commentsLastSuccessAt = ref<string | null>(null)
const commentsSyncTimes = ref<Record<string, string | null>>({})
const googlePlayView = ref<InstanceType<typeof GooglePlayStatsView> | null>(null)
const googlePlayLoading = ref(false)
const googlePlayLastSuccessAt = ref<string | null>(null)
const googlePlaySyncTimes = ref<Record<string, string | null>>({})
const appStoreView = ref<InstanceType<typeof AppStoreStatsView> | null>(null)
const appStoreLoading = ref(false)
const appStoreLastSuccessAt = ref<string | null>(null)
const appStoreSyncTimes = ref<Record<string, string | null>>({})
const githubView = ref<InstanceType<typeof GithubStatsView> | null>(null)
const githubLoading = ref(false)
const githubLastSuccessAt = ref<string | null>(null)
const githubSyncTimes = ref<Record<string, string | null>>({})
const gitcodeView = ref<InstanceType<typeof GitcodeStatsView> | null>(null)
const gitcodeLoading = ref(false)
const gitcodeLastSuccessAt = ref<string | null>(null)
const gitcodeSyncTimes = ref<Record<string, string | null>>({})
const modelSyncTimes = ref<Record<string, string | null>>({})
const anchorTo = ref('')
const draftFrom = ref('')
const draftTo = ref('')
const rangeError = ref('')
const initialError = ref('')
const loadError = ref('')
const loading = ref(true)

let requestSequence = 0

const presets: Array<{ value: PeriodKey; label: string }> = [
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: '90d', label: '90 天' },
  { value: '365d', label: '365 天' },
  { value: 'all', label: '全部' },
]

const dimensionOptions: Array<{ value: Dimension; label: string }> = [
  { value: 'date', label: '按日趋势' },
  { value: 'model', label: '机型 / 设备' },
  { value: 'comments', label: '评论' },
  { value: 'googleplay', label: 'Google Play' },
  { value: 'ios', label: 'iOS App Store' },
  { value: 'github', label: 'GitHub 产物' },
  { value: 'gitcode', label: 'GitCode' },
]

const currentApp = computed(() => meta.value?.apps.find((app) => app.id === selectedAppId.value) ?? null)
const pageTitle = computed(() =>
  currentApp.value === null
    ? '下载簿 · 应用下载统计'
    : `下载簿 · ${currentApp.value.name} · 应用下载统计`,
)
watch(pageTitle, (title) => { document.title = title }, { immediate: true })
function isListingInDimension(listing: Pick<PublicListing, 'provider'>, dim: Dimension): boolean {
  if (dim === 'googleplay') return listing.provider === 'google-play'
  if (dim === 'ios') return listing.provider === 'ios-app-store'
  if (dim === 'github') return listing.provider === 'github-releases'
  if (dim === 'gitcode') return listing.provider === 'gitcode-repository'
  return listing.provider === 'huawei-android' ||
    listing.provider === 'huawei-harmony' ||
    listing.provider === 'google-play' ||
    listing.provider === 'ios-app-store'
}
const sourceOptions = computed<PublicListing[]>(() => {
  return (stats.value?.app.listings ?? []).filter((listing) => isListingInDimension(listing, dimension.value))
})
const activeListings = computed<ListingStats[]>(() => {
  if (stats.value === null) return []
  const ids = new Set(selectedListingIds.value)
  return stats.value.listings.filter((listing) => ids.has(listing.id))
})
const hasGooglePlaySelected = computed(() => activeListings.value.some((listing) => listing.provider === 'google-play'))
const hasIosSelected = computed(() => activeListings.value.some((listing) => listing.provider === 'ios-app-store'))
const hasHuaweiSelected = computed(() => activeListings.value.some((listing) =>
  listing.provider === 'huawei-android' || listing.provider === 'huawei-harmony',
))
const rangeTimezone = computed(() => {
  if (dimension.value === 'googleplay') return 'PT'
  if (dimension.value === 'ios') return 'PT'
  if (dimension.value === 'date') {
    if (hasGooglePlaySelected.value || hasIosSelected.value) {
      return hasHuaweiSelected.value ? 'UTC / PT' : 'PT'
    }
    return 'UTC'
  }
  if (dimension.value === 'model') {
    if (hasIosSelected.value) return 'UTC / PT'
    if (hasGooglePlaySelected.value) {
      return hasHuaweiSelected.value ? 'UTC / PT' : 'PT'
    }
    return 'UTC'
  }
  return 'UTC'
})
const dateMetricLabels = computed(() => {
  const onlyGoogle = hasGooglePlaySelected.value &&
    !hasHuaweiSelected.value &&
    !hasIosSelected.value
  if (onlyGoogle) {
    return {
      total: '安装事件',
      new: '安装事件',
      update: '更新事件',
      share: '安装事件占比',
      caption: '安装与更新事件',
      chartTitle: '安装与更新趋势',
      tableTitle: '每日安装 / 更新',
    }
  }
  const mixedStores = hasGooglePlaySelected.value &&
    (hasHuaweiSelected.value || hasIosSelected.value)
  if (mixedStores) {
    return {
      total: '下载 / 安装',
      new: '新下载 / 安装',
      update: '更新下载 / 更新',
      share: '新增占比',
      caption: '下载 / 安装事件',
      chartTitle: '下载 / 安装趋势',
      tableTitle: '每日下载 / 安装',
    }
  }
  return {
    total: '总下载',
    new: '新下载',
    update: '更新下载',
    share: '新下载占比',
    caption: hasHuaweiSelected.value && hasIosSelected.value
      ? '下载事件'
      : hasIosSelected.value
        ? 'App Store 下载事件'
        : '下载成功次数',
    chartTitle: '下载趋势',
    tableTitle: '每日下载',
  }
})
const dateStoreWarning = computed<{ title: string; text: string } | null>(() => {
  if (dimension.value !== 'date' || (!hasGooglePlaySelected.value && !hasIosSelected.value)) return null
  const common = '同一日期范围按各来源原始报表日期解释，合计仅按当前展示口径汇总。'
  if (hasGooglePlaySelected.value && hasIosSelected.value) {
    return {
      title: 'Google Play 与 iOS App Store 使用 PT 日期和不同的事件口径',
      text: `Google Play 使用 Install / Update events；iOS 使用 Sales 日报的 App 单位（首次下载 + 重新下载）和更新。两者日期均为 PT，与华为 UTC 口径不同；${common}`,
    }
  }
  if (hasIosSelected.value) {
    return {
      title: 'iOS App Store 使用 Sales 日报下载单位，日期为 PT',
      text: `iOS 的“新下载”是首次下载 + 重新下载，“更新”是手动更新 + 自动更新；日期为 PT，与华为 UTC 口径不同；${common}`,
    }
  }
  return {
    title: 'Google Play 使用安装 / 更新事件，日期为 PT',
    text: `与华为“下载成功次数”及 UTC 日期口径不同；${common}`,
  }
})
const dailyPoints = computed(() => {
  if (stats.value === null) return []
  return buildDailyPoints(activeListings.value, stats.value.range.from, stats.value.range.to)
})
const chartGranularity = computed<ChartGranularity>(() => {
  if (granularityMode.value !== 'auto') return granularityMode.value
  return autoGranularity(stats.value?.rangeDays ?? 0)
})
const chartPoints = computed(() => aggregateChart(dailyPoints.value, chartGranularity.value))
const totals = computed(() => {
  if (stats.value === null) return { newDownloads: 0, updateDownloads: 0, totalDownloads: 0, daysWithData: 0 }
  return computeTotals(activeListings.value, stats.value.range.from, stats.value.range.to)
})
const hasAnySelectedData = computed(() => totals.value.daysWithData > 0)
const newShare = computed<number | null>(() => {
  if (totals.value.totalDownloads <= 0) return null
  return Math.round((totals.value.newDownloads / totals.value.totalDownloads) * 100)
})
const newShareStyle = computed(() => ({
  background: `conic-gradient(var(--gold) 0% ${newShare.value ?? 0}%, rgba(255, 255, 255, 0.17) ${newShare.value ?? 0}% 100%)`,
}))
const rangeLabel = computed(() => {
  if (stats.value === null) return ''
  const { from, to } = stats.value.range
  return from === to ? formatDateDot(from) : `${formatDateDot(from)} — ${formatDateDot(to)}`
})
const latestAvailable = computed(() => stats.value?.availability.latest ?? null)
const earliestAllowed = computed(() => {
  const starts = (stats.value?.listings ?? []).map((listing) => listing.statsFrom).sort()
  return starts[0] ?? null
})
const allRangeTotal = computed(() => {
  if (stats.value === null) return 0
  return stats.value.listings.reduce((sum, listing) => sum + listing.totals.totalDownloads, 0)
})

const allSyncValues = computed(() => {
  const values = stats.value?.listings.map((listing) => listing.lastSuccessAt) ?? []
  return values.filter((value): value is string => value !== null).sort()
})
const lastSuccessAt = computed(() => allSyncValues.value.at(-1) ?? null)
const headerLastSuccessAt = computed(() => {
  if (dimension.value === 'github') return githubLastSuccessAt.value
  if (dimension.value === 'gitcode') return gitcodeLastSuccessAt.value
  if (dimension.value === 'comments') return commentsLastSuccessAt.value
  if (dimension.value === 'googleplay') return googlePlayLastSuccessAt.value
  if (dimension.value === 'ios') return appStoreLastSuccessAt.value
  return lastSuccessAt.value
})
const viewListingSyncTimes = computed<Record<string, string | null>>(() => {
  if (dimension.value === 'model') return modelSyncTimes.value
  if (dimension.value === 'comments') return commentsSyncTimes.value
  if (dimension.value === 'googleplay') return googlePlaySyncTimes.value
  if (dimension.value === 'ios') return appStoreSyncTimes.value
  if (dimension.value === 'github') return githubSyncTimes.value
  if (dimension.value === 'gitcode') return gitcodeSyncTimes.value
  return {}
})
function listingSyncAt(listing: PublicListing): string | null | undefined {
  if (dimension.value === 'date') {
    return stats.value?.listings.find((item) => item.id === listing.id)?.lastSuccessAt
  }
  const times = viewListingSyncTimes.value
  return Object.prototype.hasOwnProperty.call(times, listing.id) ? (times[listing.id] ?? null) : undefined
}
function listingSyncTip(listing: PublicListing): string {
  const at = listingSyncAt(listing)
  if (at === undefined) return '最近成功同步时间尚未读取'
  if (at === null) return '尚未成功同步'
  return `最近成功同步：${formatSyncDate(at)}（北京时间）`
}
const syncIssues = computed(() => {
  return (stats.value?.listings ?? []).filter(
    (listing) =>
      listing.lastError !== null &&
      (listing.lastSuccessAt === null || (listing.lastError.at ?? '') > listing.lastSuccessAt),
  )
})
const issueText = computed(() => {
  return syncIssues.value
    .map((listing) => {
      const failures = listing.lastError?.consecutiveFailures ?? 0
      return `${listing.label}：${listing.lastError?.message ?? '同步失败'}${failures > 1 ? `（连续失败 ${failures} 次）` : ''}`
    })
    .join('；')
})

const tableRows = computed(() => {
  if (stats.value === null) return []
  const listings = activeListings.value
  const maps = listings.map((listing) => new Map(listing.days.map((day) => [day.date, day])))
  return dailyPoints.value
    .slice()
    .reverse()
    .map((point) => ({
      ...point,
      weekday: weekdayUtc(point.date),
      perListing: listings.map((listing, index) => ({
        id: listing.id,
        provider: listing.provider,
        label: listing.label,
        day: maps[index]?.get(point.date) ?? null,
        inScope: stats.value !== null && point.date >= listing.statsFrom,
      })),
    }))
})

const customRangeIsValid = computed(() => {
  const from = normalizeYmd(draftFrom.value)
  const to = normalizeYmd(draftTo.value)
  return from !== null && to !== null && from <= to
})

const fatal = computed(() => meta.value === null && !loading.value)

function formatDateDot(date: string): string {
  return date.replaceAll('-', '.')
}

function numberFormat(value: number): string {
  return new Intl.NumberFormat('zh-CN').format(value)
}

function displayNumber(value: number): string {
  return hasAnySelectedData.value ? numberFormat(value) : '—'
}

function weekdayUtc(date: string): string {
  const names = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  return names[new Date(`${date}T00:00:00Z`).getUTCDay()] ?? ''
}

function splitDateParts(iso: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(iso))
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]))
}

function formatSyncDate(iso: string | null): string {
  if (iso === null) return '尚未同步'
  const p = splitDateParts(iso)
  return `${p.year}.${p.month}.${p.day} ${p.hour}:${p.minute}`
}

function formatSyncShort(iso: string | null): string {
  if (iso === null) return '尚未同步'
  const p = splitDateParts(iso)
  return `${p.month}.${p.day} ${p.hour}:${p.minute}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '请求失败，请稍后重试'
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { headers: { Accept: 'application/json' } })
  let body: unknown = null
  try {
    body = await response.json()
  } catch {
    // 非 JSON 错误页由下面的统一提示处理。
  }
  if (!response.ok) {
    const message = (body as ApiErrorBody | null)?.error?.message
    throw new Error(message ?? `请求失败（HTTP ${response.status}）`)
  }
  return body as T
}

interface LoadStatsOptions {
  appId: string
  from?: string
  to?: string
  resetSelection?: boolean
  preset?: Preset
}

async function loadStats(options: LoadStatsOptions): Promise<void> {
  const sequence = ++requestSequence
  loading.value = true
  loadError.value = ''
  const query = new URLSearchParams({ app: options.appId })
  if (options.from !== undefined && options.to !== undefined) {
    query.set('from', options.from)
    query.set('to', options.to)
  }
  try {
    const data = await fetchJson<StatsResponse>(`/api/stats?${query.toString()}`)
    if (sequence !== requestSequence) return
    stats.value = data
    selectedAppId.value = data.app.id
    const eligibleIds = new Set(
      data.app.listings
        .filter((listing) => isListingInDimension(listing, dimension.value))
        .map((listing) => listing.id),
    )
    const validSelected = selectedListingIds.value.filter((id) => eligibleIds.has(id))
    selectedListingIds.value = options.resetSelection === true ? [...eligibleIds] : validSelected
    anchorTo.value = data.availability.latest ?? data.range.to
    draftFrom.value = data.range.from
    draftTo.value = data.range.to
    rangeError.value = ''
    if (options.preset !== undefined) {
      preset.value = options.preset
    } else if (data.availability.earliest !== null && data.availability.latest !== null &&
      data.range.from === data.availability.earliest && data.range.to === data.availability.latest) {
      preset.value = 'all'
    } else {
      const inferred = presets.find((item) => {
        if (item.value === 'all') return false
        return shiftDays(data.range.to, -(Number.parseInt(item.value, 10) - 1)) === data.range.from
      })
      preset.value = inferred?.value ?? 'custom'
    }
  } catch (error) {
    if (sequence !== requestSequence) return
    loadError.value = errorMessage(error)
  } finally {
    if (sequence === requestSequence) loading.value = false
  }
}

function rangeForPreset(next: PeriodKey): { from: string; to: string } | null {
  if (stats.value === null) return null
  const to = anchorTo.value || stats.value.range.to
  if (next === 'all') {
    const earliest = stats.value.availability.earliest
    if (earliest === null) return null
    return { from: earliest, to }
  }
  const days = Number.parseInt(next, 10)
  if (!Number.isFinite(days) || days <= 0) return null
  let from = shiftDays(to, -(days - 1))
  const earliest = earliestAllowed.value
  if (earliest !== null && from < earliest) from = earliest
  return { from: from > to ? to : from, to }
}

function sourceListings(dimensionKey: Dimension): PublicListing[] {
  const app = meta.value?.apps.find((item) => item.id === selectedAppId.value)
  return app?.listings.filter((listing) => isListingInDimension(listing, dimensionKey)) ?? []
}

function resolveRouteChannels(app: PublicApp, dimensionKey: Dimension, requested: string[] | null): string[] {
  const eligibleIds = app.listings
    .filter((listing) => isListingInDimension(listing, dimensionKey))
    .map((listing) => listing.id)
  if (requested === null) return eligibleIds
  if (requested.length === 0) return []
  const matched = eligibleIds.filter((id) => requested.includes(id))
  return matched.length > 0 ? matched : eligibleIds
}

function channelsForDimension(next: Dimension): string[] {
  const eligible = sourceListings(next).map((listing) => listing.id)
  if (next === dimension.value) {
    return selectedListingIds.value.filter((id) => eligible.includes(id))
  }
  const huaweiPeriodViews: Dimension[] = ['date', 'model', 'comments']
  if (huaweiPeriodViews.includes(dimension.value) && huaweiPeriodViews.includes(next)) {
    return selectedListingIds.value.filter((id) => eligible.includes(id))
  }
  return eligible
}

function dimensionHref(next: Dimension): string {
  let period: PeriodKey | 'custom' | undefined
  let from: string | undefined
  let to: string | undefined
  if (next === 'date' || next === 'model' || next === 'comments' || next === 'googleplay' || next === 'ios') {
    if (preset.value === 'custom') {
      if (stats.value !== null) {
        period = 'custom'
        from = stats.value.range.from
        to = stats.value.range.to
      } else {
        period = '30d'
      }
    } else {
      period = preset.value
    }
  }
  return buildCanonicalRouteUrl({
    dimension: next,
    appId: selectedAppId.value,
    defaultAppId: meta.value?.apps[0]?.id ?? selectedAppId.value,
    period,
    from,
    to,
    channels: channelsForDimension(next),
    defaultChannels: sourceListings(next).map((listing) => listing.id),
  })
}

async function writeUrl(mode: 'push' | 'replace' = 'push'): Promise<void> {
  if (selectedAppId.value === '') return
  const href = dimensionHref(dimension.value)
  if (href === `${window.location.pathname}${window.location.search}`) return
  if (mode === 'push') await router.push(href)
  else await router.replace(href)
}

function routeCustomRange(app: PublicApp, rawFrom: string | null, rawTo: string | null): { from: string; to: string } | null {
  const from = normalizeYmd(rawFrom)
  const to = normalizeYmd(rawTo)
  if (from === null || to === null || from > to) return null
  const earliest = app.listings
    .filter((listing) => isListingInDimension(listing, 'date'))
    .map((listing) => listing.statsFrom)
    .sort()[0]
  if (earliest === undefined || from < earliest || inclusiveDays(from, to) > 3660) return null
  return { from, to }
}

async function initialize(): Promise<void> {
  loading.value = true
  initialError.value = ''
  try {
    const data = await fetchJson<MetaResponse>('/api/meta')
    meta.value = data
    const routeState = readRouteState(window.location.href)
    const nextDimension = routeState.dimension ?? 'date'
    dimension.value = nextDimension
    const app = data.apps.find((item) => item.id === routeState.app) ?? data.apps[0]
    if (app === undefined) {
      initialError.value = '没有可用的 APP 配置'
      loading.value = false
      return
    }
    selectedAppId.value = app.id
    selectedListingIds.value = resolveRouteChannels(app, nextDimension, routeState.channels)
    modelsLoading.value = false
    commentsLoading.value = false
    commentsLastSuccessAt.value = null
    googlePlayLoading.value = false
    googlePlayLastSuccessAt.value = null
    appStoreLoading.value = false
    appStoreLastSuccessAt.value = null
    githubLoading.value = false
    githubLastSuccessAt.value = null
    gitcodeLoading.value = false
    gitcodeLastSuccessAt.value = null

    const customRange = nextDimension === 'date' || nextDimension === 'model' || nextDimension === 'comments' || nextDimension === 'googleplay' || nextDimension === 'ios'
      ? routeCustomRange(app, routeState.from, routeState.to)
      : null
    const supportsPeriod = nextDimension === 'date' || nextDimension === 'model' ||
      nextDimension === 'comments' || nextDimension === 'googleplay' || nextDimension === 'ios'
    const requestedPeriod = isPeriodKey(routeState.period) ? routeState.period : '30d'
    const targetPeriod = supportsPeriod ? requestedPeriod : '30d'
    preset.value = customRange !== null ? 'custom' : targetPeriod

    await loadStats({
      appId: app.id,
      ...(customRange ?? {}),
      preset: preset.value,
    })

    if (customRange === null && supportsPeriod && loadError.value === '' && targetPeriod !== '30d') {
      const range = rangeForPreset(targetPeriod)
      if (range === null) {
        preset.value = '30d'
      } else if (stats.value === null || stats.value.range.from !== range.from || stats.value.range.to !== range.to) {
        preset.value = targetPeriod
        await loadStats({ appId: app.id, from: range.from, to: range.to, preset: targetPeriod })
      }
    }

    if (customRange !== null && loadError.value !== '') {
      preset.value = '30d'
      await loadStats({ appId: app.id, preset: '30d' })
    }

    await writeUrl('replace')
  } catch (error) {
    initialError.value = errorMessage(error)
    loading.value = false
  }
}

async function selectPreset(next: PeriodKey): Promise<void> {
  const range = rangeForPreset(next)
  if (range === null) return
  preset.value = next
  await loadStats({ appId: selectedAppId.value, from: range.from, to: range.to, preset: next })
  await writeUrl('push')
}

async function applyCustomRange(): Promise<void> {
  rangeError.value = ''
  const from = normalizeYmd(draftFrom.value)
  const to = normalizeYmd(draftTo.value)
  if (from === null || to === null) {
    rangeError.value = '请选择有效的开始日期和结束日期'
    return
  }
  if (from > to) {
    rangeError.value = '开始日期不能晚于结束日期'
    return
  }
  const previous = preset.value
  preset.value = 'custom'
  await loadStats({ appId: selectedAppId.value, from, to, preset: 'custom' })
  if (loadError.value === '') await writeUrl('push')
  else preset.value = previous
}

async function refreshStats(): Promise<void> {
  if (stats.value === null) return
  await loadStats({
    appId: selectedAppId.value,
    from: stats.value.range.from,
    to: stats.value.range.to,
    preset: preset.value,
  })
}

async function refreshCurrentView(): Promise<void> {
  if (dimension.value === 'model') {
    await modelView.value?.refresh()
  } else if (dimension.value === 'github') {
    await githubView.value?.refresh()
  } else if (dimension.value === 'gitcode') {
    await gitcodeView.value?.refresh()
  } else if (dimension.value === 'comments') {
    await commentsView.value?.refresh()
  } else if (dimension.value === 'googleplay') {
    await googlePlayView.value?.refresh()
  } else if (dimension.value === 'ios') {
    await appStoreView.value?.refresh()
  } else {
    await refreshStats()
  }
}

function setDimension(next: Dimension): void {
  if (next === dimension.value) return
  const channels = channelsForDimension(next)
  dimension.value = next
  selectedListingIds.value = channels
  if (next === 'github') githubLastSuccessAt.value = null
  if (next === 'gitcode') gitcodeLastSuccessAt.value = null
  if (next === 'comments') commentsLastSuccessAt.value = null
  if (next === 'googleplay') googlePlayLastSuccessAt.value = null
  if (next === 'ios') appStoreLastSuccessAt.value = null
  void writeUrl('push')
}

function handleDimensionClick(event: MouseEvent, next: Dimension): void {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  setDimension(next)
}

async function handleAppChange(event: Event): Promise<void> {
  const value = (event.target as HTMLSelectElement).value
  if (value === selectedAppId.value) return
  selectedAppId.value = value
  selectedListingIds.value = []
  stats.value = null
  preset.value = '30d'
  granularityMode.value = 'auto'
  dimension.value = 'date'
  modelsLoading.value = false
  commentsLoading.value = false
  commentsLastSuccessAt.value = null
  googlePlayLoading.value = false
  googlePlayLastSuccessAt.value = null
  appStoreLoading.value = false
  appStoreLastSuccessAt.value = null
  githubLoading.value = false
  githubLastSuccessAt.value = null
  gitcodeLoading.value = false
  gitcodeLastSuccessAt.value = null
  await loadStats({ appId: value, resetSelection: true, preset: '30d' })
  await writeUrl('push')
}

function toggleListing(id: string): void {
  const next = new Set(selectedListingIds.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selectedListingIds.value = sourceOptions.value.map((listing) => listing.id).filter((item) => next.has(item))
  void writeUrl('push')
}

function selectAllListings(): void {
  selectedListingIds.value = sourceOptions.value.map((listing) => listing.id)
  void writeUrl('push')
}

function sourceShare(listing: ListingStats): number {
  if (allRangeTotal.value <= 0) return 0
  return Math.round((listing.totals.totalDownloads / allRangeTotal.value) * 100)
}

function listingRangeDays(listing: ListingStats): number {
  if (stats.value === null) return 0
  const start = listing.statsFrom > stats.value.range.from ? listing.statsFrom : stats.value.range.from
  if (start > stats.value.range.to) return 0
  return inclusiveDays(start, stats.value.range.to)
}

function listingHasStarted(listing: ListingStats): boolean {
  return stats.value === null ? true : stats.value.range.to >= listing.statsFrom
}

function providerSubtitle(listing: ListingStats): string {
  if (listing.provider === 'google-play') return 'Google Play · Play Console'
  if (listing.provider === 'ios-app-store') return 'App Store · App Store Connect'
  if (listing.provider === 'github-releases') return 'GitHub · Releases'
  if (listing.provider === 'gitcode-repository') return 'GitCode · 仓库'
  return listing.provider === 'huawei-harmony' ? 'AppGallery · HarmonyOS 5+' : 'AppGallery · Android'
}

function providerIcon(listing: Pick<PublicListing, 'provider'>): string {
  if (listing.provider === 'google-play') return 'G'
  if (listing.provider === 'ios-app-store') return 'i'
  return listing.provider === 'huawei-harmony' ? 'H' : 'A'
}

function sourceIconClass(listing: Pick<PublicListing, 'provider'>): string {
  if (listing.provider === 'google-play') return 'source-icon-google'
  if (listing.provider === 'ios-app-store') return 'source-icon-ios'
  return listing.provider === 'huawei-harmony' ? 'source-icon-harmony' : 'source-icon-android'
}

function providerDotClass(provider: PublicListing['provider']): string {
  if (provider === 'huawei-harmony') return 'pill-dot-harmony'
  if (provider === 'github-releases') return 'pill-dot-github'
  if (provider === 'gitcode-repository') return 'pill-dot-gitcode'
  if (provider === 'google-play') return 'pill-dot-google'
  if (provider === 'ios-app-store') return 'pill-dot-ios'
  return 'pill-dot-android'
}

watch(() => route.fullPath, () => {
  if (`${window.location.pathname}${window.location.search}` === dimensionHref(dimension.value)) return
  void initialize()
})
onMounted(() => { void initialize() })
</script>

<template>
  <div class="app-shell">
    <header class="topbar">
      <a class="brand" href="/" aria-label="下载簿首页">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none">
            <path d="M12 3.5v12.8m0 0 4.7-4.7M12 16.3l-4.7-4.7M5 20.5h14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </span>
        <span class="brand-copy">
          <strong>下载簿</strong>
          <span>DOWNLOAD LEDGER</span>
        </span>
      </a>
      <div class="sync-block" :class="{ 'has-issue': (dimension === 'date' || dimension === 'model') && syncIssues.length > 0 }">
        <span class="sync-label">
          <i class="status-dot" />
          最后成功同步 · 北京时间
        </span>
        <strong>{{ formatSyncDate(headerLastSuccessAt) }}</strong>
      </div>
    </header>

    <main>
      <section class="intro">
        <div>
          <p class="eyebrow">APP DOWNLOAD INDEX <span class="eyebrow-dash">/</span> 官方报表汇总</p>
          <h1>
            <a
              v-if="currentApp?.website"
              class="title-link"
              :href="currentApp.website"
              :aria-label="`访问${currentApp.name}官网`"
              title="访问官网"
              target="_blank"
              rel="noopener noreferrer"
            >
              {{ currentApp.name }}
              <span v-if="currentApp.englishName" class="h1-en">{{ currentApp.englishName }}</span>
            </a>
            <template v-else>
              {{ currentApp?.name ?? '应用下载统计' }}
              <span v-if="currentApp?.englishName" class="h1-en">{{ currentApp.englishName }}</span>
            </template>
          </h1>
          <p class="intro-sub">
            {{ currentApp?.description ?? '应用商店官方下载报表' }}
            <span class="dot-sep">·</span>
            仅展示官方公开数据
            <template v-if="currentApp?.website">
              <span class="dot-sep">·</span>
              <a class="official-link" :href="currentApp.website" target="_blank" rel="noopener noreferrer">官网 ↗</a>
            </template>
          </p>
          <p v-if="currentApp?.statisticsNote" class="intro-note">{{ currentApp.statisticsNote }}</p>
        </div>
        <div class="intro-links">
          <RouterLink
            class="how-to"
            :to="selectedAppId === '' ? '/updates' : { path: '/updates', query: { app: selectedAppId } }"
          >数据更新日志 <span aria-hidden="true">↗</span></RouterLink>
          <a class="how-to" href="#notes">数字怎么读 <span aria-hidden="true">↘</span></a>
        </div>
      </section>

      <section v-if="fatal || initialError" class="panel error-panel" role="alert">
        <p class="eyebrow">CONNECTION LOST</p>
        <h2>暂时无法读取数据</h2>
        <p>{{ initialError || '请求失败，请稍后重试。' }}</p>
        <button class="button-primary" type="button" @click="initialize">重新加载</button>
      </section>

      <section v-else-if="stats === null && loading" class="loading-shell" aria-live="polite" aria-label="正在载入统计数据">
        <div class="skeleton skeleton-filter" />
        <div class="skeleton-grid">
          <div class="skeleton skeleton-hero" />
          <div class="skeleton skeleton-card" />
          <div class="skeleton skeleton-card" />
        </div>
        <div class="skeleton skeleton-chart" />
        <p class="loading-copy">正在读取报表数据…</p>
      </section>

      <template v-else-if="stats !== null">
        <section class="filter-panel" aria-label="筛选条件">
          <div class="filter-top">
            <label class="field field-app">
              <span class="field-label">应用</span>
              <span class="select-shell">
                <select :value="selectedAppId" :disabled="(meta?.apps.length ?? 0) <= 1" @change="handleAppChange">
                  <option v-for="app in meta?.apps" :key="app.id" :value="app.id">{{ app.name }}</option>
                </select>
                <span class="select-arrow" aria-hidden="true">⌄</span>
              </span>
            </label>
            <div class="field field-dimension">
              <span class="field-label">统计维度</span>
              <div class="dimension-group" role="group" aria-label="统计维度">
                <a
                  v-for="item in dimensionOptions"
                  :key="item.value"
                  class="dimension-button"
                  :class="{ active: dimension === item.value }"
                  :href="dimensionHref(item.value)"
                  :aria-current="dimension === item.value ? 'page' : undefined"
                  @click="handleDimensionClick($event, item.value)"
                >{{ item.label }}</a>
              </div>
            </div>
            <div v-if="dimension === 'date' || dimension === 'model' || dimension === 'comments' || dimension === 'googleplay' || dimension === 'ios'" class="field field-range">
              <span class="field-label">日期范围 <em>{{ rangeTimezone }}</em></span>
              <div class="preset-group" role="group" aria-label="快捷日期范围">
                <button
                  v-for="item in presets"
                  :key="item.value"
                  type="button"
                  class="preset-button"
                  :class="{ active: preset === item.value }"
                  :aria-pressed="preset === item.value"
                  :disabled="item.value === 'all' && stats.availability.earliest === null"
                  @click="selectPreset(item.value)"
                >{{ item.label }}</button>
              </div>
            </div>
            <span v-else-if="dimension === 'github'" class="dimension-hint">GitHub 产物展示最新累计快照，不使用日期范围</span>
            <span v-else class="dimension-hint">按官方日统计查看，不使用日期范围</span>
            <button
              class="refresh-button"
              type="button"
              :disabled="loading || (dimension === 'model' && modelsLoading) || (dimension === 'comments' && commentsLoading) || (dimension === 'googleplay' && googlePlayLoading) || (dimension === 'ios' && appStoreLoading) || (dimension === 'github' && githubLoading) || (dimension === 'gitcode' && gitcodeLoading)"
              @click="refreshCurrentView"
            >
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.4 6.3M20 4v7h-7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" /></svg>
              {{ (loading || modelsLoading || commentsLoading || googlePlayLoading || appStoreLoading || githubLoading || gitcodeLoading) ? '读取中' : '刷新显示' }}
            </button>
          </div>

          <div class="filter-bottom">
            <div class="listing-filter">
              <span class="field-label">渠道</span>
              <div class="listing-pills">
                <button
                  v-for="listing in sourceOptions"
                  :key="listing.id"
                  type="button"
                  class="listing-pill"
                  :class="{ active: selectedListingIds.includes(listing.id) }"
                  :aria-pressed="selectedListingIds.includes(listing.id)"
                  :aria-label="`${listing.label}，${listingSyncTip(listing)}`"
                  :data-sync-tip="listingSyncTip(listing)"
                  @click="toggleListing(listing.id)"
                >
                  <i class="pill-dot" :class="providerDotClass(listing.provider)" />
                  {{ listing.label }}
                </button>
                <button v-if="selectedListingIds.length < sourceOptions.length" type="button" class="text-button" @click="selectAllListings">全选</button>
              </div>
            </div>
            <form v-if="dimension === 'date' || dimension === 'model' || dimension === 'comments' || dimension === 'googleplay' || dimension === 'ios'" class="custom-range" @submit.prevent="applyCustomRange">
              <span class="field-label">自选</span>
              <label class="date-input">
                <span class="sr-only">开始日期（{{ rangeTimezone }}）</span>
                <input v-model="draftFrom" type="date" :min="earliestAllowed || undefined" :max="draftTo || undefined" :aria-label="`开始日期（${rangeTimezone}）`" />
              </label>
              <span class="date-dash">—</span>
              <label class="date-input">
                <span class="sr-only">结束日期（{{ rangeTimezone }}）</span>
                <input v-model="draftTo" type="date" :min="draftFrom || earliestAllowed || undefined" :aria-label="`结束日期（${rangeTimezone}）`" />
              </label>
              <button class="apply-button" type="submit" :disabled="!customRangeIsValid">应用</button>
            </form>
            <span v-else-if="dimension === 'github'" class="dimension-hint">GitHub 累计数不按日期过滤</span>
            <span v-else class="dimension-hint">GitCode 使用官方返回的统计日期</span>
          </div>
          <p v-if="rangeError && (dimension === 'date' || dimension === 'model' || dimension === 'comments' || dimension === 'googleplay' || dimension === 'ios')" class="field-error" role="alert">{{ rangeError }}</p>
        </section>

        <div v-if="loadError && (dimension === 'date' || dimension === 'model' || dimension === 'comments' || dimension === 'googleplay' || dimension === 'ios')" class="alert-banner" role="alert">
          <strong>这次筛选没有加载成功</strong>
          <span>{{ loadError }}。页面仍显示上一次成功读取的数据。</span>
          <button type="button" class="alert-link" @click="refreshStats">重试</button>
        </div>
        <div v-if="issueText && (dimension === 'date' || dimension === 'model')" class="alert-banner warning" role="status">
          <strong>部分渠道最近一次同步未成功</strong>
          <span>{{ issueText }}。统计仍显示最近一次成功同步的数据。</span>
        </div>
        <div v-if="dateStoreWarning" class="alert-banner warning" role="status">
          <strong>{{ dateStoreWarning.title }}</strong>
          <span>{{ dateStoreWarning.text }}</span>
        </div>

        <div v-if="dimension === 'date' && stats.availability.latest === null" class="panel empty-panel">
          <p class="eyebrow">NO DATA YET</p>
          <h2>还没有导入报表数据</h2>
          <p>先通过受保护的同步入口拉取华为、Google Play 或 iOS App Store 官方报表。第一次建议导入完整历史，再开启每日增量同步。</p>
          <code>pnpm sync:trigger -- --listing forum-dock-huawei-android --from 2026-11-01 --to 2026-12-21</code>
        </div>

        <template v-else-if="dimension === 'date'">
          <section class="overview" :class="{ 'is-loading': loading }" :aria-busy="loading">
            <article class="hero-card">
              <div class="hero-topline">
                <span>{{ rangeLabel }} <span class="hero-sep">/</span> {{ rangeTimezone }}</span>
                <span class="hero-channel-count">{{ activeListings.length }} 个渠道</span>
              </div>
              <div class="hero-main">
                <div class="hero-number-wrap">
                  <div class="hero-number">{{ displayNumber(totals.totalDownloads) }}<span>次</span></div>
                  <p class="hero-caption">{{ dateMetricLabels.caption }} <span>含更新</span></p>
                </div>
                <div class="hero-ring-wrap">
                  <div class="hero-ring" :style="newShareStyle" role="img" :aria-label="newShare === null ? `本期${dateMetricLabels.share}无数据` : `本期${dateMetricLabels.share} ${newShare}%`">
                    <div class="hero-ring-inner">
                      <strong>{{ newShare === null ? '—' : `${newShare}%` }}</strong>
                      <span>{{ dateMetricLabels.share }}</span>
                    </div>
                  </div>
                </div>
              </div>
              <div class="hero-footer">
                <div class="hero-metric">
                  <span><i class="metric-dot metric-dot-new" />{{ dateMetricLabels.new }}</span>
                  <strong>{{ displayNumber(totals.newDownloads) }}</strong>
                </div>
                <div class="hero-metric">
                  <span><i class="metric-dot metric-dot-update" />{{ dateMetricLabels.update }}</span>
                  <strong>{{ displayNumber(totals.updateDownloads) }}</strong>
                </div>
                <div class="hero-days">
                  <span>有数据</span>
                  <strong>{{ totals.daysWithData }}<small> / {{ stats.rangeDays }} 天</small></strong>
                </div>
              </div>
            </article>

            <article
              v-for="listing in stats.listings"
              :key="listing.id"
              class="source-card"
              :class="{ active: selectedListingIds.includes(listing.id) }"
            >
              <button
                type="button"
                class="source-toggle"
                :aria-pressed="selectedListingIds.includes(listing.id)"
                :aria-label="`${selectedListingIds.includes(listing.id) ? '隐藏' : '显示'}${listing.label}渠道`"
                @click="toggleListing(listing.id)"
              >
                <span class="source-head">
                  <span class="source-icon" :class="sourceIconClass(listing)">
                    {{ providerIcon(listing) }}
                  </span>
                  <span class="source-names">
                    <strong>{{ listing.label }}</strong>
                    <em>{{ providerSubtitle(listing) }}</em>
                  </span>
                  <span class="source-check" aria-hidden="true">{{ selectedListingIds.includes(listing.id) ? '已选' : '未选' }}</span>
                </span>
                <span class="source-total">{{ listing.daysWithData > 0 ? numberFormat(listing.totals.totalDownloads) : '—' }}<small>次</small></span>
                <span class="source-breakdown">
                  {{ listing.provider === 'google-play' ? '安装' : '新下载' }} {{ listing.daysWithData > 0 ? numberFormat(listing.totals.newDownloads) : '—' }}
                  <span>·</span>
                  更新 {{ listing.daysWithData > 0 ? numberFormat(listing.totals.updateDownloads) : '—' }}
                </span>
                <span class="source-share-track" aria-hidden="true"><i :style="{ width: `${sourceShare(listing)}%` }" /></span>
                <span class="source-meta">
                  <span>最后同步 {{ formatSyncShort(listing.lastSuccessAt) }}</span>
                  <span>起点 {{ formatDateDot(listing.statsFrom) }}</span>
                  <span v-if="!listingHasStarted(listing)">统计尚未开始</span>
                  <span v-else-if="listingRangeDays(listing) > listing.daysWithData">缺少 {{ listingRangeDays(listing) - listing.daysWithData }} 天</span>
                  <span v-else-if="listing.lastError">同步异常</span>
                  <span v-else>覆盖完整</span>
                </span>
              </button>
              <a v-if="listing.storeUrl" class="store-link" :href="listing.storeUrl" target="_blank" rel="noopener noreferrer">
                查看商店 <span aria-hidden="true">↗</span>
              </a>
            </article>
          </section>

          <section class="panel chart-panel" :class="{ 'is-loading': loading }">
            <header class="panel-head">
              <div>
                <p class="eyebrow">TREND / 趋势</p>
                <h2>{{ dateMetricLabels.chartTitle }}</h2>
              </div>
              <div class="granularity" role="group" aria-label="图表时间粒度">
                <button type="button" :class="{ active: granularityMode === 'auto' }" :aria-pressed="granularityMode === 'auto'" @click="granularityMode = 'auto'">自动</button>
                <button type="button" :class="{ active: granularityMode === 'day' }" :aria-pressed="granularityMode === 'day'" @click="granularityMode = 'day'">按日</button>
                <button type="button" :class="{ active: granularityMode === 'week' }" :aria-pressed="granularityMode === 'week'" @click="granularityMode = 'week'">按周</button>
                <button type="button" :class="{ active: granularityMode === 'month' }" :aria-pressed="granularityMode === 'month'" @click="granularityMode = 'month'">按月</button>
              </div>
            </header>
            <DownloadChart
              :points="chartPoints"
              :granularity="chartGranularity"
              :total-label="dateMetricLabels.total"
              :new-label="dateMetricLabels.new"
              :update-label="dateMetricLabels.update"
              :timezone-label="rangeTimezone"
              :chart-title="dateMetricLabels.chartTitle"
            />
            <p class="panel-foot">
              {{ activeListings.length === 0 ? '请至少选择一个渠道。' : '数据点缺失时不连线，也不按 0 处理；按周 / 按月汇总只累加桶内实际返回的日期。' }}
            </p>
          </section>

          <div class="lower-grid">
            <section class="panel table-panel" :class="{ 'is-loading': loading }">
              <header class="panel-head">
                <div>
                  <p class="eyebrow">DAILY LEDGER / 明细</p>
                  <h2>{{ dateMetricLabels.tableTitle }}</h2>
                </div>
                <span class="panel-counter">{{ tableRows.length }} 个日期 · 最新在前</span>
              </header>
              <div v-if="activeListings.length === 0" class="table-empty">请选择至少一个渠道查看明细。</div>
              <div v-else class="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">日期 <small>UTC</small></th>
                      <th v-for="listing in activeListings" :key="listing.id" scope="col">{{ listing.label }}</th>
                      <th scope="col" class="col-total">合计</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="row in tableRows" :key="row.date" :class="{ missing: !row.hasData }">
                      <th scope="row">
                        <span>{{ row.date }}</span>
                        <small>{{ row.weekday }}</small>
                      </th>
                      <td v-for="cell in row.perListing" :key="cell.id" :data-label="cell.label">
                        <template v-if="!cell.inScope">
                          <span class="dash">未开始</span>
                        </template>
                        <template v-else-if="cell.day">
                          <strong>{{ numberFormat(cell.day.totalDownloads) }}</strong>
                          <small>{{ cell.provider === 'google-play' ? '安装' : '新' }} {{ numberFormat(cell.day.newDownloads) }} · {{ cell.provider === 'google-play' ? '更新' : '更' }} {{ numberFormat(cell.day.updateDownloads) }}</small>
                        </template>
                        <span v-else class="dash">—</span>
                      </td>
                      <td class="col-total" data-label="合计">
                        <template v-if="row.hasData">
                          <strong>{{ numberFormat(row.totalDownloads) }}</strong>
                          <small>新 {{ numberFormat(row.newDownloads) }} · 更 {{ numberFormat(row.updateDownloads) }}</small>
                        </template>
                        <span v-else class="dash">—</span>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <p class="panel-foot">空白数字表示“未返回该日数据”，不等于 0。0 只表示报表明确返回了 0。</p>
            </section>

            <aside id="notes" class="panel notes-panel">
              <p class="eyebrow">READ THE NUMBERS / 口径</p>
              <h2>数字怎么读</h2>
              <ol class="notes-list">
                <li>
                  <span class="note-index">01</span>
                  <div><strong>下载 / 安装事件</strong><p>不是去重用户数、设备数或安装量。华为取下载成功次数；Google Play 取 Install events / Update events，其中 Install events 可能包含重复安装；iOS App Store 取 Sales 日报的 App 单位，其中“新下载”= 首次下载 + 重新下载。</p></div>
                </li>
                <li>
                  <span class="note-index">02</span>
                  <div><strong>合计 = 新下载/安装 + 更新</strong><p>华为为“新下载 + 更新下载”；Google Play 为“Install events + Update events”；iOS 为 App 单位（首次下载、重新下载）与更新单位（手动、自动）。指标定义并不完全相同。</p></div>
                </li>
                <li>
                  <span class="note-index">03</span>
                  <div><strong>日期按来源：华为 UTC，Google Play / iOS PT</strong><p>同一日期范围对每个来源按自己的原始报表日期解释，不互相转换；来源卡片会分别显示缺失天数。</p></div>
                </li>
                <li>
                  <span class="note-index">04</span>
                  <div><strong>没有数据，不等于 0</strong><p>华为、Google Play 与 Apple Sales 日报都可能不返回某些日期。页面保留空白并提示缺少天数，不会补零。</p></div>
                </li>
              </ol>
              <div class="source-note">
                <span>数据来源</span>
                <strong>AppGallery Connect Reports API / Google Play Cloud Storage 月报 / Apple Sales and Trends</strong>
                <p>数据归集在 ESA Edge KV；页面只读取已经汇总好的每日数据。<br />统计起点：{{ stats.listings.map((listing) => `${listing.label} ${formatDateDot(listing.statsFrom)}`).join(' · ') }}</p>
              </div>
            </aside>
          </div>
        </template>
        <ModelStatsView
          v-else-if="dimension === 'model'"
          ref="modelView"
          :app-id="selectedAppId"
          :selected-listing-ids="selectedListingIds"
          :range="stats.range"
          @loading="modelsLoading = $event"
          @sync-times="modelSyncTimes = $event"
        />
        <CommentsView
          v-else-if="dimension === 'comments'"
          ref="commentsView"
          :app-id="selectedAppId"
          :selected-listing-ids="selectedListingIds"
          :range="stats.range"
          @loading="commentsLoading = $event"
          @sync="commentsLastSuccessAt = $event"
          @sync-times="commentsSyncTimes = $event"
        />
        <GooglePlayStatsView
          v-else-if="dimension === 'googleplay'"
          ref="googlePlayView"
          :app-id="selectedAppId"
          :selected-listing-ids="selectedListingIds"
          :range="stats.range"
          @loading="googlePlayLoading = $event"
          @sync="googlePlayLastSuccessAt = $event"
          @sync-times="googlePlaySyncTimes = $event"
        />
        <AppStoreStatsView
          v-else-if="dimension === 'ios'"
          ref="appStoreView"
          :app-id="selectedAppId"
          :selected-listing-ids="selectedListingIds"
          :range="stats.range"
          @loading="appStoreLoading = $event"
          @sync="appStoreLastSuccessAt = $event"
          @sync-times="appStoreSyncTimes = $event"
        />
        <GithubStatsView
          v-else-if="dimension === 'github'"
          ref="githubView"
          :app-id="selectedAppId"
          :selected-listing-ids="selectedListingIds"
          @loading="githubLoading = $event"
          @sync="githubLastSuccessAt = $event"
          @sync-times="githubSyncTimes = $event"
        />
        <GitcodeStatsView
          v-else
          ref="gitcodeView"
          :app-id="selectedAppId"
          :selected-listing-ids="selectedListingIds"
          @loading="gitcodeLoading = $event"
          @sync="gitcodeLastSuccessAt = $event"
          @sync-times="gitcodeSyncTimes = $event"
        />
      </template>
    </main>

    <footer class="page-footer">
      <span>下载簿 · APP DOWNLOAD LEDGER</span>
      <span class="footer-meta">
        <span>仅展示官方公开数据 · 访问统计：Microsoft Clarity / 百度统计</span>
        <span class="footer-sep" aria-hidden="true">·</span>
        <RouterLink
          class="footer-link"
          :to="selectedAppId === '' ? '/updates' : { path: '/updates', query: { app: selectedAppId } }"
        >数据更新日志</RouterLink>
        <span class="footer-sep" aria-hidden="true">·</span>
        <a
          class="footer-link"
          href="https://github.com/xuxiaowei-com-cn/app-dl-stats"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="打开 app-dl-stats 源码仓库"
        >源码仓库 <span aria-hidden="true">↗</span></a>
      </span>
    </footer>
  </div>
</template>
