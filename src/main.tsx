import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import './motion.css'
import ErrorBoundary from './components/ErrorBoundary.tsx'
import { migrateLegacyAccountData } from './lib/legacyAccountMigration.ts'
import { monitorServiceWorkerUpdates } from './lib/swUpdate.ts'

// 账号功能已下线：所有内容固定归入游客（本机）分区。升级上来的浏览器里可能还留着
// 旧版按账号分区的工程，必须在第一次读取项目库/草稿之前合并进来，否则用户会以为
// 自己的工程丢了。迁移失败只提示、不清空任何原始键。
migrateLegacyAccountData()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      // GitHub Pages 会给 sw.js 也会带上 10 分钟缓存，updateViaCache: 'none'
      // 保证每次打开都重新校验脚本本身，旧缓存不会一直留在学生电脑上。
      .register(new URL('sw.js', document.baseURI), { updateViaCache: 'none' })
      .then((registration) => {
        // 更新提示统一交给 UpdateBanner（lib/swUpdate.ts）：它能分辨「已安装待接管」
        // 与「已经接管」，也不会在控制器还没移交时把提示提前收掉。
        monitorServiceWorkerUpdates({
          registration,
          container: navigator.serviceWorker,
        })

        const checkForUpdate = (): void => {
          void registration.update().catch(() => undefined)
        }
        checkForUpdate()
        window.setInterval(checkForUpdate, 30 * 60 * 1000)
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') checkForUpdate()
        })
      })
      .catch(() => undefined)
  })
}
