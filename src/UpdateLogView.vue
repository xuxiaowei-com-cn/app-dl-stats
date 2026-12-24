<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type {
  ApiErrorBody,
  DataUpdateDimension,
  DataUpdateLogEntry,
  DataUpdateLogResponse,
  ProviderId,
} from '../shared/types'
import { buildUpdateLogUrl, readUpdateLogFilterState, type UpdateLogStatus } from './lib/url-state'

const route = useRoute()
const router = useRouter()
const data = ref<DataUpdateLogResponse | null>(null)
const loading = ref(true)
const errorMessage = ref('')
let sequence = 0

const statusOptions = [
  { value: 'all', label: '全部' },
  { value: 'ok', label: '成功' },
  { value: 'failed', label: '失败' },
] as const

const appId = computed(() => {
  const value = route.query.app
  return typeof value === 'string' ? value : ''
})
const dashboardLink = computed(() => (appId.value === '' ? '/' : { path: '/', query: { app: appId.value } }))
const pageTitle = computed(() => data.value === null
  ? '数据更新日志 · 下载簿'
  : `${data.value.app.name} · 数据更新日志 · 下载簿`)
watch(pageTitle, (title) => { document.title = title }, { immediate: true })

const dimensionLabels: Record<DataUpdateDimension, string> = {
  date: '按日数据',
  model: '机型 / 设备',
  comments: '评论',
  googleplay: 'Google Play',
  appstore: 'iOS App Store',
  github: 'GitHub Releases',
  gitcode: 'GitCode',
}

function providerDotClass(provider: ProviderId): string {
  if (provider === 'huawei-harmony') return 'pill-dot-harmony'
  if (provider === 'github-releases') return 'pill-dot-github'
  if (provider === 'gitcode-repository') return 'pill-dot-gitcode'
  if (provider === 'google-play') return 'pill-dot-google'
  if (provider === 'ios-app-store') return 'pill-dot-ios'
  return 'pill-dot-android'
}

function bjParts(iso: string): Record<string, string> {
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

function dateKey(iso: string): string {
  const parts = bjParts(iso)
  return `${parts.year}-${parts.month}-${parts.day}`
}

function dateLabel(key: string): string {
  const [year, month, day] = key.split('-')
  return `${year}年${Number(month)}月${Number(day)}日`
}

function timeLabel(iso: string): string {
  const parts = bjParts(iso)
  return `${parts.hour}:${parts.minute}`
}

function statusLabel(entry: DataUpdateLogEntry): string {
  return entry.ok ? '成功' : '失败'
}

const sourceOptions = computed(() => data.value?.app.listings ?? [])
const queryState = computed(() => readUpdateLogFilterState(route.fullPath))
const statusFilter = computed(() => queryState.value.status)
const sourceFilter = computed(() => {
  const channel = queryState.value.channel
  return channel !== null && sourceOptions.value.some((listing) => listing.id === channel)
    ? channel
    : 'all'
})

const entries = computed(() => data.value?.entries ?? [])

const sourceEntries = computed(() => entries.value.filter((entry) =>
  sourceFilter.value === 'all' || entry.listingId === sourceFilter.value,
))

const filteredEntries = computed(() => sourceEntries.value.filter((entry) => {
  if (statusFilter.value === 'ok' && !entry.ok) return false
  if (statusFilter.value === 'failed' && entry.ok) return false
  return true
}))

const groupedEntries = computed(() => {
  const groups = new Map<string, DataUpdateLogEntry[]>()
  for (const entry of filteredEntries.value) {
    const key = dateKey(entry.at)
    const list = groups.get(key) ?? []
    list.push(entry)
    groups.set(key, list)
  }
  return [...groups.entries()].map(([key, items]) => ({ key, label: dateLabel(key), items }))
})

const okCount = computed(() => sourceEntries.value.filter((entry) => entry.ok).length)
const failedCount = computed(() => sourceEntries.value.length - okCount.value)

function setStatusFilter(status: UpdateLogStatus): void {
  void router.push(buildUpdateLogUrl({
    app: appId.value,
    status,
    channel: sourceFilter.value === 'all' ? null : sourceFilter.value,
  }))
}

function setSourceFilter(event: Event): void {
  const target = event.target
  if (!(target instanceof HTMLSelectElement)) return
  void router.push(buildUpdateLogUrl({
    app: appId.value,
    status: statusFilter.value,
    channel: target.value === 'all' ? null : target.value,
  }))
}

function entryRange(entry: DataUpdateLogEntry): string {
  const range = entry.from === null || entry.to === null
    ? ''
    : entry.from === entry.to ? entry.from : `${entry.from} ~ ${entry.to}`
  if (range !== '' && entry.scope === range) return range
  return [entry.scope, range].filter((value): value is string => value !== null && value !== '').join(' · ')
}

async function loadLog(): Promise<void> {
  const current = ++sequence
  loading.value = true
  errorMessage.value = ''
  try {
    const query = new URLSearchParams({ limit: '200' })
    if (appId.value !== '') query.set('app', appId.value)
    const response = await fetch(`/api/update-log?${query.toString()}`, {
      headers: { Accept: 'application/json' },
    })
    let body: unknown = null
    try { body = await response.json() } catch { /* 非 JSON 响应由下面统一提示 */ }
    if (!response.ok) {
      const message = (body as ApiErrorBody | null)?.error?.message
      throw new Error(message ?? `请求失败（HTTP ${response.status}）`)
    }
    if (current !== sequence) return
    data.value = body as DataUpdateLogResponse
  } catch (error) {
    if (current !== sequence) return
    errorMessage.value = error instanceof Error ? error.message : '读取数据更新日志失败'
  } finally {
    if (current === sequence) loading.value = false
  }
}

watch(() => appId.value, () => { void loadLog() }, { immediate: true })
</script>

<template>
  <div class="app-shell updates-shell">
    <header class="topbar">
      <RouterLink class="brand" to="/" aria-label="下载簿首页">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none">
            <path d="M12 3.5v12.8m0 0 4.7-4.7M12 16.3l-4.7-4.7M5 20.5h14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </span>
        <span class="brand-copy">
          <strong>下载簿</strong>
          <span>DOWNLOAD LEDGER</span>
        </span>
      </RouterLink>
      <RouterLink class="how-to updates-back" :to="dashboardLink">← 返回看板</RouterLink>
    </header>

    <main>
      <section class="intro updates-intro">
        <div>
          <p class="eyebrow">APP DOWNLOAD INDEX <span class="eyebrow-dash">/</span> 数据更新日志</p>
          <h1 v-if="data">
            <a
              v-if="data.app.website"
              class="title-link"
              :href="data.app.website"
              :aria-label="`访问${data.app.name}官网`"
              title="访问官网"
              target="_blank"
              rel="noopener noreferrer"
            >
              {{ data.app.name }}
              <span v-if="data.app.englishName" class="h1-en">{{ data.app.englishName }}</span>
            </a>
            <template v-else>
              {{ data.app.name }}
              <span v-if="data.app.englishName" class="h1-en">{{ data.app.englishName }}</span>
            </template>
          </h1>
          <h1 v-else>数据更新日志</h1>
          <p v-if="data" class="intro-sub">
            {{ data.app.description ?? '应用商店官方下载报表' }}
            <span class="dot-sep">·</span>
            仅展示官方公开数据
            <template v-if="data.app.website">
              <span class="dot-sep">·</span>
              <a class="official-link" :href="data.app.website" target="_blank" rel="noopener noreferrer">官网 ↗</a>
            </template>
          </p>
          <p v-if="data?.app.statisticsNote" class="intro-note">{{ data.app.statisticsNote }}</p>
        </div>
      </section>

      <section class="updates-section-head">
        <p class="eyebrow">DATA UPDATE LOG <span class="eyebrow-dash">/</span> 更新记录</p>
        <h2>数据更新日志</h2>
        <p class="updates-sub">记录每次数据同步的时间、渠道、范围、结果与摘要。时间均为北京时间。</p>
      </section>

      <section v-if="data === null && loading" class="panel updates-state">
        <p class="eyebrow">LOADING</p>
        <h2>正在读取数据更新日志…</h2>
      </section>

      <section v-else-if="data === null" class="panel updates-state">
        <p class="eyebrow">CONNECTION LOST</p>
        <h2>数据更新日志暂时不可用</h2>
        <p>{{ errorMessage }}</p>
        <button type="button" class="button-primary" @click="loadLog">重新加载</button>
      </section>

      <template v-else>
        <div v-if="errorMessage" class="alert-banner" role="alert">
          <strong>这次更新日志读取没有成功</strong>
          <span>{{ errorMessage }}。页面仍显示上一次成功读取的日志。</span>
          <button type="button" class="alert-link" @click="loadLog">重试</button>
        </div>

        <section class="panel updates-board" aria-label="数据更新日志">
          <div class="updates-toolbar">
            <div class="updates-counts">
              <button
                type="button"
                class="updates-count-link updates-count-total"
                :class="{ active: statusFilter === 'all' }"
                :aria-pressed="statusFilter === 'all'"
                :aria-label="`显示全部记录，共 ${sourceEntries.length} 条`"
                @click="setStatusFilter('all')"
              ><strong>{{ sourceEntries.length }}</strong><span>条记录</span></button>
              <button
                type="button"
                class="updates-count-link updates-count-ok"
                :class="{ active: statusFilter === 'ok' }"
                :aria-pressed="statusFilter === 'ok'"
                :aria-label="`仅显示成功记录，共 ${okCount} 条`"
                @click="setStatusFilter('ok')"
              >成功 {{ okCount }}</button>
              <button
                type="button"
                class="updates-count-link updates-count-fail"
                :class="{ active: statusFilter === 'failed' }"
                :aria-pressed="statusFilter === 'failed'"
                :aria-label="`仅显示失败记录，共 ${failedCount} 条`"
                @click="setStatusFilter('failed')"
              >失败 {{ failedCount }}</button>
            </div>
            <div class="updates-filters">
              <div class="updates-status-filter" role="group" aria-label="同步结果筛选">
                <button
                  v-for="option in statusOptions"
                  :key="option.value"
                  type="button"
                  class="preset-button"
                  :class="{ active: statusFilter === option.value }"
                  :aria-pressed="statusFilter === option.value"
                  @click="setStatusFilter(option.value)"
                >{{ option.label }}</button>
              </div>
              <select
                :value="sourceFilter"
                class="updates-source-select"
                aria-label="按渠道筛选"
                @change="setSourceFilter"
              >
                <option value="all">全部渠道</option>
                <option v-for="listing in sourceOptions" :key="listing.id" :value="listing.id">{{ listing.label }}</option>
              </select>
            </div>
          </div>

          <div v-if="entries.length === 0" class="updates-empty">
            <p class="eyebrow">NO UPDATE LOG YET</p>
            <h2>还没有数据更新记录</h2>
            <p>数据更新日志从本次功能上线后开始记录。之后每次同步都会记录在这里，包括手动触发、定时任务和失败重试。</p>
          </div>

          <div v-else-if="filteredEntries.length === 0" class="updates-empty">
            <p class="eyebrow">NO MATCHING RECORDS</p>
            <h2>没有符合条件的记录</h2>
            <p>调整状态或渠道筛选后再看。</p>
          </div>

          <div v-else class="updates-groups">
            <section v-for="group in groupedEntries" :key="group.key" class="updates-group">
              <h2>{{ group.label }}</h2>
              <ol class="updates-list">
                <li v-for="entry in group.items" :key="entry.id" class="updates-item" :class="{ 'is-failed': !entry.ok }">
                  <time class="updates-time" :datetime="entry.at">{{ timeLabel(entry.at) }}</time>
                  <div class="updates-main">
                    <div class="updates-head">
                      <span class="updates-source"><i class="pill-dot" :class="providerDotClass(entry.provider)" />{{ entry.label }}</span>
                      <span class="updates-dimension">{{ dimensionLabels[entry.dimension] }}</span>
                      <span class="updates-status" :class="entry.ok ? 'is-ok' : 'is-failed'">{{ statusLabel(entry) }}</span>
                    </div>
                    <p class="updates-summary">{{ entry.summary }}</p>
                    <p v-if="entryRange(entry)" class="updates-range">{{ entryRange(entry) }}</p>
                    <p v-if="entry.error" class="updates-error">{{ entry.error.message }} <small>{{ entry.error.code }}</small></p>
                  </div>
                </li>
              </ol>
            </section>
          </div>
        </section>
      </template>
    </main>

    <footer class="page-footer">
      <span>下载簿 · APP DOWNLOAD LEDGER</span>
      <span class="footer-meta">
        <RouterLink class="footer-link" :to="dashboardLink">返回看板</RouterLink>
        <span class="footer-sep" aria-hidden="true">·</span>
        <a
          class="footer-link"
          href="https://github.com/xuxiaowei-com-cn/app-dl-stats"
          target="_blank"
          rel="noopener noreferrer"
        >源码仓库 <span aria-hidden="true">↗</span></a>
        <span class="footer-sep" aria-hidden="true">·</span>
        <span>访问统计：Microsoft Clarity / 百度统计</span>
      </span>
    </footer>
  </div>
</template>

<style scoped>
.updates-shell main { padding-bottom: 8px; }
.updates-back { margin-bottom: 0; }
.updates-intro { padding-bottom: 16px; }
.updates-section-head { padding: 4px 0 22px; }
.updates-section-head h2 { margin: 0 0 10px; font-family: var(--serif); font-size: 30px; font-weight: 500; letter-spacing: -0.025em; line-height: 1.1; }
.updates-sub { margin: 0; color: var(--ink-soft); font-size: 13px; line-height: 1.7; }
.updates-state { padding: 30px; }
.updates-state h2 { margin: 0 0 10px; font-family: var(--serif); font-size: 30px; font-weight: 500; letter-spacing: -0.025em; }
.updates-state p:not(.eyebrow) { margin: 0 0 16px; color: var(--ink-soft); font-size: 13px; line-height: 1.7; }
.updates-board { padding: 22px 24px 25px; }
.updates-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 15px; flex-wrap: wrap; padding-bottom: 16px; border-bottom: 1px solid var(--line); }
.updates-counts { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 10px; color: var(--muted); font-size: 11px; }
.updates-counts strong { color: var(--ink); font-family: var(--serif); font-size: 28px; font-weight: 500; line-height: 1; }
.updates-count-ok { color: #2d7658; }
.updates-count-fail { color: var(--danger); }
.updates-count-total { display: inline-flex; align-items: baseline; gap: 4px; }
.updates-count-link { padding: 1px 0; border: 0; border-bottom: 1px dotted currentColor; background: transparent; color: inherit; font: inherit; line-height: 1.3; cursor: pointer; }
.updates-count-link:hover { border-bottom-style: solid; }
.updates-count-link.active { border-bottom-style: solid; font-weight: 650; }
.updates-count-link:focus-visible { outline: 2px solid var(--forest); outline-offset: 3px; border-radius: 2px; }
.updates-filters { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.updates-status-filter { display: inline-flex; gap: 2px; padding: 3px; border-radius: 9px; background: #e8ebe4; }
.updates-status-filter .preset-button { padding: 5px 10px; font-size: 11px; }
.updates-source-select { height: 31px; padding: 3px 8px; border: 1px solid var(--line); border-radius: 7px; background: var(--paper-elev); color: var(--ink-soft); font-size: 11px; }
.updates-groups { padding-top: 7px; }
.updates-group h2 { margin: 20px 0 8px; color: var(--muted); font-size: 11px; font-weight: 650; letter-spacing: 0.08em; }
.updates-list { margin: 0; padding: 0; list-style: none; }
.updates-item { display: grid; grid-template-columns: 46px minmax(0, 1fr); gap: 13px; padding: 14px 0 15px; border-top: 1px solid var(--line); }
.updates-item.is-failed { background: linear-gradient(90deg, rgba(248, 234, 229, 0.72), transparent 55%); }
.updates-time { padding-top: 2px; color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.updates-main { min-width: 0; }
.updates-head { display: flex; align-items: center; gap: 8px 11px; flex-wrap: wrap; }
.updates-source { display: inline-flex; align-items: center; gap: 6px; color: var(--ink); font-size: 12px; font-weight: 650; }
.updates-dimension { color: var(--muted); font-size: 10px; }
.updates-status { padding: 2px 7px; border: 1px solid var(--line); border-radius: 999px; font-size: 9px; line-height: 1.4; }
.updates-status.is-ok { border-color: rgba(29, 91, 69, 0.28); background: #eef4ef; color: var(--forest); }
.updates-status.is-failed { border-color: rgba(156, 63, 46, 0.3); background: #f8eae5; color: var(--danger); }
.updates-summary { margin: 7px 0 0; color: var(--ink-soft); font-size: 12px; line-height: 1.65; }
.updates-range { margin: 3px 0 0; color: var(--muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.updates-error { margin: 5px 0 0; color: var(--danger); font-size: 11px; line-height: 1.6; }
.updates-error small { margin-left: 5px; color: var(--muted); font-size: 9px; }
.updates-empty { padding: 37px 0 18px; text-align: center; }
.updates-empty h2 { margin: 0 0 8px; font-family: var(--serif); font-size: 25px; font-weight: 500; }
.updates-empty p:not(.eyebrow) { max-width: 660px; margin: 0 auto; color: var(--ink-soft); font-size: 12px; line-height: 1.7; }
@media (max-width: 640px) {
  .updates-board { padding: 17px 15px 20px; }
  .updates-item { grid-template-columns: 37px minmax(0, 1fr); gap: 8px; }
  .updates-toolbar { align-items: flex-start; }
  .updates-source-select { max-width: 150px; }
}
</style>
