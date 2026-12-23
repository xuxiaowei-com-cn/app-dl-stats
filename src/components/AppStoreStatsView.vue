<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type {
  ApiErrorBody,
  AppStoreDay,
  AppStoreDeviceDay,
  AppStoreResponse,
  AppStoreReview,
} from '../../shared/types'
import { eachDay, inclusiveDays } from '../../shared/dates'
import { aggregateChart, autoGranularity, type DailyPoint } from '../lib/stats'
import DownloadChart from './DownloadChart.vue'

const props = defineProps<{
  appId: string
  selectedListingIds: string[]
  range: { from: string; to: string }
}>()

const emit = defineEmits<{
  loading: [value: boolean]
  sync: [value: string | null]
  syncTimes: [value: Record<string, string | null>]
}>()

interface ReviewRow extends AppStoreReview {
  listingId: string
  sourceLabel: string
}

interface DeviceSummary {
  device: string
  newDownloads: number
  updateDownloads: number
  totalDownloads: number
}

const REVIEW_PAGE_SIZE = 10
const DEVICE_PAGE_SIZE = 10

const data = ref<AppStoreResponse | null>(null)
const loading = ref(false)
const errorMessage = ref('')
const reviewSearch = ref('')
const reviewRatingFilter = ref('all')
const visibleReviewCount = ref(REVIEW_PAGE_SIZE)
const deviceExpanded = ref(false)
let requestSequence = 0

const reviewDateFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})
const dateTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'America/Los_Angeles',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})
const countFormatter = new Intl.NumberFormat('zh-CN')

function partsOf(formatter: Intl.DateTimeFormat, value: number): Record<string, string> {
  return Object.fromEntries(
    formatter.formatToParts(new Date(value))
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  )
}

function ptDateOf(ms: number): string {
  const p = partsOf(reviewDateFormatter, ms)
  return `${p.year ?? '1970'}-${p.month ?? '01'}-${p.day ?? '01'}`
}

function formatDateTime(ms: number): string {
  const p = partsOf(dateTimeFormatter, ms)
  return `${p.year ?? '—'}.${p.month ?? '—'}.${p.day ?? '—'} ${p.hour ?? '—'}:${p.minute ?? '—'}`
}

function formatDateDot(date: string): string {
  return date.replaceAll('-', '.')
}

function formatNumber(value: number): string {
  return countFormatter.format(value)
}

function stars(rating: number): string {
  return '★'.repeat(rating) + '☆'.repeat(5 - rating)
}

async function loadAppStore(): Promise<void> {
  const sequence = ++requestSequence
  loading.value = true
  emit('loading', true)
  errorMessage.value = ''
  try {
    const response = await fetch(`/api/appstore?app=${encodeURIComponent(props.appId)}`, {
      headers: { Accept: 'application/json' },
    })
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      // 非 JSON 错误页由下方统一错误提示处理。
    }
    if (!response.ok) {
      const message = (body as ApiErrorBody | null)?.error?.message
      throw new Error(message ?? `请求失败（HTTP ${response.status}）`)
    }
    if (sequence !== requestSequence) return
    data.value = body as AppStoreResponse
    const syncTimes = data.value.listings
      .map((listing) => listing.lastSuccessAt)
      .filter((value): value is string => value !== null)
      .sort()
    emit('sync', syncTimes.at(-1) ?? null)
    emit('syncTimes', Object.fromEntries(
      data.value.listings.map((listing) => [listing.id, listing.lastSuccessAt]),
    ))
  } catch (error) {
    if (sequence !== requestSequence) return
    errorMessage.value = error instanceof Error ? error.message : '请求失败，请稍后重试'
  } finally {
    if (sequence === requestSequence) {
      loading.value = false
      emit('loading', false)
    }
  }
}

const selectedListings = computed(() => {
  const selected = new Set(props.selectedListingIds)
  return (data.value?.listings ?? []).filter((listing) => selected.has(listing.id))
})

const rangeDays = computed<AppStoreDay[]>(() => {
  const byDate = new Map<string, AppStoreDay>()
  for (const listing of selectedListings.value) {
    for (const day of listing.days) {
      if (day.date < props.range.from || day.date > props.range.to) continue
      const existing = byDate.get(day.date)
      byDate.set(day.date, existing === undefined
        ? { ...day }
        : {
            date: day.date,
            firstDownloads: existing.firstDownloads + day.firstDownloads,
            redownloads: existing.redownloads + day.redownloads,
            newDownloads: existing.newDownloads + day.newDownloads,
            updateDownloads: existing.updateDownloads + day.updateDownloads,
            totalDownloads: existing.totalDownloads + day.totalDownloads,
          })
    }
  }
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date))
})

const dailyPoints = computed<DailyPoint[]>(() => {
  if (props.range.from > props.range.to) return []
  const byDate = new Map(rangeDays.value.map((day) => [day.date, day]))
  return eachDay(props.range.from, props.range.to).map((date) => {
    const day = byDate.get(date)
    return {
      date,
      newDownloads: day?.newDownloads ?? 0,
      updateDownloads: day?.updateDownloads ?? 0,
      totalDownloads: day?.totalDownloads ?? 0,
      listingsWithData: day === undefined ? 0 : 1,
      selectedListings: selectedListings.value.length,
      hasData: day !== undefined,
    }
  })
})

const chartGranularity = computed(() => autoGranularity(inclusiveDays(props.range.from, props.range.to)))
const chartPoints = computed(() => aggregateChart(dailyPoints.value, chartGranularity.value))

const rangeDeviceDays = computed<AppStoreDeviceDay[]>(() => selectedListings.value
  .flatMap((listing) => listing.deviceDays)
  .filter((row) => row.date >= props.range.from && row.date <= props.range.to))

const rangeReviews = computed<ReviewRow[]>(() => {
  const rows = selectedListings.value.flatMap((listing) => listing.reviews
    .filter((review) => {
      const date = ptDateOf(review.submittedAt)
      return date >= props.range.from && date <= props.range.to
    })
    .map((review) => ({
      ...review,
      listingId: listing.id,
      sourceLabel: listing.label,
    })))
  return rows.sort((left, right) => right.submittedAt - left.submittedAt)
})

const filteredReviews = computed(() => {
  const query = reviewSearch.value.trim().toLowerCase()
  return rangeReviews.value.filter((review) => {
    if (reviewRatingFilter.value !== 'all' && review.rating !== Number(reviewRatingFilter.value)) return false
    if (query === '') return true
    return [review.title, review.text, review.territory].some((value) => value.toLowerCase().includes(query))
  })
})

const visibleReviews = computed(() => filteredReviews.value.slice(0, visibleReviewCount.value))
const remainingReviews = computed(() => Math.max(0, filteredReviews.value.length - visibleReviewCount.value))

const summary = computed(() => {
  const days = rangeDays.value
  const reviews = rangeReviews.value
  const reviewAverage = reviews.length === 0
    ? null
    : Math.round((reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length) * 10) / 10
  return {
    firstDownloads: days.reduce((sum, day) => sum + day.firstDownloads, 0),
    redownloads: days.reduce((sum, day) => sum + day.redownloads, 0),
    newDownloads: days.reduce((sum, day) => sum + day.newDownloads, 0),
    updateDownloads: days.reduce((sum, day) => sum + day.updateDownloads, 0),
    totalDownloads: days.reduce((sum, day) => sum + day.totalDownloads, 0),
    latestDay: days.at(-1)?.date ?? null,
    reviewCount: reviews.length,
    reviewAverage,
    repliedReviews: reviews.filter((review) => review.developerReply !== null).length,
  }
})

const deviceRows = computed<DeviceSummary[]>(() => {
  const map = new Map<string, DeviceSummary>()
  for (const row of rangeDeviceDays.value) {
    const item = map.get(row.device) ?? {
      device: row.device,
      newDownloads: 0,
      updateDownloads: 0,
      totalDownloads: 0,
    }
    item.newDownloads += row.newDownloads
    item.updateDownloads += row.updateDownloads
    item.totalDownloads += row.totalDownloads
    map.set(row.device, item)
  }
  return [...map.values()]
    .filter((item) => item.totalDownloads > 0)
    .sort((left, right) =>
      right.totalDownloads - left.totalDownloads || left.device.localeCompare(right.device),
    )
})

const visibleDeviceRows = computed(() =>
  deviceExpanded.value ? deviceRows.value : deviceRows.value.slice(0, DEVICE_PAGE_SIZE),
)
const latestDeviceDate = computed(() => rangeDeviceDays.value.reduce(
  (latest, row) => row.date > latest ? row.date : latest,
  '',
))
const hasDeviceData = computed(() =>
  selectedListings.value.some((listing) => listing.deviceDays.length > 0),
)
const analyticsReady = computed(() =>
  selectedListings.value.some((listing) => listing.analyticsProcessedThrough !== null),
)
const deviceTimezone = computed(() => (analyticsReady.value ? 'UTC' : 'PT'))

const latestSuccessAt = computed(() => {
  const times = selectedListings.value
    .map((listing) => listing.lastSuccessAt)
    .filter((value): value is string => value !== null)
    .sort()
  return times.at(-1) ?? null
})

const issues = computed(() => selectedListings.value.filter((listing) =>
  listing.lastError !== null &&
  (listing.lastSuccessAt === null || listing.lastError.at > listing.lastSuccessAt),
))
const issueText = computed(() => issues.value
  .map((listing) => {
    const failures = listing.lastError?.consecutiveFailures ?? 0
    return `${listing.label}：${listing.lastError?.message ?? '同步失败'}${failures > 1 ? `（连续失败 ${failures} 次）` : ''}`
  })
  .join('；'))
const hasConsecutiveFailures = computed(() =>
  issues.value.some((listing) => (listing.lastError?.consecutiveFailures ?? 0) >= 2),
)

const rangeLabel = computed(() =>
  props.range.from === props.range.to
    ? formatDateDot(props.range.from)
    : `${formatDateDot(props.range.from)} — ${formatDateDot(props.range.to)}`,
)
const hasSyncedAny = computed(() => selectedListings.value.some((listing) => listing.lastSuccessAt !== null))
const hasRangeData = computed(() => rangeDays.value.length > 0 || rangeReviews.value.length > 0)

watch([reviewSearch, reviewRatingFilter, () => props.range.from, () => props.range.to], () => {
  visibleReviewCount.value = REVIEW_PAGE_SIZE
})
watch([() => props.range.from, () => props.range.to], () => {
  deviceExpanded.value = false
})
watch(() => props.appId, () => {
  data.value = null
  reviewSearch.value = ''
  reviewRatingFilter.value = 'all'
  visibleReviewCount.value = REVIEW_PAGE_SIZE
  deviceExpanded.value = false
  errorMessage.value = ''
  emit('sync', null)
  emit('syncTimes', {})
  void loadAppStore()
}, { immediate: true })

defineExpose({ refresh: loadAppStore })
</script>

<template>
  <section class="appstore-view" :class="{ 'is-loading': loading }" :aria-busy="loading">
    <div v-if="data === null && loading" class="panel as-state">
      <p class="eyebrow">IOS APP STORE / APP STORE CONNECT</p>
      <h2>正在读取 iOS App Store 数据</h2>
      <p>正在读取已同步的 Sales 日报、App Analytics 设备数据和客户评论快照…</p>
    </div>

    <div v-else-if="data === null && errorMessage" class="panel as-state">
      <p class="eyebrow">IOS APP STORE / APP STORE CONNECT</p>
      <h2>iOS App Store 数据读取失败</h2>
      <p>{{ errorMessage }}</p>
      <button class="button-primary" type="button" @click="loadAppStore">重试</button>
    </div>

    <template v-else-if="data">
      <header class="as-heading">
        <div>
          <p class="eyebrow">IOS APP STORE / APP STORE CONNECT</p>
          <h2>iOS App Store 数据</h2>
        </div>
        <p class="as-range">
          <span>{{ rangeLabel }}</span>
          <em>PT</em>
        </p>
      </header>

      <div v-if="errorMessage" class="alert-banner" role="alert">
        <strong>这次 iOS App Store 数据读取没有成功</strong>
        <span>{{ errorMessage }}。页面仍显示上一次成功读取的数据。</span>
        <button type="button" class="alert-link" @click="loadAppStore">重试</button>
      </div>

      <div
        v-if="issueText"
        class="alert-banner"
        :class="{ warning: !hasConsecutiveFailures }"
        :role="hasConsecutiveFailures ? 'alert' : 'status'"
      >
        <strong>{{ hasConsecutiveFailures ? 'iOS App Store 连续同步失败' : 'iOS App Store 最近一次同步未成功' }}</strong>
        <span>{{ issueText }}。统计仍显示最近一次成功同步的数据。</span>
      </div>

      <section v-if="selectedListings.length === 0" class="panel as-state">
        <p class="eyebrow">NO SOURCE SELECTED</p>
        <h2>没有选中 iOS App Store 渠道</h2>
        <p>请在上方渠道中选中 iOS App Store。</p>
      </section>

      <section v-else-if="!hasSyncedAny" class="panel as-state">
        <p class="eyebrow">NO IOS APP STORE DATA YET</p>
        <h2>还没有同步 iOS App Store 数据</h2>
        <p>先通过受保护的同步入口读取 App Store Connect 的 Sales 日报、客户评论和 App Analytics 报表。</p>
        <code>pnpm sync:trigger -- --listing forum-dock-ios-app-store --dimension appstore</code>
      </section>

      <section v-else-if="!hasRangeData" class="panel as-state">
        <p class="eyebrow">NO DATA IN RANGE</p>
        <h2>这个日期范围没有 iOS App Store 数据</h2>
        <p>Sales 日报通常次日发布。请切换日期范围，或等待下一次 Apple 报表更新。</p>
      </section>

      <template v-else>
        <div class="as-meta">
          <span><i class="pill-dot pill-dot-ios" />{{ selectedListings.map((listing) => listing.label).join(' + ') }}</span>
          <span>最新 Sales 数据日 {{ summary.latestDay === null ? '—' : formatDateDot(summary.latestDay) }} · PT</span>
          <span>{{ latestSuccessAt === null ? '尚未同步' : `最后同步 ${formatDateTime(Date.parse(latestSuccessAt))} PT` }}</span>
          <span v-if="hasDeviceData && latestDeviceDate !== ''">{{ analyticsReady ? 'App Analytics' : 'Sales 设备类别' }} 最新设备日 {{ formatDateDot(latestDeviceDate) }} · {{ deviceTimezone }}</span>
        </div>

        <section class="as-kpis" aria-label="iOS App Store 概览">
          <article class="as-kpi as-kpi-total">
            <p class="eyebrow">TOTAL DOWNLOADS</p>
            <div><strong>{{ formatNumber(summary.totalDownloads) }}</strong><span>次</span></div>
            <p>新下载 + 更新 · Sales 日报</p>
          </article>
          <article class="as-kpi">
            <p class="eyebrow">NEW DOWNLOADS</p>
            <div><strong>{{ formatNumber(summary.newDownloads) }}</strong><span>次</span></div>
            <p>首次下载 {{ formatNumber(summary.firstDownloads) }} · 重新下载 {{ formatNumber(summary.redownloads) }}</p>
          </article>
          <article class="as-kpi">
            <p class="eyebrow">UPDATES</p>
            <div><strong>{{ formatNumber(summary.updateDownloads) }}</strong><span>次</span></div>
            <p>手动更新 + 自动更新</p>
          </article>
          <article class="as-kpi">
            <p class="eyebrow">REVIEWS</p>
            <div><strong>{{ formatNumber(summary.reviewCount) }}</strong><span>条</span></div>
            <p>当前范围评论 · 样本均分 {{ summary.reviewAverage === null ? '—' : summary.reviewAverage.toFixed(1) }}</p>
          </article>
          <article class="as-kpi">
            <p class="eyebrow">DEVICES</p>
            <div><strong>{{ formatNumber(deviceRows.length) }}</strong><span>种</span></div>
            <p>{{ hasDeviceData ? (analyticsReady ? 'App Analytics' : 'Sales 设备类别') : '等待数据' }}</p>
          </article>
        </section>

        <div class="as-main-grid">
          <section class="panel as-trend-panel">
            <header class="panel-head">
              <div>
                <p class="eyebrow">DAILY SALES / 每日下载</p>
                <h2>下载与更新趋势</h2>
              </div>
              <span class="as-panel-note">按 Sales and Trends 原始日期 · PT</span>
            </header>
            <DownloadChart
              :points="chartPoints"
              :granularity="chartGranularity"
              total-label="总下载"
              new-label="新下载"
              update-label="更新下载"
              timezone-label="PT"
              chart-title="iOS 下载趋势"
            />
            <p class="panel-foot">
              缺失日期不连线、不补零。“新下载”= 首次下载 + 重新下载；“更新”= 手动更新 + 自动更新。
            </p>
          </section>

          <aside class="as-side">
            <section class="panel as-review-summary">
              <p class="eyebrow">RATING / 评分</p>
              <h2>评论样本均分</h2>
              <div class="as-rating-number">
                <strong>{{ summary.reviewAverage === null ? '—' : summary.reviewAverage.toFixed(1) }}</strong>
                <span>/ 5</span>
              </div>
              <p class="as-rating-stars" aria-hidden="true">
                {{ summary.reviewAverage === null ? '—' : stars(Math.round(summary.reviewAverage)) }}
              </p>
              <p class="as-rating-note">按当前 PT 日期范围内的评论样本计算，不是 App Store 官方总评分。</p>
            </section>

            <section class="panel as-review-summary">
              <p class="eyebrow">REVIEW REPLIES</p>
              <h2>开发者回复</h2>
              <div class="as-review-summary-row">
                <strong>{{ formatNumber(summary.repliedReviews) }}</strong>
                <span>条评论有回复</span>
              </div>
              <p class="as-rating-note">来自 App Store Connect Customer Reviews API。</p>
            </section>
          </aside>
        </div>

        <section class="panel as-device-panel">
          <header class="panel-head">
            <div>
              <p class="eyebrow">APP ANALYTICS / 机型 / 设备</p>
              <h2>机型 / 设备分布</h2>
            </div>
            <span class="as-panel-note">
              {{ latestDeviceDate === '' ? '等待设备数据' : `最新设备日 ${formatDateDot(latestDeviceDate)}` }} · {{ deviceTimezone }}
            </span>
          </header>

          <div v-if="deviceRows.length === 0" class="as-inline-empty">
            <template v-if="!hasDeviceData">
              尚未取得 App Analytics 设备数据。Apple 可能在创建 Analytics 请求后约 1–2 天生成首份报告；请稍后重新同步。
            </template>
            <template v-else>当前日期范围没有 App Analytics 设备数据。</template>
          </div>
          <template v-else>
            <div class="as-device-row as-device-head" aria-hidden="true">
              <span>机型 / 设备</span>
              <span>新下载</span>
              <span>更新</span>
              <span>合计</span>
            </div>
            <div class="as-device-rows">
              <div v-for="row in visibleDeviceRows" :key="row.device" class="as-device-row">
                <strong class="as-device-name">{{ row.device }}</strong>
                <span>{{ formatNumber(row.newDownloads) }}</span>
                <span>{{ formatNumber(row.updateDownloads) }}</span>
                <strong>{{ formatNumber(row.totalDownloads) }}</strong>
              </div>
            </div>
            <button
              v-if="deviceRows.length > DEVICE_PAGE_SIZE"
              type="button"
              class="as-more"
              @click="deviceExpanded = !deviceExpanded"
            >
              {{ deviceExpanded ? '收起设备' : `显示全部 ${deviceRows.length} 个设备` }}
            </button>
            <p class="panel-foot">
              <template v-if="analyticsReady">
                Device 来自 App Store Connect App Analytics 的 App Downloads 日报；“新下载”= First-time Download + Redownload，“更新”= Manual update + Auto-update。设备日期使用 UTC，与 Sales 日报的 PT 日期分开。
              </template>
              <template v-else>
                当前 App Analytics 报告尚未生成，先用 Sales and Trends 日报的 Device 字段（如 iPhone、Desktop 等设备类别，不是完整机型名），日期为 PT。App Analytics 就绪后会自动改用更细的设备数据。
              </template>
            </p>
          </template>
        </section>

        <section class="panel as-reviews-panel">
          <header class="as-reviews-head">
            <div>
              <p class="eyebrow">CUSTOMER REVIEWS / 评论</p>
              <h2>App Store 评论</h2>
            </div>
            <div class="as-review-tools">
              <label class="as-search">
                <span class="sr-only">搜索评论内容或地区</span>
                <input v-model="reviewSearch" type="search" placeholder="搜索评论或地区…" />
              </label>
              <label class="as-rating-select">
                <span class="sr-only">按星级筛选评论</span>
                <select v-model="reviewRatingFilter">
                  <option value="all">全部星级</option>
                  <option value="5">5 星</option>
                  <option value="4">4 星</option>
                  <option value="3">3 星</option>
                  <option value="2">2 星</option>
                  <option value="1">1 星</option>
                </select>
              </label>
            </div>
          </header>
          <p class="as-review-count">
            当前范围 {{ formatNumber(rangeReviews.length) }} 条 · 显示 {{ formatNumber(filteredReviews.length) }} 条
            <button v-if="reviewRatingFilter !== 'all' || reviewSearch !== ''" type="button" class="text-button" @click="reviewRatingFilter = 'all'; reviewSearch = ''">清除筛选</button>
          </p>

          <div v-if="filteredReviews.length === 0" class="as-inline-empty">
            {{ rangeReviews.length === 0 ? '这个日期范围内没有 App Store 评论。' : '没有符合筛选条件的评论。' }}
          </div>
          <div v-else class="as-review-list">
            <article v-for="review in visibleReviews" :key="`${review.listingId}:${review.id}`" class="as-review">
              <header class="as-review-top">
                <div class="as-review-signal">
                  <span class="as-stars" :aria-label="`${review.rating} 星`">{{ stars(review.rating) }}</span>
                  <strong>{{ review.rating }}.0</strong>
                  <span class="as-source">{{ review.sourceLabel }}</span>
                </div>
                <time :datetime="new Date(review.submittedAt).toISOString()">{{ formatDateTime(review.submittedAt) }} PT</time>
              </header>
              <h3 v-if="review.title !== ''">{{ review.title }}</h3>
              <p v-if="review.text !== ''" class="as-review-text">{{ review.text }}</p>
              <p v-else class="as-review-text as-review-text-empty">该用户没有填写文字评论。</p>
              <div class="as-review-meta">
                <span>地区 {{ review.territory || '—' }}</span>
              </div>
              <div v-if="review.developerReply !== null" class="as-review-reply">
                <div class="as-review-reply-head">
                  <strong>开发者回复</strong>
                  <time v-if="review.developerReplyAt !== null">{{ formatDateTime(review.developerReplyAt) }} PT</time>
                </div>
                <p>{{ review.developerReply }}</p>
              </div>
            </article>
          </div>
          <button
            v-if="remainingReviews > 0"
            type="button"
            class="as-more"
            @click="visibleReviewCount += REVIEW_PAGE_SIZE"
          >
            显示更多评论 · 还有 {{ formatNumber(remainingReviews) }} 条
          </button>
        </section>

        <section class="panel as-notes">
          <p class="eyebrow">READ THE NUMBERS / 口径</p>
          <h2>iOS App Store 数字怎么读</h2>
          <ul>
            <li><strong>下载数据</strong><span>Sales and Trends 的 DAILY / SUMMARY Sales 报告。每个日期单独请求，日期边界是太平洋时间（PT）。</span></li>
            <li><strong>新下载与更新</strong><span>“新下载”= Product Type Identifier 以 1 开头的首次下载 + 以 3 开头的重新下载；“更新”= 以 7 开头的更新单位。不含内购、订阅和恢复下载。</span></li>
            <li><strong>机型 / 设备</strong><span>优先来自 App Store Connect App Analytics 的 App Downloads 日报，日期是 UTC；首份报告生成前先用 Sales 日报的 Device 设备类别（如 iPhone、Desktop，日期 PT）。</span></li>
            <li><strong>评论与评分</strong><span>来自 App Store Connect Customer Reviews API。评分分布和均分按当前选择范围的评论样本计算，不是官方总评分；当前 App 可能没有文字评论。</span></li>
            <li><strong>延迟与覆盖</strong><span>Sales 日报一般次日可用；App Analytics 数据可能延迟约两天。缺失日期保留空白，不按 0 填充。</span></li>
          </ul>
        </section>
      </template>
    </template>
  </section>
</template>

<style scoped>
.as-heading { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin: 0 0 12px; }
.as-heading h2 { margin: 0; font-family: var(--serif); font-size: clamp(1.8rem, 3.5vw, 2.5rem); font-weight: 500; line-height: 1.05; letter-spacing: -0.035em; }
.as-range { display: inline-flex; align-items: center; gap: 7px; margin: 0 0 3px; color: var(--ink-soft); font-size: 12px; font-variant-numeric: tabular-nums; }
.as-range em { padding: 2px 5px; border: 1px solid var(--line); border-radius: 4px; color: var(--muted); font-size: 8px; font-style: normal; letter-spacing: 0.08em; }
.as-state { padding-top: 23px; padding-bottom: 25px; }
.as-state h2 { margin: 0 0 8px; font-family: var(--serif); font-size: 27px; font-weight: 500; }
.as-state p:not(.eyebrow) { margin: 0 0 16px; color: var(--ink-soft); font-size: 13px; line-height: 1.75; }
.as-state code { display: block; max-width: 100%; padding: 12px 14px; overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--paper); color: var(--ink-soft); font-size: 11px; white-space: nowrap; }
.as-meta { display: flex; align-items: center; gap: 8px 18px; flex-wrap: wrap; margin: 0 0 1px; color: var(--muted); font-size: 10px; }
.as-meta > span { display: inline-flex; align-items: center; gap: 6px; }
.as-meta .pill-dot-ios { background: #4f6b8a; }
.as-kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; margin: 13px 0 16px; }
.as-kpi { min-height: 118px; padding: 15px 16px 13px; border: 1px solid var(--line); border-radius: 15px; background: var(--paper-elev); }
.as-kpi .eyebrow { margin-bottom: 9px; font-size: 8px; letter-spacing: 0.1em; }
.as-kpi > div { display: flex; align-items: baseline; gap: 5px; color: var(--ink); }
.as-kpi strong { font-family: var(--serif); font-size: 27px; font-weight: 500; line-height: 1; letter-spacing: -0.035em; }
.as-kpi div span { color: var(--muted); font-size: 10px; }
.as-kpi > p:last-child { margin: 10px 0 0; color: var(--muted); font-size: 9px; line-height: 1.45; }
.as-kpi-total { border-color: transparent; background: linear-gradient(125deg, #314c64, #223647); color: #f2eee2; }
.as-kpi-total .eyebrow, .as-kpi-total div span, .as-kpi-total > p:last-child { color: #b4c7d7; }
.as-kpi-total > div { color: #f7f1e3; }
.as-main-grid { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(265px, 0.75fr); gap: 16px; align-items: stretch; margin-bottom: 16px; }
.as-trend-panel { min-width: 0; }
.as-panel-note { color: var(--muted); font-size: 10px; line-height: 1.5; }
.as-side { display: flex; flex-direction: column; gap: 16px; }
.as-review-summary h2 { margin: 0; font-family: var(--serif); font-size: 24px; font-weight: 500; line-height: 1.15; }
.as-review-summary .eyebrow { margin-bottom: 8px; }
.as-rating-number { display: flex; align-items: baseline; gap: 6px; margin-top: 15px; }
.as-rating-number strong { font-family: var(--serif); font-size: 43px; font-weight: 500; line-height: 0.95; letter-spacing: -0.05em; }
.as-rating-number span { color: var(--muted); font-size: 11px; }
.as-rating-stars { margin: 6px 0 0; color: var(--gold); font-size: 15px; letter-spacing: 0.02em; }
.as-rating-note { margin: 10px 0 0; color: var(--muted); font-size: 10px; line-height: 1.65; }
.as-review-summary-row { display: flex; align-items: baseline; gap: 7px; margin-top: 11px; }
.as-review-summary-row strong { font-family: var(--serif); font-size: 27px; font-weight: 500; }
.as-review-summary-row span { color: var(--muted); font-size: 10px; }
.as-device-panel, .as-reviews-panel, .as-notes { margin-bottom: 16px; }
.as-device-row { display: grid; grid-template-columns: minmax(0, 1.7fr) minmax(70px, 0.8fr) minmax(70px, 0.8fr) minmax(70px, 0.8fr); align-items: center; gap: 12px; padding: 9px 0; border-bottom: 1px solid rgba(217, 222, 217, 0.72); color: var(--ink-soft); font-size: 11px; }
.as-device-head { padding: 0 0 7px; border-bottom: 1px solid var(--line); color: var(--muted); font-size: 9px; letter-spacing: 0.06em; }
.as-device-head span:not(:first-child) { text-align: right; }
.as-device-row span:not(:first-child), .as-device-row strong:not(:first-child) { text-align: right; font-variant-numeric: tabular-nums; }
.as-device-name { color: var(--ink); font-size: 11px; font-weight: 600; overflow-wrap: anywhere; }
.as-device-rows .as-device-row:last-child { border-bottom: 0; }
.as-more { width: 100%; margin-top: 12px; padding: 9px 12px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--forest); font-size: 11px; }
.as-more:hover { border-color: rgba(29, 91, 69, 0.42); background: #edf3ed; }
.as-reviews-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; flex-wrap: wrap; }
.as-reviews-head h2 { margin: 0; font-family: var(--serif); font-size: 27px; font-weight: 500; line-height: 1.1; letter-spacing: -0.025em; }
.as-review-tools { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.as-search input, .as-rating-select select { height: 32px; padding: 0 9px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--ink-soft); font-size: 11px; }
.as-search input { width: 185px; }
.as-rating-select select { min-width: 88px; }
.as-review-count { display: flex; align-items: center; gap: 10px; margin: 9px 0 0; color: var(--muted); font-size: 10px; }
.as-review-count .text-button { padding: 0; font-size: 10px; }
.as-review-list { margin-top: 4px; }
.as-review { padding: 18px 0 17px; border-bottom: 1px solid var(--line); }
.as-review:last-child { border-bottom: 0; }
.as-review-top { display: flex; justify-content: space-between; align-items: center; gap: 8px 14px; flex-wrap: wrap; }
.as-review-signal { display: inline-flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.as-review-signal strong { font-size: 11px; }
.as-stars { color: var(--gold); font-size: 13px; letter-spacing: 0.02em; white-space: nowrap; }
.as-source { padding: 3px 7px; border: 1px solid rgba(29, 91, 69, 0.22); border-radius: 999px; background: #edf3ed; color: var(--forest); font-size: 9px; line-height: 1.3; }
.as-review-top time { color: var(--muted); font-size: 9.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.as-review h3 { margin: 11px 0 0; color: var(--ink); font-size: 13px; font-weight: 650; }
.as-review-text { margin: 8px 0 9px; color: var(--ink); font-size: 13px; line-height: 1.75; white-space: pre-wrap; overflow-wrap: anywhere; }
.as-review-text-empty { color: var(--muted); font-style: italic; }
.as-review-meta { display: flex; gap: 5px 13px; flex-wrap: wrap; color: var(--muted); font-size: 10px; line-height: 1.55; }
.as-review-reply { margin-top: 12px; padding: 10px 12px 11px; border-left: 2px solid var(--forest); border-radius: 0 9px 9px 0; background: #edf3ed; }
.as-review-reply-head { display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 4px; }
.as-review-reply-head strong { color: var(--forest); font-size: 10px; }
.as-review-reply-head time { color: var(--muted); font-size: 9px; }
.as-review-reply p { margin: 0; color: var(--ink-soft); font-size: 12px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
.as-inline-empty { padding: 17px 0 8px; color: var(--ink-soft); font-size: 12px; line-height: 1.7; }
.as-notes { padding-top: 21px; }
.as-notes h2 { margin: 0 0 13px; font-family: var(--serif); font-size: 25px; font-weight: 500; }
.as-notes ul { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 24px; margin: 0; padding: 0; list-style: none; }
.as-notes li { display: flex; flex-direction: column; gap: 2px; }
.as-notes strong { color: var(--ink); font-size: 10px; }
.as-notes span { color: var(--muted); font-size: 10.5px; line-height: 1.65; }
@media (max-width: 1020px) {
  .as-kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .as-main-grid { grid-template-columns: 1fr; }
  .as-side { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  .as-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .as-kpi { min-height: 110px; padding: 13px 13px 11px; }
  .as-kpi strong { font-size: 25px; }
  .as-side { grid-template-columns: 1fr; }
  .as-search { flex: 1 1 100%; }
  .as-search input { width: 100%; }
  .as-review-tools { width: 100%; }
  .as-notes ul { grid-template-columns: 1fr; }
  .as-device-row { gap: 7px; font-size: 10px; }
  .as-device-head span:first-child { grid-column: 1 / -1; }
  .as-device-head span:not(:first-child) { display: none; }
}
</style>
