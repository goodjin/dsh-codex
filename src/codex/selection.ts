/**
 * 用户勾了哪些 Codex 模型、以及要不要整个 Codex 组从模型选择器里消失。
 *
 * 勾选结果落在 `${DSH_HOME}/codex/selection.json`（与 dsh-qoder 同一套规矩：
 * 有文件就以它为准，没有就用默认那一份——「装上就有默认的一套，用户可以在设置里改」）。
 *
 * 「全部不选」= 主动收起整组（注册句柄 `replace([])` 撤掉路由，运行时目录里不再有
 * Codex；之后的请求被拒）。这是**显式空名单** `ids: []` 的唯一语义：存进盘里的空数组
 * 就是「收起」，不再被解释成「没勾过 → 全显」。没有任何历史迁移、不加版本号、不改写旧值：
 * 旧数据里的空名单升级后就是「收起」（不注册路由），用户要恢复自己去设置里勾。
 *
 * 另有一条**独立的 hidden 通道**（`hidden: true`，落在同一个文件里），由「在模型选择器里
 * 显示 Codex」那个开关控制，与「全部不选」是两回事、不要混：hidden 只表达「用户把整组
 * 从选择器里隐藏」（关掉时不动勾选、重开恢复关掉前那份），而空名单表达「一个都没勾 =
 * 收起」。两条路径最终都让 `applySelection` 返回空清单，但代码上分开维护。
 */

import {
  clearSelection,
  readSelectionRecord,
  writeSelectionRecord,
  type SelectionRecord,
} from '../modelkit/selection.ts'

/** 勾选结果的作用域（决定落盘路径：`${DSH_HOME}/codex/selection.json`）。 */
export const CODEX_SELECTION_SCOPE = 'codex'

/**
 * 当前生效的勾选。
 *
 * `undefined` = 用户没勾过（用默认那一份，全都在）；
 * 数组 = 用户勾的那几个（**空数组 `[]` = 一个都不选，主动收起整组**）。
 */
let current: readonly string[] | undefined

/** 用户是否显式把整组从选择器里关掉（读盘/落盘的 `hidden` 标记）。 */
let hidden = false

/**
 * 勾选是否已「落定」（启动读盘跑完）。
 *
 * 注册生命周期要用它守住启动顺序：落定之前不据此决定注册，否则一次异步读盘
 * 会把用户主动收起的空名单又显示成全量。没落定时 `currentSelection` 仍是
 * `undefined`（= 默认全在），所以注册侧先按「未落定不注册」处理，不会误撤。
 */
let settled = false

/**
 * 读出当前勾选（内存快照；还没加载过是 undefined）。
 */
export function currentSelection(): readonly string[] | undefined {
  return current
}

/**
 * 用户是否显式关掉了整组（`hidden: true` 标记）。
 */
export function currentHidden(): boolean {
  return hidden
}

/**
 * 勾选是否已落定（启动读盘 + 任何迁移跑完）。
 * @returns 已落定是 `true`。
 */
export function isSelectionSettled(): boolean {
  return settled
}

/**
 * 把勾选标记为「落定」（启动读盘跑完后调用一次）。
 */
export function markSelectionSettled(): void {
  settled = true
}

/**
 * 把一份读回来的记录装进内存快照。
 *
 * 空名单且没有隐藏标记 = 显式收起（`current = []`，照实保留，不再折回全显）；
 * 隐藏标记原样保留。
 * @param record - 盘上那条记录；`undefined` 表示没有文件。
 */
function adopt(record: SelectionRecord | undefined): void {
  hidden = record?.hidden === true
  if (record === undefined) {
    current = undefined
    return
  }
  current = [...record.ids]
}

/**
 * 把勾选写进内存快照（不落盘）。
 * @param ids - 用户勾的 id；`undefined` 表示回到默认那一份。
 */
export function setCurrentSelection(ids: readonly string[] | undefined): void {
  hidden = false
  current = ids === undefined ? undefined : [...ids]
}

/**
 * 从磁盘把勾选读进内存快照。
 *
 * 开机时调一次：模型行第一次发布清单之前就该知道用户勾了哪些。
 * @returns 读到的勾选；没有文件是 `undefined`。
 */
export async function loadSelection(): Promise<readonly string[] | undefined> {
  const record = await readSelectionRecord(CODEX_SELECTION_SCOPE).catch(() => undefined)
  adopt(record)
  markSelectionSettled()
  return current
}

/**
 * 保存勾选：落盘 + 换内存快照（落盘不带隐藏标记——用户又动了勾选，hidden 让位）。
 *
 * 空数组是合法的「主动收起」：照实落盘 `{ ids: [] }`，adopt 后内存快照也是 `[]`，
 * 模型行据此发布空清单、注册侧据此撤掉路由。
 * @param ids - 用户勾的 id（空数组 = 一个都不选，主动收起整组）。
 */
export async function saveSelection(ids: readonly string[]): Promise<void> {
  await writeSelectionRecord(CODEX_SELECTION_SCOPE, { ids, hidden: false })
  adopt({ ids, hidden: false })
}

/**
 * 用户显式关掉整组：落「原勾选 + 隐藏标记」+ 换内存快照。
 *
 * 只有这条路径会真的让 Codex 组从模型选择器里消失；零模型事故的兜底
 * （空名单 = 没勾过 = 全显）不会被它破坏，因为兜底只看「有没有隐藏标记」。
 *
 * 勾选原样保留在同一个文件里（`ids` 不动，只加 `hidden`）：关掉不是「清空勾选」，
 * 重新打开时用户仍然拿到关掉前那一份。
 */
export async function hideSelection(): Promise<void> {
  const ids = current ?? []
  await writeSelectionRecord(CODEX_SELECTION_SCOPE, { ids, hidden: true })
  adopt({ ids, hidden: true })
}

/**
 * 重新打开整组：去掉隐藏标记，恢复成关掉前那份勾选。
 *
 * 没有可恢复的自定义勾选（从没勾过、之前关掉落的是空名单）时删掉落盘文件，
 * 回到「没勾过 = 全显」的老兜底。
 */
export async function showSelection(): Promise<void> {
  const ids = current ?? []
  if (ids.length === 0) {
    await resetSelection()
    return
  }
  await writeSelectionRecord(CODEX_SELECTION_SCOPE, { ids, hidden: false })
  adopt({ ids, hidden: false })
}

/**
 * 回到默认那一份：删掉落盘文件 + 清掉内存快照（隐藏标记一并清掉）。
 */
export async function resetSelection(): Promise<void> {
  await clearSelection(CODEX_SELECTION_SCOPE)
  adopt(undefined)
}

/**
 * 按勾选过滤模型清单。
 *
 * 三种态，语义分清：
 * - `undefined`（没勾过）→ 原样返回默认那一份（全都在）；
 * - `[]`（显式空名单，全部不选）→ 返回空清单，**主动收起整组**（不再折回全显）；
 * - hidden 标记（用户在「在模型选择器里显示 Codex」开关上关掉了整组）→ 返回空清单。
 *
 * 后两条都让模型行发布空清单、注册侧撤掉路由，但代码上分开维护：空名单是
 * 「一个都没勾」，hidden 是「用户把整组从选择器隐藏」，互不影响对方的语义。
 *
 * @param models - 整份模型清单。
 * @param selection - 勾选；`undefined` 表示没勾过。
 * @param isHidden - 用户是否显式关掉了整组（hidden 通道）。
 * @returns 过滤后的清单。
 */
export function applySelection<T extends { readonly id: string }>(
  models: readonly T[],
  selection: readonly string[] | undefined = current,
  isHidden: boolean = hidden,
): readonly T[] {
  if (isHidden) return []
  if (selection === undefined) return models
  if (selection.length === 0) return []
  const wanted = new Set(selection)
  return models.filter(model => wanted.has(model.id))
}
