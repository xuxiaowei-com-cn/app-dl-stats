<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type {
  ApiErrorBody,
  GithubListingStats,
  GithubReleaseAsset,
  GithubResponse,
} from '../../shared/types'
import { githubAssetPlatform, githubAssetType, type GithubAssetPlatform } from '../lib/github'

interface AssetRow extends GithubReleaseAsset {
  releaseTag: string
  releaseUrl: string
  releasePublishedAt: string
  sourceId: string
  sourceLabel: string
  platform: GithubAssetPlatform
  assetType: string
}

const PLATFORM_LABELS: Record<GithubAssetPlatform, string> = {
  android: '安卓',
  harmony: '鸿蒙',
  other: '其他',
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

const data = ref<GithubResponse | null>(null)
const loading = ref(false)
const errorMessage = ref('')
const assetPlatform = ref<'all' | GithubAssetPlatform>('all')
const assetSearch = ref('')
let requestSequence = 0

const selectedListings = computed<GithubListingStats[]>(() => {
  const selected = new Set(props.selectedListingIds)
  return (data.value?.listings ?? []).filter((listing) => selected.has(listing.id))
})
const hasData = computed(() => selectedListings.value.some((listing) => listing.lastSuccessAt !== null))
const totalDownloads = computed(() =>
  selectedListings.value.reduce((sum, listing) => sum + (listing.totalDownloads ?? 0), 0),
)
const releaseCount = computed(() =>
  selectedListings.value.reduce((sum, listing) => sum + listing.releaseCount, 0),
)
const assetCount = computed(() =>
  selectedListings.value.reduce((sum, listing) => sum + listing.assetCount, 0),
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
const repository = computed(() => {
  if (selectedListings.value.length !== 1) return null
  return selectedListings.value[0]?.repository ?? null
})
const repositoryUrl = computed(() => selectedListings.value[0]?.repositoryUrl ?? null)

const assetRows = computed<AssetRow[]>(() => {
  const rows: AssetRow[] = []
  for (const listing of selectedListings.value) {
    for (const release of listing.releases) {
      for (const asset of release.assets) {
        rows.push({
          ...asset,
          releaseTag: release.tagName,
          releaseUrl: release.htmlUrl,
          releasePublishedAt: release.publishedAt,
          sourceId: listing.id,
          sourceLabel: listing.label,
          platform: githubAssetPlatform(asset.name),
          assetType: githubAssetType(asset.name),
        })
      }
    }
  }
  return rows.sort(
    (left, right) =>
      right.downloadCount - left.downloadCount || left.name.localeCompare(right.name),
  )
})

const platformSummaries = computed(() => {
  const byPlatform = new Map<GithubAssetPlatform, {
    platform: GithubAssetPlatform
    label: string
    total: number
    count: number
    types: Record<string, number>
  }>()
  for (const row of assetRows.value) {
    const current = byPlatform.get(row.platform) ?? {
      platform: row.platform, label: PLATFORM_LABELS[row.platform], total: 0, count: 0, types: {},
    }
    current.total += row.downloadCount
    current.count += 1
    current.types[row.assetType] = (current.types[row.assetType] ?? 0) + 1
    byPlatform.set(row.platform, current)
  }
  const order: GithubAssetPlatform[] = ['android', 'harmony', 'other']
  return [...byPlatform.values()]
    .sort((left, right) => order.indexOf(left.platform) - order.indexOf(right.platform))
    .map((item) => ({
      ...item,
      breakdown: Object.entries(item.types)
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .map(([type, count]) => `${type} ${count}`)
        .join(' · '),
    }))
})
const platformFilteredTotal = computed(() => {
  return platformSummaries.value.reduce((sum, item) => sum + item.total, 0)
})
const filteredAssets = computed(() => {
  const term = assetSearch.value.trim().toLowerCase()
  return assetRows.value.filter((row) => {
    if (assetPlatform.value !== 'all' && row.platform !== assetPlatform.value) return false
    if (term !== '' && !row.name.toLowerCase().includes(term)) return false
    return true
  })
})
const releaseRows = computed(() => {
  return selectedListings.value
    .flatMap((listing) =>
      listing.releases.map((release) => ({
        id: `${listing.id}:${release.id}`,
        tagName: release.tagName,
        name: release.name,
        htmlUrl: release.htmlUrl,
        publishedAt: release.publishedAt,
        prerelease: release.prerelease,
        sourceLabel: listing.label,
        assetCount: release.assets.length,
        downloads: release.assets.reduce((sum, asset) => sum + asset.downloadCount, 0),
      })),
    )
    .sort((left, right) => right.downloads - left.downloads || right.publishedAt.localeCompare(left.publishedAt))
})
const topReleases = computed(() => releaseRows.value.slice(0, 10))
const maxReleaseDownloads = computed(() => Math.max(topReleases.value[0]?.downloads ?? 0, 1))

const observationRows = computed(() => {
  const byDate = new Map<string, { date: string; observedAt: string; totalDownloads: number }>()
  for (const listing of selectedListings.value) {
    for (const observation of listing.observations) {
      const current = byDate.get(observation.date)
      if (current === undefined) {
        byDate.set(observation.date, { ...observation })
      } else {
        current.totalDownloads += observation.totalDownloads
        if (observation.observedAt > current.observedAt) current.observedAt = observation.observedAt
      }
    }
  }
  return [...byDate.values()].sort((left, right) => right.date.localeCompare(left.date))
})
const latestObservation = computed(() => observationRows.value[0] ?? null)

function numberFormat(value: number): string {
  return new Intl.NumberFormat('zh-CN').format(value)
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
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

async function loadGithub(): Promise<void> {
  const current = ++requestSequence
  loading.value = true
  emit('loading', true)
  errorMessage.value = ''
  try {
    const response = await fetch(`/api/github?app=${encodeURIComponent(props.appId)}`, {
      headers: { Accept: 'application/json' },
    })
    let body: unknown = null
    try { body = await response.json() } catch { /* 非 JSON 错误页在下面统一处理 */ }
    if (!response.ok) {
      const message = (body as ApiErrorBody | null)?.error?.message
      throw new Error(message ?? `请求失败（HTTP ${response.status}）`)
    }
    if (current !== requestSequence) return
    data.value = body as GithubResponse
    emit('sync', lastSuccessAt.value)
    emit('syncTimes', Object.fromEntries(
      data.value.listings.map((listing) => [listing.id, listing.lastSuccessAt]),
    ))
  } catch (error) {
    if (current !== requestSequence) return
    errorMessage.value = error instanceof Error ? error.message : '读取 GitHub 产物数据失败'
  } finally {
    if (current === requestSequence) {
      loading.value = false
      emit('loading', false)
    }
  }
}

watch(() => props.appId, () => {
  data.value = null
  assetPlatform.value = 'all'
  assetSearch.value = ''
  emit('syncTimes', {})
  void loadGithub()
}, { immediate: true })
watch(totalDownloads, () => { emit('sync', lastSuccessAt.value) })

defineExpose({ refresh: loadGithub })
</script>

<template>
  <section class="github-view" :class="{ 'is-loading': loading && data !== null }" :aria-busy="loading">
    <div v-if="data === null && loading" class="panel github-empty">
      <p class="eyebrow">GITHUB RELEASES / 产物</p>
      <h2>正在读取 GitHub 产物快照…</h2>
      <p>正在从 ESA KV 加载 Release 和产物的累计下载次数。</p>
    </div>
    <div v-else-if="errorMessage && data === null" class="panel github-empty">
      <p class="eyebrow">GITHUB RELEASES / 产物</p>
      <h2>GitHub 产物数据暂时不可用</h2>
      <p>{{ errorMessage }}</p>
      <button type="button" class="button-primary" @click="loadGithub">重新加载</button>
    </div>

    <template v-else-if="data !== null">
      <header class="github-head">
        <div>
          <p class="eyebrow">GITHUB RELEASES / 产物下载</p>
          <h2>GitHub 产物下载</h2>
        </div>
        <a v-if="repositoryUrl" class="repo-link" :href="repositoryUrl" target="_blank" rel="noopener noreferrer">
          {{ repository }} <span aria-hidden="true">↗</span>
        </a>
      </header>

      <div v-if="recentIssues.length > 0" class="alert-banner warning" role="status">
        <strong>GitHub 产物最近一次同步未成功</strong>
        <span>{{ recentIssues.map((item) => `${item.label}：${item.lastError?.message ?? '同步失败'}`).join('；') }}。这里显示最近一次成功保存的快照。</span>
      </div>

      <section v-if="selectedListings.length === 0" class="panel github-empty">
        <p class="eyebrow">NO SOURCE SELECTED</p>
        <h2>请选择 GitHub Releases 来源</h2>
        <p>在上方“渠道”中选择 GitHub Releases，查看该仓库的 Release 和产物下载量。</p>
      </section>

      <section v-else-if="!hasData" class="panel github-empty">
        <p class="eyebrow">NO GITHUB SNAPSHOT</p>
        <h2>还没有 GitHub 产物快照</h2>
        <p>需要先从 GitHub Releases API 拉取一次产物累计下载次数并保存到 KV。GitHub 不提供官方按日历史，接入后每次同步会保存累计快照。</p>
        <code>pnpm sync:trigger -- --dimension github --listing forum-dock-github-releases</code>
      </section>

      <template v-else>
        <div class="github-meta">
          <span><i class="github-dot" />{{ selectedListings.map((listing) => listing.label).join(' + ') }}</span>
          <span v-if="latestObservation">{{ formatDateDot(latestObservation.date) }} 的最新快照</span>
          <span>最后同步 {{ fullSyncDate(lastSuccessAt) }} <small>北京时间</small></span>
        </div>

        <article class="github-hero">
          <div class="github-hero-main">
            <p>累计产物下载 <small>自产物上传以来 · GitHub 官方计数</small></p>
            <strong>{{ numberFormat(totalDownloads) }}<span>次</span></strong>
          </div>
          <div class="github-hero-stats">
            <div><strong>{{ numberFormat(releaseCount) }}</strong><span>Releases</span></div>
            <div><strong>{{ numberFormat(assetCount) }}</strong><span>产物文件</span></div>
            <div><strong>{{ platformSummaries.filter((item) => item.platform !== 'other').length }}</strong><span>应用平台</span></div>
          </div>
        </article>

        <p class="github-disclaimer">
          GitHub 的 <code>download_count</code> 是每个产物自上传以来的累计下载次数，<strong>不区分新下载和更新，也不提供官方按日历史</strong>。因此这里展示的是最新累计快照；接入后的每次同步会保存累计值，供以后观察趋势。它不能直接和华为的“下载成功次数”相加或等同。
        </p>

        <div class="github-grid">
          <section class="panel github-panel release-panel">
            <header class="panel-head">
              <div>
                <p class="eyebrow">TOP RELEASES / 版本</p>
                <h2>下载最多的 Release</h2>
              </div>
              <span class="github-panel-note">累计产物下载</span>
            </header>
            <div class="release-rows">
              <a
                v-for="(release, index) in topReleases"
                :key="release.id"
                class="release-row"
                :href="release.htmlUrl"
                target="_blank"
                rel="noopener noreferrer"
              >
                <span class="release-rank">{{ String(index + 1).padStart(2, '0') }}</span>
                <span class="release-name">
                  <strong>{{ release.tagName }}</strong>
                  <small>{{ formatDateDot(release.publishedAt.slice(0, 10)) }} · {{ release.assetCount }} 个产物<span v-if="release.prerelease"> · Pre-release</span></small>
                </span>
                <span class="release-track" aria-hidden="true"><i :style="{ width: `${(release.downloads / maxReleaseDownloads) * 100}%` }" /></span>
                <strong class="release-count">{{ numberFormat(release.downloads) }}</strong>
              </a>
            </div>
            <p v-if="releaseRows.length > topReleases.length" class="github-panel-note gh-more">另有 {{ releaseRows.length - topReleases.length }} 个 Release，完整产物见下方明细。</p>
          </section>

          <section class="panel github-panel type-panel">
            <header class="panel-head">
              <div>
                <p class="eyebrow">ASSET PLATFORMS / 构成</p>
                <h2>产物平台</h2>
              </div>
              <span class="github-panel-note">安卓 / 鸿蒙</span>
            </header>
            <div class="type-rows">
              <div v-for="platform in platformSummaries" :key="platform.platform" class="type-row">
                <span class="type-badge">{{ platform.label }}</span>
                <span class="type-name">{{ platform.breakdown }}</span>
                <span class="type-track" aria-hidden="true"><i :style="{ width: `${platformFilteredTotal > 0 ? (platform.total / platformFilteredTotal) * 100 : 0}%` }" /></span>
                <strong>{{ numberFormat(platform.total) }}</strong>
              </div>
            </div>
            <p class="github-panel-note gh-more">APK、AAB 计入安卓；HAP、APP（含 .app.zip）计入鸿蒙；未识别的安装工具等归入其他。</p>
          </section>
        </div>

        <section class="panel asset-panel">
          <header class="panel-head asset-panel-head">
            <div>
              <p class="eyebrow">ASSET LEDGER / 产物明细</p>
              <h2>全部下载产物</h2>
            </div>
            <div class="asset-filters">
              <div class="asset-type-buttons" role="group" aria-label="按产物平台筛选">
                <button
                  type="button"
                  class="type-filter"
                  :class="{ active: assetPlatform === 'all' }"
                  :aria-pressed="assetPlatform === 'all'"
                  @click="assetPlatform = 'all'"
                >全部</button>
                <button
                  v-for="summary in platformSummaries"
                  :key="summary.platform"
                  type="button"
                  class="type-filter"
                  :class="{ active: assetPlatform === summary.platform }"
                  :aria-pressed="assetPlatform === summary.platform"
                  @click="assetPlatform = summary.platform"
                >{{ summary.label }} <small>{{ summary.count }}</small></button>
              </div>
              <label class="asset-search">
                <span class="sr-only">按产物名搜索</span>
                <input v-model="assetSearch" type="search" placeholder="搜索产物名…" />
              </label>
            </div>
          </header>
          <div class="asset-table-scroll">
            <table class="asset-table">
              <thead>
                <tr>
                  <th scope="col">产物</th>
                  <th scope="col">版本</th>
                  <th scope="col">类型</th>
                  <th scope="col">大小</th>
                  <th scope="col" class="asset-count-head">下载次数</th>
                  <th scope="col" class="asset-download-head">下载</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="asset in filteredAssets" :key="`${asset.sourceId}:${asset.id}`">
                  <th scope="row" :title="asset.name">
                    <a
                      class="asset-name-link"
                      :href="asset.browserDownloadUrl"
                      target="_blank"
                      rel="noopener noreferrer"
                    >{{ asset.name }}</a>
                  </th>
                  <td data-label="版本"><a :href="asset.releaseUrl" target="_blank" rel="noopener noreferrer">{{ asset.releaseTag }}</a></td>
                  <td data-label="类型"><span class="type-chip">{{ asset.assetType }}</span></td>
                  <td data-label="大小">{{ formatBytes(asset.size) }}</td>
                  <td class="asset-count" data-label="下载次数"><strong>{{ numberFormat(asset.downloadCount) }}</strong></td>
                  <td class="asset-download">
                    <a
                      class="asset-download-link"
                      :href="asset.browserDownloadUrl"
                      target="_blank"
                      rel="noopener noreferrer"
                      :aria-label="`下载 ${asset.name}`"
                    >下载 <span aria-hidden="true">↓</span></a>
                  </td>
                </tr>
              </tbody>
            </table>
            <p v-if="filteredAssets.length === 0" class="asset-empty">没有匹配的产物。尝试清空搜索条件或切换平台。</p>
          </div>
          <p class="panel-foot">显示 {{ filteredAssets.length }} / {{ assetRows.length }} 个产物 · 按累计下载次数排序 · 数据为最新快照</p>
        </section>

        <div class="github-lower-grid">
          <section class="panel github-notes-panel" id="notes">
            <p class="eyebrow">READ THE NUMBERS / 口径</p>
            <h2>GitHub 数字怎么读</h2>
            <ul class="github-notes">
              <li><strong>累计产物下载</strong><span>所有非草稿 Release 的产物 <code>download_count</code> 之和，包含重复下载、脚本下载和不同文件类型。不是去重用户数，也不代表安装量。</span></li>
              <li><strong>没有官方按日历史</strong><span>GitHub 只给当前累计值。系统从接入后的每次同步保存累计快照；本次是首次快照，因此暂时只有累计快照，没有可回填的历史日增量。</span></li>
              <li><strong>不区分新下载 / 更新</strong><span>因此 GitHub Releases 数据单独放在此视图，不参与华为的“新下载 + 更新下载”口径，也不与华为统计直接相加。</span></li>
              <li><strong>平台归类</strong><span><code>.apk</code>、<code>.aab</code> 属于安卓；<code>.hap</code>、<code>.app</code>（含 <code>.app.zip</code>）属于鸿蒙。其他文件（例如 hap_installer 工具压缩包）单列为“其他”。</span></li>
              <li><strong>统计起点与数量</strong><span>当前统计起点为 {{ selectedListings.map((listing) => formatDateDot(listing.statsFrom)).join(' / ') }}。累计值是各产物上传以来的全部下载，无法按起始日重新切割。</span></li>
              <li><strong>数据源</strong><span>GitHub REST API <code>/repos/{owner}/{repo}/releases</code>，包含正常与预发布版本，排除草稿。只拉取公开 Release 元数据，不下载任何产物文件。</span></li>
            </ul>
          </section>
          <section class="panel github-history-panel">
            <header class="panel-head">
              <div>
                <p class="eyebrow">SNAPSHOT LOG / 观测</p>
                <h2>累计快照记录</h2>
              </div>
            </header>
            <div class="history-list">
              <div v-for="(observation, index) in observationRows.slice(0, 12)" :key="observation.date" class="history-row">
                <span>{{ observation.date }}</span>
                <strong>{{ numberFormat(observation.totalDownloads) }}</strong>
                <small v-if="observationRows[index + 1]">
                  +{{ numberFormat(Math.max(0, observation.totalDownloads - (observationRows[index + 1]?.totalDownloads ?? 0))) }}
                </small>
                <small v-else>首次快照</small>
              </div>
            </div>
            <p v-if="observationRows.length === 1" class="github-panel-note gh-more">首次快照只记录当前累计值；从下一次同步开始，可以观察累计值的变化。</p>
            <p v-else-if="observationRows.length > 12" class="github-panel-note gh-more">仅显示最近 12 条快照记录。</p>
          </section>
        </div>
      </template>
    </template>
  </section>
</template>

<style scoped>
.github-view { margin-bottom: 20px; }
.github-head { display: flex; align-items: flex-end; justify-content: space-between; flex-wrap: wrap; gap: 16px; margin: 8px 0 16px; }
.github-head h2 { margin: 0; font-family: var(--serif); font-size: 33px; font-weight: 500; letter-spacing: -0.035em; line-height: 1.1; }
.github-empty { padding: 30px; }
.github-empty h2 { margin: 0 0 11px; font-family: var(--serif); font-size: 30px; font-weight: 500; letter-spacing: -0.025em; }
.github-empty p:not(.eyebrow) { max-width: 650px; margin: 0 0 15px; color: var(--ink-soft); font-size: 13px; line-height: 1.75; }
.github-empty code { display: block; padding: 11px 14px; overflow-x: auto; border: 1px solid var(--line); border-radius: 8px; background: var(--paper); color: var(--ink-soft); font-size: 11px; }
.github-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 22px; margin: 0 0 14px; color: var(--ink-soft); font-size: 11px; line-height: 1.6; font-variant-numeric: tabular-nums; }
.github-meta > span:first-child { display: inline-flex; align-items: center; gap: 6px; color: var(--forest); font-weight: 600; }
.github-meta small { color: var(--muted); font-size: 9px; }
.github-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--ink); }
.github-hero { display: flex; align-items: center; justify-content: space-between; gap: 20px; flex-wrap: wrap; margin-bottom: 13px; padding: 24px 27px; border-radius: 22px; background: linear-gradient(127deg, #202b27, #121b17); color: #f2eee2; box-shadow: 0 14px 32px rgba(22, 34, 28, 0.12); }
.github-hero-main p { margin: 0 0 14px; color: #cbd5ca; font-size: 12px; }
.github-hero-main p small { margin-left: 9px; padding-left: 9px; border-left: 1px solid rgba(255,255,255,.2); color: #8fa196; font-size: 10px; }
.github-hero-main strong { display: flex; align-items: flex-start; font-size: clamp(3rem, 5.2vw, 4.8rem); font-weight: 600; line-height: .95; letter-spacing: -.06em; font-variant-numeric: tabular-nums; }
.github-hero-main strong span { margin: .65em 0 0 8px; color: #b0c4b6; font-size: 12px; font-weight: 500; letter-spacing: 0; }
.github-hero-stats { display: flex; align-items: stretch; gap: 26px; }
.github-hero-stats div { display: flex; min-width: 64px; flex-direction: column; gap: 7px; }
.github-hero-stats strong { color: #f2eee2; font-size: 26px; font-weight: 500; line-height: 1; font-variant-numeric: tabular-nums; }
.github-hero-stats span { color: #a4b6a9; font-size: 10px; }
.github-disclaimer { margin: 0 0 17px; padding: 11px 15px; border-left: 3px solid var(--gold); border-radius: 3px 9px 9px 3px; background: #f4ead8; color: var(--ink-soft); font-size: 11px; line-height: 1.7; }
.github-disclaimer code, .github-notes code { font-size: 10px; }
.github-disclaimer strong { color: #7f5b27; font-weight: 650; }
.github-grid { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(280px, 0.65fr); gap: 18px; align-items: start; }
.github-panel { min-width: 0; margin-bottom: 16px; padding: 21px 21px 18px; }
.github-panel .panel-head { margin-bottom: 15px; }
.github-panel-note { margin-top: 17px; color: var(--muted); font-size: 10px; white-space: nowrap; }
.gh-more { display: block; margin: 16px 0 0; white-space: normal; line-height: 1.65; }
.release-rows { display: flex; flex-direction: column; gap: 0; }
.release-row { display: grid; grid-template-columns: 24px minmax(130px, 1.25fr) minmax(50px, 1.6fr) 45px; align-items: center; gap: 10px; padding: 11px 0; border-bottom: 1px solid rgba(217, 222, 217, 0.72); text-decoration: none; color: inherit; }
.release-row:last-child { border-bottom: 0; }
.release-row:hover .release-name strong { color: var(--forest); }
.release-rank { color: var(--muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.release-name { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.release-name strong { font-size: 12px; font-weight: 650; }
.release-name small { color: var(--muted); font-size: 9.5px; white-space: nowrap; }
.release-track, .type-track { display: block; height: 5px; overflow: hidden; border-radius: 99px; background: #e8ebe4; }
.release-track i, .type-track i { display: block; height: 100%; min-width: 2px; border-radius: inherit; background: linear-gradient(90deg, #9aaea0, #24372c); }
.release-count { color: var(--ink); font-size: 14px; font-weight: 650; text-align: right; font-variant-numeric: tabular-nums; }
.type-rows { display: flex; flex-direction: column; gap: 17px; }
.type-row { display: grid; grid-template-columns: 37px 1fr 27px; align-items: center; column-gap: 8px; row-gap: 6px; }
.type-badge { display: inline-grid; grid-row: span 2; place-items: center; width: 34px; height: 34px; border: 1px solid var(--line); border-radius: 9px; color: var(--ink-soft); font-size: 9px; font-weight: 650; letter-spacing: .03em; }
.type-name { color: var(--muted); font-size: 10px; }
.type-track { grid-column: 2; height: 5px; }
.type-row > strong { grid-column: 3; grid-row: 1 / span 2; font-size: 13px; font-weight: 650; text-align: right; font-variant-numeric: tabular-nums; }
.asset-panel { margin-bottom: 16px; padding-bottom: 15px; }
.asset-panel-head { align-items: flex-start; margin-bottom: 14px; }
.asset-filters { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; justify-content: flex-end; }
.asset-type-buttons { display: inline-flex; gap: 2px; flex-wrap: wrap; padding: 3px; border-radius: 9px; background: #e8ebe4; }
.type-filter { padding: 5px 8px; border: 0; border-radius: 6px; background: transparent; color: var(--ink-soft); font-size: 10px; }
.type-filter small { color: var(--muted); font-size: 8px; }
.type-filter.active { background: var(--paper-elev); color: var(--ink); box-shadow: 0 1px 4px rgba(28, 47, 34, 0.12); font-weight: 600; }
.asset-search input { width: 132px; height: 29px; padding: 5px 8px; border: 1px solid var(--line); border-radius: 7px; background: transparent; color: var(--ink); font-size: 10px; }
.asset-table-scroll { max-height: 401px; overflow: auto; border-top: 1px solid var(--line); scrollbar-color: var(--line-strong) transparent; scrollbar-width: thin; }
.asset-table { min-width: 660px; }
.asset-table th, .asset-table td { padding-top: 10px; padding-bottom: 10px; }
.asset-table thead th { padding-top: 10px; }
.asset-table tbody th { max-width: 285px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; font-weight: 500; text-align: left; }
.asset-name-link { display: block; overflow: hidden; color: inherit; text-decoration: none; text-overflow: ellipsis; white-space: nowrap; }
.asset-name-link:hover { color: var(--forest); text-decoration: underline; text-underline-offset: 3px; }
.asset-table td { color: var(--ink-soft); font-size: 10px; }
.asset-table td a { color: var(--ink-soft); text-decoration: none; font-weight: 600; }
.asset-table td a:hover { color: var(--forest); text-decoration: underline; text-underline-offset: 3px; }
.asset-count-head { text-align: right !important; }
.asset-download-head { text-align: right !important; }
.asset-count strong { color: var(--ink) !important; font-size: 12px; }
.asset-download { text-align: right !important; white-space: nowrap; }
.asset-table tbody td .asset-download-link { display: inline-flex; align-items: center; gap: 2px; color: var(--forest); font-weight: 650; text-decoration: none; }
.asset-table tbody td .asset-download-link:hover { text-decoration: underline; text-underline-offset: 3px; }
.type-chip { display: inline-block; padding: 2px 5px; border: 1px solid var(--line); border-radius: 5px; color: var(--muted); font-size: 8px; font-weight: 650; }
.asset-empty { margin: 0; padding: 32px 10px; color: var(--muted); font-size: 12px; text-align: center; }
.github-lower-grid { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(270px, .7fr); gap: 18px; align-items: start; }
.github-notes-panel { margin-bottom: 20px; padding: 22px 24px; border-color: rgba(190, 190, 173, .58); background: #eae7dc; box-shadow: none; }
.github-notes-panel h2 { margin: 0 0 15px; font-family: var(--serif); font-size: 25px; font-weight: 500; letter-spacing: -.02em; }
.github-notes { display: flex; flex-direction: column; gap: 11px; margin: 0; padding: 0; list-style: none; }
.github-notes li { display: grid; grid-template-columns: 100px 1fr; gap: 13px; font-size: 11px; line-height: 1.75; color: var(--ink-soft); }
.github-notes strong { color: var(--ink); font-weight: 650; }
.github-history-panel { padding: 21px 20px 17px; }
.github-history-panel .panel-head { margin-bottom: 10px; }
.history-list { margin: 0 -3px; }
.history-row { display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 10px; padding: 9px 3px; border-bottom: 1px solid var(--line); color: var(--ink-soft); font-size: 11px; font-variant-numeric: tabular-nums; }
.history-row:last-child { border-bottom: 0; }
.history-row strong { color: var(--ink); font-size: 12px; }
.history-row small { min-width: 60px; color: var(--muted); font-size: 9px; text-align: right; }
@media (max-width: 1020px) {
  .github-grid, .github-lower-grid { grid-template-columns: 1fr; }
  .github-notes-panel { margin-bottom: 0; }
}
@media (max-width: 720px) {
  .github-head { align-items: flex-start; flex-direction: column; gap: 9px; }
  .github-head h2 { font-size: 27px; }
  .github-hero { padding: 20px 19px; }
  .github-hero-stats { width: 100%; justify-content: space-between; gap: 10px; }
  .github-hero-stats strong { font-size: 22px; }
  .github-panel { padding: 18px 14px 15px; }
  .release-row { grid-template-columns: 21px minmax(105px, 1.15fr) minmax(38px, .8fr) 38px; gap: 7px; }
  .release-name strong { font-size: 11px; }
  .release-name small { font-size: 8px; }
  .asset-panel { padding-left: 14px; padding-right: 14px; }
  .asset-panel-head { flex-direction: column; }
  .asset-filters { width: 100%; justify-content: flex-start; }
  .asset-search { width: 100%; }
  .asset-search input { width: 100%; }
  .asset-table-scroll { max-height: 560px; overflow-x: hidden; }
  .asset-table { display: block; width: 100%; min-width: 0; }
  .asset-table thead { display: none; }
  .asset-table tbody { display: flex; flex-direction: column; gap: 9px; padding: 10px 0 7px; }
  .asset-table tbody tr { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px 10px; padding: 12px 11px 11px; border: 1px solid var(--line); border-radius: 13px; background: rgba(251, 250, 245, 0.55); }
  .asset-table tbody th { grid-column: 1 / -1; max-width: none; overflow: visible; padding: 0 0 8px; border-bottom: 1px solid var(--line); color: var(--ink); font-size: 10.5px; font-weight: 600; line-height: 1.5; text-align: left; text-overflow: clip; white-space: normal; overflow-wrap: anywhere; }
  .asset-table tbody td { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; padding: 0; border: 0; color: var(--ink-soft); font-size: 11px; text-align: left; }
  .asset-table tbody td::before { content: attr(data-label); color: var(--muted); font-size: 9px; font-weight: 500; letter-spacing: 0.03em; }
  .asset-count { text-align: left !important; }
  .asset-count strong { font-size: 14px !important; }
  .asset-table tbody td.asset-download { grid-column: 1 / -1; flex-direction: row; align-items: center; gap: 4px; padding-top: 8px; border-top: 1px solid var(--line); }
  .asset-table tbody td.asset-download::before { content: none; }
  .github-notes-panel { padding: 20px 17px; }
  .github-notes li { grid-template-columns: 1fr; gap: 2px; }
  .github-meta { gap: 4px 14px; }
}
</style>
