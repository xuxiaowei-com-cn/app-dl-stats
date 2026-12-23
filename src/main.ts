import { createApp } from 'vue'
import './styles.css'
import App from './App.vue'
import { router } from './router'
import { installRouteAnalytics } from './lib/analytics'

const app = createApp(App)
installRouteAnalytics(router)
app.use(router)
void router.isReady().then(() => {
  app.mount('#app')
})
