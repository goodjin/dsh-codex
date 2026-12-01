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

import { CodexQuotaPills, registerQuotaDock } from './quota-pill.tsx'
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

async function readSession(): Promise<CodexAccountState> {
  const res = await fetch(CODEX_SESSION_URL).then(r => r.json())
  return { signedIn: res.signedIn === true }
}

async function readModels(): Promise<ModelChecklistState> {
  const res = await fetch(CODEX_MODELS_URL).then(r => r.json())
  const models: ListedModel[] = Array.isArray(res.models)
    ? res.models.map((m: Record<string, unknown>) => ({
        id: String(m['id'] ?? ''),
        name: String(m['name'] ?? m['id'] ?? ''),
        ...(typeof m['description'] === 'string' ? { description: m['description'] } : {}),
        ...(typeof m['contextWindow'] === 'number' ? { contextWindow: m['contextWindow'] } : {}),
        ...(Array.isArray(m['efforts']) ? { efforts: m['efforts'] as string[] } : {}),
      })).filter((m: ListedModel) => m.id !== '')
    : []
  const all = models.map((m: ListedModel) => m.id)
  // 宿主说了算：勾了哪些、是不是用户自己改的、默认那一份是哪几个。
  const selected = Array.isArray(res.selected)
    ? (res.selected as unknown[]).filter((id): id is string => typeof id === 'string')
    : all
  return {
    models,
    selected,
    custom: res.custom === true,
    hidden: res.hidden === true,
    default: Array.isArray(res.default)
      ? (res.default as unknown[]).filter((id): id is string => typeof id === 'string')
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
async function requestRefresh(): Promise<void> {
  const res = await fetch(CODEX_MODELS_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'refresh' }),
  })
  if (!res.ok) throw new Error(`刷新模型列表失败（${res.status}）`)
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

function checklistView(
  list: ModelChecklistState,
  query: string,
  onQueryChange: (v: string) => void,
  onToggle: (id: string, checked: boolean) => void,
  onRestoreDefault: () => void,
  onRefresh: () => void,
  busy: boolean,
  onVisibleChange: (visible: boolean) => void,
  visibleLabel: string,
  hiddenLabel: string,
) {
  const selected = new Set(list.selected)
  const visible = filterModels(list.models, query)
  return (
    <div data-codex-models="root" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
      <div style={{ display: 'flex', gap: '8px', alignItems: 'baseline' }}>
        <h4 data-codex-models-title={true}>模型</h4>
        <button
          type="button"
          data-codex-models-refresh={true}
          disabled={busy}
          onClick={onRefresh}
        >
          刷新模型列表
        </button>
      </div>
      {/* 总开关：关掉 = 整个 Codex 组从模型选择器里消失（宿主落显式隐藏标记）。 */}
      <label style={{ display: 'flex', gap: '8px', alignItems: 'baseline' }}>
        <input
          type="checkbox"
          data-codex-models-visible={true}
          checked={!list.hidden}
          disabled={busy}
          onChange={(e: { target: { checked: boolean } }) => { onVisibleChange(e.target.checked) }}
        />
        <span>{visibleLabel}</span>
      </label>
      <input
        type="search"
        data-codex-models-search={true}
        value={query}
        placeholder="搜模型名或 id"
        disabled={busy}
        onChange={(e: { target: { value: string } }) => { onQueryChange(e.target.value) }}
      />
      <p data-codex-models-summary={true}>
        共 {list.models.length} 个模型，已选 {list.selected.length} 个
      </p>
      {list.hidden
        ? <span data-codex-models-hidden={true}>{hiddenLabel}</span>
        : list.custom
          ? <span data-codex-models-custom={true}>当前用的是你自己勾的。</span>
          : <span data-codex-models-default={true}>当前用的是默认那一份。</span>}
      <div data-codex-models-list={true} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
        {visible.length === 0
          ? <p data-codex-models-empty={true}>没有匹配上的模型。</p>
          : visible.map(model => (
            <label key={model.id} data-codex-model-row={model.id} style={{ display: 'flex', gap: '8px', alignItems: 'baseline' }}>
              <input
                type="checkbox"
                data-codex-model-check={model.id}
                checked={selected.has(model.id)}
                disabled={busy || list.hidden}
                onChange={(e: { target: { checked: boolean } }) => { onToggle(model.id, e.target.checked) }}
              />
              <span data-codex-model-name="true">{model.name}</span>
              <code data-codex-model-id="true">{model.id}</code>
              {model.contextWindow !== undefined && (
                <span data-codex-model-context={true} style={{ opacity: 0.6, fontSize: '11px' }}>
                  {(model.contextWindow / 1000).toFixed(0)}k
                </span>
              )}
            </label>
          ))}
      </div>
      <div style={{ display: 'flex', gap: '8px' }}>
        <button
          type="button"
          data-codex-models-restore={true}
          disabled={busy || list.hidden}
          onClick={onRestoreDefault}
        >
          恢复默认
        </button>
      </div>
    </div>
  )
}

/** 设置段从宿主拿到的运行时文案函数。 */
type SettingsSectionProps = { t?: RuntimeT }

/** 主组件。 */
function CodexSettingsSection({ t }: SettingsSectionProps) {
  const say = (key: ClientLocaleKey): string => (typeof t === 'function' ? t(key) : fallbackT(key))
  const [account, setAccount] = useState<CodexAccountState>({ signedIn: false })
  const [models, setModels] = useState<ModelChecklistState | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)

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
      setModels(await readModels())
    } catch {
      // 刷不动就还是原来那份，别把清单清空。
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => { void checkAuth(); void reloadModels() }, [checkAuth, reloadModels])

  const login = useCallback(async () => {
    setBusy(true)
    try {
      const res = await fetch(CODEX_LOGIN_URL, { method: 'POST' }).then(r => r.json())
      if (res.ok && res.url) {
        window.open(res.url, '_blank', 'noopener')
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
        setAccount({ signedIn: false, reason: res.error ?? '登录启动失败' })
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
      // 最后一个不让取消：模型行挂零个模型会把当前型号踢出目录，
      // 输入框里的强度轴跟着消失，宿主把那次选择退回去并报错。
      if (next.length === 0) return prev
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
        say('modelChecklist.visible'),
        say('modelChecklist.hidden'),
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
