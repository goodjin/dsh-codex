import { afterEach, describe, it, expect, vi } from 'vitest'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'

/**
 * `GET /acp-codex/session` 的登录状态契约。
 *
 * 2026-12-26 现场：凭据文件在，但官方已拒绝令牌（额度胶囊报「登录已过期」）；
 * 而这条路由只看文件在不在就回「已登录」，于是设置页状态行说已登录、登录按钮不出现、
 * 点「检查授权」也没变化。这里钉住：状态要跟着官方的结论走。
 */

type Credential = { accessToken: string; accountId: string }
const state = vi.hoisted(() => ({
  credential: undefined as Credential | undefined,
  quota: { ok: true, stale: false } as Record<string, unknown>,
  readQuota: vi.fn<() => Promise<Record<string, unknown>>>(),
}))
vi.mock('../src/codex/auth.ts', () => ({ loadCredential: async () => state.credential, refreshCredential: vi.fn() }))
vi.mock('../src/codex/quota.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/codex/quota.ts')>(),
  readQuota: state.readQuota,
}))

type Registered = { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }

function fakeResponse() {
  const chunks: string[] = []
  const res = {
    statusCode: 200,
    writeHead(status: number) { res.statusCode = status; return res },
    end(chunk?: string) { if (chunk !== undefined) chunks.push(chunk) },
    body: () => chunks.join(''),
  }
  return res
}

function fakeRequest(method: string): IncomingMessage {
  const stream = Readable.from([]) as unknown as IncomingMessage
  stream.method = method
  return stream
}

async function sessionRoute(): Promise<Registered> {
  const registered: Registered[] = []
  const ctx = {
    effect: (fn: () => unknown) => { fn(); return () => {} },
    webServer: { register: (route: Registered) => { registered.push(route); return () => {} } },
    connection: { admit: () => ({ peer: null }) },
  }
  const mod = await import('../src/codex-routes.ts')
  mod.apply(ctx as never)
  const route = registered.find(r => r.path === '/acp-codex/session')
  expect(route).toBeDefined()
  return route!
}

afterEach(() => { vi.resetModules(); state.readQuota.mockReset() })

describe('codex session route（登录状态跟着官方结论走）', () => {
  it('没有凭据 → 未登录，不去问官方', async () => {
    state.credential = undefined
    const res = fakeResponse()
    await (await sessionRoute()).handler(fakeRequest('GET'), res as unknown as ServerResponse)
    expect(JSON.parse(res.body())).toEqual({ ok: true, signedIn: false })
    expect(state.readQuota).not.toHaveBeenCalled()
  })

  it('有凭据且额度读取正常 → 已登录', async () => {
    state.credential = { accessToken: 'fresh', accountId: 'a' }
    state.readQuota.mockResolvedValue({ ok: true, stale: false })
    const res = fakeResponse()
    await (await sessionRoute()).handler(fakeRequest('GET'), res as unknown as ServerResponse)
    expect(state.readQuota).toHaveBeenCalledTimes(1)
    expect(JSON.parse(res.body())).toEqual({ ok: true, signedIn: true })
  })

  it('刷新后官方仍拒绝 → 未登录并带上原因', async () => {
    state.credential = { accessToken: 'stale', accountId: 'a' }
    state.readQuota.mockResolvedValue({ ok: false, stale: false, error: 'Codex 登录已过期，请重新登录' })
    const res = fakeResponse()
    await (await sessionRoute()).handler(fakeRequest('GET'), res as unknown as ServerResponse)
    expect(JSON.parse(res.body())).toEqual({ ok: true, signedIn: false, reason: 'Codex 登录已过期，请重新登录' })
  })

  it('网络失败之类的读取错误不算过期 → 仍算已登录', async () => {
    state.credential = { accessToken: 'fresh', accountId: 'a' }
    state.readQuota.mockResolvedValue({ ok: false, stale: false, error: '官方额度暂时无法读取，请稍后重试' })
    const res = fakeResponse()
    await (await sessionRoute()).handler(fakeRequest('GET'), res as unknown as ServerResponse)
    expect(JSON.parse(res.body())).toEqual({ ok: true, signedIn: true })
  })

  it('不是 GET → 405', async () => {
    state.credential = { accessToken: 'fresh', accountId: 'a' }
    const res = fakeResponse()
    await (await sessionRoute()).handler(fakeRequest('POST'), res as unknown as ServerResponse)
    expect(res.statusCode).toBe(405)
  })
})
