<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type {
  ApiErrorBody,
  GitcodeDay,
  GitcodeListingStats,
  GitcodeResponse,
} from '../../shared/types'

interface DailyRow extends GitcodeDay {
  sourceId: string
  sourceLabel: string
}

const props = defineProps<{
  appId: string
  selectedListingIds: string[]
}>()

const emit = defineEmits<{
  loading: [value: boolean]
  sync: [value: string | null]
  syncTimes: [value: Record<string, string | null>]
}>()

const data = ref<GitcodeResponse | null>(null)
const loading = ref(false)
const errorMessage = ref('')
let requestSequence = 0

const selectedListings = computed<GitcodeListingStats[]>(() => {
  const selected = new Set(props.selectedListingIds)
  return (data.value?.listings ?? []).filter((listing) => selected.has(listing.id))
})
const hasData = computed(() => selectedListings.value.some((listing) => listing.lastSuccessAt !== null))
const totalDownloads = computed(() =>
  selectedListings.value.reduce((sum, listing) => sum + (listing.totalDownloads ?? 0), 0),
)
const historyTotal = computed(() =>
  selectedListings.value.reduce((sum, listing) => sum + (listing.historyTotal ?? 0), 0),
)
const lastSuccessAt = computed(() => {
  const values = selectedListings.value
    .map((listing) => listing.lastSuccessAt)
    .filter((value): value is string => value !== null)
    .sort()
  return values.at(-1) ?? null
})
const recentIssues = computed(() =>
  selectedListings.value.filter(
    (listing) =>
      listing.lastError !== null &&
      (listing.lastSuccessAt === null || listing.lastError.at > listing.lastSuccessAt),
  ),
)
const repositoryUrl = computed(() => {
  if (selectedListings.value.length !== 1) return null
  return selectedListings.value[0]?.repositoryUrl ?? null
})
const repository = computed(() => {
  if (selectedListings.value.length !== 1) return null
  return selectedListings.value[0]?.repository ?? null
})
const rows = computed<DailyRow[]>(() => {
  const byDate = new Map<string, DailyRow>()
  for (const listing of selectedListings.value) {
    for (const day of listing.days) {
      const existing = byDate.get(day.date)
      if (existing === undefined) {
        byDate.set(day.date, {
          ...day,
          sourceId: listing.id,
          sourceLabel: listing.label,
        })
      } else {
        existing.downloads += day.downloads
        existing.cumulative += day.cumulative
      }
    }
  }
  return [...byDate.values()].sort((left, right) => right.date.localeCompare(left.date))
})
const latestDataDate = computed(() => selectedListings.value
  .map((listing) => listing.availableTo)
  .filter((value): value is string => value !== null)
  .sort()
  .at(-1) ?? null)
const earliestDataDate = computed(() => selectedListings.value
  .map((listing) => listing.availableFrom)
  .filter((value): value is string => value !== null)
  .sort()[0] ?? null)
const highestDay = computed(() => rows.value.reduce<DailyRow | null>(
  (best, row) => best === null || row.downloads > best.downloads ? row : best,
  null,
))
const latestDay = computed(() => rows.value[0] ?? null)
const peakDownloads = computed(() => highestDay.value?.downloads ?? 0)
const maxDownloads = computed(() => Math.max(peakDownloads.value, 1))
const lastThirtyTotal = computed(() => rows.value.slice(0, 30).reduce((sum, row) => sum + row.downloads, 0))
const averagePerDay = computed(() => rows.value.length === 0 ? 0 : Math.round(totalDownloads.value / rows.value.length))

function numberFormat(value: number): string {
  return new Intl.NumberFormat('zh-CN').format(value)
}

function formatDateDot(value: string): string {
  return value.replaceAll('-', '.')
}

function fullSyncDate(iso: string | null): string {
  if (iso === null) return '尚未同步'
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso))
  const map = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]))
  return `${map.year}.${map.month}.${map.day} ${map.hour}:${map.minute}`
}

async function loadGitcode(): Promise<void> {
  const current = ++requestSequence
  loading.value = true
  emit('loading', true)
  errorMessage.value = ''
  try {
    const response = await fetch(`/api/gitcode?app=${encodeURIComponent(props.appId)}`, {
      headers: { Accept: 'application/json' },
    })
    let body: unknown = null
    try { body = await response.json() } catch { /* 非 JSON 错误页由下面处理 */ }
    if (!response.ok) {
      const message = (body as ApiErrorBody | null)?.error?.message
      throw new Error(message ?? `请求失败（HTTP ${response.status}）`)
    }
    if (current !== requestSequence) return
    data.value = body as GitcodeResponse
    emit('sync', lastSuccessAt.value)
    emit('syncTimes', Object.fromEntries(
      data.value.listings.map((listing) => [listing.id, listing.lastSuccessAt]),
    ))
  } catch (error) {
    if (current !== requestSequence) return
    errorMessage.value = error instanceof Error ? error.message : '读取 GitCode 仓库数据失败'
  } finally {
    if (current === requestSequence) {
      loading.value = false
      emit('loading', false)
    }
  }
}

watch(() => props.appId, () => {
  data.value = null
  emit('syncTimes', {})
  void loadGitcode()
}, { immediate: true })
watch([selectedListings, lastSuccessAt], () => { emit('sync', lastSuccessAt.value) })

defineExpose({ refresh: loadGitcode })
</script>

<template>
  <section class="gitcode-view" :class="{ 'is-loading': loading && data !== null }" :aria-busy="loading">
    <div v-if="data === null && loading" class="panel gitcode-empty">
      <p class="eyebrow">GITCODE / 仓库下载</p>
      <h2>正在读取 GitCode 仓库统计…</h2>
      <p>正在从 ESA KV 加载 GitCode 的每日仓库下载统计。</p>
    </div>
    <div v-else-if="errorMessage && data === null" class="panel gitcode-empty">
      <p class="eyebrow">GITCODE / 仓库下载</p>
      <h2>GitCode 仓库数据暂时不可用</h2>
      <p>{{ errorMessage }}</p>
      <button type="button" class="button-primary" @click="loadGitcode">重新加载</button>
    </div>

    <template v-else-if="data !== null">
      <header class="gitcode-head">
        <div>
          <p class="eyebrow">GITCODE / 仓库下载</p>
          <h2>GitCode 仓库下载</h2>
        </div>
        <a v-if="repositoryUrl" class="repo-link" :href="repositoryUrl" target="_blank" rel="noopener noreferrer">
          {{ repository }} <span aria-hidden="true">↗</span>
        </a>
      </header>

      <div v-if="recentIssues.length > 0" class="alert-banner warning" role="status">
        <strong>GitCode 最近一次同步未成功</strong>
        <span>{{ recentIssues.map((item) => `${item.label}：${item.lastError?.message ?? '同步失败'}`).join('；') }}。这里显示最近一次成功保存的数据。</span>
      </div>

      <section v-if="selectedListings.length === 0" class="panel gitcode-empty">
        <p class="eyebrow">NO SOURCE SELECTED</p>
        <h2>请选择 GitCode 仓库来源</h2>
        <p>在上方“渠道”中选择 GitCode 仓库，查看该仓库的每日下载使用量。</p>
      </section>

      <section v-else-if="!hasData" class="panel gitcode-empty">
        <p class="eyebrow">NO GITCODE SNAPSHOT</p>
        <h2>还没有 GitCode 仓库统计</h2>
        <p>需要先从 GitCode 的下载次数统计 API 拉取每日数据并保存到 KV。</p>
        <code>pnpm sync:trigger -- --dimension gitcode --listing forum-dock-gitcode-repository</code>
      </section>

      <template v-else>
        <div class="gitcode-meta">
          <span><i class="gitcode-dot" />{{ selectedListings.map((listing) => listing.label).join(' + ') }}</span>
          <span v-if="earliestDataDate && latestDataDate">{{ formatDateDot(earliestDataDate) }} — {{ formatDateDot(latestDataDate) }}</span>
          <span>最后同步 {{ fullSyncDate(lastSuccessAt) }} <small>北京时间</small></span>
        </div>

        <article class="gitcode-hero">
          <div class="gitcode-hero-main">
            <p>GitCode 累计下载使用量 <small>最新完整统计日</small></p>
            <strong>{{ numberFormat(historyTotal) }}<span>次</span></strong>
            <p class="gitcode-hero-sub">
              统计起点以来 {{ numberFormat(totalDownloads) }} 次
              <span>·</span>
              最新数据日 {{ latestDataDate ? formatDateDot(latestDataDate) : '—' }}
            </p>
          </div>
          <div class="gitcode-hero-stats">
            <div><strong>{{ numberFormat(lastThirtyTotal) }}</strong><span>最近 30 个统计日</span></div>
            <div><strong>{{ numberFormat(peakDownloads) }}</strong><span>单日最高</span></div>
            <div><strong>{{ numberFormat(rows.length) }}</strong><span>有数据的日期</span></div>
          </div>
        </article>

        <p class="gitcode-disclaimer">
          GitCode 的“下载使用量”是<strong>仓库级</strong>统计，包含 <strong>Clone、Pull、zip 源码包及 Release 下载</strong>，每日凌晨更新。它不拆分 APK / AAB / HAP / APP，也不能拆分到具体 Release 或产物。不能和华为的下载成功次数或 GitHub 产物下载次数直接相加。
        </p>

        <div class="gitcode-summary">
          <article class="gitcode-stat">
            <span>最近一次统计日</span>
            <strong>{{ latestDay ? formatDateDot(latestDay.date) : '—' }}</strong>
            <small>{{ latestDay ? `当日新增 ${numberFormat(latestDay.downloads)} 次` : '暂无数据' }}</small>
          </article>
          <article class="gitcode-stat">
            <span>最高单日</span>
            <strong>{{ highestDay ? formatDateDot(highestDay.date) : '—' }}</strong>
            <small>{{ highestDay ? `${numberFormat(highestDay.downloads)} 次` : '暂无数据' }}</small>
          </article>
          <article class="gitcode-stat">
            <span>日均下载（统计区间）</span>
            <strong>{{ numberFormat(averagePerDay) }}<small>次</small></strong>
            <small>按有数据的自然日计算</small>
          </article>
        </div>

        <section class="panel gitcode-chart-panel">
          <header class="panel-head">
            <div>
              <p class="eyebrow">DAILY USAGE / 每日统计</p>
              <h2>GitCode 每日下载</h2>
            </div>
            <span class="gitcode-panel-note">每日新增 · GitCode 日期</span>
          </header>
          <div class="gitcode-bars" role="img" aria-label="GitCode 每日下载量柱状图">
            <div v-for="row in rows" :key="row.date" class="gitcode-bar-row">
              <span class="gitcode-date">{{ formatDateDot(row.date) }}</span>
              <span class="gitcode-track" aria-hidden="true"><i :style="{ width: `${(row.downloads / maxDownloads) * 100}%` }" /></span>
              <strong>{{ numberFormat(row.downloads) }}</strong>
              <small>累计 {{ numberFormat(row.cumulative) }}</small>
            </div>
          </div>
        </section>

        <section class="panel gitcode-notes-panel" id="notes">
          <p class="eyebrow">READ THE NUMBERS / 口径</p>
          <h2>GitCode 数字怎么读</h2>
          <ul class="gitcode-notes">
            <li><strong>仓库级总量</strong><span>GitCode 页面写明的口径是“项目总下载次数（含 Clone、Pull、zip 包及 release 下载），每日凌晨更新”。这是仓库整体使用量，不是应用商店安装量，也不是单个安装包下载次数。</span></li>
            <li><strong>每日新增与累计</strong><span>本页的“每日下载”使用接口的 <code>today_dl_cnt</code>；“累计”使用 <code>total_dl_cnt</code>。接口返回的 <code>download_statistics_history_total</code> 用作仓库历史累计。</span></li>
            <li><strong>日期时区</strong><span>日期直接采用 GitCode API 返回的统计日期，本页面未把日期转换成 UTC 或北京时间。</span></li>
            <li><strong>与页面数字可能不同</strong><span>接口最新完整统计日通常截至昨日凌晨。GitCode 页面展示的实时“下载使用量”可能比日统计更新更快；以接口数据为准，页面显示的瞬时值不直接用于本看板。</span></li>
            <li><strong>不能细分</strong><span>该接口只给日期 + 仓库维度，不能拆分到 APK / AAB / HAP / APP、具体 Release 或单个文件，所以 GitCode 独立成视图展示。</span></li>
          </ul>
        </section>
      </template>
    </template>
  </section>
</template>

<style scoped>
.gitcode-view { margin-bottom: 20px; }
.gitcode-head { display: flex; align-items: flex-end; justify-content: space-between; flex-wrap: wrap; gap: 16px; margin: 8px 0 16px; }
.gitcode-head h2 { margin: 0; font-family: var(--serif); font-size: 33px; font-weight: 500; letter-spacing: -.035em; line-height: 1.1; }
.gitcode-empty { padding: 30px; }
.gitcode-empty h2 { margin: 0 0 11px; font-family: var(--serif); font-size: 30px; font-weight: 500; letter-spacing: -.025em; }
.gitcode-empty p:not(.eyebrow) { max-width: 650px; margin: 0 0 15px; color: var(--ink-soft); font-size: 13px; line-height: 1.75; }
.gitcode-empty code { display: block; padding: 11px 14px; overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--paper); color: var(--ink-soft); font-size: 11px; }
.gitcode-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 22px; margin: 0 0 14px; color: var(--ink-soft); font-size: 11px; line-height: 1.6; font-variant-numeric: tabular-nums; }
.gitcode-meta > span:first-child { display: inline-flex; align-items: center; gap: 6px; color: var(--forest); font-weight: 600; }
.gitcode-meta small { color: var(--muted); font-size: 9px; }
.gitcode-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--ochre); }
.gitcode-hero { display: flex; align-items: center; justify-content: space-between; gap: 22px; flex-wrap: wrap; margin-bottom: 13px; padding: 25px 27px 22px; border: 1px solid rgba(187, 123, 45, .28); border-radius: 22px; background: linear-gradient(132deg, #f8f1e3 0%, #f0e7d5 100%); color: var(--ink); box-shadow: 0 12px 28px rgba(90, 72, 40, .08); }
.gitcode-hero-main p:first-child { margin: 0 0 13px; color: var(--ink-soft); font-size: 12px; }
.gitcode-hero-main p:first-child small { margin-left: 8px; padding-left: 8px; border-left: 1px solid rgba(92, 75, 44, .25); color: var(--muted); font-size: 10px; }
.gitcode-hero-main > strong { display: flex; align-items: flex-start; font-size: clamp(3rem, 5.2vw, 4.8rem); font-weight: 600; line-height: .95; letter-spacing: -.06em; font-variant-numeric: tabular-nums; }
.gitcode-hero-main > strong span { margin: .65em 0 0 8px; color: var(--muted); font-size: 12px; font-weight: 500; letter-spacing: 0; }
.gitcode-hero-sub { margin: 13px 0 0; color: var(--muted); font-size: 10px; }
.gitcode-hero-sub span { margin: 0 4px; color: var(--line-strong); }
.gitcode-hero-stats { display: flex; align-items: stretch; gap: 25px; }
.gitcode-hero-stats div { display: flex; min-width: 72px; flex-direction: column; gap: 7px; }
.gitcode-hero-stats strong { color: var(--ink); font-size: 25px; font-weight: 500; line-height: 1; font-variant-numeric: tabular-nums; }
.gitcode-hero-stats span { color: var(--muted); font-size: 10px; }
.gitcode-disclaimer { margin: 0 0 16px; padding: 11px 15px; border-left: 3px solid var(--ochre); border-radius: 3px 9px 9px 3px; background: #f6ecdc; color: var(--ink-soft); font-size: 11px; line-height: 1.7; }
.gitcode-disclaimer strong { color: #7b541e; font-weight: 650; }
.gitcode-summary { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; margin-bottom: 16px; }
.gitcode-stat { display: flex; min-height: 101px; flex-direction: column; padding: 17px 19px 15px; border: 1px solid var(--line); border-radius: 15px; background: var(--paper-elev); }
.gitcode-stat > span { color: var(--muted); font-size: 10px; letter-spacing: .035em; }
.gitcode-stat strong { margin-top: 12px; color: var(--ink); font-size: 21px; font-weight: 600; letter-spacing: -.035em; line-height: 1; font-variant-numeric: tabular-nums; }
.gitcode-stat strong small { margin-left: 4px; color: var(--muted); font-size: 10px; font-weight: 500; letter-spacing: 0; }
.gitcode-stat > small { margin-top: auto; padding-top: 9px; color: var(--muted); font-size: 10px; }
.gitcode-chart-panel { margin-bottom: 16px; padding-bottom: 15px; }
.gitcode-panel-note { margin-top: 16px; color: var(--muted); font-size: 10px; white-space: nowrap; }
.gitcode-bars { max-height: 349px; overflow: auto; padding-right: 3px; scrollbar-color: var(--line-strong) transparent; scrollbar-width: thin; }
.gitcode-bar-row { display: grid; grid-template-columns: 76px minmax(65px, 1fr) 48px 88px; align-items: center; gap: 10px; padding: 7px 0; border-bottom: 1px solid rgba(217, 222, 217, .62); }
.gitcode-bar-row:last-child { border-bottom: 0; }
.gitcode-date { color: var(--ink-soft); font-size: 10px; font-variant-numeric: tabular-nums; }
.gitcode-track { display: block; height: 7px; overflow: hidden; border-radius: 99px; background: #e8ebe4; }
.gitcode-track i { display: block; height: 100%; min-width: 2px; border-radius: inherit; background: linear-gradient(90deg, #d1ae6b, #ad7426); }
.gitcode-bar-row strong { color: var(--ink); font-size: 12px; font-weight: 650; text-align: right; font-variant-numeric: tabular-nums; }
.gitcode-bar-row small { color: var(--muted); font-size: 9.5px; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.gitcode-notes-panel { margin-bottom: 0; padding: 22px 24px; border-color: rgba(190, 190, 173, .58); background: #eae7dc; box-shadow: none; }
.gitcode-notes-panel h2 { margin: 0 0 15px; font-family: var(--serif); font-size: 25px; font-weight: 500; letter-spacing: -.02em; }
.gitcode-notes { display: flex; flex-direction: column; gap: 11px; margin: 0; padding: 0; list-style: none; }
.gitcode-notes li { display: grid; grid-template-columns: 128px 1fr; gap: 13px; color: var(--ink-soft); font-size: 11px; line-height: 1.75; }
.gitcode-notes strong { color: var(--ink); font-weight: 650; }
.gitcode-notes code { font-size: 10px; }
@media (max-width: 1020px) {
  .gitcode-summary { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@media (max-width: 640px) {
  .gitcode-head { align-items: flex-start; flex-direction: column; gap: 9px; }
  .gitcode-head h2 { font-size: 27px; }
  .gitcode-hero { padding: 20px 19px 18px; }
  .gitcode-hero-stats { width: 100%; justify-content: space-between; gap: 10px; }
  .gitcode-hero-stats strong { font-size: 21px; }
  .gitcode-summary { grid-template-columns: 1fr; }
  .gitcode-stat { min-height: 0; }
  .gitcode-stat > small { padding-top: 8px; }
  .gitcode-chart-panel { padding-left: 14px; padding-right: 14px; }
  .gitcode-bar-row { grid-template-columns: 68px minmax(40px, 1fr) 38px 74px; gap: 7px; }
  .gitcode-bar-row small { font-size: 8.5px; }
  .gitcode-notes-panel { padding: 20px 17px; }
  .gitcode-notes li { grid-template-columns: 1fr; gap: 2px; }
}
</style>
