import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router'
import DashboardView from './DashboardView.vue'
import UpdateLogView from './UpdateLogView.vue'

const routes: RouteRecordRaw[] = [
  { path: '/', alias: '/daily', name: 'date', component: DashboardView, meta: { dimension: 'date' } },
  { path: '/models', name: 'model', component: DashboardView, meta: { dimension: 'model' } },
  { path: '/comments', name: 'comments', component: DashboardView, meta: { dimension: 'comments' } },
  {
    path: '/google-play',
    alias: '/googleplay',
    name: 'googleplay',
    component: DashboardView,
    meta: { dimension: 'googleplay' },
  },
  {
    path: '/ios',
    alias: ['/ios-app-store', '/app-store'],
    name: 'ios',
    component: DashboardView,
    meta: { dimension: 'ios' },
  },
  { path: '/github', name: 'github', component: DashboardView, meta: { dimension: 'github' } },
  { path: '/gitcode', name: 'gitcode', component: DashboardView, meta: { dimension: 'gitcode' } },
  { path: '/updates', alias: '/update-log', name: 'updates', component: UpdateLogView },
  {
    path: '/:pathMatch(.*)*',
    redirect: (to) => ({ path: '/', query: to.query }),
  },
]

export const router = createRouter({
  history: createWebHistory(),
  routes,
})
