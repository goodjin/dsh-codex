/**
 * Codex 浏览器侧入口。
 *
 * 注册 locale 词典、账号设置段与配额胶囊。模型行、宿主路由在宿主侧；这里只把浏览器表面接进 DSH。
 *
 * 设置段里有三件事：查授权状态、刷新模型清单、勾选要出现在选择器里的模型。
 * 勾选结果由宿主落盘（`${DSH_HOME}/codex/selection.json`），宿主发布清单时按它过滤。
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { SlotCore, SlotMap } from '@deepseek-ai/dsh-client-ui-slots'
import { useState, useEffect, useCallback } from 'react'
import { ModelListCardView, namespacedAttrs } from '@goodjin2/dsh-model-settings-ui'
import type { ModelRow, ModelRowLevel, ModelLevelPickerProps } from '@goodjin2/dsh-model-settings-ui'
import { useModelLevels } from '@goodjin2/dsh-model-settings-ui'

import { CodexQuotaPills, registerQuotaDock } from './quota-pill.tsx'
import { CODEX_PROVIDER_ID } from './provider-id.ts'
import { refreshGlobalCatalogSnapshot } from './catalog-refresh.ts'
import { NAMESPACE, fallbackT, zh, en, type ClientLocaleKey } from './locales.ts'

export const name = '@goodjin2/dsh-codex'

export const inject = ['slots', 'remote', 'sessions', 'locale', 'uiConversation', 'uiWorkspace', 'modelDirectories']

type Log = (message: string) => void

type RuntimeT = (key: string, params?: Record<string, string | number>) => string

function boundMethod(obj: unknown, name: string): Function | undefined {
  const value = obj === null || obj === undefined ? undefined : (obj as Record<string, unknown>)[name]
  return typeof value === 'function' ? (value as Function) : undefined
}

function safeRegister(label: string, fn: () => void | (() => void), log: Log): void {
  try {
    fn()
  } catch (error) {
    log(`${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 设置侧栏的插槽面。 */
type AccountSlotHost = {
  inject(key: string, callback: () => unknown): unknown
  register(options: {
    name: string
    id?: string
    order?: number
    label?: () => string
    locale?: string
    inject?: () => unknown
  }, component: unknown): unknown
}

/** 设置里的行 id。 */
const CODEX_ACCOUNT_SECTION_ID = 'codex-account'

/** 行在设置侧栏里的顺序。 */
const CODEX_ACCOUNT_SECTION_ORDER = 131

/** 宿主路由路径。 */
const CODEX_SESSION_URL = '/acp-codex/session'
const CODEX_MODELS_URL = '/acp-codex/models'
const CODEX_LOGIN_URL = '/acp-codex/login'

type CodexAccountState = {
  readonly signedIn: boolean
  readonly reason?: string
}

type ListedModel = {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly contextWindow?: number
  readonly efforts?: readonly string[]
}

type ModelChecklistState = {
  readonly models: readonly ListedModel[]
  readonly selected: readonly string[]
  readonly custom: boolean
  /** 用户显式关掉了「在模型选择器里显示 Codex」：整组不进目录。 */
  readonly hidden: boolean
  readonly default?: readonly string[]
}

/**
 * 宿主 `modelDirectories` 服务的懒取器（apply 时填上）。
 *
 * 开关落盘后宿主会重新发布清单，但浏览器里选择器读的是一份共享目录快照；
 * 不失效它，用户要等到重开页面才看得到「整组消失」。服务缺席时静默跳过。
 */
let modelDirectoriesOf: (() => unknown) | undefined

/** 让选择器那份共享目录快照失效重载（服务不可用时静默跳过）。 */
function refreshPickerSnapshot(): void {
  if (modelDirectoriesOf === undefined) return
  refreshGlobalCatalogSnapshot(modelDirectoriesOf)
}

// --- 数据读取 ---

/**
 * 读一条宿主路由的 JSON 应答。
 *
 * 非 2xx 或空正文时直接给出可读的错误，而不是让 `r.json()` 抛
 * 「Unexpected end of JSON input」：宿主拒绝请求时正文常常是空的，
 * 那句解析错误对用户毫无信息。
 * @param url - 路由路径。
 * @returns 解析后的 JSON；读不出来时抛带状态码的错误。
 */
export async function readJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(url, init)
  const text = await response.text()
  if (!response.ok) throw new Error(`${url} 返回 ${response.status}${text === '' ? '' : `：${text.slice(0, 200)}`}`)
  if (text.trim() === '') throw new Error(`${url} 返回了空正文`)
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null) return parsed as Record<string, unknown>
  } catch {
    // 落到下面同一条错误。
  }
  throw new Error(`${url} 的应答不是 JSON 对象：${text.slice(0, 200)}`)
}

async function readSession(): Promise<CodexAccountState> {
  const res = await readJson(CODEX_SESSION_URL)
  return { signedIn: res['signedIn'] === true }
}

async function readModels(): Promise<ModelChecklistState> {
  const res = await readJson(CODEX_MODELS_URL)
  const models: ListedModel[] = Array.isArray(res['models'])
    ? res['models'].map((m: Record<string, unknown>) => ({
        id: String(m['id'] ?? ''),
        name: String(m['name'] ?? m['id'] ?? ''),
        ...(typeof m['description'] === 'string' ? { description: m['description'] } : {}),
        ...(typeof m['contextWindow'] === 'number' ? { contextWindow: m['contextWindow'] } : {}),
        ...(Array.isArray(m['efforts']) ? { efforts: m['efforts'] as string[] } : {}),
      })).filter((m: ListedModel) => m.id !== '')
    : []
  const all = models.map((m: ListedModel) => m.id)
  // 宿主说了算：勾了哪些、是不是用户自己改的、默认那一份是哪几个。
  const selected = Array.isArray(res['selected'])
    ? (res['selected'] as unknown[]).filter((id): id is string => typeof id === 'string')
    : all
  return {
    models,
    selected,
    custom: res['custom'] === true,
    hidden: res['hidden'] === true,
    default: Array.isArray(res['default'])
      ? (res['default'] as unknown[]).filter((id): id is string => typeof id === 'string')
      : all,
  }
}

async function saveSelection(ids: readonly string[]): Promise<void> {
  const res = await fetch(CODEX_MODELS_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids: [...ids] }),
  })
  // 宿主没存住就别装作存住了：勾选状态留在本地而宿主不知道，下次刷新就没了。
  if (!res.ok) throw new Error(`保存勾选失败（${res.status}）`)
}

/**
 * 保存「在模型选择器里显示 Codex」：`false` = 落显式隐藏标记并让整组退出目录，
 * `true` = 删掉落盘文件、回到默认全显。宿主会同时重新发布清单。
 */
async function saveVisibility(visible: boolean): Promise<void> {
  const res = await fetch(CODEX_MODELS_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ visible }),
  })
  if (!res.ok) throw new Error(`保存显示开关失败（${res.status}）`)
}

/**
 * 让宿主重读模型目录并重新发布——Codex CLI 随时会改写那份缓存，
 * 清单变了要能当场刷到选择器里，不用等宿主重启。
 */
export async function requestRefresh(): Promise<void> {
  const res = await readJson(CODEX_MODELS_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'refresh' }),
  })
  if (res['ok'] !== true) {
    throw new Error(typeof res['error'] === 'string' ? res['error'] : '刷新模型列表失败')
  }
}

// --- 视图 ---

function filterModels(models: readonly ListedModel[], query: string): ListedModel[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return [...models]
  return models.filter(m =>
    m.name.toLowerCase().includes(needle) ||
    m.id.toLowerCase().includes(needle) ||
    (m.description ?? '').toLowerCase().includes(needle),
  )
}

function accountView(state: CodexAccountState, busy: boolean, onLogin?: () => void, onCheck?: () => void) {
  return (
    <div data-codex-account="root" style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
      <div data-codex-account="status">
        {state.signedIn
          ? '已登录 Codex'
          : state.reason ?? '未登录 Codex'}
      </div>
      <div data-codex-account="actions" style={{ display: 'flex', gap: '8px' }}>
        {!state.signedIn && (
          <button
            type="button"
            data-codex-login="btn"
            disabled={busy}
            onClick={onLogin}
          >
            {busy ? '等待浏览器授权…' : '登录 Codex'}
          </button>
        )}
        <button
          type="button"
          data-codex-check-auth="btn"
          disabled={busy}
          onClick={onCheck}
        >
          检查授权
        </button>
      </div>
    </div>
  )
}

/**
 * 模型清单的 `data-*` 契约。
 *
 * 名字照现状保留（`data-codex-models-*` / `data-codex-model-*`），值由共享包按固定
 * 语义填（标记类 = 布尔 true、行/勾选框 = 模型 id、root = 'root'）。
 */
const CODEX_MODEL_ATTRS = {
  ...namespacedAttrs('codex'),
  // 现状里勾选框与恢复默认按钮就叫这两个名字，显式写出来钉住（源码扫描测试按字面量认）。
  check: 'data-codex-model-check',
  restore: 'data-codex-models-restore',
  // 现状里上下文窗口那一行叫 data-codex-model-context（不是共享包默认的 -meta）。
  meta: 'data-codex-model-context',
  // 现状只有一句「没有匹配上的模型」，清单空与搜不到共用同一个标记。
  noMatch: 'data-codex-models-empty',
}

export function checklistView(
  list: ModelChecklistState,
  query: string,
  onQueryChange: (v: string) => void,
  onToggle: (id: string, checked: boolean) => void,
  onRestoreDefault: () => void,
  onRefresh: () => void,
  busy: boolean,
  onVisibleChange: (visible: boolean) => void,
  say: (key: ClientLocaleKey, params?: Record<string, string | number>) => string,
  levelPicker?: ModelLevelPickerProps,
  rowLevel?: (modelId: string) => ModelRowLevel,
  /** 批量动作（全选 / 反选）：给了才画，缺省时元素树与改造前逐字相同。 */
  batch?: { readonly onSelectAll: () => void; readonly onInvert: () => void },
) {
  const visible = filterModels(list.models, query)
  const rows: ModelRow[] = visible.map(model => ({
    id: model.id,
    name: model.name,
    // 上下文窗口：现状渲染成「xxk」。
    ...(model.contextWindow === undefined ? {} : { meta: `${(model.contextWindow / 1000).toFixed(0)}k` }),
    // 整组隐藏时不许勾选（现状的 disabled={busy || list.hidden}）。
    ...(list.hidden ? { disabled: true } : {}),
    // 能力级别：调用方给了 levelPicker 才挂；行 id 与模型声明 id 逐字一致。
    ...(levelPicker === undefined || rowLevel === undefined ? {} : { level: rowLevel(model.id) }),
  }))

  return (
    <ModelListCardView
      title={say('modelChecklist.title')}
      titleLevel={4}
      onRefresh={onRefresh}
      refreshLabel="刷新模型列表"
      query={query}
      onQueryChange={onQueryChange}
      searchLabel={say('modelChecklist.search')}
      summaryText={say('modelChecklist.summary', { total: list.models.length, selected: list.selected.length })}
      customText={list.hidden || !list.custom ? undefined : '当前用的是你自己勾的。'}
      defaultText={list.hidden || list.custom ? undefined : '当前用的是默认那一份。'}
      emptyText={say('modelChecklist.empty')}
      noMatchText={say('modelChecklist.empty')}
      models={rows}
      selected={list.selected}
      busy={busy}
      onToggle={onToggle}
      {...(levelPicker === undefined ? {} : { levelPicker })}
      beforeList={(
        <>
          {/* 总开关：关掉 = 整个 Codex 组从模型选择器里消失（宿主落显式隐藏标记）。 */}
          <label style={{ display: 'flex', gap: '8px', alignItems: 'baseline' }}>
            <input
              type="checkbox"
              data-codex-models-visible={true}
              checked={!list.hidden}
              disabled={busy}
              onChange={(e: { target: { checked: boolean } }) => { onVisibleChange(e.target.checked) }}
            />
            <span>{say('modelChecklist.visible')}</span>
          </label>
          {list.hidden ? <span data-codex-models-hidden={true}>{say('modelChecklist.hidden')}</span> : null}
        </>
      )}
      afterList={(!list.hidden && list.custom && list.selected.length === 0)
        ? <p data-codex-models-retracted={true} role="status" style={{ margin: 0, opacity: 0.75, fontSize: '12px' }}>{say('modelChecklist.retracted')}</p>
        : undefined}
      /* 批量动作：全选 / 反选画在清单上方的工具栏里，排在「恢复默认」之前。
         走 extraToolbarActions 而不是 onSelectAll：这样每颗按钮都带自己的 data-* 名字
         （设置页脚本与测试按名字找），禁用条件也由本仓按「勾空会被宿主退回」来定。 */
      extraToolbarActions={batch === undefined
        ? []
        : [
            {
              key: 'select-all',
              label: say('modelChecklist.selectAll'),
              onClick: batch.onSelectAll,
              disabled: list.hidden || list.models.length === 0,
              attr: 'data-codex-models-select-all',
            },
            {
              key: 'invert',
              label: say('modelChecklist.invert'),
              onClick: batch.onInvert,
              // 反选可勾空（= 主动收起整组）：只在整组隐藏或清单为空时禁用。
              disabled: list.hidden || list.models.length === 0,
              attr: 'data-codex-models-invert',
            },
          ]}
      extraFooterActions={[{
        key: 'restore',
        label: say('modelChecklist.restore'),
        onClick: onRestoreDefault,
        disabled: list.hidden,
        attr: 'data-codex-models-restore',
      }]}
      attrs={CODEX_MODEL_ATTRS}
    />
  )
}

/** 设置段从宿主拿到的运行时文案函数。 */
type SettingsSectionProps = { t?: RuntimeT }

/** 主组件。 */
function CodexSettingsSection({ t }: SettingsSectionProps) {
  const say = (key: ClientLocaleKey, params?: Record<string, string | number>): string =>
    (typeof t === 'function' ? t(key, params) : fallbackT(key, params))
  const [account, setAccount] = useState<CodexAccountState>({ signedIn: false })
  const [models, setModels] = useState<ModelChecklistState | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  // 能力级别：router 未就绪时 picker 为 undefined → 行不画下拉、界面零变化。
  const levels = useModelLevels({ provider: CODEX_PROVIDER_ID })

  const checkAuth = useCallback(async () => {
    setBusy(true)
    try {
      setAccount(await readSession())
    } catch (e) {
      setAccount({ signedIn: false, reason: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }, [])

  const reloadModels = useCallback(async () => {
    try {
      setModels(await readModels())
    } catch {
      setModels(undefined)
    }
  }, [])

  // 「刷新模型列表」要让宿主重新发布清单（选择器里的那份），只重读设置里的
  // 这份没用——两边不一样的时候，看到的还是旧的。
  const refreshModels = useCallback(async () => {
    setBusy(true)
    try {
      await requestRefresh()
      refreshPickerSnapshot()
      setModels(await readModels())
      // 刷新模型列表成功后顺手重拉一次能力级别快照（跨页面一致性靠重拉取）。
      levels.refresh()
    } catch (error) {
      // 刷不动就还是原来那份，但必须留下可查的失败原因。
      console.error('[codex] 刷新模型列表失败', error)
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => { void checkAuth(); void reloadModels() }, [checkAuth, reloadModels])

  const login = useCallback(async () => {
    setBusy(true)
    try {
      const res = await readJson(CODEX_LOGIN_URL, { method: 'POST' })
      if (res['ok'] === true && typeof res['url'] === 'string') {
        window.open(res['url'], '_blank', 'noopener')
        // Poll for login completion
        const poll = setInterval(async () => {
          try {
            const s = await readSession()
            if (s.signedIn) {
              clearInterval(poll)
              setBusy(false)
              setAccount(s)
            }
          } catch { /* ignore */ }
        }, 2000)
        setTimeout(() => { clearInterval(poll); setBusy(false) }, 300_000)
      } else {
        setAccount({ signedIn: false, reason: typeof res['error'] === 'string' ? res['error'] : '登录启动失败' })
        setBusy(false)
      }
    } catch (e) {
      setAccount({ signedIn: false, reason: e instanceof Error ? e.message : String(e) })
      setBusy(false)
    }
  }, [])

  const toggle = useCallback((id: string, checked: boolean) => {
    setModels(prev => {
      if (prev === undefined) return prev
      const current = prev.selected
      const next = checked
        ? [...current.filter(x => x !== id), id]
        : current.filter(x => x !== id)
      // 取消到最后一条也落显式空名单（= 主动收起整组），不再折回全选。
      void saveSelection(next).catch(() => undefined)
      return { ...prev, selected: next, custom: true }
    })
  }, [])

  const restoreDefault = useCallback(() => {
    setModels(prev => {
      if (prev === undefined) return prev
      const defaults = prev.default ?? []
      void saveSelection(defaults).catch(() => undefined)
      return { ...prev, selected: defaults, custom: false }
    })
  }, [])

  // 全选：清单里全部勾上（落自定义勾选，与逐条勾等价）。
  const selectAll = useCallback(() => {
    setModels(prev => {
      if (prev === undefined) return prev
      const all = prev.models.map(model => model.id)
      if (all.length === 0) return prev
      void saveSelection(all).catch(() => undefined)
      return { ...prev, selected: all, custom: true }
    })
  }, [])

  // 反选：没勾的勾上、勾上的去掉。结果为空也照常落地（= 主动收起整组），不再被拦。
  const invertSelection = useCallback(() => {
    setModels(prev => {
      if (prev === undefined) return prev
      const current = new Set(prev.selected)
      const next = prev.models.map(model => model.id).filter(id => !current.has(id))
      void saveSelection(next).catch(() => undefined)
      return { ...prev, selected: next, custom: true }
    })
  }, [])

  // 关掉 = 宿主落显式隐藏标记并重新发布空清单；开 = 删掉落盘文件回到全显。
  // 落盘成功后还要让选择器那份共享目录快照失效重载，否则界面要等重开页面才变。
  const setVisible = useCallback(async (visible: boolean) => {
    setBusy(true)
    try {
      await saveVisibility(visible)
      setModels(await readModels())
      refreshPickerSnapshot()
    } catch {
      // 没存住就回到宿主的真实状态，别把开关画反。
      await reloadModels()
    } finally {
      setBusy(false)
    }
  }, [reloadModels])

  return (
    <div data-codex-settings="root" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {accountView(account, busy, () => { void login() }, () => { void checkAuth() })}
      <CodexQuotaPills />
      {models !== undefined && checklistView(
        models, query,
        (v: string) => { setQuery(v) },
        (id: string, checked: boolean) => { toggle(id, checked) },
        () => { restoreDefault() },
        () => { void refreshModels() },
        busy,
        (visible: boolean) => { void setVisible(visible) },
        say,
        levels.picker,
        (modelId: string) => levels.row(CODEX_PROVIDER_ID, modelId),
        { onSelectAll: selectAll, onInvert: invertSelection },
      )}
    </div>
  )
}

/**
 * 注册 Codex 账号设置段。
 */
function registerCodexAccountSection(slots: AccountSlotHost, label: () => string, t?: RuntimeT): void {
  slots.inject('settings.section', () => slots.register(
    {
      name: 'settings.section',
      id: CODEX_ACCOUNT_SECTION_ID,
      order: CODEX_ACCOUNT_SECTION_ORDER,
      label,
      locale: NAMESPACE,
      inject: () => ({ t }),
    },
    CodexSettingsSection,
  ))
}

/**
 * Codex 浏览器侧 apply 入口。
 */
export function apply(ctx: unknown, _config: unknown, log?: Log): () => void {
  const t: RuntimeT = (key, params) => fallbackT(key, params)
  const say: Log = typeof log === 'function'
    ? log
    : (message) => { console.warn(`[codex-client] ${message}`) }

  try {
  // 注册本插件的词典
  const registerLocale = ctx !== null && ctx !== undefined
    ? (ctx as Record<string, unknown>)['locale']
    : undefined
  if (registerLocale !== undefined && typeof registerLocale === 'object') {
    const register = boundMethod(registerLocale, 'register')
    if (typeof register === 'function') {
      try {
        const dispose = (register as Function).call(registerLocale, NAMESPACE, { zh: { ...zh }, en: { ...en } })
        const effect = boundMethod(ctx, 'effect')
        if (typeof dispose === 'function' && effect !== undefined) {
          (effect as Function).call(ctx, () => dispose, 'codex: locale dictionaries')
        }
      } catch (error) {
        say(`locale dictionaries: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  // Codex 账号设置段
  safeRegister('codex account section', () => {
    const slots = (ctx as { slots: unknown }).slots
    registerCodexAccountSection(slots as never, () => t('codex.section.label'), t)
  }, say)

  // 目录快照失效用的服务懒取器：apply 时只存取法，真用到时才读服务（缺席也不抛）。
  safeRegister('model directory service', () => {
    const host = ctx as { modelDirectories?: unknown }
    modelDirectoriesOf = () => host.modelDirectories
  }, say)

  safeRegister('codex quota dock', () => registerQuotaDock(ctx as Parameters<typeof registerQuotaDock>[0]), say)

  } catch (error) { try { say(`client activation degraded: ${String(error)}`) } catch {} }
  return () => {}
}
