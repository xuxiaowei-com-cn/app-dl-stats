import { handleRequest } from '../server/app'

interface EdgeContext {
  waitUntil?: (promise: Promise<unknown>) => void
}

interface EdgeFunctionEnv {
  Assets?: { fetch: (request: Request) => Promise<Response> }
  [key: string]: unknown
}

export default {
  async fetch(
    request: Request,
    context: EdgeContext,
    env: EdgeFunctionEnv,
  ): Promise<Response> {
    return handleRequest(request, {
      context,
      env: (env ?? {}) as Record<string, string | undefined>,
    })
  },
}
