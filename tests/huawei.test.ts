import { Buffer } from 'node:buffer'
import { generateKeyPairSync, verify as cryptoVerify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { fetchHuaweiDailyReport, parseCsv, parseDownloadReportCsv } from '../server/huawei'
import { parseHuaweiServiceAccount, signHuaweiServiceAccountJwt } from '../server/jwt'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
const account = parseHuaweiServiceAccount(JSON.stringify({
  key_id: 'test-kid',
  sub_account: 'test-iss',
  private_key: privateKey,
}))

const HEADER = '日期,总下载成功次数,更新下载成功次数,新下载成功次数'

describe('华为服务账号 JWT', () => {
  it('生成可验签的 PS256 JWT，并且字段与华为要求一致', async () => {
    const token = await signHuaweiServiceAccountJwt(account, 1_797_000_000)
    const [header, claims, signature] = token.split('.')
    const decodedHeader = JSON.parse(Buffer.from(header!, 'base64url').toString())
    const decodedClaims = JSON.parse(Buffer.from(claims!, 'base64url').toString())
    expect(decodedHeader).toEqual({ alg: 'PS256', typ: 'JWT', kid: 'test-kid' })
    expect(decodedClaims).toMatchObject({
      iss: 'test-iss',
      aud: 'https://oauth-login.cloud.huawei.com/oauth2/v3/token',
      iat: 1_797_000_000,
      exp: 1_797_003_600,
    })
    const verified = cryptoVerify(
      'sha256',
      Buffer.from(`${header}.${claims}`),
      {
        key: publicKey,
        padding: 6,
        saltLength: 32,
      },
      Buffer.from(signature!, 'base64url'),
    )
    expect(verified).toBe(true)
  })
})

describe('华为下载安装 CSV', () => {
  it('支持 BOM、千分位、带逗号和引号的字段', () => {
    const rows = parseCsv('\uFEFF日期,备注\n2026-12-01,"含,逗号"\n')
    expect(rows[1]).toEqual(['2026-12-01', '含,逗号'])
    const parsed = parseDownloadReportCsv(
      `${HEADER}\n2026-12-02,"1,234",34,1200\n2026-12-01,0,0,0\n`,
    )
    expect(parsed.map((row) => row.date)).toEqual(['2026-12-01', '2026-12-02'])
    expect(parsed[1]?.totalDownloads).toBe(1234)
  })

  it('校验缺失列、重复日期与不合法的合计', () => {
    expect(() => parseDownloadReportCsv('日期,总下载成功次数\n2026-12-01,1\n')).toThrow(/缺少列/)
    expect(() => parseDownloadReportCsv(`${HEADER}\n2026-12-01,2,1,0\n`)).toThrow(/不等于/)
    expect(() => parseDownloadReportCsv(`${HEADER}\n2026-12-01,2,1,1\n2026-12-01,2,1,1\n`)).toThrow(/重复日期/)
    expect(() => parseDownloadReportCsv(`${HEADER}\n2026-02-30,2,1,1\n`)).toThrow(/日期无效/)
  })
})

describe('华为 Reports API 请求', () => {
  it('先取 fileURL 再下载 CSV；请求参数符合华为安卓下载报表', async () => {
    const calls: Array<{ url: URL; authorization: string | null }> = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(input instanceof URL ? input.toString() : String(input))
      const headers = new Headers(init?.headers)
      calls.push({ url, authorization: headers.get('authorization') })
      if (calls.length === 1) {
        return Response.json({ ret: { code: 0 }, fileURL: 'https://files.example.test/report.csv?X-Amz-Signature=do-not-log' })
      }
      return new Response(`${HEADER}\n2026-12-02,5,3,2\n2026-12-01,1,1,0\n`)
    }
    const rows = await fetchHuaweiDailyReport({
      platform: 'android',
      appId: 'C119327635',
      from: '2026-12-01',
      to: '2026-12-02',
      credential: account,
      fetchImpl: fetcher,
      nowSeconds: 1_797_000_000,
      baseUrl: 'https://connect-api.example.test',
    })
    expect(calls).toHaveLength(2)
    expect(calls[0]?.url.pathname).toBe('/api/report/distribution-operation-quality/v1/appDownloadExport/119327635')
    expect(calls[0]?.url.searchParams.get('groupBy')).toBe('date')
    expect(calls[0]?.url.searchParams.get('startTime')).toBe('20261201')
    expect(calls[0]?.url.searchParams.get('endTime')).toBe('20261202')
    expect(calls[0]?.url.searchParams.get('timeType')).toBeNull()
    expect(calls[0]?.authorization).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/)
    expect(calls[1]?.authorization).toBeNull()
    expect(rows).toEqual([
      { date: '2026-12-01', newDownloads: 0, updateDownloads: 1, totalDownloads: 1 },
      { date: '2026-12-02', newDownloads: 2, updateDownloads: 3, totalDownloads: 5 },
    ])
  })

  it('鸿蒙请求带 timeType=day 且带错平台日期时拒绝无效查询', async () => {
    const requested: URL[] = []
    let step = 0
    const fetcher: typeof fetch = async (input) => {
      requested.push(new URL(input instanceof URL ? input.toString() : String(input)))
      step += 1
      if (step === 1) {
        return Response.json({ ret: { code: 0 }, fileURL: 'https://files.example.test/a.csv' })
      }
      return new Response(`${HEADER}\n`)
    }
    const rows = await fetchHuaweiDailyReport({
      platform: 'harmony', appId: '1', from: '2026-12-01', to: '2026-12-01',
      credential: account, fetchImpl: fetcher, nowSeconds: 1_797_000_000,
    })
    expect(rows).toEqual([])
    expect(requested[0]?.searchParams.get('timeType')).toBe('day')
    expect(requested[0]?.searchParams.get('groupBy')).toBe('date')
    await expect(fetchHuaweiDailyReport({
      platform: 'harmony', appId: '1', from: '2024-08-29', to: '2024-08-29',
      credential: account, fetchImpl: fetcher,
    })).rejects.toThrow(/2024-08-30/)
    await expect(fetchHuaweiDailyReport({
      platform: 'android', appId: '1', from: '2026-01-01', to: '2026-07-01',
      credential: account, fetchImpl: fetcher,
    })).rejects.toThrow(/180 天/)
  })

  it('下载失败信息不泄露带签名的 URL', async () => {
    let step = 0
    const fetcher: typeof fetch = async () => {
      step += 1
      if (step === 1) {
        return Response.json({ ret: { code: 0 }, fileURL: 'https://files.example.test/a.csv?X-Amz-Signature=super-secret' })
      }
      return new Response('signed URL: https://files.example.test/a.csv?X-Amz-Signature=super-secret', { status: 500 })
    }
    let message = ''
    try {
      await fetchHuaweiDailyReport({
        platform: 'android', appId: '1', from: '2026-12-01', to: '2026-12-01',
        credential: account, fetchImpl: fetcher, nowSeconds: 1_797_000_000,
      })
    } catch (error) {
      message = error instanceof Error ? error.message : ''
    }
    expect(message).toContain('HTTP 500')
    expect(message).not.toContain('super-secret')
  })
})
