/**
 * Codex 额度快照：写入共享包、按四态表达状态，并做 5 分钟保温。
 *
 * 这里是「接入侧」的唯一职责：把 Codex 官方用量接口（`/wham/usage`）的应答
 * （或取数异常）换算成共享额度快照的契约字段，再交给 `@goodjin2/dsh-model-quota`
 * 的写盘与保温器。
 *
 * 换算方向（与最终版额度换算表一致）：这家是「已用」方向——
 * `remainingFraction = 1 - used_percent/100`；窗口按 `limit_window_seconds`
 * 归类（300 秒 → 5 小时、10080 秒 → 周、其余 rolling/unknown）；`reset_at`
 * 是 unix **秒**，×1000 变 epoch 毫秒。有 credits 余额时写 balance（unit=credit），
 * `creditsUnlimited` 的窗口标 unlimited。
 *
 * 四态（与共享包口径一致）：没凭据 / 登录过期写 `no-credentials`，形状认不出
 * 写 `no-data`，网络 / 超时 / 本地命令失败写 `error`，只有真正算出余量为零才写
 * `ok`。绝不把「读不到」写成「余量为零」。
 */

import {
  DEFAULT_QUOTA_INITIAL_DELAY_MS,
  DEFAULT_QUOTA_REFRESH_MS,
  isTransientQuotaState,
  quotaFilePath,
  readQuotaSnapshots,
  startQuotaSnapshotRefresher,
  writeQuotaSnapshot,
} from '@goodjin2/dsh-model-quota'
import type { QuotaSnapshot, QuotaState, QuotaWindow } from '@goodjin2/dsh-model-quota'

import { readQuota } from './codex/quota.ts'
import type { CodexQuota } from './codex/endpoints.ts'
import type { QuotaReply } from './codex/quota.ts'

/** 这份快照在 `~/.dsh/model-quota/` 下的文件名（slug）。 */
export const QUOTA_SLUG = 'codex'

/** 共享包读方认的 provider 标记。 */
export const QUOTA_PROVIDER = 'acp:acp-codex-global'

/** 写进快照的插件名，排障用。 */
export const QUOTA_SOURCE = 'dsh-codex'

/** 取数失败时的告警出口：默认走共享包自带的 `console.warn`。 */
export type QuotaRefresherWarn = (message: string) => void

/** 单个窗口 → 共享包契约的一个窗口（「已用 %」→「剩余比例」）。 */
function windowOf(window: {
  percent?: number
  windowMinutes?: number
  resetAt?: number
  unlimited?: boolean
}): QuotaWindow {
  const out: QuotaWindow = { kind: windowKind(window.windowMinutes) }
  // 这家窗口百分比是「已用」方向；无限时不写剩余比例（unlimited 已表达）。
  if (window.unlimited === true) {
    out.unlimited = true
  } else if (window.percent !== undefined) {
    out.remainingFraction = 1 - window.percent / 100
  }
  // reset_at 是 unix 秒，×1000 变 epoch 毫秒。
  if (window.resetAt !== undefined) out.resetAt = window.resetAt * 1000
  return out
}

/**
 * 按窗口分钟数归类：5 分钟（=300 秒）→5 小时、168 分钟（=10080 秒）→周、
 * 其余 rolling；拿不到则 unknown。
 *
 * 注：`CodexQuota` 的 `primaryWindowMinutes` / `secondaryWindowMinutes` 已由
 * endpoints.ts 的 `parseUsageQuota` 把 `limit_window_seconds ÷ 60` 换算成分钟，
 * 这里按**分钟**归类（不是秒）。响应头那条 `parseQuotaHeaders` 直接透传秒值，
 * 但那不是本接入点的取数路径（本仓走 `/wham/usage` 的 `parseUsageQuota`）。
 */
function windowKind(windowMinutes?: number): QuotaWindow['kind'] {
  if (windowMinutes === undefined) return 'unknown'
  if (windowMinutes === 5) return 'five-hour' // 300 秒
  if (windowMinutes === 168) return 'weekly' // 10080 秒
  return 'rolling'
}

/** 把一份 CodexQuota → 契约的 `windows`（主窗在前、副窗在后）。 */
function windowsOf(quota: CodexQuota): QuotaWindow[] {
  const windows: QuotaWindow[] = []
  if (quota.primaryPercent !== undefined || quota.primaryWindowMinutes !== undefined || quota.primaryResetAt !== undefined) {
    windows.push(windowOf({
      percent: quota.primaryPercent,
      windowMinutes: quota.primaryWindowMinutes,
      resetAt: quota.primaryResetAt,
    }))
  }
  if (quota.secondaryPercent !== undefined || quota.secondaryWindowMinutes !== undefined || quota.secondaryResetAt !== undefined) {
    windows.push(windowOf({
      percent: quota.secondaryPercent,
      windowMinutes: quota.secondaryWindowMinutes,
      resetAt: quota.secondaryResetAt,
    }))
  }
  return windows
}

/** 积分余额 → balance（credit 口径；unlimited 时不写余额，由窗口的 unlimited 表达）。 */
function balanceOf(quota: CodexQuota): QuotaSnapshot['balance'] | undefined {
  if (quota.creditsUnlimited === true) return undefined
  if (typeof quota.creditsBalance === 'number') return { remaining: quota.creditsBalance, unit: 'credit' }
  return undefined
}

/**
 * 把一次取数结果归一成契约快照；`state` 在这里就如实表达四态。
 *
 * 入参是 `readQuota()` 的 `QuotaReply`（自带 ok / snapshot / error）：
 * - `ok:true` 且拿到 snapshot → `ok`，把「已用」换算成「剩余」；
 * - 没凭据 / 登录过期 → `no-credentials`（读不到 ≠ 余量为零）；
 * - `ok:false` 的其它失败（网络 / 超时 / 上游错误）→ `error`；
 * - 登录正常但形状认不出（ok:false 且无明确错误）→ `no-data`。
 */
export type CodexQuotaFetchResult = QuotaReply

/** 换算结果：与共享包 `WriteQuotaSnapshotInput` 同形（slug 由写盘函数补）。 */
export type CodexQuotaSnapshotFields = Omit<import('@goodjin2/dsh-model-quota').WriteQuotaSnapshotInput, 'slug'>

export function toQuotaSnapshot(raw: CodexQuotaFetchResult | null | undefined): CodexQuotaSnapshotFields {
  if (raw === null || raw === undefined) {
    return { provider: QUOTA_PROVIDER, source: QUOTA_SOURCE, state: 'no-data' }
  }
  if (raw.ok === true && raw.snapshot !== undefined) {
    const balance = balanceOf(raw.snapshot.quota)
    return {
      provider: QUOTA_PROVIDER,
      source: QUOTA_SOURCE,
      state: 'ok',
      windows: windowsOf(raw.snapshot.quota),
      ...(balance === undefined ? {} : { balance }),
    }
  }
  // ok:false：按错误文案归因四态。登录类 → no-credentials；形状认不出 → no-data；其余 → error。
  const error = raw.error
  if (error === undefined) {
    return { provider: QUOTA_PROVIDER, source: QUOTA_SOURCE, state: 'no-data' }
  }
  if (error.includes('未登录') || error.includes('登录已过期') || error.includes('重新登录')) {
    return { provider: QUOTA_PROVIDER, source: QUOTA_SOURCE, state: 'no-credentials' }
  }
  // 「官方未返回可识别的额度数据」= 上游应答形状认不出（没有可判量），归 no-data 而非 error。
  if (error.includes('官方未返回可识别的额度数据')) {
    return { provider: QUOTA_PROVIDER, source: QUOTA_SOURCE, state: 'no-data' }
  }
  return { provider: QUOTA_PROVIDER, source: QUOTA_SOURCE, state: 'error' }
}

/**
 * 把一份快照写进共享包。`home` 缺省走 `DSH_HOME`（本机 profile）。
 *
 * 永不 reject：调用点都是 fire-and-forget，写失败只返回结果对象。
 *
 * 直写路径（本函数）按共享包「瞬时态不覆盖上一次的好快照」规则保护：
 * 本次是 no-data / error 时，磁盘上已有的快照原样保留；磁盘本来没有快照
 * 时仍如实写一份（读不到 ≠ 零）。ok / no-credentials 稳定态照写。
 */
export async function writeCodexQuotaSnapshot(
  fields: CodexQuotaSnapshotFields,
  options: { home?: string; now?: number } = {},
): Promise<{ ok: boolean; path?: string; error?: string }> {
  if (fields.state !== undefined && isTransientQuotaState(fields.state)) {
    const previous = await readPreviousQuotaSnapshot({ home: options.home, slug: QUOTA_SLUG })
    if (previous !== undefined) return { ok: true, path: previous.path }
  }
  const result = await writeQuotaSnapshot({
    slug: QUOTA_SLUG,
    provider: fields.provider ?? QUOTA_PROVIDER,
    source: fields.source ?? QUOTA_SOURCE,
    state: fields.state,
    ...(fields.stateDetail === undefined ? {} : { stateDetail: fields.stateDetail }),
    ...(fields.fetchedAt === undefined ? {} : { fetchedAt: fields.fetchedAt }),
    ...(fields.windows === undefined ? {} : { windows: fields.windows }),
    ...(fields.balance === undefined ? {} : { balance: fields.balance }),
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  return result.ok ? { ok: true, path: result.path } : { ok: false, error: result.error }
}

/**
 * 直写前先看磁盘上有没有上一份快照：有就照旧留着（它的时间戳与内容原样
 * 不动，读方按时间戳判新鲜），没有才落到下面的写盘。
 *
 * 用共享包的 `quotaFilePath` 拼路径，逐文件容错读（读不出视为「没有」）。
 */
async function readPreviousQuotaSnapshot(options: {
  home?: string
  slug: string
}): Promise<{ path: string } | undefined> {
  try {
    const file = quotaFilePath({ slug: options.slug, ...(options.home === undefined ? {} : { home: options.home }) })
    const { snapshots } = await readQuotaSnapshots({
      ...(options.home === undefined ? {} : { home: options.home }),
    })
    return snapshots.size > 0 ? { path: file } : undefined
  } catch {
    return undefined
  }
}

/**
 * 起 Codex 额度快照的 5 分钟保温器：装载时 5 秒后首跑，之后每 5 分钟一次。
 *
 * 取数复用本仓既有的 `readQuota`（自带 60 秒节流、密钥在内存解析、超时）。
 * 生命周期：返回的句柄必须挂在宿主的 `ctx.effect` 上，`dispose()` 时停拍。
 */
export function startCodexQuotaRefresher(options: {
  fetch?: () => Promise<QuotaReply>
  everyMs?: number
  initialDelayMs?: number
  home?: string
  warn?: QuotaRefresherWarn
} = {}): { dispose(): void; runOnce(): Promise<void> } {
  const fetchImpl = options.fetch ?? defaultCodexQuotaFetch
  return startQuotaSnapshotRefresher({
    slug: QUOTA_SLUG,
    provider: QUOTA_PROVIDER,
    source: QUOTA_SOURCE,
    everyMs: options.everyMs ?? DEFAULT_QUOTA_REFRESH_MS,
    initialDelayMs: options.initialDelayMs ?? DEFAULT_QUOTA_INITIAL_DELAY_MS,
    ...(options.home === undefined ? {} : { home: options.home }),
    ...(options.warn === undefined ? {} : { warn: options.warn }),
    fetch: async () => {
      try {
        return await fetchImpl()
      } catch (error) {
        // 归一成 error 形状，让共享包写盘并告警；绝不把异常抛回宿主。
        return { ok: false, stale: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
    toSnapshot: (raw) => toQuotaSnapshot(raw as CodexQuotaFetchResult),
  })
}

/** 生产取数器：复用本仓的取数实现，自带超时与密钥解析。 */
const defaultCodexQuotaFetch: () => Promise<QuotaReply> = () => readQuota()

/** 写侧交给写盘函的字段（与共享包 `WriteQuotaSnapshotInput` 同形，slug 由写盘函数补）。 */
type QuotaSnapshotFields = CodexQuotaSnapshotFields
