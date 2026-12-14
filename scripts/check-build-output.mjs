#!/usr/bin/env node
/**
 * 校验随仓库发布的构建产物与源码一致。
 *
 * 社区安装走 git / npm 两条路：都不跑构建脚本，所以产物必须随仓库一起走。
 * 这个检查在 CI 与本地门禁里把「产物过期」变成红灯，而不是让用户装到一个
 * 与源码不符的版本。
 *
 * 宿主入口一起构建，共享运行时放在包内 shared 文件中。
 * 共享额度包仍须内联在产物图内，不能成为安装后的外部依赖；
 * publishers 必须只有一份，并由 entry 与 routes 共同引用。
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

// 共享额度包被内联进宿主产物图的实现标记（来自 dsh-model-quota/lib）。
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

// 多入口共享实现：禁止依赖泄漏，并检查额度包确实进入产物图。
const bodies = published.map(file => readFileSync(file, 'utf8'))
for (const file of published) {
  if (PACKAGE_REF.test(readFileSync(file, 'utf8'))) {
    problems.push(`未内联的共享包 import：lib/host/${relative(join(root, 'lib/host'), file)}`)
  }
}
for (const marker of INLINE_MARKERS) {
  if (!bodies.some(body => body.includes(marker))) problems.push(`缺少共享额度实现：${marker}`)
}
const publisherCopies = bodies.flatMap(body => [...body.matchAll(/(?:const|let|var) publishers\s*=/g)])
if (publisherCopies.length !== 1) problems.push(`publishers 应只有一份，实际 ${publisherCopies.length} 份`)
for (const name of ['entry.js', 'codex-routes.js']) {
  const file = publishedByName.get(name)
  if (file === undefined) continue
  const body = readFileSync(file, 'utf8')
  // 共享 publishers 运行时落在 shared/reconcile.js 这个 chunk：publishers 定义在
  // src/codex-model.ts，构建把 codex-model.ts 与 codex/reconcile.ts 并进同一个
  // chunk（不是 reconcile.ts 导出 publishers）。入口须引用这个 chunk、且自身
  // 不得复制一份 publishers 运行时状态。
  if (!/import .*refreshCodexModels.* from "\.\/shared\/reconcile\.js"/.test(body)
      || /(?:const|let|var) publishers\s*=/.test(body)) {
    problems.push(`${name} 未引用共享 publishers 产物`)
  }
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
