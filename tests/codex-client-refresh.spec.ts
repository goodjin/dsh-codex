import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isValidElement } from 'react'
import type { ReactNode } from 'react'

const hooks = vi.hoisted(() => ({ values: [] as unknown[], setters: [] as ReturnType<typeof vi.fn>[], index: 0, levelsRefresh: vi.fn() }))
vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: () => { const i = hooks.index++; return [hooks.values[i], hooks.setters[i]] },
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
}))
vi.mock('@goodjin2/dsh-model-settings-ui', async (importOriginal) => ({
  ...await importOriginal<typeof import('@goodjin2/dsh-model-settings-ui')>(),
  useModelLevels: () => ({ refresh: hooks.levelsRefresh, row: () => undefined }),
}))
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconGaugeOutlineRegular: () => null, IconDatabaseOutlineRegular: () => null,
}))
const { apply, requestRefresh } = await import('../src/client/index.tsx')

beforeEach(() => {
  hooks.index = 0
  hooks.values = [{ signedIn: true }, { models: [{ id: 'old', name: 'Old' }], selected: ['old'], custom: false, hidden: false }, '', false]
  hooks.setters = hooks.values.map(() => vi.fn())
  hooks.levelsRefresh.mockClear()
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

function response(body: unknown, status = 200) { return new Response(JSON.stringify(body), { status }) }

function refreshHandler(node: ReactNode): (() => void) | undefined {
  if (Array.isArray(node)) return node.map(refreshHandler).find(Boolean)
  if (!isValidElement<{ onRefresh?: () => void; children?: ReactNode }>(node)) return undefined
  return node.props.onRefresh ?? refreshHandler(node.props.children)
}

function mountSettings() {
  const pickerRefresh = vi.fn()
  let component: ((props: object) => ReactNode) | undefined
  apply({
    slots: {
      inject: (name: string, fn: () => void) => { if (name === 'settings.section') fn() },
      register: (_options: unknown, view: (props: object) => ReactNode) => { component = view },
    },
    modelDirectories: { catalog: { refresh: pickerRefresh } },
  }, {})
  const refresh = refreshHandler(component!({}))
  expect(refresh).toBeTypeOf('function')
  return { refresh: refresh!, pickerRefresh }
}

describe('requestRefresh', () => {
  it('requires business ok=true and propagates the server error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({ ok: false, error: '读取模型清单失败' })))
    await expect(requestRefresh()).rejects.toThrow('读取模型清单失败')
  })
  it('rejects missing business status rather than treating HTTP 200 as success', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({})))
    await expect(requestRefresh()).rejects.toThrow('刷新模型列表失败')
  })
  it('propagates HTTP failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response({}, 503)))
    await expect(requestRefresh()).rejects.toThrow('503')
  })
  it('posts the refresh action and accepts business success', async () => {
    const fetcher = vi.fn(async () => response({ ok: true }))
    vi.stubGlobal('fetch', fetcher)
    await expect(requestRefresh()).resolves.toBeUndefined()
    expect(fetcher).toHaveBeenCalledWith('/acp-codex/models', expect.objectContaining({ method: 'POST', body: '{"action":"refresh"}' }))
  })
})

describe('settings refresh callback', () => {
  it('refreshes picker only after host success, then reloads settings and levels', async () => {
    const { refresh, pickerRefresh } = mountSettings()
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        expect(pickerRefresh).not.toHaveBeenCalled()
        return response({ ok: true })
      }
      expect(pickerRefresh).toHaveBeenCalledTimes(1)
      return response({ ok: true, models: [{ id: 'new', name: 'New' }], selected: ['new'] })
    })
    vi.stubGlobal('fetch', fetcher)
    refresh()
    await vi.waitFor(() => expect(hooks.setters[3]).toHaveBeenLastCalledWith(false))
    expect(hooks.setters[1]).toHaveBeenCalledWith(expect.objectContaining({ models: [expect.objectContaining({ id: 'new' })] }))
    expect(hooks.levelsRefresh).toHaveBeenCalledTimes(1)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })
  it.each(['business', 'network'])('logs %s failure, retains old list and clears busy without refreshing caches', async kind => {
    const { refresh, pickerRefresh } = mountSettings()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (kind === 'network') throw new Error('offline')
      return response({ ok: false, error: '读取模型清单失败' })
    }))
    refresh()
    await vi.waitFor(() => expect(hooks.setters[3]).toHaveBeenLastCalledWith(false))
    expect(error).toHaveBeenCalledWith('[codex] 刷新模型列表失败', expect.any(Error))
    expect(hooks.setters[1]).not.toHaveBeenCalled()
    expect(pickerRefresh).not.toHaveBeenCalled()
    expect(hooks.levelsRefresh).not.toHaveBeenCalled()
  })
})
