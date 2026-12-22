/**
 * 统一的外部请求超时。ESA 边缘运行时的 AbortSignal.timeout 支持不稳定，
 * 这里只用运行时的 AbortController 和 setTimeout。
 */
export async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: URL,
  init: Omit<RequestInit, 'signal'>,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchImpl(input, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}
