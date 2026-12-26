import { parseArgs } from 'node:util'
import { buildSyncHeaders } from '../server/auth'
import { APPS_CONFIG } from '../server/config'
import { readAppStoreSnapshot } from '../server/appstore'
import { readGooglePlaySnapshot } from '../server/googleplay'
import {
  buildAppStoreImportPatch,
  buildGooglePlayImportPatch,
  isImportPatchEmpty,
  type ImportRequest,
} from '../server/import'
import type {
  AppStoreListingStats,
  AppStoreResponse,
  AppStoreSnapshot,
  GooglePlayListingStats,
  GooglePlayResponse,
  GooglePlaySnapshot,
} from '../shared/types'
import { FileKV } from './lib/file-kv'

function showHelp(): void {
  console.log([
    '用法：STATS_BASE_URL=https://你的域名 SYNC_HMAC_SECRET=... pnpm local:push -- [选项]',
    '',
    '读取本地 .local/kv.json 的 iOS App Store / Google Play 快照，与云端当前快照比较，',
    '只通过 POST /internal/import 上传新增或变化的数据。',
    '',
    '选项：',
    '  --url <地址>            部署地址；未给时读取 STATS_BASE_URL',
    '  --app <appId>           只处理一个应用',
    '  --listing <listingId>   只处理一个渠道',
    '  --dry-run               只显示将要上传的差异，不发请求',
    '  --help                  显示帮助',
    '',
    '先本地同步，再上传差异，例如：',
    '  pnpm local:seed -- --appstore --googleplay',
    '  pnpm local:push --',
  ].join('\n'))
}

const rawArgs = process.argv.slice(2)
if (rawArgs[0] === '--') rawArgs.shift()
const { values } = parseArgs({
  args: rawArgs,
  options: {
    url: { type: 'string' },
    app: { type: 'string' },
    listing: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
  allowPositionals: false,
})
if (values.help) {
  showHelp()
  process.exit(0)
}

const base = (values.url ?? process.env.STATS_BASE_URL ?? '').replace(/\/+$/, '')
if (base === '') {
  console.error('缺少部署地址：请用 --url 或环境变量 STATS_BASE_URL')
  process.exit(2)
}
const secret = process.env.SYNC_HMAC_SECRET ?? ''
if (secret === '') {
  console.error('缺少环境变量 SYNC_HMAC_SECRET')
  process.exit(2)
}

const selected = APPS_CONFIG.apps.flatMap((app) =>
  app.listings
    .filter((listing) => listing.provider === 'ios-app-store' || listing.provider === 'google-play')
    .filter(() => values.app === undefined || app.id === values.app)
    .filter((listing) => values.listing === undefined || listing.id === values.listing)
    .map((listing) => ({ app, listing })),
)
if (selected.length === 0) {
  console.error('没有匹配的 iOS App Store / Google Play 渠道')
  process.exit(2)
}

interface ErrorBody {
  error?: { code?: string; message?: string }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

async function fetchRemote<T>(appId: string, kind: 'appstore' | 'googleplay'): Promise<T> {
  const response = await fetch(`${base}/api/${kind}?app=${encodeURIComponent(appId)}`)
  const body = await readJson(response)
  if (!response.ok) {
    const error = (body as ErrorBody | null)?.error
    throw new Error(`读取云端快照失败（HTTP ${response.status}）：${error?.message ?? '未知错误'}`)
  }
  return body as T
}

function patchCounts(patch: ImportRequest['patch']): string {
  const parts: string[] = []
  if (patch.days?.length) parts.push(`日报 ${patch.days.length} 条`)
  if (patch.deviceDays?.length) parts.push(`设备 ${patch.deviceDays.length} 条`)
  if (patch.reviews?.length) parts.push(`评论 ${patch.reviews.length} 条`)
  if ('ratings' in patch && patch.ratings?.length) parts.push(`评分 ${patch.ratings.length} 条`)
  if ('reportMonths' in patch && patch.reportMonths?.length) parts.push(`月份 ${patch.reportMonths.length} 个`)
  if ('analyticsProcessedThrough' in patch && patch.analyticsProcessedThrough !== undefined) {
    parts.push(`Analytics 进度 ${patch.analyticsProcessedThrough ?? 'null'}`)
  }
  return parts.join(' · ') || '无数据差异'
}

let failures = 0

for (const { app, listing } of selected) {
  try {
    if (listing.provider === 'ios-app-store') {
      const remoteBody = await fetchRemote<AppStoreResponse>(app.id, 'appstore')
      const remote = remoteBody.listings.find((item) => item.id === listing.id)
      if (remote === undefined) throw new Error('云端响应中没有该 iOS 渠道')
      const local: AppStoreSnapshot = await readAppStoreSnapshot(new FileKV(), listing)
      if (local.lastSuccessAt === null) {
        console.log(`- ${listing.id}: 本地还没有成功快照，请先执行 pnpm local:seed -- --appstore`)
        continue
      }
      if (remote.lastSuccessAt === null || Date.parse(local.lastSuccessAt) <= Date.parse(remote.lastSuccessAt)) {
        console.log(`- ${listing.id}: 本地快照不比云端新，跳过`)
        continue
      }
      const patch = buildAppStoreImportPatch(remote as AppStoreListingStats, local)
      if (isImportPatchEmpty(patch)) {
        console.log(`- ${listing.id}: 没有需要上传的新数据`)
        continue
      }
      const request: ImportRequest = {
        listingId: listing.id,
        dimension: 'appstore',
        baseLastSuccessAt: remote.lastSuccessAt,
        lastSuccessAt: local.lastSuccessAt,
        patch,
      }
      console.log(`→ ${listing.id}: ${patchCounts(patch)}`)
      if (values['dry-run']) {
        console.log('  DRY_RUN：未发送 /internal/import')
        continue
      }
      await postImport(request)
    } else {
      const remoteBody = await fetchRemote<GooglePlayResponse>(app.id, 'googleplay')
      const remote = remoteBody.listings.find((item) => item.id === listing.id)
      if (remote === undefined) throw new Error('云端响应中没有该 Google Play 渠道')
      const local: GooglePlaySnapshot = await readGooglePlaySnapshot(new FileKV(), listing)
      if (local.lastSuccessAt === null) {
        console.log(`- ${listing.id}: 本地还没有成功快照，请先执行 pnpm local:seed -- --googleplay`)
        continue
      }
      if (remote.lastSuccessAt === null || Date.parse(local.lastSuccessAt) <= Date.parse(remote.lastSuccessAt)) {
        console.log(`- ${listing.id}: 本地快照不比云端新，跳过`)
        continue
      }
      const patch = buildGooglePlayImportPatch(remote as GooglePlayListingStats, local)
      if (isImportPatchEmpty(patch)) {
        console.log(`- ${listing.id}: 没有需要上传的新数据`)
        continue
      }
      const request: ImportRequest = {
        listingId: listing.id,
        dimension: 'googleplay',
        baseLastSuccessAt: remote.lastSuccessAt,
        lastSuccessAt: local.lastSuccessAt,
        patch,
      }
      console.log(`→ ${listing.id}: ${patchCounts(patch)}`)
      if (values['dry-run']) {
        console.log('  DRY_RUN：未发送 /internal/import')
        continue
      }
      await postImport(request)
    }
  } catch (error) {
    failures += 1
    console.error(`✗ ${listing.id}: ${error instanceof Error ? error.message : '导入失败'}`)
  }
}

async function postImport(request: ImportRequest): Promise<void> {
  const bodyText = JSON.stringify(request)
  const response = await fetch(`${base}/internal/import`, {
    method: 'POST',
    headers: buildSyncHeaders(secret, bodyText),
    body: bodyText,
  })
  const body = await readJson(response)
  if (!response.ok) {
    const error = (body as ErrorBody | null)?.error
    throw new Error(`导入失败（HTTP ${response.status}）${error?.code === undefined ? '' : ` ${error.code}`}：${error?.message ?? '未知错误'}`)
  }
  console.log(`  ✓ 已导入 ${JSON.stringify(body)}`)
}

if (failures > 0) process.exitCode = 1
