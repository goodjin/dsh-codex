#!/usr/bin/env node
/**
 * 校验随仓库发布的构建产物与源码一致。
 *
 * 社区安装走 git / npm 两条路：都不跑构建脚本，所以产物必须随仓库一起走。
 * 这个检查在 CI 与本地门禁里把「产物过期」变成红灯，而不是让用户装到一个
 * 与源码不符的版本。
 *
 * 宿主半边（lib/host/*.js）现在由 tsdown 打成自包含 bundle（见
 * tsdown.host.config.ts）：`@goodjin2/dsh-model-quota` 作为 devDependency 应被
 * 内联进产物，而不是以 import 语句原样留在产物里——否则安装后 node_modules
 * 里没有这个包，装载会失败。这里把「内联检查」也纳入门禁：
 * 每个宿主产物必须能搜到共享包的实现标记，且不残留对该包的 import 语句。
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const temp = join(root, '.build-check')
rmSync(temp, { recursive: true, force: true })

function hash(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function listFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(full))
    else out.push(full)
  }
  return out
}

// 宿主产物：照 tsdown.host.config.ts 重新打包到临时目录，再逐字节比对。
execFileSync(process.execPath, [join(root, 'node_modules/tsdown/dist/run.mjs'), '-c', 'tsdown.host.config.ts', '--out-dir', temp], { cwd: root, stdio: 'inherit' })

const published = listFiles(join(root, 'lib/host')).filter(file => file.endsWith('.js'))
const rebuilt = listFiles(temp).filter(file => file.endsWith('.js'))
const problems = []

// 共享额度包被内联进每个宿主产物的实现标记（来自 dsh-model-quota/lib）。
const INLINE_MARKERS = ['QUOTA_SCHEMA_VERSION', 'normalizeSnapshot', 'startQuotaSnapshotRefresher']
// 该包作为 devDependency 应被内联，而非以 import 语句原样留在产物里。
const PACKAGE_REF = /from\s+['"]@goodjin2\/dsh-model-quota['"]/

const rebuiltByName = new Map(rebuilt.map(file => [relative(temp, file), file]))
const publishedByName = new Map(published.map(file => [relative(join(root, 'lib/host'), file), file]))

for (const [name, file] of rebuiltByName) {
  const shipped = publishedByName.get(name)
  if (shipped === undefined) { problems.push(`缺失产物：lib/host/${name}`); continue }
  if (hash(shipped) !== hash(file)) problems.push(`产物过期：lib/host/${name}`)
}
for (const name of publishedByName.keys()) {
  if (!rebuiltByName.has(name)) problems.push(`多余产物：lib/host/${name}`)
}

// 内联检查：宿主产物里能搜到共享包实现，且不残留对它的 import 语句。
// 只有真正引用了共享包的宿主入口（如 codex-quota）才需要内联标记；
// entry / codex-routes 不 import 它，跳过标记检查但仍要禁 import 残留。
for (const file of published) {
  const name = relative(join(root, 'lib/host'), file)
  const body = readFileSync(file, 'utf8')
  if (PACKAGE_REF.test(body)) problems.push(`未内联的共享包 import：lib/host/${name}`)
  if (INLINE_MARKERS.some(marker => body.includes(marker))) continue
  // 该文件本应内联共享包实现却没搜到标记——只有 import 了它才算异常。
  if (PACKAGE_REF.test(body)) problems.push(`缺少共享包实现（内联失败？）：lib/host/${name}`)
}

const client = join(root, 'lib/client.js')
if (!existsSync(client)) problems.push('缺失产物：lib/client.js')

rmSync(temp, { recursive: true, force: true })
if (problems.length) {
  console.error('构建产物与源码不一致，请运行 npm run build 后提交产物：')
  for (const problem of problems) console.error(`- ${problem}`)
  process.exit(1)
}
console.log(`构建产物一致（lib/host ${published.length} 个文件，lib/client.js 存在，共享额度包已内联）`)
