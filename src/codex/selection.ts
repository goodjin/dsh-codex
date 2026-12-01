/**
 * 用户勾了哪些 Codex 模型、以及要不要整个 Codex 组从模型选择器里消失。
 *
 * 勾选结果落在 `${DSH_HOME}/codex/selection.json`（与 dsh-qoder 同一套规矩：
 * 有文件就以它为准，没有就用默认那一份——「装上就有默认的一套，用户可以在设置里改」）。
 *
 * 「隐藏整组」不能靠空名单表达：空名单在历史上就是「没勾过 → 全显」，
 * 这是防零模型事故的兜底（一条模型行挂零个模型会把当前型号踢出目录，
 * 输入框里的强度轴跟着消失，宿主把那次选择退回去并报错）。所以隐藏另走一个
 * 显式标记（`hidden: true`，落在同一个文件里）：
 *
 * - 没有文件            → 没设置过，全显（兜底不变）；
 * - 有文件、没有标记    → 按勾选过滤；名单为空仍然全显（防零模型事故）；
 * - 有文件、带隐藏标记  → 一个都不发布，整组从选择器消失（用户明确关掉的）。
 *
 * 关掉只加标记、**不动勾选**：重新打开时回到关掉前那一份勾选，而不是全显。
 * 没有自定义勾选可恢复时（从没勾过）关掉回落成空名单，重新打开删文件回到全显。
 *
 * 内存里留一份快照：模型行发布清单是同步路径（`modelsFor`），而读文件是异步的；
 * 设置里改完勾选要立刻生效，所以改完既落盘也换快照，再让模型行重新发布一次。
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
 * 数组 = 用户勾的那几个（可能为空数组：一个都不选，但只有带隐藏标记时才真的隐藏）。
 */
let current: readonly string[] | undefined

/** 用户是否显式把整组从选择器里关掉（读盘/落盘的 `hidden` 标记）。 */
let hidden = false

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
 * 把一份读回来的记录装进内存快照。
 *
 * 空名单且没有隐藏标记 = 没勾过（回到兜底全显）；隐藏标记原样保留。
 * @param record - 盘上那条记录；`undefined` 表示没有文件。
 */
function adopt(record: SelectionRecord | undefined): void {
  hidden = record?.hidden === true
  if (record === undefined || (record.ids.length === 0 && !hidden)) {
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
  return current
}

/**
 * 保存勾选：落盘 + 换内存快照（顺带清掉隐藏标记——用户又选了模型，就该显示）。
 * @param ids - 用户勾的 id。
 */
export async function saveSelection(ids: readonly string[]): Promise<void> {
  // 空名单落盘时不带隐藏标记：那是「没勾过」的老语义，全显兜底照旧生效。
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
 * 用户显式关掉了整组（隐藏标记）→ 返回空清单，宿主据此把整组从目录里过滤掉；
 * 用户没勾过（`undefined`）→ 原样返回（默认那一份全都在）；
 * 勾过 → 只留勾中的那几个。
 *
 * 勾了一个都不剩、又没有隐藏标记 → 当作没勾过，清单照旧。一条模型行挂零个模型
 * 是最坏的状态：当前型号从目录里消失，输入框里的强度轴跟着消失，宿主把那次选择
 * 退回去并报错。想停用这一行，用「在模型选择器里显示 Codex」那个开关
 * （落隐藏标记），而不是把模型全勾没了。
 *
 * @param models - 整份模型清单。
 * @param selection - 勾选；`undefined` 表示没勾过。
 * @param isHidden - 用户是否显式关掉了整组。
 * @returns 过滤后的清单。
 */
export function applySelection<T extends { readonly id: string }>(
  models: readonly T[],
  selection: readonly string[] | undefined = current,
  isHidden: boolean = hidden,
): readonly T[] {
  if (isHidden) return []
  if (selection === undefined) return models
  if (selection.length === 0) return models
  const wanted = new Set(selection)
  return models.filter(model => wanted.has(model.id))
}
