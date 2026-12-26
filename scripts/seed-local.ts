import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { APPS_CONFIG } from '../server/config'
import { addDays, normalizeYmd, splitInclusiveRanges, utcDateOf } from '../shared/dates'
import { standardDeviceWindows, syncDeviceWindow } from '../server/device-store'
import { AppError } from '../shared/errors'
import { syncListing, describeSyncError } from '../server/sync'
import { rangeOfSnapshot, readSnapshot } from '../server/store'
import { syncGithubListing } from '../server/github'
import { syncGitcodeListing } from '../server/gitcode'
import { resolveCommentCredential, syncCommentsListing } from '../server/comments'
import {
  parseGooglePlayServiceAccount,
  resolveGooglePlayCredential,
  syncGooglePlayListing,
} from '../server/googleplay'
import {
  parseAppStoreCredential,
  resolveAppStoreCredential,
  syncAppStoreListing,
} from '../server/appstore'
import { FileKV } from './lib/file-kv'
import { createLocalCredentialResolver } from './lib/local-credentials'

const HUAWEI_MAX_DAYS = 180

interface Options {
  from?: string
  to?: string
  models: boolean
  github: boolean
  gitcode: boolean
  comments: boolean
  googleplay: boolean
  appstore: boolean
  noHuawei: boolean
  help: boolean
}

function showHelp(): void {
  console.log([
    '用法：pnpm local:seed -- [选项]',
    '',
    '把华为安卓 / 鸿蒙官方下载安装报表同步到本机 .local/kv.json。',
    '没有指定 --from/--to 时：首次从各渠道 statsFrom 全量补齐，已有数据时拉最近 7 天。',
    '',
    '选项：',
    '  --from <YYYY-MM-DD>  开始日期（UTC，含）',
    '  --to <YYYY-MM-DD>    结束日期（UTC，含）',
    '  --models             同时同步鸿蒙机型快照（近 7 / 30 / 90 / 365 天、全部）',
    '  --github             同步 GitHub Releases 产物累计下载（可选 GITHUB_TOKEN 提高限流额度）',
    '  --gitcode            同步 GitCode 仓库下载每日统计',
    '  --comments           同步华为安卓 / 鸿蒙应用市场评论',
    '  --googleplay         同步 Google Play 安装、设备、评分和评论报表',
    '  --appstore           同步 iOS App Store 的 Sales 日报、设备数据和评论',
    '  --no-huawei          跳过开头的华为安卓 / 鸿蒙下载报表（只同步其他指定来源时使用）',
    '  --help               显示帮助',
    '',
    '凭证：设置 HUAWEI_SERVICE_ACCOUNT_FILE 指向华为服务账号 private.json，',
    '或按渠道凭证引用设置 HUAWEI_CREDENTIAL_<名称> 为 private.json 的 JSON 内容。',
    '评论使用独立的 commentCredential，对应 HUAWEI_COMMENT_CREDENTIAL_<名称> JSON。',
    'Google Play 使用 credential，对应 GOOGLE_PLAY_CREDENTIAL_<名称> JSON，',
    '也可用 GOOGLE_PLAY_SERVICE_ACCOUNT_FILE 指向服务账号 JSON 文件。',
    'iOS App Store 也可用 APP_STORE_CONNECT_CREDENTIAL_FILE 指向 API 密钥 JSON 文件。',
  ].join('\n'))
}

function parseCliOptions(): Options {
  const args = process.argv.slice(2)
  // `pnpm local:seed -- --models` 会把分隔符 `--` 也传进来，这里忽略它。
  if (args[0] === '--') args.shift()
  const { values } = parseArgs({
    args,
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      models: { type: 'boolean', default: false },
      github: { type: 'boolean', default: false },
      gitcode: { type: 'boolean', default: false },
      comments: { type: 'boolean', default: false },
      googleplay: { type: 'boolean', default: false },
      appstore: { type: 'boolean', default: false },
      'no-huawei': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })
  return {
    from: values.from,
    to: values.to,
    models: values.models ?? false,
    github: values.github ?? false,
    gitcode: values.gitcode ?? false,
    comments: values.comments ?? false,
    googleplay: values.googleplay ?? false,
    appstore: values.appstore ?? false,
    noHuawei: values['no-huawei'] ?? false,
    help: values.help ?? false,
  }
}

function rangeLimitError(error: unknown): string {
  if (error instanceof AppError) return `${error.code}: ${error.message}`
  const described = describeSyncError(error)
  return `${described.code}: ${described.message}`
}

async function main(): Promise<number> {
  const options = parseCliOptions()
  if (options.help) {
    showHelp()
    return 0
  }
  const now = new Date()
  const yesterday = addDays(utcDateOf(now), -1)
  let fromArg: string | undefined
  let toArg: string | undefined
  if (options.from !== undefined || options.to !== undefined) {
    fromArg = normalizeYmd(options.from ?? '') ?? undefined
    toArg = normalizeYmd(options.to ?? '') ?? undefined
    if (fromArg === undefined || toArg === undefined) {
      console.error('--from 和 --to 必须同时提供，且是有效日期')
      return 2
    }
    if (fromArg > toArg) {
      console.error('开始日期不能晚于结束日期')
      return 2
    }
  }

  const kv = new FileKV()
  const resolveCredential = createLocalCredentialResolver(process.env)
  let failures = 0

  if (!options.noHuawei) {
    for (const app of APPS_CONFIG.apps) {
      console.log(`\n应用：${app.name} (${app.id})`)
      for (const listing of app.listings) {
        if (listing.provider !== 'huawei-android' && listing.provider !== 'huawei-harmony') continue
        try {
          const existing = await readSnapshot(kv, listing)
          const available = rangeOfSnapshot(existing)
          let from = fromArg
          let to = toArg
          if (from === undefined || to === undefined) {
            to = yesterday
            from = available.latest === null
              ? listing.statsFrom
              : addDays(to, -6)
          }
          if (from > to!) {
            console.error(`跳过 ${listing.id}：开始日期晚于结束日期`)
            failures += 1
            continue
          }
          const ranges = splitInclusiveRanges(from, to!, HUAWEI_MAX_DAYS)
          console.log(`同步 ${listing.id}: ${from} ~ ${to}，共 ${ranges.length} 段`)
          for (const range of ranges) {
            const result = await syncListing({
              listing,
              kv,
              now,
              from: range.from,
              to: range.to,
              resolveCredential,
            })
            console.log(`  ${range.from} ~ ${range.to}: ${result.rows} 行，合计 ${result.totals.totalDownloads}`)
          }
        } catch (error) {
          failures += 1
          console.error(`同步 ${listing.id} 失败：${rangeLimitError(error)}`)
        }
      }
    }
  }

  if (options.github) {
    console.log('\nGitHub Releases 产物')
    for (const app of APPS_CONFIG.apps) {
      for (const listing of app.listings) {
        if (listing.provider !== 'github-releases') continue
        try {
          const result = await syncGithubListing({
            listing,
            kv,
            now,
            token: process.env.GITHUB_TOKEN,
          })
          console.log(`  ${listing.id}: ${result.releaseCount} 个 Release，${result.assetCount} 个产物，累计 ${result.totalDownloads} 次下载`)
        } catch (error) {
          failures += 1
          console.error(`同步 ${listing.id} 失败：${rangeLimitError(error)}`)
        }
      }
    }
  }

  if (options.gitcode) {
    console.log('\nGitCode 仓库下载')
    for (const app of APPS_CONFIG.apps) {
      for (const listing of app.listings) {
        if (listing.provider !== 'gitcode-repository') continue
        try {
          const result = await syncGitcodeListing({ listing, kv, now })
          console.log(`  ${listing.id}: ${result.daysWithData} 天有数据，起点以来 ${result.totalDownloads}，历史累计 ${result.historyTotal}`)
        } catch (error) {
          failures += 1
          console.error(`同步 ${listing.id} 失败：${rangeLimitError(error)}`)
        }
      }
    }
  }

  if (options.comments) {
    console.log('\n华为评论')
    for (const app of APPS_CONFIG.apps) {
      for (const listing of app.listings) {
        if (listing.provider !== 'huawei-android' && listing.provider !== 'huawei-harmony') continue
        try {
          const credential = resolveCommentCredential(process.env, listing.commentCredential)
          const result = await syncCommentsListing({
            listing,
            kv,
            credential,
            now,
          })
          console.log(`  ${listing.id}: ${result.comments} 条评论，${result.pages} 页`)
        } catch (error) {
          failures += 1
          console.error(`同步 ${listing.id} 评论失败：${rangeLimitError(error)}`)
        }
      }
    }
  }

  if (options.googleplay) {
    console.log('\nGoogle Play')
    for (const app of APPS_CONFIG.apps) {
      for (const listing of app.listings) {
        if (listing.provider !== 'google-play') continue
        try {
          const file = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE
          const credential = file !== undefined && file !== ''
            ? parseGooglePlayServiceAccount(readFileSync(file, 'utf8'))
            : resolveGooglePlayCredential(process.env, listing.credential)
          const result = await syncGooglePlayListing({
            listing,
            kv,
            credential,
            now,
          })
          console.log(`  ${listing.id}: ${result.months} 个月，${result.days} 天，${result.devices} 个设备，${result.reviews} 条评论`)
        } catch (error) {
          failures += 1
          console.error(`同步 ${listing.id} Google Play 数据失败：${rangeLimitError(error)}`)
        }
      }
    }
  }

  if (options.appstore) {
    console.log('\niOS App Store')
    for (const app of APPS_CONFIG.apps) {
      for (const listing of app.listings) {
        if (listing.provider !== 'ios-app-store') continue
        try {
          const file = process.env.APP_STORE_CONNECT_CREDENTIAL_FILE
          const credential = file !== undefined && file !== ''
            ? parseAppStoreCredential(readFileSync(file, 'utf8'))
            : resolveAppStoreCredential(process.env, listing.credential)
          const ranges = fromArg !== undefined && toArg !== undefined
            ? splitInclusiveRanges(fromArg, toArg, 180)
            : [null]
          for (const range of ranges) {
            const result = await syncAppStoreListing({
              listing,
              kv,
              credential,
              now,
              ...(range === null ? {} : { from: range.from, to: range.to }),
            })
            console.log(`  ${listing.id}: ${result.days} 个报告日，${result.devices} 个设备，${result.reviews} 条评论${result.analyticsPending ? '，App Analytics 待生成' : ''}${result.networkRetries > 0 ? `，网络重试 ${result.networkRetries} 次` : ''}`)
          }
        } catch (error) {
          failures += 1
          console.error(`同步 ${listing.id} iOS App Store 数据失败：${rangeLimitError(error)}`)
        }
      }
    }
  }

  if (options.models) {
    console.log('\n机型快照（仅华为鸿蒙）')
    for (const app of APPS_CONFIG.apps) {
      for (const listing of app.listings) {
        if (listing.provider !== 'huawei-harmony') continue
        try {
          const refreshed = await readSnapshot(kv, listing)
          const available = rangeOfSnapshot(refreshed)
          if (available.earliest === null || available.latest === null) {
            console.log(`  ${listing.id}: 暂无按日数据，跳过机型快照`)
            continue
          }
          const windows = standardDeviceWindows(refreshed, listing.statsFrom)
          if (windows === null) continue
          for (const window of windows) {
            const snapshot = await syncDeviceWindow({
              listing,
              kv,
              ...window,
              now,
              resolveCredential,
            })
            console.log(`  ${window.key}: ${window.from} ~ ${window.to}，${snapshot.rows.length} 个机型`)
          }
        } catch (error) {
          failures += 1
          console.error(`同步 ${listing.id} 机型快照失败：${rangeLimitError(error)}`)
        }
      }
    }
  }

  // 给 ESA CLI 的本机调试试运行提供 kv.json（不是 Cloud 上的真实 KV）。
  const esaLocalKv: Record<string, Record<string, unknown>> = { 'app-dl-stats': {} }
  for (const [key, value] of Object.entries(kv.entries())) {
    try {
      esaLocalKv['app-dl-stats']![key] = JSON.parse(value)
    } catch {
      esaLocalKv['app-dl-stats']![key] = value
    }
  }
  writeFileSync(resolve('kv.json'), JSON.stringify(esaLocalKv), 'utf8')

  console.log(`\n本机 KV：${kv.filePath}`)
  console.log(`本机 ESA CLI kv.json：${resolve('kv.json')}`)
  if (failures > 0) {
    console.error(`有 ${failures} 个步骤失败，详情见上方。`)
    return 1
  }
  return 0
}

if (!existsSync(resolve('config/apps.json'))) {
  console.error('请在项目根目录运行此脚本')
  process.exit(2)
}

main().then((code) => {
  process.exitCode = code
}).catch((error) => {
  console.error(error instanceof Error ? error.message : '同步失败')
  process.exitCode = 1
})
