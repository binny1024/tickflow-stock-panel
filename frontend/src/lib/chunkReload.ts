/**
 * 构建产物换 hash 后的自愈守卫。
 *
 * 背景: 页面全部按路由 lazy() 拆包, chunk 文件名带 content hash。重新 build 后
 * 旧 hash 的 chunk 即从 dist 消失; 仍开着的旧标签页在切路由时会去拉已经不存在的
 * 旧 chunk → 404 → 浏览器抛 "Failed to fetch dynamically imported module",
 * React Router 把它当成渲染错误, 整页变成 "Unexpected Application Error!"。
 *
 * 处理: 命中后做一次整页重载。index.html 由后端以 Cache-Control: no-store 下发,
 * 重载必然拿到新入口, 新的路由表引用的就是当前存在的 chunk, 页面恢复正常。
 * 十秒内只重载一次, 避免"重载 → 仍失败 → 再重载"的死循环。
 */
import { lazy, type ComponentType, type LazyExoticComponent } from 'react'

const RELOAD_AT_KEY = 'tf:chunk-reload-at'
const RELOAD_COOLDOWN_MS = 10_000

/** 判断本次是否允许重载; 允许时写入时间戳, 保证冷却窗口内只重载一次。 */
function shouldReload(): boolean {
  try {
    const last = Number(window.sessionStorage.getItem(RELOAD_AT_KEY) ?? '0')
    if (Number.isFinite(last) && Date.now() - last < RELOAD_COOLDOWN_MS) return false
    window.sessionStorage.setItem(RELOAD_AT_KEY, String(Date.now()))
    return true
  } catch {
    // sessionStorage 不可用 (隐私模式/被禁用) 时无法记录防抖状态,
    // 宁可不自动重载, 也不能陷入无限 reload。
    return false
  }
}

/**
 * lazy() 的替代品: chunk 拉取失败时先尝试整页重载, 重载期间用永不 resolve 的
 * Promise 挂住渲染, 避免错误边界在跳转前闪一下报错页。
 */
export function lazyWithReload<P, T extends ComponentType<P>>(
  loader: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(() =>
    loader().catch((err: unknown) => {
      if (shouldReload()) {
        window.location.reload()
        return new Promise<never>(() => {})
      }
      throw err
    }),
  )
}

/**
 * 兜底监听 Vite 的预加载失败事件 (页面 chunk 的 CSS/依赖 preload 失败也会走到这里)。
 * 在 React 树挂载前调用一次即可。
 */
export function installChunkReloadGuard(): void {
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault()
    if (shouldReload()) window.location.reload()
  })
}
