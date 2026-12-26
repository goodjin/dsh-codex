import type { IncomingMessage, ServerResponse } from 'node:http'
import { loadCredential, refreshCredential, type CodexCredential } from './auth.ts'
import { buildHeaders, CODEX_USAGE_URL, parseQuotaHeaders, parseUsageQuota, type CodexQuota } from './endpoints.ts'
import { startCodexQuotaRefresher, toQuotaSnapshot, writeCodexQuotaSnapshot } from '../codex-quota-snapshot.ts'

export const name = 'acp-codex-quota'
export const inject = ['webServer', 'connection']
export type QuotaSnapshot = { quota: CodexQuota; updatedAt: number; source: 'official-usage' | 'official-response' }
export type QuotaReply = { ok: boolean; snapshot?: QuotaSnapshot; stale: boolean; error?: string }
const REFRESH_MS = 60_000
/** 官方拒绝凭据（刷新后仍 401）时的那句：设置页的「检查授权」靠它判定登录已过期。 */
const AUTH_EXPIRED_ERROR = 'Codex 登录已过期，请重新登录'
let owner: string | undefined
/** 当前这份状态对应的 access_token：换了（终端重新登录、刷新、推理路径刷过）就当换了凭据，旧结论作废。 */
let token: string | undefined
let snapshot: QuotaSnapshot | undefined
let lastAttempt = -Infinity
let refreshError: string | undefined
let pending: Promise<void> | undefined
let generation = 0
function selectAccount(account: string | undefined, accessToken?: string): void {
  // 还没记过令牌（刚换账号、或只有推理路径的响应头进来过）就先认下这次带来的，不动旧快照。
  if (owner === account && (accessToken === undefined || token === undefined || accessToken === token)) {
    if (accessToken !== undefined) token = accessToken
    return
  }
  owner = account; token = accessToken; snapshot = undefined; lastAttempt = -Infinity; refreshError = undefined; pending = undefined; generation++
}
export function updateQuota(headers: Record<string, string>, accountId?: string): void {
  selectAccount(accountId)
  const quota = parseQuotaHeaders(headers)
  if (quota) snapshot = { quota, updatedAt: Date.now(), source: 'official-response' }
}
/** Retain the last official snapshot; callers use readQuota metadata to show freshness. */
export function getQuota(): CodexQuota | undefined { return snapshot?.quota }
export async function readQuota(): Promise<QuotaReply> {
  const credential = await loadCredential()
  selectAccount(credential?.accountId, credential?.accessToken)
  if (!credential) return { ok: false, stale: false, error: '未登录 Codex' }
  if (!pending && Date.now() - lastAttempt >= REFRESH_MS) {
    lastAttempt = Date.now()
    const epoch = generation, startedAt = lastAttempt
    const task = (async () => {
      try {
        let response = await fetchUsage(credential)
        if (response.status === 401) {
          // 401 多半只是 access_token 到期（约 10 天一次），refresh_token 还活着：先刷新再试一次，
          // 别一上来就让用户重新登录。刷新前重读一次磁盘——Codex CLI 或推理路径可能刚刷过，
          // 令牌变了就直接用新的，不再拿旧 refresh_token 多刷一遍。
          const latest = await loadCredential()
          let renewed: CodexCredential | undefined
          if (latest !== undefined && latest.accessToken !== credential.accessToken) renewed = latest
          else {
            try { renewed = await refreshCredential(credential) } catch { renewed = undefined }
          }
          if (epoch !== generation) return
          if (renewed !== undefined) response = await fetchUsage(renewed)
        }
        if (epoch !== generation) return
        if (!response.ok) {
          if (response.status === 401 || response.status === 403) snapshot = undefined
          throw new Error(response.status === 401 ? AUTH_EXPIRED_ERROR : `官方额度读取失败（HTTP ${response.status}）`)
        }
        const quota = parseUsageQuota(await response.json())
        if (epoch !== generation) return
        if (!quota) throw new Error('官方未返回可识别的额度数据')
        // An in-flight usage request must not overwrite a newer inference snapshot.
        if (!snapshot || snapshot.updatedAt <= startedAt) snapshot = { quota, updatedAt: Date.now(), source: 'official-usage' }
        refreshError = undefined
      } catch (error) {
        if (epoch === generation) {
          const known = error instanceof Error && (error.message.startsWith('官方') || error.message.startsWith('Codex 登录'))
          refreshError = known ? error.message : '官方额度暂时无法读取，请稍后重试'
        }
      }
    })()
    pending = task
    void task.finally(() => { if (pending === task) pending = undefined }).catch(() => {})
  }
  await pending
  if (credential.accountId !== owner) return { ok: false, stale: true, error: '账号已切换，等待刷新' }
  const now = Date.now(), q = snapshot?.quota
  const expiredWindow = [q?.primaryResetAt, q?.secondaryResetAt].some(at => at !== undefined && at * 1000 <= now)
  return {
    ok: snapshot !== undefined, ...(snapshot ? { snapshot } : {}),
    stale: snapshot !== undefined && (refreshError !== undefined || now - snapshot.updatedAt > 5 * REFRESH_MS || expiredWindow),
    ...(refreshError ? { error: refreshError } : {}),
  }
}
function fetchUsage(credential: CodexCredential): Promise<Response> {
  return fetch(CODEX_USAGE_URL, { headers: { ...buildHeaders(credential), Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
}
/**
 * 额度读取对登录态的结论：凭据在、刷新后官方仍拒绝 → 返回那句「登录已过期」；
 * 其余情况（正常、未登录、网络失败、账号切换中）→ undefined。设置页的「检查授权」据此判定。
 */
export function authExpiredError(reply: QuotaReply): string | undefined {
  return reply.error === AUTH_EXPIRED_ERROR ? reply.error : undefined
}
type RouteContext = {
  effect: (fn: () => unknown, label?: string) => unknown
  webServer: { register: (route: { kind: 'exact'; path: string; handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> }) => (() => void) | void }
  connection: { admit: (req: IncomingMessage) => { rejection: number } | { peer: unknown } }
}
export function apply(ctx: RouteContext): void {
  ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/acp-codex/quota', async handler(req, res, peer) {
    try {
      const admission = peer !== undefined ? { peer } : ctx.connection.admit(req)
      if ('rejection' in admission) { res.writeHead(admission.rejection); res.end('unauthorized'); return }
      const result = await readQuota()
      // 每次取数都写一份共享额度快照（fire-and-forget；写盘失败只落告警，不影响应答）。
      // 四态在 toQuotaSnapshot 里如实表达：读不到绝不写成「余量为零」。
      void writeCodexQuotaSnapshot(toQuotaSnapshot(result))
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(result))
    } catch {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, stale: false, error: '额度服务暂不可用' }))
    }
  } }))
  // 5 分钟保温：卸载/停拍时由宿主调用 disposer，不会吊住进程。
  // 宿主 ctx.effect 的语义是「立即执行 factory，返回值是函数才登记为清理函数」，
  // 所以必须返回清理函数本体；写成 () => refresher.dispose() 会在装载当场就 dispose，
  // 保温静默失效。
  const refresher = startCodexQuotaRefresher()
  ctx.effect(() => () => refresher.dispose(), 'dsh-codex: snapshot refresher')
}
