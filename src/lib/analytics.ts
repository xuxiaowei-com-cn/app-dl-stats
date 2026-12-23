import type { Router } from 'vue-router'

declare global {
  interface Window {
    _hmt?: unknown[][]
    clarity?: (...args: unknown[]) => void
  }
}

/**
 * 统计脚本随 index.html 首次加载时已经自动记录首屏。
 * SPA 路由切换后，需要手动通知百度统计重新计一次 PV；同时给 Clarity 设置页面标签。
 */
export function installRouteAnalytics(router: Router): void {
  router.afterEach((to, from) => {
    if (from.matched.length === 0) return
    window._hmt?.push(['_trackPageview', to.fullPath])
    window.clarity?.('set', 'page_path', to.path)
  })
}
