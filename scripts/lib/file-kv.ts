import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { KVStore } from '../../server/kv'

/** 仅用于本机联调：把 KV 字符串保存到一个 JSON 文件，不参与线上运行。 */
export class FileKV implements KVStore {
  private readonly values = new Map<string, string>()
  readonly filePath: string

  constructor(filePath = '.local/kv.json') {
    this.filePath = resolve(filePath)
    if (!existsSync(this.filePath)) return
    const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as { entries?: Record<string, string> }
    for (const [key, value] of Object.entries(parsed.entries ?? {})) {
      if (typeof value === 'string') this.values.set(key, value)
    }
  }

  async get(key: string): Promise<string | undefined> {
    return this.values.get(key)
  }

  async put(key: string, value: string): Promise<void> {
    this.values.set(key, value)
    this.flush()
  }

  private flush(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const temporary = `${this.filePath}.writing`
    writeFileSync(temporary, JSON.stringify({ version: 1, entries: Object.fromEntries(this.values) }), 'utf8')
    renameSync(temporary, this.filePath)
  }

  entries(): Record<string, string> {
    return Object.fromEntries(this.values)
  }
}
