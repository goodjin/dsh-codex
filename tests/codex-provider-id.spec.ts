/**
 * provider id 对齐：客户端声明的 CODEX_PROVIDER_ID 必须与宿主侧常量逐字一致。
 *
 * 客户端（浏览器侧）没有现成常量可引，本地声明了一份（src/client/provider-id.ts）；
 * 宿主侧的权威值是 src/codex-quota-snapshot.ts 的 QUOTA_PROVIDER，这里把两份对齐，
 * 防止哪边改了另半边没跟上。
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { CODEX_PROVIDER_ID } from '../src/client/provider-id.ts'

const here = dirname(fileURLToPath(import.meta.url))
const srcRoot = join(here, '..', 'src')

describe('Codex provider id 对齐', () => {
  it('客户端声明等于宿主侧 QUOTA_PROVIDER', () => {
    const host = readFileSync(join(srcRoot, 'codex-quota-snapshot.ts'), 'utf8')
    const match = host.match(/QUOTA_PROVIDER\s*=\s*'([^']+)'/)
    expect(match?.[1]).toBe(CODEX_PROVIDER_ID)
  })

  it('客户端声明等于 cordis.patch.yml 挂载行（宿主加 acp: 前缀）', () => {
    const patch = readFileSync(join(srcRoot, '..', 'cordis.patch.yml'), 'utf8')
    expect(patch).toContain(`- id: ${CODEX_PROVIDER_ID.slice('acp:'.length)}`)
  })
})
