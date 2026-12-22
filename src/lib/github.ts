export type GithubAssetPlatform = 'android' | 'harmony' | 'other'

/** GitHub 产物按平台归类：APK/AAB → 安卓，HAP/APP → 鸿蒙，其余 → 其他。 */
export function githubAssetPlatform(name: string): GithubAssetPlatform {
  const lower = name.toLowerCase()
  if (lower.endsWith('.apk') || lower.endsWith('.aab')) return 'android'
  if (lower.endsWith('.hap') || lower.endsWith('.app') || lower.endsWith('.app.zip')) return 'harmony'
  return 'other'
}

export function githubAssetType(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith('.app.zip')) return 'APP'
  if (lower.endsWith('.apk')) return 'APK'
  if (lower.endsWith('.aab')) return 'AAB'
  if (lower.endsWith('.hap')) return 'HAP'
  if (lower.endsWith('.app')) return 'APP'
  const dot = lower.lastIndexOf('.')
  return dot === -1 || dot === lower.length - 1 ? '其他' : lower.slice(dot + 1).toUpperCase()
}
