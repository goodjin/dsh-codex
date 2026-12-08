/**
 * 设置页模型清单段的视图与交互断言。
 *
 * 清单段改用共享包 `@goodjin2/dsh-model-settings-ui` 的 `ModelListCardView` 之后，
 * 元素树里的 `data-*` 名字必须与改造前逐字一致（宿主样式、设置页的自动化脚本都按名字找）；
 * 搜索过滤、勾选、刷新、恢复默认、busy 禁用这些交互也必须照旧工作。
 */

import { describe, it, expect, vi } from 'vitest'
import { isValidElement } from 'react'
import type { ReactElement, ReactNode } from 'react'

// 设置段入口顺带引了宿主的图标包，那个包在 node 侧缺依赖（浏览器侧才有）。
// 这里只测模型清单段的纯视图，把图标包换成空壳即可。
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconDatabaseOutlineRegular: () => null,
  IconGaugeOutlineRegular: () => null,
}))

const { checklistView } = await import('../src/client/index.tsx')

type ElementProps = Record<string, unknown> & { readonly children?: ReactNode }

function isComponent(type: unknown): type is (props: ElementProps) => ReactNode {
  return typeof type === 'function'
}

/** 按深度优先把元素树摊平（函数组件就地展开，否则看不到组件内部的节点）。 */
function elements(node: ReactNode): ReactElement<ElementProps>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<ElementProps>(node)) return []
  const element = node as ReactElement<ElementProps>
  if (isComponent(element.type)) {
    return elements((element.type as (props: ElementProps) => ReactNode)(element.props))
  }
  return [element, ...elements(element.props.children)]
}

/** 按顺序收元素树里的文本。 */
function text(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(text).join('')
  if (!isValidElement<ElementProps>(node)) return ''
  const element = node as ReactElement<ElementProps>
  if (isComponent(element.type)) {
    return text((element.type as (props: ElementProps) => ReactNode)(element.props))
  }
  return text(element.props.children)
}

/** 找第一个 `props[key] === value` 的元素。 */
function byData(node: ReactNode, key: string, value: unknown = true): ReactElement<ElementProps> | undefined {
  return elements(node).find(element => element.props[key] === value)
}

// --- 取节点与派发事件的小工具 ---

type ChangeEvent<T> = (event: { target: T }) => void

function searchField(view: ReactNode): ReactElement<ElementProps> {
  const field = byData(view, 'data-codex-models-search')
  if (field === undefined) throw new Error('找不到搜索框')
  return field
}

function checkBox(view: ReactNode, id: string): ReactElement<ElementProps> {
  const box = byData(view, 'data-codex-model-check', id)
  if (box === undefined) throw new Error(`找不到模型 ${id} 的勾选框`)
  return box
}

function toggleBox(view: ReactNode): ReactElement<ElementProps> {
  const box = byData(view, 'data-codex-models-visible')
  if (box === undefined) throw new Error('找不到总开关')
  return box
}

/** 在搜索框里输入。 */
function typeQuery(view: ReactNode, value: string): void {
  ;(searchField(view).props['onChange'] as ChangeEvent<{ value: string }>)({ target: { value } })
}

/** 点某个模型的勾选框（传入点完之后的目标状态）。 */
function clickCheck(view: ReactNode, id: string, checked: boolean): void {
  ;(checkBox(view, id).props['onChange'] as ChangeEvent<{ checked: boolean }>)({ target: { checked } })
}

/** 点某个按钮。 */
function click(view: ReactNode, key: string): void {
  const button = byData(view, key)
  if (button === undefined) throw new Error(`找不到按钮 ${key}`)
  ;(button.props['onClick'] as () => void)()
}

/** 清单里实际画出来的模型 id（按顺序）。 */
function rowIds(view: ReactNode): unknown[] {
  return elements(view)
    .filter(element => typeof element.props['data-codex-model-row'] === 'string')
    .map(element => element.props['data-codex-model-row'])
}

// --- 夹具 ---

type ListedModel = {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly contextWindow?: number
}

type ListState = {
  readonly models: readonly ListedModel[]
  readonly selected: readonly string[]
  readonly custom: boolean
  readonly hidden: boolean
  readonly default?: readonly string[]
}

function state(overrides: Partial<ListState> = {}): ListState {
  return {
    models: [
      { id: 'gpt-5', name: 'GPT-5', contextWindow: 400_000, description: '旗舰通用' },
      { id: 'gpt-5-codex', name: 'GPT-5 Codex', description: '代码专用' },
      { id: 'o4-mini', name: 'o4 mini' },
    ],
    selected: ['gpt-5', 'o4-mini'],
    custom: false,
    hidden: false,
    ...overrides,
  }
}

const LABELS: Record<string, string> = {
  'modelChecklist.title': '模型',
  'modelChecklist.search': '搜模型名或 id',
  'modelChecklist.summary': '共 {total} 个模型，勾上的 {selected} 个会出现在模型选择器里。',
  'modelChecklist.restore': '恢复默认',
  'modelChecklist.selectAll': '全选',
  'modelChecklist.invert': '反选',
  'modelChecklist.empty': '没有匹配上的模型。',
  'modelChecklist.visible': '在模型选择器里显示 Codex',
  'modelChecklist.hidden': 'Codex 不会出现在模型选择器里。',
}

function say(key: string, params?: Record<string, string | number>): string {
  const template = LABELS[key] ?? key
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))
}

type BatchHandlers = {
  onSelectAll: ReturnType<typeof vi.fn>
  onInvert: ReturnType<typeof vi.fn>
}

function makeBatch(): BatchHandlers {
  return { onSelectAll: vi.fn(), onInvert: vi.fn() }
}

type Handlers = {
  onQueryChange: ReturnType<typeof vi.fn>
  onToggle: ReturnType<typeof vi.fn>
  onRestoreDefault: ReturnType<typeof vi.fn>
  onRefresh: ReturnType<typeof vi.fn>
  onVisibleChange: ReturnType<typeof vi.fn>
}

function makeHandlers(overrides: Partial<Handlers> = {}): Handlers {
  return {
    onQueryChange: vi.fn(),
    onToggle: vi.fn(),
    onRestoreDefault: vi.fn(),
    onRefresh: vi.fn(),
    onVisibleChange: vi.fn(),
    ...overrides,
  }
}

function render(
  list: ListState,
  options: {
    query?: string
    busy?: boolean
    handlers?: Handlers
    /** 批量动作（全选 / 反选）；不传 = 调用方没接，两个按钮都不该出现。 */
    batch?: BatchHandlers
  } = {},
): { view: ReactNode; handlers: Handlers; batch: BatchHandlers } {
  const handlers = options.handlers ?? makeHandlers()
  const batch = options.batch ?? makeBatch()
  const view = checklistView(
    list,
    options.query ?? '',
    handlers.onQueryChange,
    handlers.onToggle,
    handlers.onRestoreDefault,
    handlers.onRefresh,
    options.busy ?? false,
    handlers.onVisibleChange,
    say,
    undefined,
    undefined,
    { onSelectAll: batch.onSelectAll, onInvert: batch.onInvert },
  )
  return { view, handlers, batch }
}

// --- 视图结构 ---

describe('codex 模型清单段（共享 UI 包）', () => {
  it('根节点、标题与刷新按钮沿用现状的 data-* 名字', () => {
    const { view } = render(state())
    expect(byData(view, 'data-codex-models', 'root')).toBeDefined()
    expect(byData(view, 'data-codex-models-title')).toBeDefined()
    expect(text(byData(view, 'data-codex-models-title'))).toBe('模型')
    const refresh = byData(view, 'data-codex-models-refresh')
    expect(refresh).toBeDefined()
    expect(text(refresh)).toBe('刷新模型列表')
  })

  it('总开关、搜索框与汇总行沿用现状的 data-* 名字', () => {
    const { view } = render(state())
    const toggle = toggleBox(view)
    expect(toggle.props['type']).toBe('checkbox')
    expect(toggle.props['checked']).toBe(true)
    expect(text(view)).toContain('在模型选择器里显示 Codex')
    expect(searchField(view).props['type']).toBe('search')
    expect(text(byData(view, 'data-codex-models-summary'))).toContain('共 3 个模型')
  })

  it('每一行保留行、勾选框、名字、id 与上下文窗口的标记', () => {
    const { view } = render(state())
    const row = byData(view, 'data-codex-model-row', 'gpt-5')
    expect(row).toBeDefined()
    expect(byData(view, 'data-codex-model-check', 'gpt-5')).toBeDefined()
    expect(text(byData(view, 'data-codex-model-name'))).toContain('GPT-5')
    expect(byData(view, 'data-codex-model-id')).toBeDefined()
    // 上下文窗口渲染成「xxk」。
    expect(text(byData(view, 'data-codex-model-context'))).toBe('400k')
  })

  it('默认那一份与自定义勾选各走各的标记', () => {
    expect(byData(render(state()).view, 'data-codex-models-default')).toBeDefined()
    expect(byData(render(state()).view, 'data-codex-models-custom')).toBeUndefined()

    const customView = render(state({ custom: true })).view
    expect(byData(customView, 'data-codex-models-custom')).toBeDefined()
    expect(byData(customView, 'data-codex-models-default')).toBeUndefined()
  })

  it('整组隐藏时给出隐藏提示、勾选框与恢复默认都不可用', () => {
    const { view } = render(state({ hidden: true }))
    expect(text(byData(view, 'data-codex-models-hidden'))).toBe('Codex 不会出现在模型选择器里。')
    expect(checkBox(view, 'gpt-5').props['disabled']).toBe(true)
    expect(byData(view, 'data-codex-models-restore')?.props['disabled']).toBe(true)
    // 隐藏时不再说「当前用的是默认那一份」。
    expect(byData(view, 'data-codex-models-default')).toBeUndefined()
  })

  it('恢复默认按钮沿用现状的 data-* 名字', () => {
    const restore = byData(render(state()).view, 'data-codex-models-restore')
    expect(restore).toBeDefined()
    expect(text(restore)).toBe('恢复默认')
  })

  it('勾选框的标记值是布尔 true（不是字符串 "true"）', () => {
    const { view } = render(state())
    expect(byData(view, 'data-codex-models-title')?.props['data-codex-models-title']).toBe(true)
    expect(byData(view, 'data-codex-models-refresh')?.props['data-codex-models-refresh']).toBe(true)
    expect(byData(view, 'data-codex-model-name')?.props['data-codex-model-name']).toBe(true)
  })

  it('清单行是共享包的卡片行（列表 + 行内勾选框）', () => {
    const { view } = render(state())
    expect(byData(view, 'data-codex-models-list')?.type).toBe('ul')
    expect(byData(view, 'data-codex-model-row', 'gpt-5')?.type).toBe('li')
    // 勾选框的标记值是模型 id（不是布尔），三个模型各一个。
    expect(elements(view).filter(element => element.props['data-codex-model-check'] !== undefined).length).toBe(3)
  })
})

// --- 搜索过滤 ---

describe('搜索：只显示匹配的行', () => {
  it('按名称过滤，且大小写不敏感', () => {
    expect(rowIds(render(state(), { query: 'MINI' }).view)).toEqual(['o4-mini'])
  })

  it('按 id 过滤', () => {
    expect(rowIds(render(state(), { query: 'codex' }).view)).toEqual(['gpt-5-codex'])
  })

  it('按描述过滤（描述不显示，但参与匹配）', () => {
    expect(rowIds(render(state(), { query: '代码' }).view)).toEqual(['gpt-5-codex'])
    expect(rowIds(render(state(), { query: '旗舰' }).view)).toEqual(['gpt-5'])
  })

  it('输入框把输入值交给 onQueryChange', () => {
    const { view, handlers } = render(state())
    typeQuery(view, 'codex')
    expect(handlers.onQueryChange).toHaveBeenCalledWith('codex')
  })

  it('无命中时不画任何行并给出空态提示', () => {
    const { view } = render(state(), { query: 'zzz' })
    expect(rowIds(view)).toEqual([])
    expect(text(byData(view, 'data-codex-models-empty'))).toBe('没有匹配上的模型。')
  })

  it('清空搜索后恢复整份清单', () => {
    const filtered = render(state(), { query: 'codex' }).view
    expect(rowIds(filtered)).toEqual(['gpt-5-codex'])

    const cleared = render(state(), { query: '' }).view
    expect(rowIds(cleared)).toEqual(['gpt-5', 'gpt-5-codex', 'o4-mini'])

    // 清空也是通过同一个输入框回调交给父组件的。
    const { view, handlers } = render(state(), { query: 'codex' })
    typeQuery(view, '')
    expect(handlers.onQueryChange).toHaveBeenCalledWith('')
  })

  it('过滤后汇总仍按整份清单计数，不随过滤结果变', () => {
    const { view } = render(state(), { query: 'codex' })
    const summary = text(byData(view, 'data-codex-models-summary'))
    expect(rowIds(view)).toHaveLength(1)
    expect(summary).toContain('共 3 个模型')
    expect(summary).toContain('勾上的 2 个')
  })
})

// --- 点击 ---

describe('点击：勾选、刷新、恢复默认与总开关', () => {
  it('勾选回调带真实模型 id 与勾选值', () => {
    const { view, handlers } = render(state())
    clickCheck(view, 'gpt-5-codex', true)
    expect(handlers.onToggle).toHaveBeenCalledWith('gpt-5-codex', true)

    clickCheck(view, 'gpt-5', false)
    expect(handlers.onToggle).toHaveBeenLastCalledWith('gpt-5', false)
    expect(handlers.onToggle).toHaveBeenCalledTimes(2)
  })

  it('已勾选的行画成选中态，未勾选的行不是', () => {
    const { view } = render(state())
    expect(checkBox(view, 'gpt-5').props['checked']).toBe(true)
    expect(checkBox(view, 'o4-mini').props['checked']).toBe(true)
    expect(checkBox(view, 'gpt-5-codex').props['checked']).toBe(false)
  })

  it('过滤后点勾选，回调带的是那一行自己的 id', () => {
    const { view, handlers } = render(state(), { query: 'codex' })
    clickCheck(view, 'gpt-5-codex', true)
    expect(handlers.onToggle).toHaveBeenCalledWith('gpt-5-codex', true)
  })

  it('刷新按钮点击转给 onRefresh', () => {
    const { view, handlers } = render(state())
    click(view, 'data-codex-models-refresh')
    expect(handlers.onRefresh).toHaveBeenCalledTimes(1)
  })

  it('恢复默认按钮点击转给 onRestoreDefault', () => {
    const { view, handlers } = render(state())
    click(view, 'data-codex-models-restore')
    expect(handlers.onRestoreDefault).toHaveBeenCalledTimes(1)
  })

  it('总开关点击把新的可见性转给 onVisibleChange', () => {
    const { view, handlers } = render(state())
    ;(toggleBox(view).props['onChange'] as ChangeEvent<{ checked: boolean }>)({ target: { checked: false } })
    expect(handlers.onVisibleChange).toHaveBeenCalledWith(false)
  })
})

// --- 批量按钮（全选 / 反选，落在模型清单上方的工具栏） ---

describe('codex 模型清单段的批量按钮', () => {
  it('全选与反选都画在工具栏里、文案与 data-* 名字对得上', () => {
    const { view } = render(state())
    const all = byData(view, 'data-codex-models-select-all')
    const invert = byData(view, 'data-codex-models-invert')
    expect(all).toBeDefined()
    expect(invert).toBeDefined()
    expect(text(all)).toBe('全选')
    expect(text(invert)).toBe('反选')
  })

  it('反选排在恢复默认之前（同一根工具栏，批量动作在前）', () => {
    const { view } = render(state())
    const nodes = elements(view)
    const invertAt = nodes.findIndex(element => element.props['data-codex-models-invert'] === true)
    const restoreAt = nodes.findIndex(element => element.props['data-codex-models-restore'] === true)
    expect(invertAt).toBeGreaterThan(-1)
    expect(restoreAt).toBeGreaterThan(invertAt)
  })

  it('点全选转给 onSelectAll、点反选转给 onInvert', () => {
    const { view, batch } = render(state())
    click(view, 'data-codex-models-select-all')
    click(view, 'data-codex-models-invert')
    expect(batch.onSelectAll).toHaveBeenCalledTimes(1)
    expect(batch.onInvert).toHaveBeenCalledTimes(1)
  })

  it('反选只在整组隐藏或没有模型时禁用（勾空 = 主动收起，是合法状态，不再禁用）', () => {
    // 反选把清单勾空 = 主动撤销本组路由，是用户拍定的合法终态；只有整组隐藏或空清单才禁用反选。
    const full = state({ selected: ['gpt-5', 'gpt-5-codex', 'o4-mini'] })
    expect(byData(render(full).view, 'data-codex-models-invert')?.props['disabled']).toBe(false)
    expect(byData(render(state()).view, 'data-codex-models-invert')?.props['disabled']).toBe(false)
  })

  it('busy 时全选与反选都禁用', () => {
    const { view } = render(state(), { busy: true })
    expect(byData(view, 'data-codex-models-select-all')?.props['disabled']).toBe(true)
    expect(byData(view, 'data-codex-models-invert')?.props['disabled']).toBe(true)
  })

  it('没接批量动作时两个按钮都不出现', () => {
    const view = checklistView(state(), '', vi.fn(), vi.fn(), vi.fn(), vi.fn(), false, vi.fn(), say)
    expect(byData(view, 'data-codex-models-select-all')).toBeUndefined()
    expect(byData(view, 'data-codex-models-invert')).toBeUndefined()
  })
})

// --- busy 禁用 ---

describe('busy 时的禁用', () => {
  it('刷新、搜索、勾选框、总开关与恢复默认全部禁用', () => {
    const { view } = render(state(), { busy: true })
    expect(byData(view, 'data-codex-models-refresh')?.props['disabled']).toBe(true)
    expect(searchField(view).props['disabled']).toBe(true)
    expect(checkBox(view, 'gpt-5').props['disabled']).toBe(true)
    expect(toggleBox(view).props['disabled']).toBe(true)
    expect(byData(view, 'data-codex-models-restore')?.props['disabled']).toBe(true)
  })

  it('不 busy 时这些都能点', () => {
    const { view } = render(state())
    expect(byData(view, 'data-codex-models-refresh')?.props['disabled']).toBe(false)
    expect(searchField(view).props['disabled']).toBe(false)
    expect(checkBox(view, 'gpt-5').props['disabled']).toBe(false)
    expect(toggleBox(view).props['disabled']).toBe(false)
    expect(byData(view, 'data-codex-models-restore')?.props['disabled']).toBe(false)
  })
})

// --- 能力级别下拉（分工 C：levelPicker + 行 level） ---

describe('codex 模型清单段的能力级别下拉', () => {
  // 按行 id 给级别（与清单 fixture 的模型 id 逐字对应）。
  const rowLevel = (id: string) => ({
    value: id === 'gpt-5' ? 'high' : id === 'gpt-5-codex' ? 'medium' : 'low',
    source: id === 'gpt-5' ? 'explicit' : id === 'gpt-5-codex' ? 'preset' : 'default',
  }) as never

  const picker = { onChange: () => undefined } as never

  function viewWithLevels() {
    return checklistView(
      state(), '', () => undefined, () => undefined, () => undefined, () => undefined,
      false, () => undefined, say, picker, rowLevel,
    )
  }

  it('传了 levelPicker 与行 level：每行画下拉，aria-label 带模型名', () => {
    const view = viewWithLevels()
    const labels = elements(view)
      .filter(element => typeof element.props['aria-label'] === 'string'
        && (element.props['aria-label'] as string).startsWith('能力级别'))
      .map(element => element.props['aria-label'])
    expect(labels).toEqual(['能力级别（GPT-5）', '能力级别（GPT-5 Codex）', '能力级别（o4 mini）'])
  })

  it('行 id 与模型声明 id 逐字一致（行数据 id 就是模型 id）', () => {
    const view = viewWithLevels()
    const ids = elements(view)
      .filter(element => typeof element.props['data-codex-model-row'] === 'string')
      .map(element => element.props['data-codex-model-row'])
    // fixture 声明 id：gpt-5 / gpt-5-codex / o4-mini（src/codex/catalog.ts 静态清单同款）。
    expect(ids).toEqual(['gpt-5', 'gpt-5-codex', 'o4-mini'])
  })

  it('router 未就绪（picker 为 undefined）：不画下拉，界面零变化', () => {
    const view = checklistView(
      state(), '', () => undefined, () => undefined, () => undefined, () => undefined,
      false, () => undefined, say, undefined, rowLevel,
    )
    expect(elements(view).filter(element => element.type === 'select')).toHaveLength(0)
  })
})
