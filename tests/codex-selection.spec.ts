import { afterEach, describe, it, expect, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 勾选结果：落盘、读回、过滤模型清单。
 *
 * 这些是「设置里勾了哪些模型 → 选择器里就只剩哪些」的底座：
 * 落盘路径不对、读回来是空、过滤时把默认那份也吃掉，用户勾的东西就白勾。
 */
describe('codex model selection', () => {
  const homes: string[] = []

  afterEach(() => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
    // 勾选快照是模块级状态：每条用例都从「没设置过」重新开始，别让上一条的勾选漏进来。
    vi.resetModules()
  })

  function home(): string {
    const dir = mkdtempSync(join(tmpdir(), 'codex-selection-'))
    homes.push(dir)
    return dir
  }

  it('没勾过时用默认那一份，一个都不过滤掉', async () => {
    const { applySelection } = await import('../src/codex/selection.ts')
    const models = [{ id: 'a' }, { id: 'b' }]
    expect(applySelection(models, undefined)).toEqual(models)
  })

  it('勾了哪几个就只留哪几个', async () => {
    const { applySelection } = await import('../src/codex/selection.ts')
    expect(applySelection([{ id: 'a' }, { id: 'b' }, { id: 'c' }], ['a', 'c'])).toEqual([{ id: 'a' }, { id: 'c' }])
  })

  it('一个都没勾 = 主动收起本组：空名单返回空清单（不再折回全显）', async () => {
    // 用户拍定：存储里的空数组唯一语义 = 收起，路由随注册句柄 replace([]) 撤空，
    // 选择器里也不再有本组。旧「空=全显」的折回不再成立（旧空名单升级后就是收起）。
    const { applySelection } = await import('../src/codex/selection.ts')
    expect(applySelection([{ id: 'a' }], [])).toEqual([])
  })

  it('保存后落盘到 DSH_HOME/codex/selection.json，读回来一样', async () => {
    const dir = home()
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    try {
      const { saveSelection, loadSelection, currentSelection, resetSelection } = await import('../src/codex/selection.ts')
      await saveSelection(['gpt-6.1-sol'])
      expect(currentSelection()).toEqual(['gpt-6.1-sol'])
      const written = JSON.parse(readFileSync(join(dir, 'codex', 'selection.json'), 'utf8')) as { ids: string[] }
      expect(written.ids).toEqual(['gpt-6.1-sol'])
      // 重新读一遍（模拟重启）：勾选还在。
      await resetSelection()
      expect(currentSelection()).toBeUndefined()
      await saveSelection(['gpt-6.1-sol'])
      await loadSelection()
      expect(currentSelection()).toEqual(['gpt-6.1-sol'])
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })

  it('显式关掉整组：带隐藏标记的名单 → 一个模型都不发布（整组从选择器消失）', async () => {
    const { applySelection } = await import('../src/codex/selection.ts')
    expect(applySelection([{ id: 'a' }, { id: 'b' }], [], true)).toEqual([])
    // 关掉只加标记、不动勾选：名单里还留着以前的勾选，但既然隐藏就一个都不发布。
    expect(applySelection([{ id: 'a' }, { id: 'b' }], ['a'], true)).toEqual([])
  })

  it('关掉后落盘带隐藏标记，重开读回仍是隐藏', async () => {
    const dir = home()
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    try {
      const { hideSelection, loadSelection, setCurrentSelection, currentHidden, currentSelection } = await import('../src/codex/selection.ts')
      await hideSelection()
      const written = JSON.parse(readFileSync(join(dir, 'codex', 'selection.json'), 'utf8')) as { ids: string[]; hidden?: boolean }
      // 空的名单本身只表达「收起」（撤空本组路由），要表达「整组隐藏」必须同时有标记。
      expect(written.ids).toEqual([])
      expect(written.hidden).toBe(true)

      // 模拟重启：清掉内存快照后从盘上读回，隐藏状态还在。
      setCurrentSelection(undefined)
      expect(currentHidden()).toBe(false)
      await loadSelection()
      expect(currentHidden()).toBe(true)
      expect(currentSelection()).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })

  it('关掉再打开：恢复关掉前那份自定义勾选，不是回到全显', async () => {
    const dir = home()
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    try {
      const { saveSelection, hideSelection, showSelection, loadSelection, setCurrentSelection, currentHidden, currentSelection, applySelection } = await import('../src/codex/selection.ts')
      await saveSelection(['a'])
      await hideSelection()
      // 关掉：只加标记，勾选原样留着。
      expect(currentHidden()).toBe(true)
      expect(currentSelection()).toEqual(['a'])
      const hiddenRecord = JSON.parse(readFileSync(join(dir, 'codex', 'selection.json'), 'utf8')) as { ids: string[]; hidden?: boolean }
      expect(hiddenRecord).toEqual({ ids: ['a'], hidden: true })

      // 模拟重启：读回来的既有隐藏标记，也有关掉前那份勾选。
      setCurrentSelection(undefined)
      await loadSelection()
      expect(currentHidden()).toBe(true)
      expect(currentSelection()).toEqual(['a'])

      // 重新打开：去掉标记，勾选还是 ['a']，不是全显。
      await showSelection()
      expect(currentHidden()).toBe(false)
      expect(currentSelection()).toEqual(['a'])
      const shownRecord = JSON.parse(readFileSync(join(dir, 'codex', 'selection.json'), 'utf8')) as { ids: string[]; hidden?: boolean }
      expect(shownRecord).toEqual({ ids: ['a'] })
      expect(applySelection([{ id: 'a' }, { id: 'b' }])).toEqual([{ id: 'a' }])
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })

  it('从没勾过时关掉再打开：没有可恢复的勾选，回到全显（删文件）', async () => {
    const dir = home()
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    try {
      const { hideSelection, showSelection, currentHidden, currentSelection, applySelection } = await import('../src/codex/selection.ts')
      await hideSelection()
      expect(currentHidden()).toBe(true)
      expect(applySelection([{ id: 'a' }])).toEqual([])
      await showSelection()
      expect(currentHidden()).toBe(false)
      expect(currentSelection()).toBeUndefined()
      expect(applySelection([{ id: 'a' }])).toEqual([{ id: 'a' }])
      expect(() => readFileSync(join(dir, 'codex', 'selection.json'), 'utf8')).toThrow()
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })

  it('重新打开开关：删掉落盘文件，隐藏标记消失、回到全显', async () => {
    const dir = home()
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    try {
      const { hideSelection, resetSelection, currentHidden, currentSelection, applySelection } = await import('../src/codex/selection.ts')
      await hideSelection()
      expect(currentHidden()).toBe(true)
      await resetSelection()
      expect(currentHidden()).toBe(false)
      expect(currentSelection()).toBeUndefined()
      expect(applySelection([{ id: 'a' }])).toEqual([{ id: 'a' }])
      expect(() => readFileSync(join(dir, 'codex', 'selection.json'), 'utf8')).toThrow()
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })

  it('恢复默认把落盘文件删掉', async () => {
    const dir = home()
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = dir
    try {
      const { saveSelection, resetSelection, currentSelection } = await import('../src/codex/selection.ts')
      await saveSelection(['x'])
      await resetSelection()
      expect(currentSelection()).toBeUndefined()
      expect(() => readFileSync(join(dir, 'codex', 'selection.json'), 'utf8')).toThrow()
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })
})
