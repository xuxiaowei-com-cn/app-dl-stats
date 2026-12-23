import type {
  AppsConfig,
  DataUpdateDimension,
  DataUpdateLogEntry,
  DataUpdateLogResponse,
  ListingConfig,
} from '../shared/types'
import { AppError } from '../shared/errors'
import { findApp, safeId, toPublicApp } from './config'
import type { KVStore } from './kv'

export const UPDATE_LOG_LIMIT = 200

export function updateLogKey(listingId: string): string {
  return `dlstats_v1_${safeId(listingId)}_updates`
}

interface UpdateLogInput {
  dimension: DataUpdateDimension
  at: string
  ok: boolean
  scope?: string | null
  from?: string | null
  to?: string | null
  summary: string
  error?: { code: string; message: string } | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isLogEntry(value: unknown): value is DataUpdateLogEntry {
  if (!isRecord(value)) return false
  return (
    typeof value.id === 'string' &&
    typeof value.at === 'string' &&
    typeof value.listingId === 'string' &&
    typeof value.label === 'string' &&
    typeof value.provider === 'string' &&
    typeof value.dimension === 'string' &&
    (value.scope === null || typeof value.scope === 'string') &&
    (value.from === null || typeof value.from === 'string') &&
    (value.to === null || typeof value.to === 'string') &&
    typeof value.ok === 'boolean' &&
    typeof value.summary === 'string' &&
    (value.error === null ||
      (isRecord(value.error) &&
        typeof value.error.code === 'string' &&
        typeof value.error.message === 'string'))
  )
}

export async function readUpdateLog(kv: KVStore, listingId: string): Promise<DataUpdateLogEntry[]> {
  const raw = await kv.get(updateLogKey(listingId))
  if (raw === undefined) return []
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) return []
    return value.filter(isLogEntry).slice(0, UPDATE_LOG_LIMIT)
  } catch {
    return []
  }
}

/**
 * 更新日志是旁路数据：写入失败不能影响正在进行的业务同步，也不能掩盖原始异常。
 */
export async function appendUpdateLog(
  kv: KVStore,
  listing: Pick<ListingConfig, 'id' | 'label' | 'provider'>,
  input: UpdateLogInput,
): Promise<void> {
  try {
    const existing = await readUpdateLog(kv, listing.id)
    const entry: DataUpdateLogEntry = {
      id: `${input.at}:${listing.id}:${input.dimension}:${Math.random().toString(36).slice(2, 8)}`,
      at: input.at,
      listingId: listing.id,
      label: listing.label,
      provider: listing.provider,
      dimension: input.dimension,
      scope: input.scope ?? null,
      from: input.from ?? null,
      to: input.to ?? null,
      ok: input.ok,
      summary: input.summary,
      error: input.error ?? null,
    }
    const next = [entry, ...existing].slice(0, UPDATE_LOG_LIMIT)
    await kv.put(updateLogKey(listing.id), JSON.stringify(next))
  } catch (error) {
    console.warn('写入数据更新日志失败:', error instanceof Error ? error.message : '未知错误')
  }
}

export function logError(error: { code: string; message: string }): { code: string; message: string } {
  return { code: error.code, message: error.message }
}

export async function buildUpdateLogResponse(
  config: AppsConfig,
  appId: string,
  kv: KVStore,
  now: Date,
  limit: number,
): Promise<DataUpdateLogResponse> {
  const app = findApp(appId, config)
  if (app === undefined) throw new AppError('app_not_found', '没有找到该 APP', 404)
  const requested = Number.isInteger(limit) ? limit : 100
  const safeLimit = Math.min(Math.max(requested, 1), UPDATE_LOG_LIMIT)
  const entries = (await Promise.all(app.listings.map((listing) => readUpdateLog(kv, listing.id))))
    .flat()
    .sort((left, right) => right.at.localeCompare(left.at) || right.id.localeCompare(left.id))
    .slice(0, safeLimit)
  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    app: toPublicApp(app),
    entries,
  }
}

export type { UpdateLogInput }
