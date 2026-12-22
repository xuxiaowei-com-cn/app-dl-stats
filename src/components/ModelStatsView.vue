<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ApiErrorBody, DeviceModelRow, ModelsResponse, PublicDeviceSnapshot } from '../../shared/types'
import { inclusiveDays } from '../../shared/dates'
import { isPeriodKey, type PeriodKey } from '../lib/url-state'

const props = defineProps<{
  appId: string
  selectedListingIds: string[]
  period: PeriodKey
}>()

const emit = defineEmits<{
  loading: [value: boolean]
  period: [value: PeriodKey]
}>()

interface WindowOption {
  key: string
  label: string
  from: string
  to: string
  days: number
}

interface ActiveSnapshot {
  label: string
  snapshot: PublicDeviceSnapshot
}

interface ModelNameTooltip {
  text: string
  left: number
  top: number
  maxWidth: number
}

const WINDOW_ORDER = ['7d', '30d', '90d', '365d', 'all']

const data = ref<ModelsResponse | null>(null)
const loading = ref(false)
const errorMessage = ref('')
const nameTooltip = ref<ModelNameTooltip | null>(null)
let sequence = 0

function showNameTooltip(event: MouseEvent, text: string): void {
  const target = event.currentTarget
  if (!(target instanceof HTMLElement)) return
  const rect = target.getBoundingClientRect()
  const maxWidth = Math.min(360, Math.max(180, window.innerWidth - 24))
  const left = Math.min(Math.max(12, rect.left), window.innerWidth - maxWidth - 12)
  let top = rect.bottom + 8
  if (top + 56 > window.innerHeight) top = Math.max(8, rect.top - 56)
  nameTooltip.value = { text, left, top, maxWidth }
}

function hideNameTooltip(): void {
  nameTooltip.value = null
}

const supportedSelected = computed(() => {
  const selected = new Set(props.selectedListingIds)
  return (data.value?.listings ?? []).filter((listing) => listing.supported && selected.has(listing.id))
})
const unsupportedSelected = computed(() => {
  const selected = new Set(props.selectedListingIds)
  return (data.value?.listings ?? []).filter((listing) => !listing.supported && selected.has(listing.id))
})

const windows = computed<WindowOption[]>(() => {
  const listings = supportedSelected.value
  if (listings.length === 0) return []
  const keySets = listings.map((listing) => new Set(listing.snapshots.map((snapshot) => snapshot.key)))
  return (listings[0]?.snapshots ?? [])
    .filter((snapshot) => keySets.every((keys) => keys.has(snapshot.key)))
    .map((snapshot) => ({
      key: snapshot.key,
      label: snapshot.label,
      from: snapshot.from,
      to: snapshot.to,
      days: inclusiveDays(snapshot.from, snapshot.to),
    }))
    .sort((left, right) => {
      const leftOrder = WINDOW_ORDER.indexOf(left.key)
      const rightOrder = WINDOW_ORDER.indexOf(right.key)
      return (leftOrder === -1 ? 99 : leftOrder) - (rightOrder === -1 ? 99 : rightOrder)
    })
})

const selectedWindowKey = computed<PeriodKey | ''>(() => {
  if (windows.value.some((item) => item.key === props.period)) return props.period
  const fallback = windows.value.find((item) => item.key === '30d')?.key ?? windows.value[0]?.key ?? ''
  return isPeriodKey(fallback) ? fallback : ''
})
watch(selectedWindowKey, (key) => {
  if (key !== '' && key !== props.period) emit('period', key)
}, { immediate: true })

const activeSnapshots = computed<ActiveSnapshot[]>(() => {
  const first = supportedSelected.value[0]?.snapshots.find(
    (snapshot) => snapshot.key === selectedWindowKey.value,
  )
  if (first === undefined) return []
  const active: ActiveSnapshot[] = []
  for (const listing of supportedSelected.value) {
    const snapshot = listing.snapshots.find(
      (item) => item.key === first.key && item.from === first.from && item.to === first.to,
    )
    if (snapshot !== undefined) active.push({ label: listing.label, snapshot })
  }
  return active
})

const activeWindow = computed(() => windows.value.find((item) => item.key === selectedWindowKey.value) ?? null)
const firstSnapshot = computed(() => activeSnapshots.value[0]?.snapshot ?? null)
const rows = computed<DeviceModelRow[]>(() => {
  const byDevice = new Map<string, DeviceModelRow>()
  for (const item of activeSnapshots.value) {
    for (const row of item.snapshot.rows) {
      const existing = byDevice.get(row.deviceName)
      if (existing === undefined) byDevice.set(row.deviceName, { ...row })
      else {
        existing.newDownloads += row.newDownloads
        existing.updateDownloads += row.updateDownloads
        existing.totalDownloads += row.totalDownloads
      }
    }
  }
  return [...byDevice.values()].filter((row) => row.totalDownloads > 0).sort(
    (left, right) =>
      right.totalDownloads - left.totalDownloads || left.deviceName.localeCompare(right.deviceName, 'zh-CN'),
  )
})
const totals = computed(() => {
  let newDownloads = 0
  let updateDownloads = 0
  let totalDownloads = 0
  for (const row of rows.value) {
    newDownloads += row.newDownloads
    updateDownloads += row.updateDownloads
    totalDownloads += row.totalDownloads
  }
  return { newDownloads, updateDownloads, totalDownloads }
})
const topRows = computed(() => rows.value.slice(0, 12))
const topTotal = computed(() => Math.max(rows.value[0]?.totalDownloads ?? 0, 1))
const fetchedAt = computed(() => {
  const values = activeSnapshots.value.map((item) => item.snapshot.fetchedAt).sort()
  return values.at(-1) ?? null
})
const latestAttempt = computed(() => {
  const values = supportedSelected.value.map((listing) => listing.lastAttemptAt ?? '').filter(Boolean).sort()
  return values.at(-1) ?? null
})
const recentIssues = computed(() => {
  return supportedSelected.value.filter(
    (listing) =>
      listing.lastError !== null &&
      (listing.lastSuccessAt === null || listing.lastError.at > listing.lastSuccessAt),
  )
})
const activeDays = computed(() => activeWindow.value?.days ?? 0)

function numberFormat(value: number): string {
  return new Intl.NumberFormat('zh-CN').format(value)
}

function formatDateDot(date: string): string {
  return date.replaceAll('-', '.')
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

function share(row: DeviceModelRow): string {
  if (totals.value.totalDownloads <= 0) return '—'
  const percent = (row.totalDownloads / totals.value.totalDownloads) * 100
  return `${percent >= 10 ? percent.toFixed(0) : percent.toFixed(1)}%`
}

function errorMessageFrom(error: unknown): string {
  return error instanceof Error ? error.message : '读取机型快照失败，请稍后重试'
}

async function loadModels(): Promise<void> {
  const current = ++sequence
  loading.value = true
  emit('loading', true)
  errorMessage.value = ''
  try {
    const response = await fetch(`/api/models?app=${encodeURIComponent(props.appId)}`, {
      headers: { Accept: 'application/json' },
    })
    let body: unknown = null
    try { body = await response.json() } catch { /* 非 JSON 响应由下面处理 */ }
    if (!response.ok) {
      const message = (body as ApiErrorBody | null)?.error?.message
      throw new Error(message ?? `请求失败（HTTP ${response.status}）`)
    }
    if (current !== sequence) return
    data.value = body as ModelsResponse
  } catch (error) {
    if (current !== sequence) return
    errorMessage.value = errorMessageFrom(error)
  } finally {
    if (current === sequence) {
      loading.value = false
      emit('loading', false)
    }
  }
}

watch(() => props.appId, () => { void loadModels() }, { immediate: true })

function selectWindow(key: string): void {
  if (isPeriodKey(key)) emit('period', key)
}

defineExpose({ refresh: loadModels })
</script>

<template>
  <section class="model-view" :class="{ 'is-loading': loading && data !== null }" :aria-busy="loading">
    <div v-if="data === null && loading" class="panel model-intro-panel">
      <p class="eyebrow">MODEL DISTRIBUTION / 机型</p>
      <h2>正在读取机型快照…</h2>
      <p>机型统计由华为鸿蒙官方报表按机型汇总，正在从 ESA KV 加载。</p>
    </div>

    <div v-else-if="errorMessage && data === null" class="panel model-intro-panel">
      <p class="eyebrow">MODEL DISTRIBUTION / 机型</p>
      <h2>机型快照暂时不可用</h2>
      <p>{{ errorMessage }}</p>
      <button type="button" class="button-primary" @click="loadModels">重新加载</button>
    </div>

    <template v-else-if="data !== null">
      <header class="model-view-head">
        <div>
          <p class="eyebrow">MODEL DISTRIBUTION / 多维统计</p>
          <h2>机型分布</h2>
        </div>
        <div v-if="windows.length > 0" class="model-window-picker" role="group" aria-label="机型统计周期">
          <span class="field-label">统计周期</span>
          <div class="model-window-buttons">
            <button
              v-for="window in windows"
              :key="window.key"
              type="button"
              class="preset-button"
              :class="{ active: selectedWindowKey === window.key }"
              :aria-pressed="selectedWindowKey === window.key"
              @click="selectWindow(window.key)"
            >{{ window.label }}</button>
          </div>
        </div>
      </header>

      <div v-if="unsupportedSelected.length > 0 && supportedSelected.length > 0" class="alert-banner warning model-alert" role="status">
        <strong>{{ unsupportedSelected.map((item) => item.label).join('、') }}暂不支持机型维度</strong>
        <span>华为安卓官方下载安装报表只提供按日分组；这里仅汇总已选择的华为鸿蒙数据。</span>
      </div>
      <div v-if="recentIssues.length > 0" class="alert-banner warning model-alert" role="status">
        <strong>机型快照最近一次同步未成功</strong>
        <span>{{ recentIssues.map((item) => `${item.label}：${item.lastError?.message ?? '同步失败'}`).join('；') }}。这里显示最近一次成功保存的快照。</span>
      </div>

      <section v-if="supportedSelected.length === 0" class="panel model-empty">
        <p class="eyebrow">MODEL DIMENSION</p>
        <h2>需要选择支持机型维度的来源</h2>
        <p>机型统计目前只支持<strong>华为鸿蒙 5+</strong>的官方下载安装报表。请在上方“渠道”中选择“华为鸿蒙”。</p>
        <p class="model-constraint">华为安卓 / HarmonyOS 3.1/4.0 及以下的下载报表不支持 groupBy=deviceName。</p>
      </section>

      <section v-else-if="windows.length === 0 || firstSnapshot === null" class="panel model-empty">
        <p class="eyebrow">NO MODEL SNAPSHOT</p>
        <h2>还没有机型快照</h2>
        <p>机型数据是“查询区间内的汇总”，不能从每日数据换算出来。同步脚本拉取官方 groupBy=deviceName 报表后，这里才会出现机型分布。</p>
        <code>pnpm local:seed -- --models</code>
      </section>

      <template v-else>
        <div class="model-meta">
          <span><i class="model-source-dot" />{{ activeSnapshots.map((item) => item.label).join(' + ') }} · {{ activeWindow?.label }}</span>
          <span>{{ formatDateDot(firstSnapshot.from) }} — {{ formatDateDot(firstSnapshot.to) }} <small>UTC</small></span>
          <span>快照于 {{ fullSyncDate(fetchedAt) }} <small>北京时间</small></span>
        </div>
        <p v-if="latestAttempt" class="model-last-attempt">最近一次机型快照尝试：{{ fullSyncDate(latestAttempt) }}（北京时间）</p>

        <div class="model-summary">
          <article class="model-stat model-stat-total">
            <span class="model-stat-label">区间下载合计</span>
            <strong>{{ numberFormat(totals.totalDownloads) }}<small>次</small></strong>
            <span class="model-stat-note">{{ activeDays }} 个 UTC 日汇总</span>
          </article>
          <article class="model-stat">
            <span class="model-stat-label"><i class="metric-dot metric-dot-new" />新下载</span>
            <strong>{{ numberFormat(totals.newDownloads) }}</strong>
            <span class="model-stat-note">含卸载后重新下载</span>
          </article>
          <article class="model-stat">
            <span class="model-stat-label"><i class="metric-dot metric-dot-update" />更新下载</span>
            <strong>{{ numberFormat(totals.updateDownloads) }}</strong>
            <span class="model-stat-note">总下载 − 新下载</span>
          </article>
          <article class="model-stat">
            <span class="model-stat-label">上报下载的机型</span>
            <strong>{{ rows.length }}<small>款</small></strong>
            <span class="model-stat-note">按机型名称分组</span>
          </article>
        </div>

        <div v-if="rows.length === 0" class="panel model-empty model-empty-small">
          <h2>{{ firstSnapshot.rows.length === 0 ? '这个区间没有返回机型行' : '这个区间没有机型产生下载' }}</h2>
          <p v-if="firstSnapshot.rows.length === 0">这表示华为报表在该区间没有给出机型明细，不能直接推断为所有机型下载量为 0。</p>
          <p v-else>官方返回了 {{ firstSnapshot.rows.length }} 款机型行，但下载次数均为 0。这是有报表数据且本期下载为 0，不是缺失。</p>
        </div>

        <div v-else class="model-grid">
          <section class="panel model-panel ranking-panel">
            <header class="model-panel-head">
              <div>
                <p class="eyebrow">TOP MODELS / 机型排行</p>
                <h3>下载最多的 {{ topRows.length }} 款机型</h3>
              </div>
              <span class="model-panel-note">占区间合计</span>
            </header>
            <div class="model-bars">
              <div v-for="(row, index) in topRows" :key="row.deviceName" class="model-bar-row">
                <span class="model-rank">{{ String(index + 1).padStart(2, '0') }}</span>
                <span
                  class="model-name"
                  @mouseenter="showNameTooltip($event, row.deviceName)"
                  @mouseleave="hideNameTooltip"
                >{{ row.deviceName }}</span>
                <span class="model-track" aria-hidden="true"><i :style="{ width: `${(row.totalDownloads / topTotal) * 100}%` }" /></span>
                <span class="model-count">{{ numberFormat(row.totalDownloads) }}</span>
                <span class="model-percent">{{ share(row) }}</span>
              </div>
            </div>
            <p v-if="rows.length > topRows.length" class="model-more">还有 {{ rows.length - topRows.length }} 款机型，完整列表见下方。</p>
          </section>

          <section class="panel model-panel model-table-panel">
            <header class="model-panel-head">
              <div>
                <p class="eyebrow">ALL MODELS / 机型明细</p>
                <h3>全部机型</h3>
              </div>
              <span class="model-panel-note">{{ rows.length }} 款</span>
            </header>
            <div class="model-table-scroll" @scroll.passive="hideNameTooltip">
              <table>
                <thead>
                  <tr>
                    <th scope="col">机型</th>
                    <th scope="col">新下载</th>
                    <th scope="col">更新</th>
                    <th scope="col">合计</th>
                    <th scope="col">占比</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in rows" :key="row.deviceName">
                    <th
                      scope="row"
                      @mouseenter="showNameTooltip($event, row.deviceName)"
                      @mouseleave="hideNameTooltip"
                    >{{ row.deviceName }}</th>
                    <td data-label="新下载">{{ numberFormat(row.newDownloads) }}</td>
                    <td data-label="更新">{{ numberFormat(row.updateDownloads) }}</td>
                    <td data-label="合计"><strong>{{ numberFormat(row.totalDownloads) }}</strong></td>
                    <td data-label="占比">{{ share(row) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </div>

        <div id="notes" class="panel model-notes">
          <p class="eyebrow">ABOUT THE MODEL DATA / 口径</p>
          <h3>机型数据的边界</h3>
          <div class="model-notes-grid">
            <p><strong>不是按日拆分。</strong> 华为鸿蒙报表在 groupBy=deviceName 时只返回查询区间内每款机型的汇总；页面提供已同步区间的快照，不能把机型值分配到某一天。</p>
            <p><strong>只有鸿蒙 5+ 有这项维度。</strong> 华为安卓 / HarmonyOS 3.1/4.0 及以下的下载安装报表只支持 date 分组，无法按机型统计。</p>
            <p><strong>机型名称由官方返回。</strong> 空名称会被归入“（未命名机型）”；机型名里未转义的引号会按原字符保留。曝光、转化率等比率字段不参与跨区间相加。</p>
            <p><strong>仍是下载成功次数。</strong> 不是设备数或用户数。新下载 + 更新下载 = 合计；空机型行不会静默丢弃。</p>
          </div>
        </div>
      </template>
    </template>
    <Teleport to="body">
      <div
        v-if="nameTooltip"
        class="model-name-tooltip"
        role="tooltip"
        :style="{
          left: `${nameTooltip.left}px`,
          top: `${nameTooltip.top}px`,
          maxWidth: `${nameTooltip.maxWidth}px`,
        }"
      >{{ nameTooltip.text }}</div>
    </Teleport>
  </section>
</template>

<style scoped>
.model-view { margin-bottom: 20px; }
.model-intro-panel { min-height: 220px; padding: 32px; }
.model-intro-panel h2, .model-empty h2 { margin: 0 0 11px; font-family: var(--serif); font-size: 30px; font-weight: 500; letter-spacing: -0.025em; }
.model-intro-panel p:not(.eyebrow), .model-empty p { max-width: 650px; margin: 0 0 15px; color: var(--ink-soft); font-size: 13px; line-height: 1.75; }
.model-view-head { display: flex; justify-content: space-between; align-items: flex-end; flex-wrap: wrap; gap: 20px; margin: 8px 0 16px; }
.model-view-head h2 { margin: 0; font-family: var(--serif); font-size: 33px; font-weight: 500; letter-spacing: -0.035em; line-height: 1.1; }
.model-window-picker { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.model-window-buttons { display: inline-flex; gap: 2px; align-items: center; flex-wrap: wrap; padding: 3px; border-radius: 10px; background: #e7eae2; }
.model-window-buttons .preset-button { padding: 6px 11px; font-size: 11px; }
.model-window-buttons .preset-button.active { background: var(--paper-elev); color: var(--ink); box-shadow: 0 1px 5px rgba(30, 43, 33, 0.14); }
.model-alert { margin-bottom: 14px; }
.model-empty { padding: 30px; }
.model-empty code { display: block; padding: 11px 14px; border: 1px solid var(--line); border-radius: 8px; background: var(--paper); color: var(--ink-soft); font-size: 11px; overflow-x: auto; }
.model-constraint { color: var(--muted) !important; font-size: 11px !important; }
.model-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 22px; margin: 0 0 7px; color: var(--ink-soft); font-size: 11px; line-height: 1.6; font-variant-numeric: tabular-nums; }
.model-meta span:first-child { display: inline-flex; align-items: center; gap: 6px; color: var(--forest); font-weight: 600; }
.model-source-dot { width: 6px; height: 6px; border-radius: 50%; display: inline-block; background: var(--forest); }
.model-meta small { color: var(--muted); font-size: 9px; }
.model-last-attempt { margin: 0 0 15px; color: var(--muted); font-size: 10px; }
.model-summary { display: grid; grid-template-columns: 1.4fr 1fr 1fr 1fr; gap: 12px; margin: 0 0 16px; }
.model-stat { display: flex; flex-direction: column; min-height: 125px; padding: 18px 19px 16px; border: 1px solid var(--line); border-radius: 17px; background: var(--paper-elev); }
.model-stat-total { border-color: transparent; background: linear-gradient(125deg, #1e5942, #163e30); color: #f2eee2; box-shadow: 0 12px 25px rgba(22, 60, 43, 0.10); }
.model-stat-label { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 10px; letter-spacing: 0.045em; }
.model-stat-total .model-stat-label { color: #b8cfbd; }
.model-stat strong { margin-top: 14px; color: var(--ink); font-size: clamp(1.65rem, 2.6vw, 2.25rem); font-weight: 600; letter-spacing: -0.05em; line-height: 1; font-variant-numeric: tabular-nums; }
.model-stat-total strong { color: #f7f1e3; }
.model-stat strong small { margin-left: 5px; color: var(--muted); font-size: 10px; font-weight: 500; letter-spacing: 0; }
.model-stat-total strong small { color: #b4ccb9; }
.model-stat-note { margin-top: auto; padding-top: 9px; color: var(--muted); font-size: 9.5px; line-height: 1.5; }
.model-stat-total .model-stat-note { color: #a5bfae; }
.model-grid { display: grid; grid-template-columns: minmax(0, 1.08fr) minmax(0, 0.92fr); align-items: start; gap: 18px; }
.model-panel { min-width: 0; margin-bottom: 16px; padding: 21px 21px 18px; }
.model-panel-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; margin-bottom: 18px; }
.model-panel-head .eyebrow { margin: 0 0 6px; }
.model-panel-head h3 { margin: 0; font-family: var(--serif); font-size: 24px; font-weight: 500; letter-spacing: -0.02em; }
.model-panel-note { margin-top: 19px; color: var(--muted); font-size: 10px; white-space: nowrap; }
.model-bars { display: flex; flex-direction: column; gap: 15px; }
.model-bar-row { display: grid; grid-template-columns: 23px minmax(120px, 1fr) minmax(64px, 160px) 52px 40px; align-items: center; gap: 9px; }
.model-rank { color: var(--muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.model-name { overflow: hidden; color: var(--ink-soft); font-size: 11px; font-weight: 550; text-overflow: ellipsis; white-space: nowrap; cursor: default; }
.model-track { width: 100%; max-width: 160px; height: 7px; overflow: hidden; border-radius: 99px; background: #e9ece5; }
.model-track i { display: block; height: 100%; min-width: 2px; border-radius: 99px; background: linear-gradient(90deg, #7a9e88, #1d5b45); }
.model-count { color: var(--ink); font-size: 12px; font-weight: 650; text-align: right; font-variant-numeric: tabular-nums; }
.model-percent { color: var(--muted); font-size: 10px; text-align: right; font-variant-numeric: tabular-nums; }
.model-more { margin: 17px 0 0; color: var(--muted); font-size: 10px; line-height: 1.6; }
.model-table-scroll { max-height: 379px; overflow: auto; border-top: 1px solid var(--line); scrollbar-color: var(--line-strong) transparent; scrollbar-width: thin; }
.model-table-scroll table { min-width: 390px; }
.model-table-scroll thead th { padding-top: 10px; padding-bottom: 10px; }
.model-table-scroll tbody th { max-width: 148px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: default; }
.model-table-scroll tbody th, .model-table-scroll tbody td { padding-top: 10px; padding-bottom: 10px; }
.model-notes { margin-bottom: 0; padding: 22px 24px 21px; border-color: rgba(187, 190, 175, 0.57); background: #eae7dc; box-shadow: none; }
.model-notes h3 { margin: 0 0 15px; font-family: var(--serif); font-size: 25px; font-weight: 500; letter-spacing: -0.02em; }
.model-notes-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px 28px; }
.model-notes-grid p { margin: 0; color: var(--ink-soft); font-size: 11px; line-height: 1.75; }
.model-notes-grid strong { color: var(--ink); font-weight: 650; }
.model-empty-small { margin-bottom: 16px; }
.model-name-tooltip { position: fixed; z-index: 30; padding: 7px 10px; border-radius: 7px; background: var(--ink); color: #fbf6ea; box-shadow: 0 9px 24px rgba(23, 37, 31, 0.22); font-size: 11px; font-weight: 500; line-height: 1.55; color-scheme: dark; white-space: normal; overflow-wrap: anywhere; pointer-events: none; }
@media (max-width: 1020px) {
  .model-summary { grid-template-columns: 1fr 1fr; }
  .model-grid { grid-template-columns: 1fr; }
  .model-stat { min-height: 110px; }
}
@media (max-width: 640px) {
  .model-view-head { align-items: flex-start; flex-direction: column; gap: 12px; }
  .model-window-picker { align-items: flex-start; flex-direction: column; gap: 7px; width: 100%; }
  .model-window-buttons { width: 100%; }
  .model-window-buttons .preset-button { flex: 1 1 auto; }
  .model-stat { min-height: 106px; padding: 15px 14px 13px; }
  .model-stat strong { font-size: 26px; }
  .model-panel { padding: 18px 14px 15px; }
  .model-notes { padding: 20px 17px; }
  .model-notes-grid { grid-template-columns: 1fr; }
  .model-bar-row {
    grid-template-columns: 22px minmax(0, 1fr) 44px 38px;
    grid-template-areas:
      "rank name count percent"
      ". track track track";
    row-gap: 7px;
  }
  .model-rank { grid-area: rank; align-self: start; padding-top: 1px; }
  .model-name { grid-area: name; overflow: visible; text-overflow: clip; white-space: normal; overflow-wrap: anywhere; line-height: 1.4; }
  .model-track { grid-area: track; max-width: 160px; }
  .model-count { grid-area: count; align-self: baseline; }
  .model-percent { grid-area: percent; align-self: baseline; }
  .model-table-scroll { max-height: 560px; overflow-x: hidden; }
  .model-table-scroll table { display: block; width: 100%; min-width: 0; }
  .model-table-scroll thead { display: none; }
  .model-table-scroll tbody { display: flex; flex-direction: column; gap: 9px; padding: 10px 0 7px; }
  .model-table-scroll tbody tr { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px 10px; padding: 12px 12px 11px; border: 1px solid var(--line); border-radius: 13px; background: rgba(251, 250, 245, 0.55); }
  .model-table-scroll tbody th { grid-column: 1 / -1; max-width: none; overflow: visible; padding: 0 0 8px; border-bottom: 1px solid var(--line); color: var(--ink); font-size: 12px; font-weight: 600; line-height: 1.45; text-align: left; text-overflow: clip; white-space: normal; overflow-wrap: anywhere; }
  .model-table-scroll tbody td { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; padding: 0; border: 0; color: var(--ink-soft); font-size: 12px; text-align: left; }
  .model-table-scroll tbody td::before { content: attr(data-label); color: var(--muted); font-size: 9px; font-weight: 500; letter-spacing: 0.03em; }
  .model-table-scroll tbody td strong { font-size: 14px; line-height: 1.2; }
  .model-panel-head h3 { font-size: 22px; }
  .model-meta { gap: 4px 14px; }
}
</style>
