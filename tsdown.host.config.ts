/**
 * 一次构建所有宿主入口，让 publishers、勾选与额度快照只有一份运行时状态。
 *
 * 不可逐入口单独 bundle / inlineDynamicImports：那会把 codex-model 的
 * publishers 复制进 entry 和 routes，路由刷新时遍历的就是另一份空 Map。
 * 共享实现输出为包内文件；devDependencies（如共享额度包）仍由 tsdown 内联，
 * 不变成安装后的外部依赖。所有文件均由 package.json 的 lib/host 下的 JS 通配规则 发布。
 */

import { isAbsolute, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'

const root = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  entry: {
    entry: `${root}src/entry.ts`,
    'codex-routes': `${root}src/codex-routes.ts`,
    'codex-quota': `${root}src/codex/quota.ts`,
  },
  outDir: `${root}lib/host`,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  dts: false,
  sourcemap: true,
  minify: false,
  clean: false,
  external: [/^node:/, /^@deepseek-ai\//],
  outputOptions: {
    entryFileNames: '[name].js',
    // 稳定路径便于随仓库发布与产物一致性检查；入口共同引用这些文件。
    chunkFileNames: 'shared/[name].js',
    sourcemapPathTransform: (source: string) =>
      isAbsolute(source) ? relative(root, source).replaceAll('\\', '/') : source,
  },
})
