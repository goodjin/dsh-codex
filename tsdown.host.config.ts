/**
 * 宿主入口自包含 bundle（照 dsh-zcode 已验证的形态）。
 *
 * 宿主侧插件（`entry` / `codex-routes` / `codex-quota`）原来用 tsc 平铺成
 * `lib/host/*.js`，相对 import 原样留在产物里——GitHub 安装走打包产物时，
 * `@goodjin2/dsh-model-quota` 这类构建期内联依赖会原样 import 出去，而安装
 * 后的 node_modules 里没有这个包 → 装载失败。
 *
 * 这里把宿主入口各打成**自包含 bundle**：相对闭包全部内联；`node:*` 与
 * `@deepseek-ai/*` 外置（由宿主进程提供）。tsdown 默认把 `dependencies` /
 * `peerDependencies` 外置、`devDependencies` 内联，所以 `link:` 的共享额度包
 * 会被内联进产物，运行时不需要 node_modules 里有它。
 *
 * 产物仍是 `lib/host/*.js`（文件名与 package.json 的 exports 一一对应），
 * `exports` 与 `files` 都不动。
 */

import { isAbsolute, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'

const id = '@goodjin2/dsh-codex'
const root = fileURLToPath(new URL('.', import.meta.url))

/** package.json exports 的宿主子路径（每个入口一份配置，单 entry 才能干净内联）。 */
const hostEntries = {
  entry: 'src/entry.ts',
  'codex-routes': 'src/codex-routes.ts',
  'codex-quota': 'src/codex/quota.ts',
} as const

/** node 内建与宿主侧 @deepseek-ai/* 由宿主进程提供，保持外置。 */
const external = [/^node:/, /^@deepseek-ai\//]

export default Object.entries(hostEntries).map(([name, input]) =>
  defineConfig({
    entry: { [name]: `${root}${input}` },
    outDir: `${root}lib/host`,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    dts: false,
    sourcemap: true,
    minify: false,
    clean: false,
    external,
    outputOptions: {
      // 源码里的相对动态导入全部内联：不产 chunk 文件（chunk 名带哈希既不可
      // 复现也不入库，破坏自包含）。
      inlineDynamicImports: true,
      entryFileNames: '[name].js',
      sourcemapPathTransform: (source: string) =>
        isAbsolute(source) ? relative(root, source).replaceAll('\\', '/') : source,
    },
  }),
)
