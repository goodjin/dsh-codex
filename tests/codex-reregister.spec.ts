/**
 * 撤空之后还能不能把路由填回来。
 *
 * 现场（2026-12-09）：勾选「全部不选」或关掉「在模型选择器里显示 Codex」之后，
 * 注册句柄通过 `replace([])` 把本组从运行时目录里撤掉；再勾回来时，旧的协调逻辑
 * 只看 `registration === undefined`，把「撤空过」当成「注册着」，于是永远不再
 * `replace([provider])` —— 结果是设置页里勾着、选择器里整组不见了，只有重启宿主
 * 才恢复。这组用例锁住「撤空 → 勾回」这条路径，别再退化。
 *
 * 走真实 `apply()`：假 registry 只记录 registerAdapter / replace / emit 的调用，
 * 不碰真宿主；`DSH_HOME` 指到临时目录，避免读到本机真实勾选。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'

const PROVIDER = 'acp:codex-reregister-test'

type Harness = {
  /** 每次 registerAdapter / replace 的入参，按调用顺序。 */
  puts: string[][]
  /** 收到的目录变更事件名。 */
  events: string[]
  /** registerAdapter 被调用了几次（撤空再恢复不许重复注册）。 */
  registerCalls: () => number
  /** 当前路由是否在集合里（`replace([])` 之后为 false）。 */
  isRegistered: () => boolean
}

let home: string
let previousHome: string | undefined

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codex-reregister-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  vi.resetModules()
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

/** 挂上真实的 entry.apply，等启动链（异步读盘 + 注册）跑完。 */
async function boot(): Promise<{ harness: Harness; selection: typeof import('../src/codex/selection.ts'); reconcile: () => void }> {
  const puts: string[][] = []
  const events: string[] = []
  let registerCalls = 0
  let registered = false
  const ctx = {
    get(key: string) {
      if (key !== 'llm') throw new Error(`undeclared service: ${key}`)
      return {
        registerAdapter(routes: string[]) {
          if (routes.length === 0) throw new Error('an adapter must register at least one provider')
          registerCalls += 1
          registered = true
          puts.push([...routes])
          return {
            replace(next: string[]) {
              puts.push([...next])
              registered = next.length > 0
            },
          }
        },
        emit(name: string) {
          events.push(name)
        },
      }
    },
  }
  const entry = await import('../src/entry.ts')
  entry.apply(ctx as never, { presetId: 'codex-reregister-test', agent: 'test' })
  await new Promise(resolve => setTimeout(resolve, 50))
  const selection = await import('../src/codex/selection.ts')
  const bridge = await import('../src/codex/reconcile.ts')
  return {
    harness: { puts, events, registerCalls: () => registerCalls, isRegistered: () => registered },
    selection,
    reconcile: () => bridge.reconcileProviderRoute(),
  }
}

describe('撤空之后再勾回：路由要重新填上', () => {
  it('启动时按非空勾选注册本组', async () => {
    const { harness } = await boot()
    expect(harness.registerCalls()).toBe(1)
    expect(harness.puts[0]).toEqual([PROVIDER])
    expect(harness.isRegistered()).toBe(true)
  })

  it('空名单 → replace([])；再勾回一条 → replace([provider])（不再重复 registerAdapter）', async () => {
    const { harness, selection, reconcile } = await boot()

    // 全部不选：撤空本组路由。
    selection.setCurrentSelection([])
    reconcile()
    expect(harness.puts.at(-1)).toEqual([])
    expect(harness.isRegistered()).toBe(false)

    // 勾回任意一条：必须把路由填回去，且不许再 registerAdapter（撞 DUPLICATE_ADAPTER）。
    selection.setCurrentSelection(['gpt-6-astra'])
    reconcile()
    expect(harness.puts.at(-1)).toEqual([PROVIDER])
    expect(harness.isRegistered()).toBe(true)
    expect(harness.registerCalls()).toBe(1)
  })

  it('恢复时补发一次目录变更事件（否则选择器里的旧目录缓存不会重建）', async () => {
    const { harness, selection, reconcile } = await boot()
    selection.setCurrentSelection([])
    reconcile()
    const before = harness.events.length

    selection.setCurrentSelection(['gpt-6.2-sol'])
    reconcile()
    expect(harness.events.length).toBeGreaterThan(before)
  })

  it('重复协调不重复动作：已是撤空态再保存空名单、已是路由态再勾选，都不再 replace', async () => {
    const { harness, selection, reconcile } = await boot()

    selection.setCurrentSelection([])
    reconcile()
    const afterFirstRetract = harness.puts.length
    reconcile()
    expect(harness.puts.length).toBe(afterFirstRetract)

    selection.setCurrentSelection(['gpt-6-sol'])
    reconcile()
    const afterFirstRestore = harness.puts.length
    reconcile()
    expect(harness.puts.length).toBe(afterFirstRestore)
  })
})
