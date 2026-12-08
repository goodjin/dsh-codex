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
    const shared = readFileSync(join(root, 'lib/host/shared/codex-model.js'), 'utf8')
    for (const body of [entry, routes]) {
      expect(body).toMatch(/import .*refreshCodexModels.* from "\.\/shared\/codex-model\.js"/)
      expect(body).not.toMatch(/(?:const|let|var) publishers\s*=/)
    }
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
