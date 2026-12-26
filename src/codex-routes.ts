/**
 * Codex 宿主路由：会话状态、模型清单、登录。
 *
 * GET /acp-codex/session → 登录状态（真校验：凭据在还要官方认；刷新后仍被拒才报过期并带 reason）
 * GET /acp-codex/models → 模型清单 + 用户勾了哪些 + 是否显式隐藏
 * POST /acp-codex/models → 保存用户勾选的模型 / 刷新目录 / 开关「在模型选择器里显示 Codex」
 * POST /acp-codex/login → 启动 OAuth 登录流程（PKCE）
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { loadCredential } from './codex/auth.ts'
import { loadCatalog } from './codex/catalog.ts'
import { startCodexLogin } from './codex/login.ts'
import { currentHidden, currentSelection, hideSelection, resetSelection, saveSelection, showSelection } from './codex/selection.ts'
import { reconcileProviderRoute } from './codex/reconcile.ts'
import { refreshCodexModels } from './codex-model.ts'
import { authExpiredError, readQuota } from './codex/quota.ts'

export const name = 'acp-codex-routes'
export const inject = ['webServer', 'connection']

type RouteContext = {
  effect: (fn: () => unknown) => unknown
  webServer: {
    register: (route: {
      kind: 'exact'
      path: string
      handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>
    }) => (() => void) | void
  }
  connection: {
    admit: (req: IncomingMessage) => { rejection: number } | { peer: unknown }
  }
}

function send(res: ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

/**
 * 注册 Codex 宿主路由。
 */
export function apply(ctx: RouteContext): void {
  ctx.effect(() => {
    // GET /acp-codex/session — 登录状态
    ctx.webServer.register({
      kind: 'exact',
      path: '/acp-codex/session',
      async handler(req, res, peer) {
        const admission = peer !== undefined ? { peer } : ctx.connection.admit(req)
        if ('rejection' in admission) { res.writeHead(admission.rejection); res.end('unauthorized'); return }
        if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }); res.end('method not allowed'); return }
        try {
          const cred = await loadCredential()
          if (cred === undefined) { send(res, { ok: true, signedIn: false }); return }
          // 凭据文件在 ≠ 登录还有效：借额度读取问一次官方（自带 60 秒节流，401 会先自动刷新再重试）。
          // 刷新后仍被拒才算「登录已过期」并带上原因；网络失败之类不算——那不该把人登出。
          const expired = authExpiredError(await readQuota())
          send(res, expired === undefined ? { ok: true, signedIn: true } : { ok: true, signedIn: false, reason: expired })
        } catch {
          send(res, { ok: false, error: '读取凭据失败' })
        }
      },
    })

    // GET/POST /acp-codex/models — 模型清单与用户勾选
    ctx.webServer.register({
      kind: 'exact',
      path: '/acp-codex/models',
      async handler(req, res, peer) {
        const admission = peer !== undefined ? { peer } : ctx.connection.admit(req)
        if ('rejection' in admission) { res.writeHead(admission.rejection); res.end('unauthorized'); return }
        if (req.method !== 'GET' && req.method !== 'POST') { res.writeHead(405, { Allow: 'GET, POST' }); res.end('method not allowed'); return }
        try {
          const catalog = await loadCatalog()
          const models = catalog.map(m => ({
            id: m.id,
            name: m.name,
            contextWindow: m.contextWindow,
            efforts: m.efforts,
          }))
          const all = models.map(m => m.id)

          if (req.method === 'POST') {
            // 勾选只改「选择器里显示哪几个」，不影响模型能不能被请求。
            const body = await readBody(req)
            // action=refresh：重读目录并重新发布——Codex CLI 随时会改写那份缓存，
            // 清单变了要能当场刷到选择器里，不用等宿主重启。
            if (body.action === 'refresh') {
              await refreshCodexModels()
              const fresh = (await loadCatalog()).map(m => ({
                id: m.id,
                name: m.name,
                contextWindow: m.contextWindow,
                efforts: m.efforts,
              }))
              send(res, { ok: true, models: fresh, selected: currentSelection() ?? fresh.map(m => m.id), custom: currentSelection() !== undefined, hidden: currentHidden(), default: fresh.map(m => m.id) })
              return
            }
            // visible=false：用户关掉「在模型选择器里显示 Codex」——只加隐藏标记、不动勾选，
            // 宿主重新发布空清单，整组从目录里消失。visible=true：去掉标记，恢复关掉前那份勾选。
            // 这条路径与「空名单 = 没勾过 = 全显」的兜底（防零模型事故）分开：
            // 只有带标记的名单才隐藏，没有 ids / ids 为空且没标记都不隐藏。
            if (body.visible === false || body.visible === true) {
              if (body.visible) await showSelection()
              else await hideSelection()
              // 等发布落地再应答：界面下一步要刷新的就是这份目录。
              await refreshCodexModels()
              // hidden 开关改了整组的发布 / 路由：让宿主行重新协调一次（hidden 时撤路由）。
              reconcileProviderRoute()
              send(res, {
                ok: true,
                selected: currentSelection() ?? all,
                custom: currentSelection() !== undefined,
                hidden: currentHidden(),
              })
              return
            }
            // 空数组 = 一个都不选（主动收起）；没有 ids 字段 = 回到默认那一份。
            const ids = body.ids
            if (ids === undefined) await resetSelection()
            else await saveSelection(ids)
            // 勾选只失效发布状态，模型清单本身继续用上游那份。
            // 后台重新发布勾选子集：响应不等待，失败也不影响「已保存」。
            void refreshCodexModels().catch(() => {})
            // 让宿主行按新选择重新协调注册（勾空 = 撤路由；恢复任一条目 = 注册回来）。
            reconcileProviderRoute()
            send(res, { ok: true, selected: ids ?? all, custom: ids !== undefined, hidden: false })
            return
          }

          // GET：整份清单 + 用户勾了哪些 + 默认那一份（设置段据此画勾选列表）。
          const stored = currentSelection()
          send(res, {
            ok: true,
            models,
            // 显式隐藏时一个都不算选中：界面据此把开关画成关闭态。
            selected: stored ?? all,
            custom: stored !== undefined,
            hidden: currentHidden(),
            default: all,
          })
        } catch {
          send(res, { ok: false, error: '读取模型清单失败' })
        }
      },
    })

    // POST /acp-codex/login — 启动 OAuth 登录
    ctx.webServer.register({
      kind: 'exact',
      path: '/acp-codex/login',
      async handler(req, res, peer) {
        const admission = peer !== undefined ? { peer } : ctx.connection.admit(req)
        if ('rejection' in admission) { res.writeHead(admission.rejection); res.end('unauthorized'); return }
        if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end('method not allowed'); return }
        try {
          const { url } = await startCodexLogin()
          send(res, { ok: true, url })
        } catch (err) {
          send(res, { ok: false, error: err instanceof Error ? err.message : String(err) })
        }
      },
    })
  })
}

/**
 * 读请求体。
 *
 * 四种意思：`ids` 数组 = 勾成这些；`action: 'refresh'` = 重读目录并重新发布；
 * `visible: false/true` = 关掉/恢复「在模型选择器里显示 Codex」；都没有 = 回到默认那一份。
 * @param req - 请求。
 * @returns 请求体里的字段；没有或读不出来是空对象。
 */
async function readBody(req: IncomingMessage): Promise<{ ids?: string[]; action?: string; visible?: boolean }> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const record = parsed as { ids?: unknown; action?: unknown; visible?: unknown }
    const action = typeof record.action === 'string' ? record.action : undefined
    const visible = typeof record.visible === 'boolean' ? record.visible : undefined
    const ids = Array.isArray(record.ids)
      ? record.ids.filter((id): id is string => typeof id === 'string' && id !== '')
      : undefined
    return {
      ...(ids === undefined ? {} : { ids }),
      ...(action === undefined ? {} : { action }),
      ...(visible === undefined ? {} : { visible }),
    }
  } catch {
    return {}
  }
}
