<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ApiErrorBody, CommentsResponse, HuaweiComment, PublicListing } from '../../shared/types'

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

interface CommentRow extends HuaweiComment {
  listingId: string
  sourceLabel: string
  provider: PublicListing['provider']
}

const PAGE_SIZE = 20
const DAY_MS = 24 * 60 * 60 * 1000

const data = ref<CommentsResponse | null>(null)
const loading = ref(false)
const errorMessage = ref('')
const ratingFilter = ref('all')
const searchQuery = ref('')
const visibleCount = ref(PAGE_SIZE)
let requestSequence = 0

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'UTC',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})
const countFormatter = new Intl.NumberFormat('zh-CN')

function pad(value: string | undefined): string {
  return value ?? '—'
}

function formatDateTime(ms: number): string {
  const parts = Object.fromEntries(
    dateFormatter.formatToParts(new Date(ms))
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, part.value]),
  )
  return `${pad(parts.year)}.${pad(parts.month)}.${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)}`
}

function formatDate(ms: number): string {
  return formatDateTime(ms).slice(0, 10)
}

function formatDateDot(date: string): string {
  return date.replaceAll('-', '.')
}

function errorMessageFrom(error: unknown): string {
  return error instanceof Error ? error.message : '请求失败，请稍后重试'
}

function stars(rating: number): string {
  return '★'.repeat(rating) + '☆'.repeat(5 - rating)
}

async function loadComments(): Promise<void> {
  const sequence = ++requestSequence
  loading.value = true
  emit('loading', true)
  errorMessage.value = ''
  try {
    const response = await fetch(`/api/comments?app=${encodeURIComponent(props.appId)}`, {
      headers: { Accept: 'application/json' },
    })
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      // 非 JSON 错误页会由下方统一错误提示处理。
    }
    if (!response.ok) {
      const message = (body as ApiErrorBody | null)?.error?.message
      throw new Error(message ?? `请求失败（HTTP ${response.status}）`)
    }
    if (sequence !== requestSequence) return
    data.value = body as CommentsResponse
    const syncTimes = (data.value.listings ?? [])
      .map((listing) => listing.lastSuccessAt)
      .filter((value): value is string => value !== null)
      .sort()
    emit('sync', syncTimes.at(-1) ?? null)
    emit('syncTimes', Object.fromEntries(
      data.value.listings.map((listing) => [listing.id, listing.lastSuccessAt]),
    ))
  } catch (error) {
    if (sequence !== requestSequence) return
    errorMessage.value = errorMessageFrom(error)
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

const allComments = computed<CommentRow[]>(() =>
  selectedListings.value.flatMap((listing) =>
    listing.comments.map((comment) => ({
      ...comment,
      content: comment.content.trim(),
      ...(comment.title === undefined ? {} : { title: comment.title.trim() }),
      ...(comment.language === undefined ? {} : { language: comment.language.trim() }),
      listingId: listing.id,
      sourceLabel: listing.label,
      provider: listing.provider,
    })),
  ),
)

const totalSynced = computed(() =>
  selectedListings.value.reduce((sum, listing) => sum + listing.totalComments, 0),
)

const rangeComments = computed<CommentRow[]>(() => {
  const from = Date.parse(`${props.range.from}T00:00:00Z`)
  const to = Date.parse(`${props.range.to}T00:00:00Z`) + DAY_MS
  if (!Number.isFinite(from) || !Number.isFinite(to)) return []
  return allComments.value
    .filter((comment) => comment.dateline >= from && comment.dateline < to)
    .sort((left, right) => right.dateline - left.dateline)
})

const summary = computed(() => {
  const comments = rangeComments.value
  const counts = new Map<number, number>()
  for (const comment of comments) counts.set(comment.rating, (counts.get(comment.rating) ?? 0) + 1)
  const ratingDistribution = [5, 4, 3, 2, 1].map((rating) => ({
    rating,
    count: counts.get(rating) ?? 0,
  }))
  const total = comments.length
  const latest = comments[0]?.dateline ?? null
  return {
    total,
    average: total === 0
      ? null
      : Math.round((comments.reduce((sum, comment) => sum + comment.rating, 0) / total) * 10) / 10,
    replied: comments.filter((comment) => comment.replyCount > 0 || comment.replies.length > 0).length,
    latest,
    ratingDistribution,
  }
})

const filteredComments = computed(() => {
  const query = searchQuery.value.trim().toLowerCase()
  return rangeComments.value.filter((comment) => {
    if (ratingFilter.value !== 'all' && comment.rating !== Number(ratingFilter.value)) return false
    if (query === '') return true
    return [comment.title ?? '', comment.content, comment.phoneType, comment.version, comment.language ?? '', comment.countryCode ?? '', comment.sourceLabel]
      .some((value) => value.toLowerCase().includes(query))
  })
})

const visibleComments = computed(() => filteredComments.value.slice(0, visibleCount.value))
const remainingComments = computed(() => Math.max(0, filteredComments.value.length - visibleCount.value))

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

const rangeLabel = computed(() =>
  props.range.from === props.range.to
    ? formatDateDot(props.range.from)
    : `${formatDateDot(props.range.from)} — ${formatDateDot(props.range.to)}`,
)

const hasSyncedAny = computed(() => selectedListings.value.some((listing) => listing.lastSuccessAt !== null))

watch(ratingFilter, () => { visibleCount.value = PAGE_SIZE })
watch(searchQuery, () => { visibleCount.value = PAGE_SIZE })
watch(() => [props.range.from, props.range.to, props.selectedListingIds.join(',')], () => {
  visibleCount.value = PAGE_SIZE
})

watch(() => props.appId, () => {
  data.value = null
  ratingFilter.value = 'all'
  searchQuery.value = ''
  visibleCount.value = PAGE_SIZE
  errorMessage.value = ''
  emit('sync', null)
  emit('syncTimes', {})
  void loadComments()
}, { immediate: true })

defineExpose({ refresh: loadComments })
</script>

<template>
  <section class="comments-view" :class="{ 'is-loading': loading }" :aria-busy="loading">
    <div v-if="data === null && loading" class="panel comments-state">
      <p class="eyebrow">APP STORE COMMENTS / 评论</p>
      <h2>正在读取应用商店评论</h2>
      <p>正在读取已同步的华为、Google Play 和 iOS App Store 评论…</p>
    </div>

    <div v-else-if="data === null && errorMessage" class="panel comments-state">
      <p class="eyebrow">APP STORE COMMENTS / 评论</p>
      <h2>评论读取失败</h2>
      <p>{{ errorMessage }}</p>
      <button class="button-primary" type="button" @click="loadComments">重试</button>
    </div>

    <template v-else-if="data">
      <header class="comments-heading">
        <div>
          <p class="eyebrow">APP STORE COMMENTS / 评论</p>
          <h2>应用商店评论</h2>
        </div>
        <p class="comments-range">
          <span>{{ rangeLabel }}</span>
          <em>UTC</em>
        </p>
      </header>

      <div v-if="errorMessage" class="alert-banner" role="alert">
        <strong>这次评论读取没有成功</strong>
        <span>{{ errorMessage }}。页面仍显示上一次成功读取的数据。</span>
        <button type="button" class="alert-link" @click="loadComments">重试</button>
      </div>

      <div v-if="issueText" class="alert-banner warning" role="status">
        <strong>部分渠道最近一次评论同步未成功</strong>
        <span>{{ issueText }}。统计仍显示最近一次成功同步的数据。</span>
      </div>

      <section v-if="selectedListings.length === 0" class="panel comments-state">
        <p class="eyebrow">NO SOURCE SELECTED</p>
        <h2>没有选中评论渠道</h2>
        <p>请在上方渠道中至少选择一个华为安卓、华为鸿蒙、Google Play 或 iOS App Store 渠道。</p>
      </section>

      <section v-else-if="!hasSyncedAny" class="panel comments-state">
        <p class="eyebrow">NO COMMENTS YET</p>
        <h2>还没有同步应用商店评论</h2>
        <p>先通过受保护的同步入口拉取华为评论、同步 Google Play 的评论月报，或同步 iOS App Store 数据。</p>
        <code>pnpm sync:trigger -- --dimension comments
pnpm sync:trigger -- --listing forum-dock-google-play --dimension googleplay
pnpm sync:trigger -- --listing forum-dock-ios-app-store --dimension appstore</code>
      </section>

      <template v-else>
        <section class="comments-overview" aria-label="评论概览">
          <article class="comment-kpi">
            <p class="eyebrow">REVIEWS / 评论数</p>
            <div class="comment-kpi-value">
              <strong>{{ countFormatter.format(summary.total) }}</strong>
              <span>条</span>
            </div>
            <p class="comment-kpi-note">当前范围 · 已同步 {{ countFormatter.format(totalSynced) }} 条</p>
          </article>
          <article class="comment-kpi">
            <p class="eyebrow">RATING / 平均评分</p>
            <div class="comment-kpi-value">
              <strong>{{ summary.average === null ? '—' : summary.average.toFixed(1) }}</strong>
              <span>/ 5</span>
            </div>
            <p class="comment-kpi-note">
              <span class="comment-stars" aria-hidden="true">{{ summary.average === null ? '—' : stars(Math.round(summary.average)) }}</span>
            </p>
          </article>
          <article class="comment-kpi">
            <p class="eyebrow">REPLIES / 有回复评论</p>
            <div class="comment-kpi-value">
              <strong>{{ countFormatter.format(summary.replied) }}</strong>
              <span>条</span>
            </div>
            <p class="comment-kpi-note">
              {{ summary.total === 0 ? '—' : `${Math.round((summary.replied / summary.total) * 100)}% 的评论有开发者回复` }}
            </p>
          </article>
          <article class="comment-kpi">
            <p class="eyebrow">LATEST / 最近评论</p>
            <div class="comment-kpi-value comment-kpi-date">
              <strong>{{ summary.latest === null ? '—' : formatDate(summary.latest) }}</strong>
            </div>
            <p class="comment-kpi-note">{{ latestSuccessAt === null ? '尚未同步' : `最后同步 ${formatDate(Date.parse(latestSuccessAt))}` }}</p>
          </article>
        </section>

        <div class="comments-layout">
          <section class="panel comment-list-panel">
            <header class="comment-list-head">
              <div>
                <p class="eyebrow">ALL REVIEWS / 评论列表</p>
                <h2>用户评论</h2>
              </div>
              <label class="comment-search">
                <span class="sr-only">搜索评论内容、版本或设备</span>
                <input v-model="searchQuery" type="search" placeholder="搜索评论、版本或设备…" />
              </label>
            </header>

            <div class="comment-filter-line">
              <span>当前范围 {{ countFormatter.format(rangeComments.length) }} 条 · 显示 {{ countFormatter.format(filteredComments.length) }} 条</span>
              <button v-if="ratingFilter !== 'all'" type="button" class="text-button" @click="ratingFilter = 'all'">清除评分筛选</button>
            </div>

            <div v-if="filteredComments.length === 0" class="comment-empty">
              <p>{{ rangeComments.length === 0 ? '这个日期范围内没有评论，可以切换日期范围查看。' : '没有符合筛选条件的评论。' }}</p>
            </div>

            <div v-else class="comment-list">
              <article
                v-for="comment in visibleComments"
                :key="`${comment.listingId}:${comment.id}`"
                class="comment-item"
              >
                <header class="comment-top">
                  <div class="comment-signal">
                    <span class="comment-stars" :aria-label="`${comment.rating} 星`">{{ stars(comment.rating) }}</span>
                    <strong>{{ comment.rating }}.0</strong>
                    <span class="comment-source">{{ comment.sourceLabel }}</span>
                  </div>
                  <time :datetime="new Date(comment.dateline).toISOString()">{{ formatDateTime(comment.dateline) }} UTC</time>
                </header>

                <h3 v-if="comment.title" class="comment-title">{{ comment.title }}</h3>
                <p v-if="comment.content !== ''" class="comment-content">{{ comment.content }}</p>
                <p v-else-if="!comment.title" class="comment-content comment-content-empty">该用户只留下了评分，没有文字评论。</p>

                <div class="comment-meta">
                  <span v-if="comment.version">版本 {{ comment.version }}</span>
                  <span v-if="comment.phoneType">{{ comment.provider === 'google-play' ? '设备' : '机型' }} {{ comment.phoneType }}</span>
                  <span v-if="comment.countryCode">国家/地区 {{ comment.countryCode }}</span>
                  <span v-if="comment.language">语言 {{ comment.language }}</span>
                </div>

                <footer class="comment-foot">
                  <span v-if="comment.likes !== undefined">赞 {{ countFormatter.format(comment.likes) }}</span>
                  <span>开发者回复 {{ countFormatter.format(comment.replyCount) }} 条</span>
                </footer>

                <div v-if="comment.replies.length > 0" class="comment-replies">
                  <div v-for="(reply, index) in comment.replies" :key="index" class="comment-reply">
                    <div class="comment-reply-head">
                      <strong>开发者回复</strong>
                      <time v-if="reply.replyTime !== null" :datetime="new Date(reply.replyTime).toISOString()">
                        {{ formatDateTime(reply.replyTime) }} UTC
                      </time>
                    </div>
                    <p>{{ reply.content }}</p>
                  </div>
                </div>
              </article>
            </div>

            <button
              v-if="remainingComments > 0"
              type="button"
              class="comment-more"
              @click="visibleCount += PAGE_SIZE"
            >
              显示更多评论 · 还有 {{ countFormatter.format(remainingComments) }} 条
            </button>
          </section>

          <aside class="comments-side">
            <section class="panel comment-rating-panel">
              <header class="panel-head">
                <div>
                  <p class="eyebrow">RATING BREAKDOWN</p>
                  <h2>评分分布</h2>
                </div>
                <span class="comment-rating-total">{{ countFormatter.format(summary.total) }} 条</span>
              </header>
              <div class="rating-rows">
                <button
                  v-for="row in summary.ratingDistribution"
                  :key="row.rating"
                  type="button"
                  class="rating-row"
                  :class="{ active: ratingFilter === String(row.rating) }"
                  :aria-pressed="ratingFilter === String(row.rating)"
                  @click="ratingFilter = ratingFilter === String(row.rating) ? 'all' : String(row.rating)"
                >
                  <span class="rating-label">{{ row.rating }} 星</span>
                  <span class="rating-track" aria-hidden="true">
                    <i :style="{ width: `${summary.total === 0 ? 0 : (row.count / summary.total) * 100}%` }" />
                  </span>
                  <strong>{{ countFormatter.format(row.count) }}</strong>
                </button>
              </div>
              <p class="rating-help">点击星级可筛选评论；再次点击取消。</p>
            </section>

            <section class="panel comment-note-panel">
              <p class="eyebrow">READ THE REVIEWS / 口径</p>
              <h2>评论怎么读</h2>
              <ul class="comment-notes">
                <li><strong>数据来源</strong><span>华为 AppGallery Comments API、Google Play 的 reviews 月度 CSV 与 App Store Connect Customer Reviews API；展示已经同步的评论、评分与开发者回复。</span></li>
                <li><strong>时间范围</strong><span>使用页面上方的 UTC 日期范围筛选；Google Play 评论由提交时间戳转换为 UTC，iOS 评论由 App Store Connect 的 createdDate 转换为 UTC。Google Play 详情页的安装数据仍按 PT。</span></li>
                <li><strong>地区与缺失字段</strong><span>华为评论仅同步中国区（CN）；Google Play 评论没有国家/地区、点赞数等字段；iOS 评论没有机型、版本、语言等字段，缺失字段不显示，也不按 0 处理。</span></li>
                <li><strong>评分口径</strong><span>平均评分和评分分布按当前 UTC 范围的评论样本计算，不是应用市场的官方总评分。</span></li>
                <li><strong>显示边界</strong><span>页面展示的是应用市场公开评论内容；评论与评分不代表安装量。</span></li>
              </ul>
            </section>
          </aside>
        </div>
      </template>
    </template>
  </section>
</template>

<style scoped>
.comments-heading { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin: 0 0 14px; }
.comments-heading h2 { margin: 0; font-family: var(--serif); font-size: clamp(1.8rem, 3.5vw, 2.5rem); font-weight: 500; line-height: 1.05; letter-spacing: -0.035em; }
.comments-range { display: inline-flex; align-items: center; gap: 7px; margin: 0 0 3px; color: var(--ink-soft); font-size: 12px; font-variant-numeric: tabular-nums; }
.comments-range em { padding: 2px 5px; border: 1px solid var(--line); border-radius: 4px; color: var(--muted); font-size: 8px; font-style: normal; letter-spacing: 0.08em; }
.comments-state { padding-top: 23px; padding-bottom: 25px; }
.comments-state h2 { margin: 0 0 8px; font-family: var(--serif); font-size: 27px; font-weight: 500; }
.comments-state p:not(.eyebrow) { margin: 0 0 16px; color: var(--ink-soft); font-size: 13px; line-height: 1.75; }
.comments-state code { display: block; max-width: 100%; padding: 12px 14px; overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--paper); color: var(--ink-soft); font-size: 11px; white-space: nowrap; }
.comments-overview { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
.comment-kpi { min-height: 126px; padding: 17px 18px 14px; border: 1px solid var(--line); border-radius: 15px; background: var(--paper-elev); }
.comment-kpi .eyebrow { margin-bottom: 10px; font-size: 8.5px; letter-spacing: 0.12em; }
.comment-kpi-value { display: flex; align-items: baseline; gap: 6px; color: var(--ink); }
.comment-kpi-value strong { font-family: var(--serif); font-size: 29px; font-weight: 500; line-height: 1; letter-spacing: -0.035em; }
.comment-kpi-value span { color: var(--muted); font-size: 11px; }
.comment-kpi-date strong { font-size: 22px; letter-spacing: -0.02em; }
.comment-kpi-note { min-height: 16px; margin: 12px 0 0; color: var(--muted); font-size: 10px; line-height: 1.5; }
.comment-stars { color: var(--gold); font-size: 13px; letter-spacing: 0.02em; white-space: nowrap; }
.comments-layout { display: grid; grid-template-columns: minmax(0, 1.65fr) minmax(265px, 0.75fr); gap: 16px; align-items: start; }
.comments-side { display: flex; flex-direction: column; gap: 16px; }
.comment-list-panel { min-width: 0; }
.comment-list-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
.comment-list-head h2, .comment-note-panel h2 { margin: 0; font-family: var(--serif); font-size: 27px; font-weight: 500; line-height: 1.1; letter-spacing: -0.025em; }
.comment-search input { width: 195px; max-width: 100%; height: 32px; padding: 0 10px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--ink-soft); font-size: 11px; }
.comment-search input::placeholder { color: var(--muted); }
.comment-filter-line { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 0 1px; border-top: 1px solid var(--line); color: var(--muted); font-size: 10px; }
.comment-filter-line .text-button { padding: 0; font-size: 10px; }
.comment-list { margin-top: 3px; }
.comment-item { padding: 19px 0 18px; border-bottom: 1px solid var(--line); }
.comment-item:last-child { border-bottom: 0; }
.comment-top { display: flex; justify-content: space-between; align-items: center; gap: 8px 14px; flex-wrap: wrap; }
.comment-signal { display: inline-flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.comment-signal strong { color: var(--ink); font-size: 11px; font-variant-numeric: tabular-nums; }
.comment-source { padding: 3px 7px; border: 1px solid rgba(29, 91, 69, 0.22); border-radius: 999px; background: #edf3ed; color: var(--forest); font-size: 9px; line-height: 1.3; }
.comment-top time { color: var(--muted); font-size: 9.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.comment-content { margin: 12px 0 10px; color: var(--ink); font-size: 13px; line-height: 1.75; white-space: pre-wrap; overflow-wrap: anywhere; }
.comment-title { margin: 12px 0 0; color: var(--ink); font-size: 13px; font-weight: 650; line-height: 1.55; overflow-wrap: anywhere; }
.comment-title + .comment-content { margin-top: 5px; }
.comment-content-empty { color: var(--muted); font-style: italic; }
.comment-meta { display: flex; gap: 5px 13px; flex-wrap: wrap; color: var(--muted); font-size: 10px; line-height: 1.55; overflow-wrap: anywhere; }
.comment-foot { display: flex; gap: 14px; flex-wrap: wrap; margin-top: 8px; color: var(--muted); font-size: 9.5px; }
.comment-replies { display: flex; flex-direction: column; gap: 8px; margin-top: 13px; }
.comment-reply { padding: 10px 12px 11px; border-left: 2px solid var(--forest); border-radius: 0 9px 9px 0; background: #edf3ed; }
.comment-reply-head { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; flex-wrap: wrap; margin-bottom: 4px; }
.comment-reply-head strong { color: var(--forest); font-size: 10px; }
.comment-reply-head time { color: var(--muted); font-size: 9px; }
.comment-reply p { margin: 0; color: var(--ink-soft); font-size: 12px; line-height: 1.65; white-space: pre-wrap; overflow-wrap: anywhere; }
.comment-empty { padding: 25px 0 18px; color: var(--ink-soft); font-size: 12px; line-height: 1.7; }
.comment-more { width: 100%; margin-top: 14px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: var(--forest); font-size: 11px; }
.comment-more:hover { border-color: rgba(29, 91, 69, 0.42); background: #edf3ed; }
.comment-rating-total { color: var(--muted); font-size: 10px; white-space: nowrap; }
.rating-rows { display: flex; flex-direction: column; gap: 5px; }
.rating-row { display: grid; grid-template-columns: 33px minmax(0, 1fr) 35px; align-items: center; gap: 7px; width: 100%; padding: 6px 4px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--muted); font-size: 10px; text-align: left; }
.rating-row:hover, .rating-row.active { border-color: rgba(29, 91, 69, 0.25); background: #edf3ed; color: var(--ink-soft); }
.rating-row strong { color: var(--ink-soft); font-size: 10px; font-weight: 600; font-variant-numeric: tabular-nums; text-align: right; }
.rating-track { display: block; height: 5px; overflow: hidden; border-radius: 999px; background: #e8ece5; }
.rating-track i { display: block; height: 100%; border-radius: inherit; background: var(--forest); }
.rating-help { margin: 12px 0 0; color: var(--muted); font-size: 9.5px; line-height: 1.6; }
.comment-note-panel h2 { margin-bottom: 14px; }
.comment-notes { display: flex; flex-direction: column; gap: 11px; margin: 0; padding: 0; list-style: none; }
.comment-notes li { display: flex; flex-direction: column; gap: 2px; }
.comment-notes strong { color: var(--ink); font-size: 10px; }
.comment-notes span { color: var(--muted); font-size: 10.5px; line-height: 1.65; }
@media (max-width: 1020px) {
  .comments-overview { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .comments-layout { grid-template-columns: 1fr; }
  .comments-side { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
}
@media (max-width: 640px) {
  .comments-overview { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
  .comment-kpi { min-height: 112px; padding: 13px 13px 11px; }
  .comment-kpi-value strong { font-size: 25px; }
  .comment-kpi-date strong { font-size: 17px; }
  .comment-kpi-note { font-size: 9px; }
  .comments-side { grid-template-columns: 1fr; }
  .comment-search { width: 100%; }
  .comment-search input { width: 100%; }
  .comment-item { padding: 16px 0 15px; }
  .comment-top { align-items: flex-start; }
  .comment-content { font-size: 12px; }
  .comment-rating-panel { padding-bottom: 17px; }
}
</style>
