import { afterEach, describe, it, expect, vi } from 'vitest'
type Credential = { accessToken: string; accountId: string; refreshToken?: string }
const auth = vi.hoisted(() => ({
  current: { accessToken: 'fake', accountId: 'account-a' } as Credential | undefined,
  refresh: vi.fn<(...args: unknown[]) => Promise<Credential>>(),
}))
vi.mock('../src/codex/auth.ts', () => ({ loadCredential: async () => auth.current, refreshCredential: auth.refresh }))
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.resetModules(); auth.refresh.mockReset() })
const payload = { plan_type: 'pro', rate_limit: { primary_window: { used_percent: 42, limit_window_seconds: 18000, reset_at: 2000000000 } } }
const expired = 'Codex 登录已过期，请重新登录'

describe('official quota cache', () => {
  it('deduplicates requests and retains stale snapshots on failures', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000000); auth.current = { accessToken: 'fake', accountId: 'a' }
    const fetcher = vi.fn(async () => new Response(JSON.stringify(payload)))
    vi.stubGlobal('fetch', fetcher)
    const { readQuota } = await import('../src/codex/quota.ts')
    const replies = await Promise.all([readQuota(),readQuota()])
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(replies[0]).toMatchObject({ ok: true, stale: false, snapshot: { source: 'official-usage', quota: { primaryPercent: 42, primaryWindowMinutes: 300 } } })
    vi.setSystemTime(1060001); fetcher.mockRejectedValueOnce(new TypeError('network down'))
    expect(await readQuota()).toMatchObject({ ok: true, stale: true, snapshot: replies[0]?.snapshot, error: expect.any(String) })
  })
  it('clears old account data on logout and never substitutes zero for missing fields', async () => {
    auth.current = { accessToken: 'fake', accountId: 'a' }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(payload))))
    const { readQuota } = await import('../src/codex/quota.ts')
    await readQuota(); auth.current = undefined
    expect(await readQuota()).toEqual({ ok: false, stale: false, error: '未登录 Codex' })
    auth.current = { accessToken: 'fake', accountId: 'b' }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ plan_type: 'plus' }))))
    expect((await readQuota()).snapshot?.quota).toEqual({ planType: 'plus' })
  })
  it('ignores an old account request finishing after a switch', async () => {
    auth.current = { accessToken: 'fake', accountId: 'a' }
    let resolve!: (response: Response) => void
    const first = new Promise<Response>(r => { resolve = r })
    vi.stubGlobal('fetch', vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(new Response(JSON.stringify({plan_type:'plus'}))))
    const { readQuota } = await import('../src/codex/quota.ts')
    const previous = readQuota(); await Promise.resolve(); await Promise.resolve()
    auth.current = { accessToken: 'fake', accountId: 'b' }; await readQuota()
    resolve(new Response(JSON.stringify(payload))); await previous
    expect((await readQuota()).snapshot?.quota).toEqual({planType:'plus'})
  })
  it('retains header snapshots after 30s and marks an elapsed reset stale', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000000)
    auth.current = { accessToken: 'fake', accountId: 'a' }
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    const { updateQuota, getQuota, readQuota } = await import('../src/codex/quota.ts')
    updateQuota({'x-codex-primary-used-percent':'0','x-codex-primary-reset-after-seconds':'30'}, 'a')
    vi.setSystemTime(1031000)
    expect(getQuota()?.primaryPercent).toBe(0)
    expect(await readQuota()).toMatchObject({stale:true,snapshot:{quota:{primaryResetAt:1030}}})
  })
})

/**
 * 官方 401 ≠ 要重新登录：access_token 约 10 天到期一次，refresh_token 还活着时刷一下就好。
 *
 * 2026-12-26 现场：额度胶囊报「登录已过期」，而设置页状态行说「已登录」、点「检查授权」没反应。
 * 这里钉住：401 先刷新再重试；只有刷新也救不回来才报过期，且这句要能被设置页识别。
 */
describe('官方 401 时先刷新令牌再重试', () => {
  const stale: Credential = { accessToken: 'stale', accountId: 'a', refreshToken: 'rt' }
  const unauthorized = () => new Response('', { status: 401 })

  it('刷新成功 → 用新令牌重试拿到快照，不报过期', async () => {
    auth.current = stale
    auth.refresh.mockResolvedValue({ accessToken: 'fresh', accountId: 'a', refreshToken: 'rt2' })
    const fetcher = vi.fn().mockResolvedValueOnce(unauthorized()).mockResolvedValueOnce(new Response(JSON.stringify(payload)))
    vi.stubGlobal('fetch', fetcher)
    const { readQuota, authExpiredError } = await import('../src/codex/quota.ts')
    const reply = await readQuota()
    expect(auth.refresh).toHaveBeenCalledTimes(1)
    expect(auth.refresh).toHaveBeenCalledWith(stale)
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer fresh' }) }))
    expect(reply).toMatchObject({ ok: true, stale: false, snapshot: { source: 'official-usage' } })
    expect(reply.error).toBeUndefined()
    expect(authExpiredError(reply)).toBeUndefined()
  })

  it('磁盘上的令牌已经被别处刷过 → 直接用新的，不再刷新一次', async () => {
    auth.current = stale
    const fetcher = vi.fn().mockImplementationOnce(async () => { auth.current = { accessToken: 'cli-fresh', accountId: 'a', refreshToken: 'rt2' }; return unauthorized() })
      .mockResolvedValueOnce(new Response(JSON.stringify(payload)))
    vi.stubGlobal('fetch', fetcher)
    const { readQuota } = await import('../src/codex/quota.ts')
    expect(await readQuota()).toMatchObject({ ok: true })
    expect(auth.refresh).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer cli-fresh' }) }))
  })

  it('刷新失败 → 报登录已过期并清掉旧快照', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000000)
    auth.current = stale
    auth.refresh.mockRejectedValue(new Error('Codex token 刷新失败 (400)'))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(payload))))
    const { readQuota, authExpiredError } = await import('../src/codex/quota.ts')
    expect(await readQuota()).toMatchObject({ ok: true })
    vi.setSystemTime(1060001)
    vi.stubGlobal('fetch', vi.fn(async () => unauthorized()))
    const reply = await readQuota()
    expect(auth.refresh).toHaveBeenCalledTimes(1)
    expect(reply).toEqual({ ok: false, stale: false, error: expired })
    expect(authExpiredError(reply)).toBe(expired)
  })

  it('刷新成功但重试仍 401 → 报登录已过期', async () => {
    auth.current = stale
    auth.refresh.mockResolvedValue({ accessToken: 'fresh', accountId: 'a' })
    const fetcher = vi.fn(async () => unauthorized())
    vi.stubGlobal('fetch', fetcher)
    const { readQuota, authExpiredError } = await import('../src/codex/quota.ts')
    const reply = await readQuota()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(reply).toEqual({ ok: false, stale: false, error: expired })
    expect(authExpiredError(reply)).toBe(expired)
  })

  it('网络失败不算登录过期', async () => {
    auth.current = stale
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network down') }))
    const { readQuota, authExpiredError } = await import('../src/codex/quota.ts')
    const reply = await readQuota()
    expect(auth.refresh).not.toHaveBeenCalled()
    expect(reply).toEqual({ ok: false, stale: false, error: '官方额度暂时无法读取，请稍后重试' })
    expect(authExpiredError(reply)).toBeUndefined()
  })

  it('用户重新登录后（令牌变了）立刻重读，过期结论不再卡 60 秒', async () => {
    auth.current = stale
    auth.refresh.mockRejectedValue(new Error('Codex token 刷新失败 (400)'))
    const fetcher = vi.fn().mockResolvedValueOnce(unauthorized())
    vi.stubGlobal('fetch', fetcher)
    const { readQuota } = await import('../src/codex/quota.ts')
    expect((await readQuota()).error).toBe(expired)
    // 设置页登录流程写回 auth.json：同一个账号、新令牌。
    auth.current = { accessToken: 'relogin', accountId: 'a', refreshToken: 'rt3' }
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify(payload)))
    expect(await readQuota()).toMatchObject({ ok: true })
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
})
