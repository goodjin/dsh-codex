/**
 * dsh-codex: Codex 模型行——DSH 真正加载的那一行。
 *
 * Codex 是**模型**，不是外部 agent——DSH 自己的循环已经会读文件、跑命令、请求
 * 批准、取消、写会话了，这一行只回答「向模型要下一句话」：解出 Codex 凭据、
 * 把这一轮的历史与工具发出去、把回来的文本/推理/工具调用交回循环。
 *
 * 登录、清单、请求、配额都在 `codex/*` 里；浏览器侧的账号设置与模型勾选
 * 是另一套（见 `./client`）。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import Schema from '@deepseek-ai/schemastery'
import { modelRowAdapter, providerRoute, runtimeModels } from './modelkit/index.ts'
import type { ReportedModel } from './modelkit/index.ts'
import { codexModelStream, refreshCodexModels } from './codex-model.ts'
import { setReconcileRegistration } from './codex/reconcile.ts'
import { applySelection, currentHidden, currentSelection, isSelectionSettled, loadSelection, markSelectionSettled } from './codex/selection.ts'
import { selectionFilePath } from './modelkit/selection.ts'
import type { PresetConfig } from './registry.ts'

export const name = '@goodjin2/dsh-codex'
export const inject = ['llm']

/** 一个模型在目录/选择器里怎么显示。 */
const Model = Schema.object({
  id: Schema.string().required(),
  name: Schema.string().required(),
  description: Schema.string(),
  contextWindow: Schema.number(),
})

/** 一档推理强度。 */
const Effort = Schema.object({
  id: Schema.string().required(),
  name: Schema.string(),
})

export const Config: Schema<Config> = Schema.object({
  /**
   * 这一行所属的 preset id。宿主把 preset 路由成 `acp:<presetId>`，目录与运行时
   * 账本都按它认这一行。
   */
  presetId: Schema.string().required(),
  /** 用哪个 agent 的方言；Codex 这一行恒为 `codex-global`。 */
  agent: Schema.string().required(),
  /** 这一行声明要提供哪些模型（白名单）。 */
  models: Schema.array(Model),
  /**
   * 是否把同 base 的 `[effort]` 折成一条。
   */
  collapseEfforts: Schema.boolean(),
  /**
   * 名册过滤标记。
   */
  hideFromRoster: Schema.boolean(),
  /** 兜底强度档位；折叠不到强度时用来给每个模型挂强度轴。 */
  efforts: Schema.array(Effort),
})

export type Config = {
  presetId: string
  agent: string
  models?: { id: string; name: string; description?: string; contextWindow?: number }[]
  collapseEfforts?: boolean
  hideFromRoster?: boolean
  efforts?: { id: string; name?: string }[]
}

/** 宿主 llm 运行时：registerAdapter / replace / emit 都在这上面。 */
type RegistryLike = {
  registerAdapter(providers: string[], adapter: unknown): { replace(providers: string[]): void } | undefined
  emit?(event: string, ...args: unknown[]): void
}

/** 宿主行持有的注册句柄。 */
type RegistrationHandle = { replace(providers: string[]): void }


/**
 * 把启动链的断点写进 `~/.dsh/codex/diag.json`（覆盖写，只留最近一次）。
 *
 * 为什么需要它：这一行的启动链是静默的——读盘失败、拿不到宿主目录、注册没发生，
 * 全都 `.catch(() => {})` 吞掉或只写 stderr，而桌面版 stderr 不落盘。2026-12-09
 * 现场「勾着却整组不出现」查了四轮都拿不到直接证据，就是缺这个自报入口。文件里
 * 只有阶段、勾选、发布条数与错误文本，不含任何凭据。
 */
function writeDiag(patch: Record<string, unknown>): void {
  try {
    const path = join(dirname(selectionFilePath('codex')), 'diag.json')
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ at: new Date().toISOString(), ...patch }), 'utf8')
  } catch {
    // 诊断写不进去不影响这一行的任何行为。
  }
}

/**
 * 把 Codex 这一行接进宿主的模型目录。
 */
export function apply(ctx: unknown, config: Config): void {
  writeDiag({ phase: 'apply', presetId: config.presetId })
  const presets: PresetConfig = {
    presets: {
      [config.presetId]: {
        agent: config.agent,
        ...(config.models === undefined ? {} : { models: config.models }),
      },
    },
  }

  // 运行时账本：登录后站点给的清单写进它，选择器以它为准；拉不到就用挂载行声明的兜底。
  const ledger = runtimeModels()
  const onRuntimeModels = (presetId: string, models: readonly ReportedModel[]): void => {
    ledger.record(presetId, models)
  }

  // —— 小型注册生命周期 ——
  // 这一行持有唯一一份 adapter、一个注册句柄、一组「当前是否已注册」状态。勾选是这一行
  // 唯一的开关：显式空名单 = 主动撤销本组路由（`replace([])`），运行时目录里不再有它；
  // 恢复任一条目 = `replace([route])` 注册回来。句柄只有一份，绝不重复 registerAdapter
  // （撞 DUPLICATE_ADAPTER）；只在注册状态真正变化时才 replace，避免无谓的目录重载。
  const provider = providerRoute(config.presetId)
  let registryRef: RegistryLike | undefined
  let registration: RegistrationHandle | undefined
  let mounted = false
  let disposed = false
  /**
   * 路由当前是不是「已撤空」状态（句柄还在、路由集合里没有本组）。
   *
   * 撤空用 `replace([])` 做，句柄不会因此消失；所以「已注册」不等于「路由在」。
   * 恢复勾选时必须靠这个标记把 `replace([provider])` 补回去——只凭
   * `registration === undefined` 判断，会把「撤空过」当成「注册着」，路由永远回不来。
   */
  let retracted = false

  /** 非空清单变更时补发一次目录变更事件：宿主靠它重载快照，否则旧目录缓存会继续展示。 */
  const publishModelsUpdated = (): void => {
    try {
      registryRef?.emit?.('llm/models-updated', provider)
    } catch {
      // 目录重载是尽力而为的通知：emit 坏了不该把注册状态拖下水。
    }
  }

  /**
   * 按当前生效的勾选协调注册（宿主行自己读盘决定撤空 / 注册）：显式空名单 → 撤空路由；
   * 未落定 → 不动作；其余 → 注册 / 保持路由。落定之前绝不据此决定注册，否则一次异步
   * 读盘会把用户主动收起的空名单又显示成全量。撤空与注册都只在状态真正变化时动作。
   * 经跨入口桥交给路由行：保存勾选 / 切换 hidden 后触发它重新协调一次。
   */
  const reconcileRegistration = (): void => {
    if (disposed || !mounted) return
    const selection = currentSelection()
    if (selection !== undefined && selection.length === 0) {
      if (registration === undefined) return // 从没注册过：没什么可撤（首次空名单走 settleStartup）。
      if (retracted) return // 已经撤空过：不重复 replace([])，否则每次保存都重载一次目录。
      registration.replace([])
      retracted = true
      return
    }
    // register：未注册则首次 registerAdapter；注册过但被撤空则把路由填回去；其余保持不动。
    if (registration === undefined) {
      const handle = registryRef?.registerAdapter([provider], adapter)
      if (handle !== undefined) registration = handle
      retracted = false
      // 非空名单（含恢复到非空）时补发一次目录变更事件：宿主靠它重载快照，
      // 否则旧目录缓存会继续展示。撤空走 adapters-updated 已够（本组消失）。
      publishModelsUpdated()
      return
    }
    if (retracted) {
      registration.replace([provider])
      retracted = false
      publishModelsUpdated()
    }
  }
  setReconcileRegistration(reconcileRegistration)

  /** 启动读盘跑完后调一次：放行注册，并按落定后的选择协调一次。 */
  const settleStartup = (): void => {
    markSelectionSettled()
    if (!isSelectionSettled()) return
    const selection = currentSelection()
    if (selection !== undefined && selection.length === 0) {
      // 首次启动就是空名单：先按默认注册（宿主不允许空名单首注册），紧接着撤空路由，
      // 让运行时目录里不再有本组。注册与撤空都在读盘之后发生，不存在同步窗口会把
      // 收起的空名单短暂显示成全量。之后每次协调都走 replace([])，句柄持续存在。
      if (registration === undefined) {
        const handle = registryRef?.registerAdapter([provider], adapter)
        if (handle !== undefined) registration = handle
      }
      registration?.replace([])
      retracted = registration !== undefined
      return
    }
    reconcileRegistration()
  }

  const adapter = modelRowAdapter({
    presetId: config.presetId,
    displayName: 'Codex (Direct)',
    declaredModels: config.models ?? [],
    runtimeModelsOf: (presetId: string): readonly ReportedModel[] | undefined => ledger.modelsOf(presetId),
    modelStream: codexModelStream(presets, { onRuntimeModels }),
    collapseEfforts: config.collapseEfforts,
    efforts: config.efforts,
    // 选择器看到的清单按勾选过滤（整组隐藏同样算数）。运行时清单写进记录时已经滤过一次，
    // 这里再滤一次是为了兜住记录为空、退回声明清单的那条路；没勾的模型仍能被会话解析。
    selectModels: (_presetId: string, models) => applySelection(models, currentSelection(), currentHidden()),
  })

  const registry = registryOf(ctx)
  registryRef = registry
  if (registry === undefined) {
    writeDiag({ phase: 'no-host-directory', presetId: config.presetId })
    process.stderr.write(`[codex] no host model directory; the ${config.presetId} row is registered but invisible to the picker\n`)
    return
  }
  mounted = true

  /** 启动链跑完后把「注册了没有、发布了哪些」落盘，供现场排查。 */
  const dumpPublished = async (): Promise<void> => {
    let models: unknown
    try {
      models = await adapter.listModels(provider)
    } catch (error) {
      models = `threw: ${error instanceof Error ? error.message : String(error)}`
    }
    writeDiag({
      phase: 'published',
      presetId: config.presetId,
      registered: registration !== undefined,
      selection: currentSelection() === undefined ? null : currentSelection(),
      hidden: currentHidden(),
      models: Array.isArray(models) ? models.map((model) => (model as { id?: string }).id) : models,
    })
  }

  // 挂载时：先读勾选落定、放行注册，再问一次目录刷新清单。前一步（读盘）完成才决定
  // 注册与否（绝不先注册再等读盘，否则会把收起的空名单短暂显示成全量）；问一次网关刷新
  // 清单是独立的「发射后不管」，不阻塞注册决策。统一兜底：宿主把未捕获的 rejection 当致命错误。
  void loadSelection()
    .then(() => settleStartup())
    .then(() => refreshCodexModels())
    .then(() => dumpPublished())
    .catch((error: unknown) => {
      writeDiag({
        phase: 'chain-error',
        presetId: config.presetId,
        // 带上调用栈：只有一行 message 时无法判断是链上哪一步炸的（2026-12-09 现场：
        // phase=chain-error / reading 'effect'，从 message 完全看不出是谁在调 effect）。
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        ...(error instanceof Error && typeof error.stack === 'string' ? { stack: error.stack.split('\n').slice(0, 8) } : {}),
      })
    })
}

function registryOf(ctx: unknown): RegistryLike | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const getter = ctx as { get?: unknown }
  let llm: unknown
  if (typeof getter.get === 'function') {
    // 宿主 cordis 语义：读未在 inject 里声明的服务会当场抛错（2026-11-10 现场：
    // 这条抛错穿透 apply，整行激活失败）。llm 缺席是预期内的优雅降级
    // （行注册但选择器不可见），所以两条访问路径都要接住。
    try {
      llm = (getter.get as (key: string) => unknown).call(ctx, 'llm')
    } catch {
      return undefined
    }
  } else {
    try {
      llm = (ctx as { llm?: unknown }).llm
    } catch {
      return undefined
    }
  }
  if (typeof llm !== 'object' || llm === null) return undefined
  const register = (llm as { registerAdapter?: unknown }).registerAdapter
  const emit = (llm as { emit?: unknown }).emit
  if (typeof register !== 'function') return undefined
  const registry = llm as RegistryLike
  if (typeof emit === 'function') return registry
  // 必须 bind：宿主的 registerAdapter 内部用 `this.ctx.effect(...)`，一旦把函数摘下来调用，
  // this 变 undefined → 「Cannot read properties of undefined (reading 'effect')」，
  // 整行装载失败、provider 根本注册不进去（2026-12-09 现场，栈指向 dsh-llm registerAdapter）。
  return { registerAdapter: registry.registerAdapter.bind(registry) }
}
