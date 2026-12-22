<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type {
  ApiErrorBody,
  GooglePlayDay,
  GooglePlayDeviceDay,
  GooglePlayRatingDay,
  GooglePlayResponse,
  GooglePlayReview,
} from '../../shared/types'
import GooglePlayTrendChart from './GooglePlayTrendChart.vue'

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

interface ReviewRow extends GooglePlayReview {
  listingId: string
  sourceLabel: string
}

const REVIEW_PAGE_SIZE = 10
const DEVICE_PAGE_SIZE = 10

const data = ref<GooglePlayResponse | null>(null)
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

async function loadGooglePlay(): Promise<void> {
  const sequence = ++requestSequence
  loading.value = true
  emit('loading', true)
  errorMessage.value = ''
  try {
    const response = await fetch(`/api/googleplay?app=${encodeURIComponent(props.appId)}`, {
      headers: { Accept: 'application/json' },
    })
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      // 非 JSON 错误页由下方统一提示处理。
    }
    if (!response.ok) {
      const message = (body as ApiErrorBody | null)?.error?.message
      throw new Error(message ?? `请求失败（HTTP ${response.status}）`)
    }
    if (sequence !== requestSequence) return
    data.value = body as GooglePlayResponse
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

const rangeDays = computed<GooglePlayDay[]>(() => {
  const byDate = new Map<string, GooglePlayDay>()
  for (const listing of selectedListings.value) {
    for (const day of listing.days) {
      if (day.date < props.range.from || day.date > props.range.to) continue
      const existing = byDate.get(day.date)
      byDate.set(day.date, existing === undefined
        ? { ...day }
        : {
            date: day.date,
            installs: existing.installs + day.installs,
            updates: existing.updates + day.updates,
            uninstalls: existing.uninstalls + day.uninstalls,
            activeDevices: existing.activeDevices + day.activeDevices,
          })
    }
  }
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date))
})

const rangeDeviceDays = computed<GooglePlayDeviceDay[]>(() => selectedListings.value
  .flatMap((listing) => listing.deviceDays)
  .filter((row) => row.date >= props.range.from && row.date <= props.range.to))

const rangeRatings = computed<GooglePlayRatingDay[]>(() => {
  const byDate = new Map<string, GooglePlayRatingDay>()
  for (const listing of selectedListings.value) {
    for (const rating of listing.ratings) {
      if (rating.date >= props.range.from && rating.date <= props.range.to) byDate.set(rating.date, rating)
    }
  }
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date))
})

const rangeReviews = computed<ReviewRow[]>(() => {
  const selected = selectedListings.value
  const rows = selected.flatMap((listing) => listing.reviews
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
    return [review.title, review.text, review.device, review.appVersionName, review.appVersionCode]
      .some((value) => value.toLowerCase().includes(query))
  })
})

const visibleReviews = computed(() => filteredReviews.value.slice(0, visibleReviewCount.value))
const remainingReviews = computed(() => Math.max(0, filteredReviews.value.length - visibleReviewCount.value))

const summary = computed(() => {
  const days = rangeDays.value
  const reviews = rangeReviews.value
  const latestDay = days.at(-1) ?? null
  return {
    installs: days.reduce((sum, day) => sum + day.installs, 0),
    updates: days.reduce((sum, day) => sum + day.updates, 0),
    uninstalls: days.reduce((sum, day) => sum + day.uninstalls, 0),
    activeDevices: latestDay?.activeDevices ?? null,
    latestDay: latestDay?.date ?? null,
    reviewCount: reviews.length,
    reviewAverage: reviews.length === 0
      ? null
      : Math.round((reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length) * 10) / 10,
    repliedReviews: reviews.filter((review) => review.developerReply !== null).length,
  }
})

const latestRating = computed(() => rangeRatings.value.at(-1) ?? null)
const latestDataDate = computed(() => rangeDays.value.at(-1)?.date ?? null)

const deviceRows = computed(() => {
  const map = new Map<string, {
    device: string
    installs: number
    updates: number
    uninstalls: number
    activeDevices: number
  }>()
  const latestDate = latestDataDate.value
  for (const row of rangeDeviceDays.value) {
    const item = map.get(row.device) ?? {
      device: row.device,
      installs: 0,
      updates: 0,
      uninstalls: 0,
      activeDevices: 0,
    }
    item.installs += row.installs
    item.updates += row.updates
    item.uninstalls += row.uninstalls
    if (row.date === latestDate) item.activeDevices = row.activeDevices
    map.set(row.device, item)
  }
  return [...map.values()]
    .filter((item) => item.installs > 0 || item.updates > 0 || item.uninstalls > 0 || item.activeDevices > 0)
    .sort((left, right) =>
      right.activeDevices - left.activeDevices ||
      right.installs - left.installs ||
      left.device.localeCompare(right.device),
    )
})

const maxDeviceActive = computed(() => Math.max(0, ...deviceRows.value.map((row) => row.activeDevices)))
const visibleDeviceRows = computed(() =>
  deviceExpanded.value ? deviceRows.value : deviceRows.value.slice(0, DEVICE_PAGE_SIZE),
)
const deviceTotalActive = computed(() => deviceRows.value.reduce((sum, row) => sum + row.activeDevices, 0))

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
  void loadGooglePlay()
}, { immediate: true })

defineExpose({ refresh: loadGooglePlay })
</script>

<template>
  <section class="googleplay-view" :class="{ 'is-loading': loading }" :aria-busy="loading">
    <div v-if="data === null && loading" class="panel gp-state">
      <p class="eyebrow">GOOGLE PLAY / PLAY CONSOLE</p>
      <h2>正在读取 Google Play 数据</h2>
      <p>正在读取已同步的安装、设备、评分和评论快照…</p>
    </div>

    <div v-else-if="data === null && errorMessage" class="panel gp-state">
      <p class="eyebrow">GOOGLE PLAY / PLAY CONSOLE</p>
      <h2>Google Play 数据读取失败</h2>
      <p>{{ errorMessage }}</p>
      <button class="button-primary" type="button" @click="loadGooglePlay">重试</button>
    </div>

    <template v-else-if="data">
      <header class="gp-heading">
        <div>
          <p class="eyebrow">GOOGLE PLAY / PLAY CONSOLE</p>
          <h2>Google Play 数据</h2>
        </div>
        <p class="gp-range">
          <span>{{ rangeLabel }}</span>
          <em>PT</em>
        </p>
      </header>

      <div v-if="errorMessage" class="alert-banner" role="alert">
        <strong>这次 Google Play 数据读取没有成功</strong>
        <span>{{ errorMessage }}。页面仍显示上一次成功读取的数据。</span>
        <button type="button" class="alert-link" @click="loadGooglePlay">重试</button>
      </div>

      <div
        v-if="issueText"
        class="alert-banner"
        :class="{ warning: !hasConsecutiveFailures }"
        :role="hasConsecutiveFailures ? 'alert' : 'status'"
      >
        <strong>{{ hasConsecutiveFailures ? 'Google Play 连续同步失败' : 'Google Play 最近一次同步未成功' }}</strong>
        <span>{{ issueText }}。统计仍显示最近一次成功同步的数据。</span>
      </div>

      <section v-if="selectedListings.length === 0" class="panel gp-state">
        <p class="eyebrow">NO SOURCE SELECTED</p>
        <h2>没有选中 Google Play 渠道</h2>
        <p>请在上方渠道中选中 Google Play。</p>
      </section>

      <section v-else-if="!hasSyncedAny" class="panel gp-state">
        <p class="eyebrow">NO GOOGLE PLAY DATA YET</p>
        <h2>还没有同步 Google Play 数据</h2>
        <p>先通过受保护的同步入口读取 Google Play Console 的月度报表。</p>
        <code>pnpm sync:trigger -- --listing forum-dock-google-play --dimension googleplay</code>
      </section>

      <section v-else-if="!hasRangeData" class="panel gp-state">
        <p class="eyebrow">NO DATA IN RANGE</p>
        <h2>这个日期范围没有 Google Play 数据</h2>
        <p>Google Play 月报通常有 3–7 天延迟；请切换日期范围或等待下一次报表发布。</p>
      </section>

      <template v-else>
        <div class="gp-meta">
          <span><i class="pill-dot pill-dot-google" />{{ selectedListings.map((listing) => listing.label).join(' + ') }}</span>
          <span>最新报告日 {{ latestDataDate === null ? '—' : formatDateDot(latestDataDate) }} · PT</span>
          <span>{{ latestSuccessAt === null ? '尚未同步' : `最后同步 ${formatDateTime(Date.parse(latestSuccessAt))} PT` }}</span>
        </div>

        <section class="gp-kpis" aria-label="Google Play 概览">
          <article class="gp-kpi">
            <p class="eyebrow">INSTALL EVENTS</p>
            <div><strong>{{ formatNumber(summary.installs) }}</strong><span>次</span></div>
            <p>安装事件 · {{ rangeDays.length }} 个报告日</p>
          </article>
          <article class="gp-kpi">
            <p class="eyebrow">UPDATE EVENTS</p>
            <div><strong>{{ formatNumber(summary.updates) }}</strong><span>次</span></div>
            <p>更新事件</p>
          </article>
          <article class="gp-kpi">
            <p class="eyebrow">UNINSTALL EVENTS</p>
            <div><strong>{{ formatNumber(summary.uninstalls) }}</strong><span>次</span></div>
            <p>卸载事件</p>
          </article>
          <article class="gp-kpi">
            <p class="eyebrow">ACTIVE DEVICES</p>
            <div><strong>{{ summary.activeDevices === null ? '—' : formatNumber(summary.activeDevices) }}</strong><span>台</span></div>
            <p>最新报告日 · {{ summary.latestDay === null ? '—' : formatDateDot(summary.latestDay) }}</p>
          </article>
          <article class="gp-kpi">
            <p class="eyebrow">REVIEWS</p>
            <div><strong>{{ formatNumber(summary.reviewCount) }}</strong><span>条</span></div>
            <p>当前范围评论</p>
          </article>
        </section>

        <div class="gp-main-grid">
          <section class="panel gp-trend-panel">
            <header class="panel-head">
              <div>
                <p class="eyebrow">DAILY EVENTS / 每日事件</p>
                <h2>安装与更新趋势</h2>
              </div>
              <span class="gp-panel-note">按 Google Play 原始日期 · PT</span>
            </header>
            <GooglePlayTrendChart :days="rangeDays" />
          </section>

          <aside class="gp-side">
            <section class="panel gp-rating-panel">
              <p class="eyebrow">RATING / 评分</p>
              <h2>Google Play 平均评分</h2>
              <div class="gp-rating-number">
                <strong>{{ latestRating === null ? '—' : latestRating.totalAverage.toFixed(1) }}</strong>
                <span>/ 5</span>
              </div>
              <p class="gp-rating-stars" aria-hidden="true">
                {{ latestRating === null ? '—' : stars(Math.round(latestRating.totalAverage)) }}
              </p>
              <p class="gp-rating-note">
                {{ latestRating === null
                  ? '这个范围没有官方评分日数据。'
                  : `${formatDateDot(latestRating.date)} 的 Total Average Rating；当日平均 ${latestRating.dailyAverage.toFixed(1)}。` }}
              </p>
              <p class="gp-rating-note">官方评分报表只给出平均分，不提供星级分布。</p>
            </section>

            <section class="panel gp-review-summary">
              <p class="eyebrow">REVIEW SAMPLE</p>
              <h2>评论样本</h2>
              <div class="gp-review-summary-row">
                <strong>{{ summary.reviewAverage === null ? '—' : summary.reviewAverage.toFixed(1) }}</strong>
                <span>评论平均星级</span>
              </div>
              <p class="gp-rating-note">
                当前范围 {{ formatNumber(summary.reviewCount) }} 条评论，开发者回复 {{ formatNumber(summary.repliedReviews) }} 条。
              </p>
            </section>
          </aside>
        </div>

        <section class="panel gp-device-panel">
          <header class="panel-head">
            <div>
              <p class="eyebrow">DEVICES / 设备</p>
              <h2>设备分布</h2>
            </div>
            <span class="gp-panel-note">
              {{ latestDataDate === null ? '—' : `最新报告日 ${formatDateDot(latestDataDate)}` }} · 按 Active Device Installs
            </span>
          </header>

          <div v-if="deviceRows.length === 0" class="gp-inline-empty">
            当前范围没有设备报表数据。
          </div>
          <template v-else>
            <div class="gp-device-head" aria-hidden="true">
              <span>设备代号</span>
              <span>活跃设备</span>
              <span>区间事件</span>
            </div>
            <div class="gp-device-rows">
              <div v-for="row in visibleDeviceRows" :key="row.device" class="gp-device-row">
                <div class="gp-device-name">
                  <strong>{{ row.device === 'unknown' ? '未知设备' : row.device }}</strong>
                  <span>{{ deviceTotalActive === 0 ? '—' : `${Math.round((row.activeDevices / deviceTotalActive) * 100)}%` }}</span>
                </div>
                <div class="gp-device-bar" aria-hidden="true">
                  <i :style="{ width: `${maxDeviceActive === 0 ? 0 : (row.activeDevices / maxDeviceActive) * 100}%` }" />
                </div>
                <div class="gp-device-active"><strong>{{ formatNumber(row.activeDevices) }}</strong><span>台</span></div>
                <div class="gp-device-events">
                  <span>安装 {{ formatNumber(row.installs) }}</span>
                  <span>更新 {{ formatNumber(row.updates) }}</span>
                  <span>卸载 {{ formatNumber(row.uninstalls) }}</span>
                </div>
              </div>
            </div>
            <button
              v-if="deviceRows.length > DEVICE_PAGE_SIZE"
              type="button"
              class="gp-more"
              @click="deviceExpanded = !deviceExpanded"
            >
              {{ deviceExpanded ? '收起设备' : `显示全部 ${deviceRows.length} 个设备` }}
            </button>
            <p class="panel-foot">
              活跃设备为最新报告日的 <code>Active Device Installs</code>；区间事件是当前范围的 Install / Update / Uninstall events 之和。
              Device 是 Google Play 返回的设备代号，可能为 <code>unknown</code>，不等同于消费者看到的完整机型名。
            </p>
          </template>
        </section>

        <section class="panel gp-reviews-panel">
          <header class="gp-reviews-head">
            <div>
              <p class="eyebrow">REVIEWS / 评论</p>
              <h2>Google Play 评论</h2>
            </div>
            <div class="gp-review-tools">
              <label class="gp-search">
                <span class="sr-only">搜索评论内容、设备或版本</span>
                <input v-model="reviewSearch" type="search" placeholder="搜索评论、设备或版本…" />
              </label>
              <label class="gp-rating-select">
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
          <p class="gp-review-count">
            当前范围 {{ formatNumber(rangeReviews.length) }} 条 · 显示 {{ formatNumber(filteredReviews.length) }} 条
            <button v-if="reviewRatingFilter !== 'all' || reviewSearch !== ''" type="button" class="text-button" @click="reviewRatingFilter = 'all'; reviewSearch = ''">清除筛选</button>
          </p>

          <div v-if="filteredReviews.length === 0" class="gp-inline-empty">
            {{ rangeReviews.length === 0 ? '这个日期范围内没有评论。' : '没有符合筛选条件的评论。' }}
          </div>
          <div v-else class="gp-review-list">
            <article v-for="review in visibleReviews" :key="`${review.listingId}:${review.id}`" class="gp-review">
              <header class="gp-review-top">
                <div class="gp-review-signal">
                  <span class="gp-stars" :aria-label="`${review.rating} 星`">{{ stars(review.rating) }}</span>
                  <strong>{{ review.rating }}.0</strong>
                  <span class="gp-source">{{ review.sourceLabel }}</span>
                </div>
                <time :datetime="new Date(review.submittedAt).toISOString()">{{ formatDateTime(review.submittedAt) }} PT</time>
              </header>
              <h3 v-if="review.title !== ''">{{ review.title }}</h3>
              <p v-if="review.text !== ''" class="gp-review-text">{{ review.text }}</p>
              <p v-else class="gp-review-text gp-review-text-empty">该用户没有填写文字评论。</p>
              <div class="gp-review-meta">
                <span>设备 {{ review.device || '—' }}</span>
                <span>语言 {{ review.language || '—' }}</span>
                <span>版本 {{ review.appVersionName || review.appVersionCode || '—' }}</span>
              </div>
              <div v-if="review.developerReply !== null" class="gp-review-reply">
                <div class="gp-review-reply-head">
                  <strong>开发者回复</strong>
                  <time v-if="review.developerReplyAt !== null"> {{ formatDateTime(review.developerReplyAt) }} PT</time>
                </div>
                <p>{{ review.developerReply }}</p>
              </div>
            </article>
          </div>
          <button
            v-if="remainingReviews > 0"
            type="button"
            class="gp-more"
            @click="visibleReviewCount += REVIEW_PAGE_SIZE"
          >
            显示更多评论 · 还有 {{ formatNumber(remainingReviews) }} 条
          </button>
        </section>

        <section class="panel gp-notes">
          <p class="eyebrow">READ THE NUMBERS / 口径</p>
          <h2>Google Play 数字怎么读</h2>
          <ul>
            <li><strong>数据来源</strong><span>Google Play Console 私有 Cloud Storage 的月度 CSV：<code>installs</code>、<code>ratings</code>、<code>reviews</code>；不是公开网页抓取。</span></li>
            <li><strong>安装量≠用户数</strong><span>安装事件是安装次数，包含重复安装；不是去重用户数，也不是公开商店显示的安装量档位。卸载事件与更新事件单列。</span></li>
            <li><strong>时区</strong><span>Google Play 安装报表日期使用太平洋时间（PT）；页面以 PT 日期筛选和展示。评论提交时间从 UTC 时间戳转换为 PT。</span></li>
            <li><strong>延迟</strong><span>月报每日采集，通常在 3–7 天后发布；当月文件会持续更新。最新报告日：{{ latestDataDate === null ? '—' : formatDateDot(latestDataDate) }}。</span></li>
            <li><strong>设备</strong><span>设备维度是 Google Play 的设备代号，可能为 <code>unknown</code>；不是完整的市场机型名称。</span></li>
          </ul>
        </section>
      </template>
    </template>
  </section>
</template>

<style scoped>
.gp-heading { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin: 0 0 12px; }
.gp-heading h2 { margin: 0; font-family: var(--serif); font-size: clamp(1.8rem, 3.5vw, 2.5rem); font-weight: 500; line-height: 1.05; letter-spacing: -0.035em; }
.gp-range { display: inline-flex; align-items: center; gap: 7px; margin: 0 0 3px; color: var(--ink-soft); font-size: 12px; font-variant-numeric: tabular-nums; }
.gp-range em { padding: 2px 5px; border: 1px solid var(--line); border-radius: 4px; color: var(--muted); font-size: 8px; font-style: normal; letter-spacing: 0.08em; }
.gp-state { padding-top: 23px; padding-bottom: 25px; }
.gp-state h2 { margin: 0 0 8px; font-family: var(--serif); font-size: 27px; font-weight: 500; }
.gp-state p:not(.eyebrow) { margin: 0 0 16px; color: var(--ink-soft); font-size: 13px; line-height: 1.75; }
.gp-state code { display: block; max-width: 100%; padding: 12px 14px; overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--paper); color: var(--ink-soft); font-size: 11px; white-space: nowrap; }
.gp-meta { display: flex; align-items: center; gap: 8px 18px; flex-wrap: wrap; margin: 0 0 1px; color: var(--muted); font-size: 10px; }
.gp-meta > span { display: inline-flex; align-items: center; gap: 6px; }
.gp-meta .pill-dot-google { background: #34a853; }
.gp-kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; margin: 13px 0 16px; }
.gp-kpi { min-height: 118px; padding: 15px 16px 13px; border: 1px solid var(--line); border-radius: 15px; background: var(--paper-elev); }
.gp-kpi .eyebrow { margin-bottom: 9px; font-size: 8px; letter-spacing: 0.1em; }
.gp-kpi > div { display: flex; align-items: baseline; gap: 5px; color: var(--ink); }
.gp-kpi strong { font-family: var(--serif); font-size: 27px; font-weight: 500; line-height: 1; letter-spacing: -0.035em; }
.gp-kpi div span { color: var(--muted); font-size: 10px; }
.gp-kpi > p:last-child { margin: 10px 0 0; color: var(--muted); font-size: 9px; line-height: 1.45; }
.gp-main-grid { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(265px, 0.75fr); gap: 16px; align-items: stretch; margin-bottom: 16px; }
.gp-trend-panel { min-width: 0; }
.gp-panel-note { color: var(--muted); font-size: 10px; line-height: 1.5; }
.gp-side { display: flex; flex-direction: column; gap: 16px; }
.gp-rating-panel h2, .gp-review-summary h2 { margin: 0; font-family: var(--serif); font-size: 24px; font-weight: 500; line-height: 1.15; }
.gp-rating-panel .eyebrow { margin-bottom: 8px; }
.gp-rating-number { display: flex; align-items: baseline; gap: 6px; margin-top: 15px; }
.gp-rating-number strong { font-family: var(--serif); font-size: 43px; font-weight: 500; line-height: 0.95; letter-spacing: -0.05em; }
.gp-rating-number span { color: var(--muted); font-size: 11px; }
.gp-rating-stars { margin: 6px 0 0; color: var(--gold); font-size: 15px; letter-spacing: 0.02em; }
.gp-rating-note { margin: 10px 0 0; color: var(--muted); font-size: 10px; line-height: 1.65; }
.gp-review-summary .eyebrow { margin-bottom: 8px; }
.gp-review-summary-row { display: flex; align-items: baseline; gap: 7px; margin-top: 11px; }
.gp-review-summary-row strong { font-family: var(--serif); font-size: 27px; font-weight: 500; }
.gp-review-summary-row span { color: var(--muted); font-size: 10px; }
.gp-device-panel, .gp-reviews-panel, .gp-notes { margin-bottom: 16px; }
.gp-device-head { display: grid; grid-template-columns: minmax(100px, 0.85fr) minmax(100px, 1.4fr) 65px minmax(210px, 1.5fr); gap: 12px; padding: 0 0 7px; border-bottom: 1px solid var(--line); color: var(--muted); font-size: 9px; letter-spacing: 0.06em; }
.gp-device-head span:first-child { grid-column: 1 / 3; }
.gp-device-head span:nth-child(2) { grid-column: 3; text-align: right; }
.gp-device-head span:nth-child(3) { grid-column: 4; }
.gp-device-rows { display: flex; flex-direction: column; }
.gp-device-row { display: grid; grid-template-columns: minmax(100px, 0.85fr) minmax(100px, 1.4fr) 65px minmax(210px, 1.5fr); align-items: center; gap: 12px; padding: 9px 0; border-bottom: 1px solid rgba(217, 222, 217, 0.72); }
.gp-device-row:last-child { border-bottom: 0; }
.gp-device-name { display: flex; align-items: baseline; justify-content: space-between; gap: 7px; min-width: 0; }
.gp-device-name strong { overflow: hidden; color: var(--ink); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; font-weight: 600; text-overflow: ellipsis; white-space: nowrap; }
.gp-device-name span { color: var(--muted); font-size: 9px; }
.gp-device-bar { height: 5px; overflow: hidden; border-radius: 999px; background: #e8ece5; }
.gp-device-bar i { display: block; height: 100%; border-radius: inherit; background: #34a853; }
.gp-device-active { display: flex; align-items: baseline; justify-content: flex-end; gap: 3px; color: var(--ink); }
.gp-device-active strong { font-size: 14px; font-variant-numeric: tabular-nums; }
.gp-device-active span { color: var(--muted); font-size: 9px; }
.gp-device-events { display: flex; justify-content: flex-end; gap: 5px 11px; flex-wrap: wrap; color: var(--muted); font-size: 9px; }
.gp-more { width: 100%; margin-top: 12px; padding: 9px 12px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--forest); font-size: 11px; }
.gp-more:hover { border-color: rgba(29, 91, 69, 0.42); background: #edf3ed; }
.gp-reviews-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; flex-wrap: wrap; }
.gp-reviews-head h2 { margin: 0; font-family: var(--serif); font-size: 27px; font-weight: 500; line-height: 1.1; letter-spacing: -0.025em; }
.gp-review-tools { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.gp-search input, .gp-rating-select select { height: 32px; padding: 0 9px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--ink-soft); font-size: 11px; }
.gp-search input { width: 185px; }
.gp-rating-select select { min-width: 88px; }
.gp-review-count { display: flex; align-items: center; gap: 10px; margin: 9px 0 0; color: var(--muted); font-size: 10px; }
.gp-review-count .text-button { padding: 0; font-size: 10px; }
.gp-review-list { margin-top: 4px; }
.gp-review { padding: 18px 0 17px; border-bottom: 1px solid var(--line); }
.gp-review:last-child { border-bottom: 0; }
.gp-review-top { display: flex; justify-content: space-between; align-items: center; gap: 8px 14px; flex-wrap: wrap; }
.gp-review-signal { display: inline-flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.gp-review-signal strong { font-size: 11px; }
.gp-stars { color: var(--gold); font-size: 13px; letter-spacing: 0.02em; white-space: nowrap; }
.gp-source { padding: 3px 7px; border: 1px solid rgba(29, 91, 69, 0.22); border-radius: 999px; background: #edf3ed; color: var(--forest); font-size: 9px; line-height: 1.3; }
.gp-review-top time { color: var(--muted); font-size: 9.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.gp-review h3 { margin: 11px 0 0; color: var(--ink); font-size: 13px; font-weight: 650; }
.gp-review-text { margin: 8px 0 9px; color: var(--ink); font-size: 13px; line-height: 1.75; white-space: pre-wrap; overflow-wrap: anywhere; }
.gp-review-text-empty { color: var(--muted); font-style: italic; }
.gp-review-meta { display: flex; gap: 5px 13px; flex-wrap: wrap; color: var(--muted); font-size: 10px; line-height: 1.55; }
.gp-review-reply { margin-top: 12px; padding: 10px 12px 11px; border-left: 2px solid var(--forest); border-radius: 0 9px 9px 0; background: #edf3ed; }
.gp-review-reply-head { display: flex; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 4px; }
.gp-review-reply-head strong { color: var(--forest); font-size: 10px; }
.gp-review-reply-head time { color: var(--muted); font-size: 9px; }
.gp-review-reply p { margin: 0; color: var(--ink-soft); font-size: 12px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
.gp-inline-empty { padding: 17px 0 8px; color: var(--ink-soft); font-size: 12px; line-height: 1.7; }
.gp-notes { padding-top: 21px; }
.gp-notes h2 { margin: 0 0 13px; font-family: var(--serif); font-size: 25px; font-weight: 500; }
.gp-notes ul { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 24px; margin: 0; padding: 0; list-style: none; }
.gp-notes li { display: flex; flex-direction: column; gap: 2px; }
.gp-notes strong { color: var(--ink); font-size: 10px; }
.gp-notes span { color: var(--muted); font-size: 10.5px; line-height: 1.65; }
.gp-notes code { font-size: 9.5px; }
@media (max-width: 1020px) {
  .gp-kpis { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .gp-main-grid { grid-template-columns: 1fr; }
  .gp-side { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .gp-device-head { display: none; }
  .gp-device-row { grid-template-columns: minmax(0, 1fr) minmax(80px, 0.9fr) 55px; }
  .gp-device-events { grid-column: 1 / -1; justify-content: flex-start; padding-top: 2px; }
}
@media (max-width: 640px) {
  .gp-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .gp-kpi { min-height: 110px; padding: 13px 13px 11px; }
  .gp-kpi strong { font-size: 25px; }
  .gp-side { grid-template-columns: 1fr; }
  .gp-search { flex: 1 1 100%; }
  .gp-search input { width: 100%; }
  .gp-review-tools { width: 100%; }
  .gp-notes ul { grid-template-columns: 1fr; }
  .gp-device-row { grid-template-columns: minmax(0, 1fr) 65px 55px; }
  .gp-device-bar { grid-column: 1; }
  .gp-device-active { grid-column: 2; }
}
</style>
