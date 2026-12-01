/**
 * 让输入框的模型选择器也失效重载（开关生效的另一半在浏览器）。
 *
 * 输入框选择器与 /model 弹窗订阅的是宿主 `modelDirectories` 服务里的**全局目录
 * 快照**（共享 catalog 单例）：它的 `load()` 在快照 ready 且非空时直接回缓存，
 * 只有 `refresh()`（失效 + 重载）才真的重问宿主。开关关掉后宿主重新发布的是
 * 运行期账本——宿主下一次构建目录就是空的，但快照不失效就永远不重建；
 * 同一次浏览器连接里这份快照是共享单例，新开会话也读到旧值，所以必须失效重载
 * 快照本身。宿主产物的 `refresh()` 自带 `load().catch` 兜底，这里只管把调用
 * 安全地递进去。
 *
 * 与 dsh-acp-agent 的 `refreshGlobalCatalogSnapshot` 同款（同一份宿主契约）。
 *
 * @param getModelDirectories - 现取 `modelDirectories` 服务的懒取器（服务由别的
 *   模块提供，apply 时未必已起；服务缺席或形状变化都要静默降级——老宿主里
 *   选择器至多重开一次页面后更新，开关本身的落盘不受影响）。
 */
export function refreshGlobalCatalogSnapshot(getModelDirectories: () => unknown): void {
  try {
    const service = getModelDirectories()
    if (typeof service !== 'object' || service === null) return
    // Cordis 每次读都给新的调用方代理；落到底层实例上找共享 catalog。
    const original = (service as Record<symbol, unknown>)[Symbol.for('cordis.original')]
    const instance = typeof original === 'object' && original !== null ? original : service
    const catalog = (instance as { catalog?: unknown }).catalog
    if (typeof catalog !== 'object' || catalog === null) return
    const refresh = (catalog as { refresh?: unknown }).refresh
    if (typeof refresh !== 'function') return
    ;(refresh as () => unknown).call(catalog)
  } catch {
    // 守卫降级：服务缺席 / inactive context / 形状变化都不抛错、不阻塞。
  }
}
