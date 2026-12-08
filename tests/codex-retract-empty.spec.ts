/**
 * Codex「全部不选 = 主动撤销本组 provider 路由」的小型注册生命周期。
 *
 * 行为口径（用户拍定）：
 * - 一组全部不选 = 主动撤销本组路由：注册句柄 `replace([])`，运行时目录（llm.listProviders）
 *   里不再有这个 id，后续请求到不了上游（adapter.stream 起点再查一次门禁，宿主侧
 *   prepareCall 捕获旧对象也拦不住，真正的拒绝在流的起点）；
 * - 重新勾任意一条 = `replace([provider])` 恢复本组路由；句柄只有一份，绝不重复
 *   registerAdapter（撞 DUPLICATE_ADAPTER）；
 * - 启动先读勾选落定、再决定注册与否；首次启动就是空名单 → 先注册再撤空（宿主不允许
 *   空名单首注册），最终运行时目录里没有本组；
 * - 存储里的空数组唯一语义 = 收起：不加版本号、不改写旧值；旧数据里的空名单升级后就是
 *   「收起」（不注册路由），用户要恢复自己去设置里勾。
 * - 拒绝用宿主原生英文报错，不做中文映射；恢复提示只在设置页。
 */

import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MODELS = [{ id: 'gpt-6.1-sol', name: 'Sol' }, { id: 'gpt-6.1-luna', name: 'Luna' }]

async function loadSelMod() {
  return import('../src/codex/selection.ts')
}

describe('applySelection：显式空名单 = 收起（不再折回全显）', () => {
  it('没勾过（undefined）→ 默认全显', async () => {
    const { applySelection } = await loadSelMod()
    expect(applySelection(MODELS, undefined)).toEqual(MODELS)
  })

  it('勾了一部分 → 只留勾中的', async () => {
    const { applySelection } = await loadSelMod()
    expect(applySelection(MODELS, ['gpt-6.1-sol'])).toEqual([MODELS[0]])
  })

  it('显式空名单（[]）→ 返回空清单（= 主动收起，不再折回全显）', async () => {
    const { applySelection } = await loadSelMod()
    expect(applySelection(MODELS, [])).toEqual([])
  })

  it('旧空名单 = 收起：反向断言——旧语义（空=全显）已不再成立', async () => {
    // 用户拍定：不做「旧空当全显」的历史迁移特判。旧数据里写 { ids: [] } 升级后就是收起。
    const { applySelection } = await loadSelMod()
    expect(applySelection(MODELS, [])).not.toEqual(MODELS)
    expect(applySelection(MODELS, [])).toHaveLength(0)
  })

  it('hidden 通道独立：与空名单是两回事，都让清单为空但代码分开维护', async () => {
    const { applySelection } = await loadSelMod()
    // hidden = 用户在「在模型选择器里显示 Codex」开关上关掉了整组。
    expect(applySelection(MODELS, ['gpt-6.1-sol'], true)).toEqual([])
    expect(applySelection(MODELS, [], true)).toEqual([])
  })
})

describe('落盘语义：空名单照实写、读回是 []（= 收起，不折回 undefined）', () => {
  it('saveSelection([]) 落盘 { ids: [] }，loadSelection 读回 []', async () => {
    const { saveSelection, loadSelection, currentSelection } = await loadSelMod()
    vi.resetModules()
    const mod = await import('../src/codex/selection.ts')
    const home = mkdtempSync(join(tmpdir(), 'codex-retract-'))
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      await mod.saveSelection([])
      expect(mod.currentSelection()).toEqual([])
      const { readSelectionRecord } = await import('../src/modelkit/selection.ts')
      const record = await readSelectionRecord('codex')
      expect(record?.ids).toEqual([])
      // 模拟重启：重新读回，空名单原样保留（= 收起），不折回 undefined（= 全显）。
      vi.resetModules()
      process.env.DSH_HOME = home
      const fresh = await import('../src/codex/selection.ts')
      const readBack = await fresh.loadSelection()
      expect(readBack).toEqual([])
      expect(fresh.currentSelection()).toEqual([])
      expect(fresh.applySelection(MODELS)).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('settleStartup：首次启动就是空名单 → 注册后撤空（最终不在路由集合）', () => {
  it('空名单读盘落定后 settle：先 register 再 replace([]) 撤空', async () => {
    const home = mkdtempSync(join(tmpdir(), 'codex-startup-empty-'))
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const { writeSelectionRecord } = await import('../src/modelkit/selection.ts')
      await writeSelectionRecord('codex', { ids: [], hidden: false })
      vi.resetModules()
      process.env.DSH_HOME = home
      const sel = await import('../src/codex/selection.ts')
      await sel.loadSelection()
      expect(sel.isSelectionSettled()).toBe(true)
      expect(sel.currentSelection()).toEqual([])

      // 模拟 entry.apply 的 settleStartup + 注册句柄编排（与 zcode/minimax/trae 同款）。
      const ops: Array<{ kind: 'register'; route: string } | { kind: 'withdraw' }> = []
      const provider = 'acp:acp-codex-global'
      let registered = false
      let handle: { replace(next: string[]): void } | undefined
      const registry = {
        registerAdapter(routes: string[]) {
          if (routes.length === 0) throw new Error('an adapter must register at least one provider')
          registered = true
          ops.push({ kind: 'register', route: routes[0]! })
          handle = { replace(next: string[]): void { if (next.length === 0) { registered = false; ops.push({ kind: 'withdraw' }) } } }
          return handle
        },
      }
      const settle = (): void => {
        if (!sel.isSelectionSettled()) return
        const selection = sel.currentSelection()
        if (selection !== undefined && selection.length === 0) {
          if (!registered) registry.registerAdapter([provider])
          handle?.replace([])
          return
        }
        if (!registered) registry.registerAdapter([provider])
      }
      settle()
      // 注册过、又撤空：最终 provider 不在路由集合里。
      expect(registered).toBe(false)
      expect(ops.at(-1)).toEqual({ kind: 'withdraw' })
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('stream 起点准入：本组被收起时流启动即拒（宿主原生报错）', () => {
  /** 迭代一个异步可迭代，捕获它抛出的错误（stream 是同步返回、迭代时才抛）。 */
  async function drain(iter: AsyncIterable<unknown>): Promise<{ ok: boolean; message?: string }> {
    try {
      for await (const _ of iter) void _
      return { ok: true }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }

  it('currentSelection 为 []（收起）→ stream 抛错，不进模型流', async () => {
    const { codexModelStream } = await import('../src/codex-model.ts')
    const { setCurrentSelection, applySelection } = await loadSelMod()
    // 收起：显式空名单。
    setCurrentSelection([])
    expect(applySelection(MODELS)).toEqual([])

    let streamed = false
    const streamFn = codexModelStream(
      { presets: { 'acp-codex-global': { agent: 'codex-global', models: MODELS } } },
      { onRuntimeModels: () => { streamed = true } },
    )
    // 门禁在 modelStream 调用点同步抛出（宿主适配器的 stream 异步生成器里调它，
    // 所以这一同步抛错在真实链路里会变成「迭代即拒」的被拒绝迭代）。
    expect(() => streamFn('acp-codex-global', { provider: 'acp:acp-codex-global', model: 'gpt-6.1-sol', messages: [] })).toThrow(/deselected|Not selected|收起/i)
    expect(streamed).toBe(false)
  })

  it('未收起（勾着）→ 门禁放行（不会因门禁抛错；凭据缺失是另一回事）', async () => {
    const { codexModelStream } = await import('../src/codex-model.ts')
    const { setCurrentSelection } = await loadSelMod()
    setCurrentSelection(['gpt-6.1-sol'])
    const streamFn = codexModelStream(
      { presets: { 'acp-codex-global': { agent: 'codex-global', models: MODELS } } },
      { onRuntimeModels: () => {} },
    )
    const gen = streamFn('acp-codex-global', { provider: 'acp:acp-codex-global', model: 'gpt-6.1-sol', messages: [] })
    expect(gen).toBeDefined()
    // 门禁放行：迭代会因「未找到 Codex 登录凭据」而 finish（不是门禁抛错）。
    const result = await drain(gen!)
    // 不是门禁的「deselected」抛错（凭据缺失走 yield finish，不 throw；或根本不抛）。
    if (!result.ok) expect(result.message).not.toMatch(/deselected|Not selected|收起/i)
  })
})
