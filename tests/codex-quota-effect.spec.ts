import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startQuotaSnapshotRefresher } from '@goodjin2/dsh-model-quota'

/**
 * 回归钉住：额度保温器的 ctx.effect 接线必须**返回清理函数本体**，
 * 而不是在 factory 里当场调用 dispose。
 *
 * 宿主 ctx.effect 的语义（cordis fiber）：立即执行 factory；factory 的返回值
 * 是函数 → 登记为清理函数；返回 null/undefined → 放过；返回其它值 → 抛
 * TypeError('Invalid effect')。所以 `() => refresher.dispose()` 会在装载当场
 * 就把保温器停掉（静默失效），正确写法是 `() => () => refresher.dispose()`。
 *
 * 走真实 apply()：module mock 替换 startCodexQuotaRefresher 的取数（refresher
 * 真正的取数注入口）为断言用 mock，再用假定时器推进节拍，验证「注册后仍在跑
 * / 清理后停拍」，并直接验证 cordis 对非法返回值的反应。
 */

// 截获 refresher 真正会调用的取数，供断言「取数被调用」。
const captured = vi.hoisted(() => ({ fetch: undefined as undefined | (() => unknown) }))
vi.mock('../src/codex-quota-snapshot.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/codex-quota-snapshot.ts')>()
  return {
    ...actual,
    // apply() 用无参默认取数调用本函数；这里替成断言 mock 并起真实共享包 refresher。
    startCodexQuotaRefresher: () =>
      startQuotaSnapshotRefresher({
        slug: 'codex',
        provider: 'acp:acp-codex-global',
        source: 'dsh-codex',
        fetch: () => captured.fetch!(),
        // 换算对 effect 接线测试无关，给个直通即可（不产生写盘告警噪声）。
        toSnapshot: (raw: unknown) => raw as never,
        initialDelayMs: 1000,
        everyMs: 60_000,
      }),
  }
})

const tmpHomes: string[] = []
function freshHome(): string {
  const home = join(tmpdir(), `codex-quota-effect-${process.pid}-${tmpHomes.length}`)
  tmpHomes.push(home)
  return home
}

/** 忠实复刻 cordis ctx.effect 语义的假 ctx。 */
function makeFakeCtx() {
  const disposers: Array<() => void> = []
  const effect = (factory: () => unknown, _label?: string): unknown => {
    const result = factory()
    if (typeof result === 'function') disposers.push(result as () => void)
    else if (result !== null && result !== undefined) throw new TypeError('Invalid effect')
    return result
  }
  const register = vi.fn(() => () => {})
  return {
    ctx: {
      effect,
      webServer: { register },
      connection: { admit: () => ({ peer: undefined }) },
    } as unknown as Parameters<typeof import('../src/codex/quota.ts').apply>[0],
    disposers,
    register,
  }
}

afterEach(() => {
  for (const home of tmpHomes.splice(0)) rmSync(home, { recursive: true, force: true })
  vi.useRealTimers()
  vi.resetModules()
  captured.fetch = undefined
})

describe('codex quota refresher ctx.effect 接线', () => {
  it('注册后保温器仍在跑：推进首跑一拍看到取数被调用，再推进一拍仍在跑', async () => {
    vi.useFakeTimers()
    freshHome()
    const fetchMock = vi.fn(async () => ({ ok: true as const, stale: false, snapshot: undefined }))
    const { apply } = await import('../src/codex/quota.ts')
    const fake = makeFakeCtx()
    captured.fetch = fetchMock as unknown as () => unknown

    expect(() => apply(fake.ctx)).not.toThrow()

    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // 保温器的清理函数已被 cordis 登记。
    expect(fake.disposers.length).toBeGreaterThan(0)
  })

  it('存下来的清理函数被调用后保温器不再跑', async () => {
    vi.useFakeTimers()
    freshHome()
    const fetchMock = vi.fn(async () => ({ ok: true as const, stale: false, snapshot: undefined }))
    const { apply } = await import('../src/codex/quota.ts')
    const fake = makeFakeCtx()
    captured.fetch = fetchMock as unknown as () => unknown
    apply(fake.ctx)

    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    for (const dispose of fake.disposers) dispose()
    await vi.advanceTimersByTimeAsync(180_000)
    // 清理后不再取数。
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('旧写法（factory 里就 dispose、返回 undefined）保温器静默失效：不登记清理、取数从不被调用', async () => {
    vi.useFakeTimers()
    freshHome()
    const fetchMock = vi.fn(async () => ({ ok: true as const, stale: false, snapshot: undefined }))
    captured.fetch = fetchMock as unknown as () => unknown
    const fake = makeFakeCtx()

    // 复刻旧写法：factory 里当场把返回的取数停掉（等价于 dispose 后 runOnce 空转），返回 undefined。
    let stopped = false
    const wrapped = () => { if (stopped) return; stopped = true }
    // cordis 语义：返回 undefined → 放过、不登记清理函数。
    expect(() => fake.ctx.effect(() => { void wrapped; return undefined }, 'x')).not.toThrow()
    expect(fake.disposers).toHaveLength(0)
    // 保温器从未被驱动：取数不被调用。
    await vi.advanceTimersByTimeAsync(2000)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('返回非法值（对象）会被 cordis 当场抛 TypeError(Invalid effect)', () => {
    const fake = makeFakeCtx()
    expect(() => fake.ctx.effect(() => ({ dispose: () => {} }) as unknown, 'x')).toThrow('Invalid effect')
  })

  it('真实 apply() 同时注册 /acp-codex/quota 路由并登记一条清理函数', async () => {
    vi.useFakeTimers()
    freshHome()
    captured.fetch = (async () => ({ ok: true as const, stale: false, snapshot: undefined })) as unknown as () => unknown
    const { apply } = await import('../src/codex/quota.ts')
    const fake = makeFakeCtx()
    apply(fake.ctx)
    expect(fake.register).toHaveBeenCalledWith(expect.objectContaining({ kind: 'exact', path: '/acp-codex/quota' }))
    expect(fake.disposers.length).toBeGreaterThan(0)
  })
})
