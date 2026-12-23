import { parseArgs } from 'node:util'
import { buildSyncHeaders } from '../server/auth'
import { APPS_CONFIG, findListing } from '../server/config'
import { normalizeYmd, splitInclusiveRanges } from '../shared/dates'

function showHelp(): void {
  console.log([
    '用法：STATS_BASE_URL=https://你的域名 SYNC_HMAC_SECRET=... pnpm sync:trigger -- [选项]',
    '',
    '调用已部署的 /internal/sync。HMAC 密钥只从环境变量读取，不放进 URL。',
    '',
    '选项：',
    '  --url <地址>              部署地址；未给时读取 STATS_BASE_URL',
    '  --app <appId>             只同步一个应用（可省略，只有单应用时可自动推断）',
    '  --listing <listingId>     只同步一个渠道（可省略）',
    '  --from <YYYY-MM-DD>       日期同步开始日（UTC，含）；必须与 --to 同时给',
    '  --to <YYYY-MM-DD>         日期同步结束日（UTC，含）',
    '  --dimension <date|model|comments|googleplay|appstore|github|gitcode>  统计维度，默认 date',
    '  --window <周期>           机型维度：7d / 30d / 90d / 365d / all（默认 30d）',
    '  --no-wait                 接受 202 后立即返回，不等待后台完成（大范围回填时不要用）',
    '',
    '日期范围超过 180 天时会自动拆成 180 天以内逐段执行；每段等待上一段写完后继续。',
    '机型快照的区间由服务器按每日数据的最新日期计算；建议依次同步 7d、30d、90d、365d、all。',
    'GitHub 产物同步：--dimension github，不需要 from/to/window。',
    'GitCode 仓库统计：--dimension gitcode，不需要 from/to/window。',
    '华为评论同步：--dimension comments，不需要 from/to/window。',
    'Google Play 数据同步：--dimension googleplay，不需要 from/to/window。',
    'iOS App Store 数据同步：--dimension appstore [--from/--to]，不传日期时默认最近 7 天。',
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
    from: { type: 'string' },
    to: { type: 'string' },
    dimension: { type: 'string' },
    window: { type: 'string' },
    'no-wait': { type: 'boolean', default: false },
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
const dimension: 'date' | 'model' | 'comments' | 'googleplay' | 'appstore' | 'github' | 'gitcode' =
  values.dimension === 'model'
    ? 'model'
    : values.dimension === 'comments'
      ? 'comments'
      : values.dimension === 'googleplay'
        ? 'googleplay'
      : values.dimension === 'appstore'
        ? 'appstore'
    : values.dimension === 'github'
      ? 'github'
      : values.dimension === 'gitcode'
        ? 'gitcode'
        : 'date'
if (
  values.dimension !== undefined &&
  values.dimension !== 'date' &&
  values.dimension !== 'model' &&
  values.dimension !== 'comments' &&
    values.dimension !== 'googleplay' &&
    values.dimension !== 'appstore' &&
  values.dimension !== 'github' &&
  values.dimension !== 'gitcode'
) {
  console.error('--dimension 只支持 date、model、comments、googleplay、appstore、github 或 gitcode')
  process.exit(2)
}
const noWait = values['no-wait'] === true

if (dimension === 'model' && (values.from !== undefined || values.to !== undefined)) {
  console.error('机型维度使用固定窗口，不能和 --from/--to 同时使用')
  process.exit(2)
}
if ((dimension === 'date' || dimension === 'appstore') && values.window !== undefined) {
  console.error('按日同步和 iOS App Store 同步不使用 --window')
  process.exit(2)
}
if (dimension === 'github' && (values.from !== undefined || values.to !== undefined || values.window !== undefined)) {
  console.error('GitHub 产物同步不接受 --from/--to/--window')
  process.exit(2)
}
if (dimension === 'gitcode' && (values.from !== undefined || values.to !== undefined || values.window !== undefined)) {
  console.error('GitCode 统计不接受 --from/--to/--window')
  process.exit(2)
}
if (dimension === 'comments' && (values.from !== undefined || values.to !== undefined || values.window !== undefined)) {
  console.error('华为评论同步不接受 --from/--to/--window')
  process.exit(2)
}
if (dimension === 'googleplay' && (values.from !== undefined || values.to !== undefined || values.window !== undefined)) {
  console.error('Google Play 同步不接受 --from/--to/--window')
  process.exit(2)
}

let appId = values.app
if (appId === undefined) {
  if (values.listing !== undefined) {
    const listing = findListing(values.listing)
    appId = APPS_CONFIG.apps.find((app) => app.listings.some((item) => item.id === listing?.id))?.id
  } else if (APPS_CONFIG.apps.length === 1) {
    appId = APPS_CONFIG.apps[0]?.id
  }
}
if (appId === undefined) {
  console.error('等待后台完成时需要知道 APP：请传 --app 或 --listing（或项目里只配置了一个 APP）')
  process.exit(2)
}
const resolvedAppId: string = appId

interface ApiReply {
  accepted?: boolean
  startedAt?: string
  ok?: boolean
  error?: { code: string; message: string }
  results?: Array<{ ok: boolean; listingId?: string; message?: string }>
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function readJson(response: Response): Promise<ApiReply> {
  let body: unknown = null
  try { body = await response.json() } catch { /* 非 JSON 由调用方处理 */ }
  return (body ?? {}) as ApiReply
}

async function postSync(payload: Record<string, string>): Promise<ApiReply> {
  const bodyText = JSON.stringify(payload)
  let response: Response
  try {
    response = await fetch(`${base}/internal/sync`, {
      method: 'POST',
      headers: buildSyncHeaders(secret, bodyText),
      body: bodyText,
    })
  } catch {
    throw new Error('请求同步入口失败：网络错误或超时')
  }
  const result = await readJson(response)
  if (!response.ok) {
    throw new Error(`同步入口返回 HTTP ${response.status}：${result.error?.message ?? '未知错误'}`)
  }
  if (response.status !== 202 && result.results !== undefined) {
    const failed = result.results.filter((item) => item.ok === false)
    if (failed.length > 0) throw new Error(failed.map((item) => item.message ?? '同步失败').join('；'))
  }
  console.log(`  请求已接受（HTTP ${response.status}）${response.status === 202 ? '，后台执行中…' : ''}`)
  return result
}

async function waitForCompletion(args: {
  appId: string
  listingId?: string
  dimension: 'date' | 'model' | 'comments' | 'googleplay' | 'appstore' | 'github' | 'gitcode'
  startedAt: string
}): Promise<void> {
  const intervalMs = 2000
  const deadline = Date.now() + 7 * 60 * 1000
  let lastPrinted = ''
  while (Date.now() < deadline) {
    await sleep(intervalMs)
    const path = args.dimension === 'model'
      ? `/api/models?app=${encodeURIComponent(args.appId)}`
      : args.dimension === 'github'
        ? `/api/github?app=${encodeURIComponent(args.appId)}`
        : args.dimension === 'gitcode'
          ? `/api/gitcode?app=${encodeURIComponent(args.appId)}`
          : args.dimension === 'comments'
            ? `/api/comments?app=${encodeURIComponent(args.appId)}`
            : args.dimension === 'googleplay'
              ? `/api/googleplay?app=${encodeURIComponent(args.appId)}`
            : args.dimension === 'appstore'
              ? `/api/appstore?app=${encodeURIComponent(args.appId)}`
          : `/api/stats?app=${encodeURIComponent(args.appId)}`
    let response: Response
    try { response = await fetch(`${base}${path}`) } catch { continue }
    if (!response.ok) continue
    let body: unknown
    try { body = await response.json() } catch { continue }
    const listings = (body as { listings?: Array<{ id: string; lastAttemptAt: string | null; lastSuccessAt: string | null; lastError: { at: string; message: string } | null; supported?: boolean }> }).listings ?? []
    let relevant = args.listingId === undefined
      ? listings
      : listings.filter((listing) => listing.id === args.listingId)
    if (args.dimension === 'model') {
      relevant = relevant.filter((listing) => listing.supported !== false)
    }
    if (relevant.length === 0) continue
    const complete = relevant.every(
      (listing) => listing.lastAttemptAt !== null && listing.lastAttemptAt >= args.startedAt,
    )
    if (!complete) {
      const message = `  等待后台写入… (${Math.floor((Date.now() - (deadline - 7 * 60 * 1000)) / 1000)}s)`
      if (message !== lastPrinted) { console.log(message); lastPrinted = message }
      continue
    }
    const failed = relevant.filter(
      (listing) => listing.lastError !== null && listing.lastError.at >= args.startedAt,
    )
    if (failed.length > 0) {
      throw new Error(failed.map((listing) => listing.lastError?.message ?? '同步失败').join('；'))
    }
    const synced = relevant
      .map((listing) => listing.lastSuccessAt ?? '—')
      .join('、')
    console.log(`  已写入 KV，最后成功同步：${synced}`)
    return
  }
  throw new Error('等待后台完成超时（7 分钟）；部分任务可能仍在执行，请稍后刷新页面或重试')
}

async function runOne(payload: Record<string, string>): Promise<void> {
  console.log(`→ ${payload.listingId ?? payload.appId ?? '全部渠道'} ${payload.from ? `${payload.from} ~ ${payload.to}` : payload.window ?? (payload.dimension === 'github' ? '累计快照' : payload.dimension === 'gitcode' ? '仓库下载' : payload.dimension === 'comments' ? '评论快照' : payload.dimension === 'googleplay' ? 'Google Play 快照' : payload.dimension === 'appstore' ? 'iOS App Store 快照' : '增量')}`)
  const reply = await postSync(payload)
  if (reply.accepted === true && !noWait) {
    if (reply.startedAt === undefined) throw new Error('同步入口响应缺少 startedAt，无法确认后台进度')
    await waitForCompletion({
      appId: resolvedAppId,
      listingId: payload.listingId,
      dimension: dimension,
      startedAt: reply.startedAt,
    })
  }
}

async function main(): Promise<void> {
  if (dimension === 'googleplay') {
    const payload: Record<string, string> = { dimension: 'googleplay' }
    if (values.app !== undefined) payload.appId = values.app
    if (values.listing !== undefined) payload.listingId = values.listing
    await runOne(payload)
    return
  }
  if (dimension === 'appstore') {
    const hasFrom = values.from !== undefined
    const hasTo = values.to !== undefined
    if (hasFrom !== hasTo) {
      console.error('--from 和 --to 必须同时提供')
      process.exit(2)
    }
    if (hasFrom && hasTo) {
      const from = normalizeYmd(values.from ?? '')
      const to = normalizeYmd(values.to ?? '')
      if (from === null || to === null || from > to) {
        console.error('--from/--to 必须是有效日期，且开始日期不能晚于结束日期')
        process.exit(2)
      }
      const ranges = noWait ? [{ from, to }] : splitInclusiveRanges(from, to, 180)
      for (const range of ranges) {
        const payload: Record<string, string> = {
          dimension: 'appstore',
          from: range.from,
          to: range.to,
        }
        if (values.app !== undefined) payload.appId = values.app
        if (values.listing !== undefined) payload.listingId = values.listing
        await runOne(payload)
      }
      return
    }
    const payload: Record<string, string> = { dimension: 'appstore' }
    if (values.app !== undefined) payload.appId = values.app
    if (values.listing !== undefined) payload.listingId = values.listing
    await runOne(payload)
    return
  }
  if (dimension === 'comments') {
    const payload: Record<string, string> = { dimension: 'comments' }
    if (values.app !== undefined) payload.appId = values.app
    if (values.listing !== undefined) payload.listingId = values.listing
    await runOne(payload)
    return
  }
  if (dimension === 'gitcode') {
    const payload: Record<string, string> = { dimension: 'gitcode' }
    if (values.app !== undefined) payload.appId = values.app
    if (values.listing !== undefined) payload.listingId = values.listing
    await runOne(payload)
    return
  }
  if (dimension === 'github') {
    const payload: Record<string, string> = { dimension: 'github' }
    if (values.app !== undefined) payload.appId = values.app
    if (values.listing !== undefined) payload.listingId = values.listing
    await runOne(payload)
    return
  }
  if (dimension === 'model') {
    const payload: Record<string, string> = {
      dimension: 'model',
      window: values.window ?? '30d',
    }
    if (values.app !== undefined) payload.appId = values.app
    if (values.listing !== undefined) payload.listingId = values.listing
    await runOne(payload)
    return
  }

  const hasFrom = values.from !== undefined
  const hasTo = values.to !== undefined
  if (hasFrom !== hasTo) {
    console.error('--from 和 --to 必须同时提供')
    process.exit(2)
  }
  if (hasFrom && hasTo) {
    const from = normalizeYmd(values.from ?? '')
    const to = normalizeYmd(values.to ?? '')
    if (from === null || to === null || from > to) {
      console.error('--from/--to 必须是有效日期，且开始日期不能晚于结束日期')
      process.exit(2)
    }
    const ranges = noWait ? [{ from, to }] : splitInclusiveRanges(from, to, 180)
    for (const range of ranges) {
      const payload: Record<string, string> = { from: range.from, to: range.to }
      if (values.app !== undefined) payload.appId = values.app
      if (values.listing !== undefined) payload.listingId = values.listing
      await runOne(payload)
    }
    return
  }
  const payload: Record<string, string> = {}
  if (values.app !== undefined) payload.appId = values.app
  if (values.listing !== undefined) payload.listingId = values.listing
  await runOne(payload)
}

try {
  await main()
  process.exitCode = 0
} catch (error) {
  console.error(error instanceof Error ? error.message : '同步失败')
  process.exitCode = 1
}
