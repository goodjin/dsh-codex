import { describe, it, expect, vi } from 'vitest'
import { refreshGlobalCatalogSnapshot } from '../src/client/catalog-refresh.ts'

/**
 * 开关落盘后，选择器读的那份共享目录快照必须失效重载。
 *
 * 不刷新它，宿主那边清单已经空了，界面却还画着旧的 Codex 组——表现就是
 * 「开关关了但模型还在」。这里把宿主 `modelDirectories` 的形状钉住。
 */
describe('picker catalog snapshot refresh', () => {
  it('调到底层共享 catalog 的 refresh', () => {
    const refresh = vi.fn()
    refreshGlobalCatalogSnapshot(() => ({ catalog: { refresh } }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('穿过 cordis 调用方代理，落到原始实例的 catalog', () => {
    const refresh = vi.fn()
    const proxy = { [Symbol.for('cordis.original')]: { catalog: { refresh } } }
    refreshGlobalCatalogSnapshot(() => proxy)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('服务缺席 / 形状不对 / 读取即抛都静默降级，不把异常抛给界面', () => {
    expect(() => refreshGlobalCatalogSnapshot(() => undefined)).not.toThrow()
    expect(() => refreshGlobalCatalogSnapshot(() => null)).not.toThrow()
    expect(() => refreshGlobalCatalogSnapshot(() => ({ catalog: {} }))).not.toThrow()
    expect(() => refreshGlobalCatalogSnapshot(() => ({ catalog: { refresh: 'nope' } }))).not.toThrow()
    expect(() => refreshGlobalCatalogSnapshot(() => { throw new Error('inactive context') })).not.toThrow()
  })
})
