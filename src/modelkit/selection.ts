/**
 * 用户勾了哪些模型（按上游分开放）。
 *
 * 勾选结果存在本机：`~/.dsh/<范围>/selection.json`。有文件就以它为准，没有就用
 * 挂载行里声明的那份——「装上就有默认的一套，用户可以在设置里改」这条规矩成立。
 */

import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * 勾选结果文件的位置。
 * @param scope - 上游的名字（`workbuddy`、`codex`…）。
 * @param env - 环境变量。
 * @returns 路径。
 */
export function selectionFilePath(scope: string, env: NodeJS.ProcessEnv = process.env): string {
  const home = env['DSH_HOME'] !== undefined && env['DSH_HOME'] !== ''
    ? env['DSH_HOME']
    : join(homedir(), '.dsh')
  return join(home, scope, 'selection.json')
}

/**
 * 勾选结果的落盘形状。
 *
 * `ids` 是勾了的模型；`hidden` 是「用户显式把整组从选择器里关掉」的标记。
 * 两者必须分开：空名单本身在历史上等于「没勾过 → 全显」（防零模型事故），
 * 只有带了这个标记的空名单才是「用户要求隐藏整组」。
 */
export type SelectionRecord = {
  /** 勾了的模型 id。 */
  readonly ids: readonly string[]
  /** 用户显式关掉了整组（`ids` 通常为空）。 */
  readonly hidden: boolean
}

/**
 * 读出完整的勾选记录（含「显式隐藏」标记）。
 * @param scope - 上游的名字。
 * @param file - 文件；缺省用默认位置。
 * @returns 勾选记录；没勾过（没有这个文件）是 `undefined`。
 */
export async function readSelectionRecord(scope: string, file?: string): Promise<SelectionRecord | undefined> {
  const path = file ?? selectionFilePath(scope)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    return undefined
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (!isRecord(parsed)) return undefined
    const ids = parsed['ids']
    if (!Array.isArray(ids)) return undefined
    return {
      ids: ids.filter((id): id is string => typeof id === 'string' && id !== ''),
      hidden: parsed['hidden'] === true,
    }
  } catch {
    return undefined
  }
}

/**
 * 读出勾选结果。
 * @param scope - 上游的名字。
 * @param file - 文件；缺省用默认位置。
 * @returns 勾了的模型 id；没勾过（没有这个文件）是 `undefined`。
 */
export async function readSelection(scope: string, file?: string): Promise<readonly string[] | undefined> {
  const record = await readSelectionRecord(scope, file)
  return record?.ids
}

/**
 * 把完整的勾选记录写下来（含「显式隐藏」标记）。
 * @param scope - 上游的名字。
 * @param record - 勾了的模型 id 与是否显式隐藏。
 * @param file - 文件；缺省用默认位置。
 */
export async function writeSelectionRecord(scope: string, record: SelectionRecord, file?: string): Promise<void> {
  const path = file ?? selectionFilePath(scope)
  const body: { ids: string[]; hidden?: true } = { ids: [...record.ids] }
  // 不隐藏时不写这个字段：盘上的老文件与手改的文件都不带它，读回就是 false。
  if (record.hidden) body.hidden = true
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await chmod(dirname(path), 0o700).catch(() => {})
  await writeFile(path, JSON.stringify(body), { encoding: 'utf8', mode: 0o600 })
  await chmod(path, 0o600).catch(() => {})
}

/**
 * 把勾选结果写下来。
 * @param scope - 上游的名字。
 * @param ids - 勾了的模型 id。
 * @param file - 文件；缺省用默认位置。
 */
export async function writeSelection(scope: string, ids: readonly string[], file?: string): Promise<void> {
  await writeSelectionRecord(scope, { ids, hidden: false }, file)
}

/**
 * 清掉勾选结果（回到挂载行里声明的那份）。
 * @param scope - 上游的名字。
 * @param file - 文件；缺省用默认位置。
 */
export async function clearSelection(scope: string, file?: string): Promise<void> {
  const path = file ?? selectionFilePath(scope)
  await rm(path, { force: true }).catch(() => {})
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
