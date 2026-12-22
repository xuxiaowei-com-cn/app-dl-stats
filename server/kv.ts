export interface KVStore {
  get(key: string): Promise<string | undefined>
  put(key: string, value: string): Promise<void>
}

export class MemoryKV implements KVStore {
  private readonly values = new Map<string, string>()

  constructor(entries?: Record<string, string>) {
    if (entries !== undefined) {
      for (const [key, value] of Object.entries(entries)) this.values.set(key, value)
    }
  }

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key)
  }

  async put(key: string, value: string): Promise<void> {
    this.values.set(key, value)
  }

  dump(): Record<string, string> {
    return Object.fromEntries(this.values.entries())
  }
}

interface EdgeKvClient {
  get(key: string, options?: { type?: string }): Promise<unknown>
  put(key: string, value: string): Promise<unknown>
}

interface EdgeKvConstructor {
  new (options: { namespace: string }): EdgeKvClient
}

declare global {
  // ESA 边缘函数运行时提供的全局构造器。
  // eslint-disable-next-line no-var
  var EdgeKV: EdgeKvConstructor
}

/**
 * 生产环境用 ESA EdgeKV 内置 API。Value 统一用字符串保存 JSON；
 * 本账号是否可读写由 ESA 的账号和函数配置决定。
 */
export function createEdgeKvStore(namespace: string): KVStore {
  const Constructor = globalThis.EdgeKV
  if (typeof Constructor !== 'function') {
    throw new Error('当前运行环境没有 ESA EdgeKV 全局 API')
  }
  const kv = new Constructor({ namespace })
  return {
    async get(key: string): Promise<string | undefined> {
      const value = await kv.get(key, { type: 'text' })
      if (value === undefined || value === null) return undefined
      if (typeof value === 'string') return value
      // 某些运行环境在 type 参数未被识别时可能直接返回对象，测一下更稳妥。
      return JSON.stringify(value)
    },
    async put(key: string, value: string): Promise<void> {
      await kv.put(key, value)
    },
  }
}
