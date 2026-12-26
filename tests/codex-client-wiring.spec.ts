import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

describe('client wiring', () => {
  it('package.json exports ./client pointing to lib/client.js', () => {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
    expect(pkg.exports['./client']).toBeDefined()
    expect(pkg.exports['./client'].default).toContain('lib/client.js')
  })

  it('client index exports name and apply', () => {
    const content = readFileSync(fileURLToPath(new URL('../src/client/index.tsx', import.meta.url)), 'utf8')
    expect(content).toContain('export const name')
    expect(content).toContain('export function apply')
  })

  /**
   * 设置段的三件东西：查授权、刷新模型清单、勾选模型。
   *
   * 2026-11-18 现场：设置段里这三样一起没了，界面不报错，只是「少了几样」——
   * 一整块功能凭空消失，没有任何提示。这里把它们钉住，少一样就红。
   */
  /**
   * 挂载行声明的强度轴不许摆端点不认的值。
   *
   * 2026-11-23 现场：`ultra` 进了选择器，用户一点就 400（端点的词表里没有它），
   * 强度也选不上去。这里把行配置钉住，别再摆进去。
   */
  it('行声明的强度轴不含端点不认的 ultra', () => {
    const patch = readFileSync(fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)), 'utf8')
    expect(patch).toContain('efforts:')
    expect(patch).not.toContain('- id: ultra')
  })

  it('设置段带检查授权、刷新模型列表与模型勾选列表', () => {
    const content = readFileSync(fileURLToPath(new URL('../src/client/index.tsx', import.meta.url)), 'utf8')
    expect(content).toContain('检查授权')
    expect(content).toContain('刷新模型列表')
    expect(content).toContain('data-codex-model-check')
    expect(content).toContain('data-codex-models-restore')
    // 勾选要落到宿主：POST 宿主路由，宿主才有地方存。
    expect(content).toContain("method: 'POST'")
    expect(content).toContain("CODEX_MODELS_URL")
    // 「刷新模型列表」要让宿主重新发布清单，只重读设置里那份没用。
    expect(content).toContain("action: 'refresh'")
  })

  /**
   * 「在模型选择器里显示 Codex」总开关。
   *
   * 关掉 = 整个 Codex 组从选择器消失。界面那条 checkbox、落盘请求、
   * 以及落盘后刷新选择器目录快照，三样缺一，用户都会看到「开关不生效」。
   */
  it('设置段带「在模型选择器里显示 Codex」总开关', () => {
    const content = readFileSync(fileURLToPath(new URL('../src/client/index.tsx', import.meta.url)), 'utf8')
    expect(content).toContain('data-codex-models-visible')
    expect(content).toContain('saveVisibility')
    expect(content).toContain("body: JSON.stringify({ visible })")
    // 落盘成功后要让选择器那份共享目录快照失效重载。
    expect(content).toContain('refreshPickerSnapshot')
    expect(content).toContain('refreshGlobalCatalogSnapshot')
  })

  it('总开关文案 zh/en 都在词典里', () => {
    const content = readFileSync(fileURLToPath(new URL('../src/client/locales.ts', import.meta.url)), 'utf8')
    expect(content).toContain('在模型选择器里显示 Codex')
    expect(content).toContain('Show Codex in the model picker')
  })

  /**
   * 登录过期的呈现：宿主说过期（带 reason）时，状态行要显示原因，登录按钮要换成「重新登录」。
   *
   * 2026-12-26 现场：额度胶囊说「登录已过期」，状态行却说「已登录」、按钮也不出现。
   */
  it('登录过期时状态行显示原因、按钮换成「重新登录」', () => {
    const content = readFileSync(fileURLToPath(new URL('../src/client/index.tsx', import.meta.url)), 'utf8')
    expect(content).toContain("res['reason']")
    expect(content).toContain('expired: true')
    expect(content).toContain("say('codex.account.relogin')")
    expect(content).toContain('state.expired ? reloginLabel')
  })
})
