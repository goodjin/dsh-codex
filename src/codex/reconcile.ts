/**
 * 注册协调回调的跨入口桥。
 *
 * `entry`（宿主行，持注册句柄、读当前选择）与 `codex-routes`（保存勾选 / 切换 hidden）
 * 是两条独立装载行。路由行改完选择后要通知宿主行「重新协调一次注册」（宿主行自己读盘
 * 决定撤空还是恢复），但两条入口不能直接互持对方的 adapter。这份模块级桥让宿主行注入
 * 实现、路由行触发它；宿主行尚未挂上（启动早期 / 宿主没有目录）时是 no-op。
 *
 * 由 `tsdown.host.config.ts` 同一次构建里 entry 与 codex-routes 共同引用，输出为同一份
 * `shared/` 块——两条入口拿到的是同一个模块级变量，不会各持一份。
 */

/** 宿主行的注册协调实现（自己读当前选择，决定撤空 / 注册路由）。 */
export type ReconcileRegistration = () => void

/** 宿主行注入的协调实现；未注入前是 no-op。 */
let reconcile: ReconcileRegistration = () => undefined

/**
 * 宿主行注入注册协调实现。
 * @param fn - 协调实现（读盘 → 按当前选择撤空 / 注册路由）。
 */
export function setReconcileRegistration(fn: ReconcileRegistration): void {
  reconcile = fn
}

/**
 * 路由行在保存勾选 / 切换 hidden 后调用：让宿主行重新协调注册。
 */
export function reconcileProviderRoute(): void {
  reconcile()
}
