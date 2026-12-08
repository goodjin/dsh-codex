import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))

describe('published host artifacts', () => {
  it('entry and routes import the same publisher module instead of inlining separate Maps', () => {
    const entry = readFileSync(join(root, 'lib/host/entry.js'), 'utf8')
    const routes = readFileSync(join(root, 'lib/host/codex-routes.js'), 'utf8')
    // 真实不变量：refreshCodexModels 只有一份实现，entry 与 routes 都从同一个 shared/
    // 块导入它（不能各自 inline 一份 publishers Map，否则路由刷新遍历的是另一份空 Map）。
    // 具体归到哪个 shared 块由打包器决定，故只断言「来自同一 shared 块」而不写死块名。
    const importFrom = (body: string): string | undefined => {
      const match = body.match(/import\s*\{[^}]*\bas\s+refreshCodexModels[^}]*\}\s*from\s*"(\.\/shared\/[^"]+)"/)
      return match?.[1]
    }
    const entryFrom = importFrom(entry)
    const routesFrom = importFrom(routes)
    expect(entryFrom).toBeDefined()
    expect(routesFrom).toBeDefined()
    expect(entryFrom).toBe(routesFrom)
    for (const body of [entry, routes]) {
      expect(body).not.toMatch(/(?:const|let|var) publishers\s*=/)
    }
    // 该 shared 块里 publishers 声明只有一份。
    const shared = readFileSync(join(root, 'lib/host', entryFrom!), 'utf8')
    expect(shared.match(/(?:const|let|var) publishers\s*=/g)).toHaveLength(1)
  })

  it('native Node loads both artifacts and route refresh updates the entry ledger', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'codex-built-refresh-')))
    try {
      const output = execFileSync(process.execPath, [join(root, 'tests/fixtures/built-refresh.mjs')], {
        cwd: root,
        env: { ...process.env, HOME: home, DSH_HOME: join(home, 'dsh') },
        encoding: 'utf8',
        timeout: 10_000,
      })
      expect(output).toContain('built entry/routes share publishers and selection')
    } finally {
      // Only the absolute directory returned by mkdtemp is removed, never the user's HOME.
      if (!home.startsWith(join(realpathSync(tmpdir()), 'codex-built-refresh-'))) throw new Error('Unexpected fixture home')
      rmSync(home, { recursive: true, force: true })
    }
  })
})
