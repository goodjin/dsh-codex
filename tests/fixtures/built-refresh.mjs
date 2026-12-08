// Native Node imports deliberately bypass Vitest's source module graph.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout } from 'node:timers/promises'
import { apply as applyEntry } from '../../lib/host/entry.js'
import { apply as applyRoutes } from '../../lib/host/codex-routes.js'

const cache = join(process.env.HOME, '.codex', 'models_cache.json')
await mkdir(join(process.env.HOME, '.codex'), { recursive: true })
async function catalog(id) {
  await writeFile(cache, JSON.stringify({ models: [{ slug: id, display_name: id, visibility: 'list', supported_in_api: true }] }))
}
await catalog('before-refresh')
let adapter
const provider = 'acp:built-refresh-test'
applyEntry({ llm: { registerAdapter(providers, value) {
  assert.deepEqual(providers, [provider])
  adapter = value
} } }, { presetId: 'built-refresh-test', agent: 'codex-global' })
// 注册与首次清单刷新都发生在启动读盘（loadSelection）落定之后：等 adapter 注册、
// 且首次 refreshCodexModels 把清单写进运行时账本，再取数。
for (let attempt = 0; attempt < 100 && adapter === undefined; attempt++) await setTimeout(10)
assert.ok(adapter, 'entry must register the adapter after selection settles')
const ids = async () => (await adapter.listModels(provider)).map(model => model.id)
for (let attempt = 0; attempt < 100 && !(await ids()).includes('before-refresh'); attempt++) await setTimeout(10)
assert.deepEqual(await ids(), ['before-refresh'])
// Let both startup reads (catalog and saved selection) finish before changing the fixture.
await setTimeout(50)

let modelsRoute
applyRoutes({
  effect: fn => fn(),
  connection: { admit: () => ({ peer: null }) },
  webServer: { register: route => { if (route.path === '/acp-codex/models') modelsRoute = route } },
})
async function post(body) {
  const req = Readable.from([JSON.stringify(body)])
  req.method = 'POST'
  let response
  await modelsRoute.handler(req, {
    writeHead(status) { assert.equal(status, 200) },
    end(text) { response = JSON.parse(text) },
  })
  assert.equal(response.ok, true)
  return response
}
await catalog('after-refresh')
assert.deepEqual(await ids(), ['before-refresh'])
const refreshed = await post({ action: 'refresh' })
assert.deepEqual(refreshed.models.map(model => model.id), ['after-refresh'])
assert.deepEqual(await ids(), ['after-refresh'], 'routes must publish into the entry runtime ledger')
await post({ visible: false })
assert.deepEqual(await ids(), [], 'selection state must also be shared')
await post({ visible: true })
assert.deepEqual(await ids(), ['after-refresh'])
console.log('built entry/routes share publishers and selection')
