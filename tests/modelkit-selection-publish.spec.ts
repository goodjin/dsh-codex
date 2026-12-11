/**
 * 选择器看到的清单要按勾选过滤——尤其是运行时清单为空、退回声明清单的那条路。
 * 以前这条路没人过滤，没勾的模型会原样出现在选择器里；解析（resolveModel）不过滤，
 * 老会话里选过、现在没勾的模型照常带着强度轴和上下文信息。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { modelRowAdapter } from '../src/modelkit/model-row-adapter.ts'
import type { ModelRowAdapterLike, ModelRowAdapterOptions, ModelRowSource } from '../src/modelkit/model-row-adapter.ts'
import { applySelection } from '../src/codex/selection.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const PROVIDER = 'acp:codex-selection-test'
const PRESET = 'codex-selection-test'

const DECLARED: ModelRowSource[] = [
  { id: 'alpha', name: 'Alpha', contextWindow: 200000 },
  { id: 'beta', name: 'Beta' },
  { id: 'gamma', name: 'Gamma' },
]

/** 与入口同一写法：把勾选交给本仓的 applySelection。 */
const checked = (ids: string[] | undefined) =>
  (_presetId: string, models: readonly ModelRowSource[]) =>
    // 显式传 undefined 会被 applySelection 当成「没传参」改读进程内勾选，这里直接按全量处理。
    (ids === undefined ? models : applySelection(models, ids, false))

const idsOf = (models: readonly { id: string }[]): string[] => models.map(model => model.id)


/* ---------- 入口接线：走真实 apply()，截下注册给宿主的适配器 ---------- */

async function bootEntry(): Promise<{ adapter: ModelRowAdapterLike; selection: typeof import('../src/codex/selection.ts') }> {
  let adapter: ModelRowAdapterLike | undefined
  const ctx = {
    get(key: string) {
      if (key !== 'llm') throw new Error(`undeclared service: ${key}`)
      return {
        registerAdapter(providers: string[], registered: ModelRowAdapterLike) {
          adapter = registered
          return { replace() {} }
        },
        emit() {},
      }
    },
  }
  const entry = await import('../src/entry.ts')
  entry.apply(ctx as never, { presetId: 'codex-selection-publish-test', agent: 'test', models: DECLARED })
  const selection = await import('../src/codex/selection.ts')
  for (let i = 0; i < 10 && adapter === undefined; i += 1) await new Promise(resolve => setTimeout(resolve, 5))
  if (adapter === undefined) throw new Error('entry did not register an adapter')
  return { adapter, selection }
}

describe('入口把勾选接到清单发布上', () => {
  let home: string
  let previousHome: string | undefined

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'codex-selection-publish-'))
    previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    vi.resetModules()
  })

  afterEach(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(home, { recursive: true, force: true })
  })

  it('只勾 beta → 选择器只看到 beta；整组隐藏 → 一条都不发布', async () => {
    const { adapter, selection } = await bootEntry()
    selection.setCurrentSelection(['beta'])
    expect(idsOf(await adapter.listModels(PROVIDER))).toEqual(['beta'])
    // 整组隐藏开关同样盖住声明清单兜底这条路。
    selection.setCurrentSelection(['beta'])
    const hidden = vi.spyOn(selection, 'currentHidden')
    hidden.mockReturnValue(true)
    expect(await adapter.listModels(PROVIDER)).toEqual([])
  })
})

describe('清单发布按勾选过滤', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('运行时清单为空、退回声明清单时，只发布勾中的模型', async () => {
    const seen: { presetId: string; ids: string[] }[] = []
    const adapter = modelRowAdapter({
      presetId: PRESET, displayName: 'Row', declaredModels: DECLARED,
      runtimeModelsOf: () => undefined,
      selectModels: (presetId, models) => { seen.push({ presetId, ids: idsOf(models) }); return checked(['beta', 'gamma'])(presetId, models) },
    })
    expect(idsOf(await adapter.listModels(PROVIDER))).toEqual(['beta', 'gamma'])
    // 过滤拿到的是这一行自己的 id 和完整的声明清单，不是收拢后的。
    expect(seen).toEqual([{ presetId: PRESET, ids: ['alpha', 'beta', 'gamma'] }])
  })

  it('没勾过（undefined）→ 发布全量；没传过滤回调 → 发布全量', async () => {
    const unchecked = modelRowAdapter({ presetId: PRESET, displayName: 'Row', declaredModels: DECLARED, runtimeModelsOf: () => undefined, selectModels: checked(undefined) })
    expect(idsOf(await unchecked.listModels(PROVIDER))).toEqual(['alpha', 'beta', 'gamma'])
    const plain = modelRowAdapter({ presetId: PRESET, displayName: 'Row', declaredModels: DECLARED, runtimeModelsOf: () => undefined })
    expect(idsOf(await plain.listModels(PROVIDER))).toEqual(['alpha', 'beta', 'gamma'])
  })

  it('全部不选（[]）→ 发布空清单，并留一条警告', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const adapter = modelRowAdapter({ presetId: PRESET, displayName: 'Row', declaredModels: DECLARED, runtimeModelsOf: () => undefined, selectModels: checked([]) })
    expect(await adapter.listModels(PROVIDER)).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).toContain(PRESET)
  })

  it('勾了的 id 都不在当前清单里 → 发布空清单，并留一条警告', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const adapter = modelRowAdapter({ presetId: PRESET, displayName: 'Row', declaredModels: DECLARED, runtimeModelsOf: () => undefined, selectModels: checked(['delta']) })
    expect(await adapter.listModels(PROVIDER)).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('读勾选抛错 → 不抛给宿主，发布全量，并留一条警告', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const adapter = modelRowAdapter({
      presetId: PRESET, displayName: 'Row', declaredModels: DECLARED, runtimeModelsOf: () => undefined,
      selectModels: () => { throw new Error('selection.json is corrupt') },
    })
    expect(idsOf(await adapter.listModels(PROVIDER))).toEqual(['alpha', 'beta', 'gamma'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain('selection.json is corrupt')
  })

  it('运行时清单非空时同样过滤（记录写入时已滤过一次，这里重复过滤不改结果）', async () => {
    const runtime = DECLARED.map(model => ({ ...model, efforts: ['low', 'high'] }))
    const adapter = modelRowAdapter({
      presetId: PRESET, displayName: 'Row', declaredModels: [{ id: 'declared-only', name: 'Declared only' }],
      runtimeModelsOf: () => runtime, selectModels: checked(['gamma']),
    })
    expect(idsOf(await adapter.listModels(PROVIDER))).toEqual(['gamma'])
  })

  it('只按完整 id 比对：勾 alpha-low 不会带上 alpha-high', async () => {
    const split: ModelRowSource[] = [{ id: 'alpha-low', name: 'Alpha low' }, { id: 'alpha-high', name: 'Alpha high' }, { id: 'beta', name: 'Beta' }]
    const adapter = modelRowAdapter({ presetId: PRESET, displayName: 'Row', declaredModels: split, collapseEfforts: false, selectModels: checked(['alpha-low']) })
    expect(idsOf(await adapter.listModels(PROVIDER))).toEqual(['alpha-low'])
  })
})

describe('解析不过滤', () => {
  it('没勾的模型仍按未过滤清单解析，强度轴与上下文窗口都在', async () => {
    const options: ModelRowAdapterOptions = {
      presetId: PRESET, displayName: 'Row',
      declaredModels: [{ id: 'alpha', name: 'Alpha', contextWindow: 200000 }, { id: 'beta', name: 'Beta', contextWindow: 100000 }],
      runtimeModelsOf: () => undefined,
      efforts: [{ id: 'low' }, { id: 'high' }],
    }
    let ensured = 0
    const filtered = modelRowAdapter({ ...options, ensureModels: async () => { ensured += 1 }, selectModels: checked(['alpha']) })
    expect(idsOf(await filtered.listModels(PROVIDER))).toEqual(['alpha'])

    const before = ensured
    const resolved = await filtered.resolveModel(PROVIDER, 'beta')
    // 解析前先把清单备好，否则运行时清单还没进来时只能回落成光杆元数据。
    expect(ensured).toBe(before + 1)
    const [expectedBeta] = (await modelRowAdapter(options).listModels(PROVIDER)).filter(model => model.id === 'beta')
    expect(resolved).toEqual(expectedBeta)
    expect(resolved.reasoning?.efforts.map(effort => effort.id)).toEqual(['low', 'high'])
    expect(resolved.context?.contextWindow).toBe(100000)
  })
})

describe('整组隐藏（codex）', () => {
  it('隐藏开关打开时，声明清单兜底这条路也一条不发布', async () => {
    const hidden = (_presetId: string, models: readonly ModelRowSource[]) => applySelection(models, ['alpha'], true)
    const adapter = modelRowAdapter({ presetId: PRESET, displayName: 'Row', declaredModels: DECLARED, runtimeModelsOf: () => undefined, selectModels: hidden })
    expect(await adapter.listModels(PROVIDER)).toEqual([])
  })
})
