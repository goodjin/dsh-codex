/**
 * Codex 额度快照换算与四态表达：接入侧的换算口径与状态归属。
 *
 * 覆盖验收要求：
 * - 「已用 → 剩余」换算（remainingFraction = 1 - used_percent/100）；
 * - resetAt 单位（reset_at 是 unix 秒 → ×1000 变 epoch 毫秒）；
 * - 窗口按 limit_window_seconds 归类（300 秒→five-hour、10080 秒→weekly、其余 rolling）；
 * - 四态：ok / no-data（形状认不出）/ error（取数异常）/ no-credentials（没登录）；
 * - 写盘失败不影响主流程（fire-and-forget，不抛、不 reject）。
 */

import { existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readQuotaSnapshots } from '@goodjin2/dsh-model-quota'

import { QUOTA_PROVIDER, QUOTA_SLUG, toQuotaSnapshot, writeCodexQuotaSnapshot } from '../src/codex-quota-snapshot.ts'
import type { QuotaReply } from '../src/codex/quota.ts'
import type { CodexQuota } from '../src/codex/endpoints.ts'

const tmpHomes: string[] = []

function freshHome(): string {
  const home = join(tmpdir(), `codex-quota-snapshot-${process.pid}-${tmpHomes.length}`)
  rmSync(home, { recursive: true, force: true })
  tmpHomes.push(home)
  return home
}

afterEach(() => {
  for (const home of tmpHomes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('toQuotaSnapshot：已用 → 剩余换算', () => {
  it('主窗：remainingFraction = 1 - primaryPercent/100', () => {
    const snapshot = toQuotaSnapshot({
      ok: true,
      stale: false,
      snapshot: {
        quota: { primaryPercent: 76, primaryWindowMinutes: 5, primaryResetAt: 1_792_150_126 },
        updatedAt: 0,
        source: 'official-usage',
      },
    })
    expect(snapshot.state).toBe('ok')
    expect(snapshot.windows![0]!.kind).toBe('five-hour')
    expect(snapshot.windows![0]!.remainingFraction).toBeCloseTo(0.24)
  })

  it('副窗归 weekly：300 分→five-hour、10080 分→weekly', () => {
    const snapshot = toQuotaSnapshot({
      ok: true,
      stale: false,
      snapshot: {
        quota: {
          primaryPercent: 50, primaryWindowMinutes: 5, primaryResetAt: 100,
          secondaryPercent: 23, secondaryWindowMinutes: 168, secondaryResetAt: 200,
        },
        updatedAt: 0,
        source: 'official-usage',
      },
    })
    expect(snapshot.windows!.map(w => w.kind)).toEqual(['five-hour', 'weekly'])
    expect(snapshot.windows![1]!.remainingFraction).toBeCloseTo(0.77)
  })

  it('resetAt 秒 → 毫秒（×1000）', () => {
    const snapshot = toQuotaSnapshot({
      ok: true,
      stale: false,
      snapshot: {
        quota: { primaryPercent: 1, primaryWindowMinutes: 5, primaryResetAt: 1_792_150_126 },
        updatedAt: 0,
        source: 'official-usage',
      },
    })
    expect(snapshot.windows![0]!.resetAt).toBe(1_792_150_126_000)
  })

  it('未知窗口分钟数归 rolling', () => {
    const snapshot = toQuotaSnapshot({
      ok: true,
      stale: false,
      snapshot: {
        quota: { primaryPercent: 10, primaryWindowMinutes: 1, primaryResetAt: 100 },
        updatedAt: 0,
        source: 'official-usage',
      },
    })
    expect(snapshot.windows![0]!.kind).toBe('rolling')
  })

  it('credits 余额写 balance（unit=credit）', () => {
    const snapshot = toQuotaSnapshot({
      ok: true,
      stale: false,
      snapshot: {
        quota: { primaryPercent: 1, primaryWindowMinutes: 5, primaryResetAt: 100, creditsBalance: 1234 },
        updatedAt: 0,
        source: 'official-usage',
      },
    })
    expect(snapshot.balance).toEqual({ remaining: 1234, unit: 'credit' })
  })
})

describe('toQuotaSnapshot：四态归属', () => {
  it('ok:true 且有 snapshot → ok', () => {
    const snapshot = toQuotaSnapshot({
      ok: true, stale: false,
      snapshot: { quota: { primaryPercent: 40, primaryWindowMinutes: 5, primaryResetAt: 100 }, updatedAt: 0, source: 'official-usage' },
    })
    expect(snapshot.state).toBe('ok')
  })

  it('未登录错误 → no-credentials（绝不冒充余量为零）', () => {
    expect(toQuotaSnapshot({ ok: false, stale: false, error: '未登录 Codex' }).state).toBe('no-credentials')
    expect(toQuotaSnapshot({ ok: false, stale: false, error: 'Codex 登录已过期，请重新登录' }).state).toBe('no-credentials')
  })

  it('取数异常 → error', () => {
    expect(toQuotaSnapshot({ ok: false, stale: false, error: '官方额度读取失败（HTTP 500）' }).state).toBe('error')
  })

  it('官方未返回可识别的额度数据 → no-data（形状认不出，非取数异常）', () => {
    expect(toQuotaSnapshot({ ok: false, stale: false, error: '官方未返回可识别的额度数据' }).state).toBe('no-data')
  })

  it('ok:false 无明确错误 → no-data', () => {
    expect(toQuotaSnapshot({ ok: false, stale: false }).state).toBe('no-data')
  })

  it('null → no-data', () => {
    expect(toQuotaSnapshot(null).state).toBe('no-data')
  })

  it('provider / source / slug 固定为 acp:acp-codex-global / dsh-codex / codex', () => {
    expect(QUOTA_PROVIDER).toBe('acp:acp-codex-global')
    expect(QUOTA_SLUG).toBe('codex')
    const snapshot = toQuotaSnapshot({
      ok: true, stale: false,
      snapshot: { quota: { primaryPercent: 1, primaryWindowMinutes: 5, primaryResetAt: 100 }, updatedAt: 0, source: 'official-usage' },
    })
    expect(snapshot.provider).toBe(QUOTA_PROVIDER)
    expect(snapshot.source).toBe('dsh-codex')
  })
})

describe('writeCodexQuotaSnapshot：落盘形状与失败不抛', () => {
  it('ok 快照落盘后形状符合契约，可被 readQuotaSnapshots 读回', async () => {
    const home = freshHome()
    const result = await writeCodexQuotaSnapshot(toQuotaSnapshot({
      ok: true, stale: false,
      snapshot: {
        quota: { primaryPercent: 1, primaryWindowMinutes: 5, primaryResetAt: 1_792_150_126, creditsBalance: 500 },
        updatedAt: 0, source: 'official-usage',
      },
    }), { home })
    expect(result.ok).toBe(true)
    const { snapshots } = await readQuotaSnapshots({ home })
    const snapshot = snapshots.get(QUOTA_PROVIDER)
    expect(snapshot?.state).toBe('ok')
    expect(snapshot?.windows[0]?.remainingFraction).toBeCloseTo(0.99)
    expect(snapshot?.windows[0]?.resetAt).toBe(1_792_150_126_000)
    expect(snapshot?.balance).toEqual({ remaining: 500, unit: 'credit' })
  })

  it('no-data 快照如实落盘（不写成 ok/零余量）', async () => {
    const home = freshHome()
    await writeCodexQuotaSnapshot(toQuotaSnapshot(null), { home })
    const { snapshots } = await readQuotaSnapshots({ home })
    expect(snapshots.get(QUOTA_PROVIDER)?.state).toBe('no-data')
  })

  it('瞬时态（error）不覆盖磁盘已有的 ok 快照', async () => {
    const home = freshHome()
    await writeCodexQuotaSnapshot(toQuotaSnapshot({
      ok: true, stale: false,
      snapshot: { quota: { primaryPercent: 30, primaryWindowMinutes: 5, primaryResetAt: 1_792_150_126 }, updatedAt: 0, source: 'official-usage' },
    }), { home })
    await writeCodexQuotaSnapshot({ provider: QUOTA_PROVIDER, source: 'dsh-codex', state: 'error' }, { home })
    const { snapshots } = await readQuotaSnapshots({ home })
    expect(snapshots.get(QUOTA_PROVIDER)?.state).toBe('ok')
    expect(snapshots.get(QUOTA_PROVIDER)?.windows[0]?.remainingFraction).toBeCloseTo(0.7)
  })

  it('瞬时态（no-data）不覆盖磁盘已有的 ok 快照', async () => {
    const home = freshHome()
    await writeCodexQuotaSnapshot(toQuotaSnapshot({
      ok: true, stale: false,
      snapshot: { quota: { primaryPercent: 50, primaryWindowMinutes: 5, primaryResetAt: 1_792_150_126 }, updatedAt: 0, source: 'official-usage' },
    }), { home })
    await writeCodexQuotaSnapshot(toQuotaSnapshot(null), { home })
    const { snapshots } = await readQuotaSnapshots({ home })
    expect(snapshots.get(QUOTA_PROVIDER)?.state).toBe('ok')
  })

  it('磁盘无快照时瞬时态仍如实写一份（读不到 ≠ 零）', async () => {
    const home = freshHome()
    await writeCodexQuotaSnapshot({ provider: QUOTA_PROVIDER, source: 'dsh-codex', state: 'error' }, { home })
    const { snapshots } = await readQuotaSnapshots({ home })
    expect(snapshots.get(QUOTA_PROVIDER)?.state).toBe('error')
  })

  it('稳定态（no-credentials）照常覆盖', async () => {
    const home = freshHome()
    await writeCodexQuotaSnapshot(toQuotaSnapshot({
      ok: true, stale: false,
      snapshot: { quota: { primaryPercent: 30, primaryWindowMinutes: 5, primaryResetAt: 1_792_150_126 }, updatedAt: 0, source: 'official-usage' },
    }), { home })
    await writeCodexQuotaSnapshot({ provider: QUOTA_PROVIDER, source: 'dsh-codex', state: 'no-credentials' }, { home })
    const { snapshots } = await readQuotaSnapshots({ home })
    expect(snapshots.get(QUOTA_PROVIDER)?.state).toBe('no-credentials')
  })

  it('目录不可写时返回 {ok:false}，绝不抛出（fire-and-forget 安全）', async () => {
    const home = freshHome()
    const blocker = join(home, 'model-quota')
    const { mkdirSync, writeFileSync } = await import('node:fs')
    mkdirSync(home, { recursive: true })
    writeFileSync(blocker, 'not a directory')
    const result = await writeCodexQuotaSnapshot(toQuotaSnapshot({
      ok: true, stale: false,
      snapshot: { quota: { primaryPercent: 1, primaryWindowMinutes: 5, primaryResetAt: 100 }, updatedAt: 0, source: 'official-usage' },
    }), { home })
    expect(result.ok).toBe(false)
    expect(typeof result.error).toBe('string')
  })
})
