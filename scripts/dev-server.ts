import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { handleRequest } from '../server/app'
import { APPS_CONFIG, appStoreCredentialEnvName, googlePlayCredentialEnvName } from '../server/config'
import { FileKV } from './lib/file-kv'

const port = Number(process.env.PORT ?? '8787')
const root = resolve('dist')
const kv = new FileKV(process.env.LOCAL_KV_FILE)
const localEnv: Record<string, string | undefined> = { ...process.env }
// 仅本机开发便利：允许用私钥文件路径注入，不把私钥内容写进脚本或 KV。
if (
  localEnv.HUAWEI_CREDENTIAL_HUAWEI_MAIN === undefined &&
  localEnv.HUAWEI_SERVICE_ACCOUNT_FILE !== undefined &&
  localEnv.HUAWEI_SERVICE_ACCOUNT_FILE !== ''
) {
  localEnv.HUAWEI_CREDENTIAL_HUAWEI_MAIN = readFileSync(localEnv.HUAWEI_SERVICE_ACCOUNT_FILE, 'utf8')
}
if (localEnv.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE !== undefined && localEnv.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE !== '') {
  const raw = readFileSync(localEnv.GOOGLE_PLAY_SERVICE_ACCOUNT_FILE, 'utf8')
  for (const app of APPS_CONFIG.apps) {
    for (const listing of app.listings) {
      if (listing.provider !== 'google-play' || listing.credential === undefined) continue
      const envName = googlePlayCredentialEnvName(listing.credential)
      if (localEnv[envName] === undefined) localEnv[envName] = raw
    }
  }
}
if (
  localEnv.APP_STORE_CONNECT_CREDENTIAL_FILE !== undefined &&
  localEnv.APP_STORE_CONNECT_CREDENTIAL_FILE !== ''
) {
  const raw = readFileSync(localEnv.APP_STORE_CONNECT_CREDENTIAL_FILE, 'utf8')
  for (const app of APPS_CONFIG.apps) {
    for (const listing of app.listings) {
      if (listing.provider !== 'ios-app-store' || listing.credential === undefined) continue
      const envName = appStoreCredentialEnvName(listing.credential)
      if (localEnv[envName] === undefined) localEnv[envName] = raw
    }
  }
}

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

async function readRequestBody(req: import('node:http').IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks)
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `localhost:${port}`}`)
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/internal/')) {
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(key, value)
        else if (Array.isArray(value)) headers.set(key, value.join(', '))
      }
      const body = req.method === 'GET' || req.method === 'HEAD'
        ? undefined
        : await readRequestBody(req)
      const bodyInit = body === undefined
        ? undefined
        : (body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer)
      const request = new Request(url, {
        method: req.method,
        headers,
        ...(bodyInit === undefined ? {} : { body: bodyInit }),
      })
      const response = await handleRequest(request, { env: localEnv, kv })
      res.statusCode = response.status
      response.headers.forEach((value, key) => res.setHeader(key, value))
      res.end(Buffer.from(await response.arrayBuffer()))
      return
    }

    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html'
    let filePath = resolve(root, relative)
    if (!filePath.startsWith(`${root}${sep}`) && filePath !== root) {
      res.statusCode = 403
      res.end('Forbidden')
      return
    }
    try {
      if (!(await stat(filePath)).isFile()) throw new Error('not a file')
    } catch {
      filePath = join(root, 'index.html')
    }
    if (!existsSync(filePath)) {
      res.statusCode = 503
      res.setHeader('content-type', 'text/plain; charset=utf-8')
      res.end('dist 还没有构建，请先运行 pnpm build')
      return
    }
    res.statusCode = 200
    res.setHeader('content-type', mime[extname(filePath)] ?? 'application/octet-stream')
    res.end(await readFile(filePath))
  } catch (error) {
    console.error(error)
    res.statusCode = 500
    res.setHeader('content-type', 'text/plain; charset=utf-8')
    res.end('Local server error')
  }
})

server.listen(port, '127.0.0.1', () => {
  console.log(`Local preview: http://127.0.0.1:${port}`)
})
