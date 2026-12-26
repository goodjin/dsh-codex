import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconGaugeOutlineRegular: () => null,
  IconDatabaseOutlineRegular: () => null,
}))

const { readJson, readSession } = await import('../src/client/index.tsx')

/**
 * 宿主应答的读取：拒绝或空正文时必须给可读的错误。
 *
 * 2026-12-07 现场：点「登录」直接看到
 * 「Failed to execute 'json' on 'Response': Unexpected end of JSON input」。
 * 宿主拒绝请求时正文是空的，`r.json()` 的那句解析错误既不说是哪条路由，
 * 也不说状态码。
 */
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function respond(response: Response): void {
  globalThis.fetch = vi.fn(async () => response) as unknown as typeof fetch
}

describe('readJson', () => {
  it('正常 JSON 对象 → 原样返回', async () => {
    respond(new Response(JSON.stringify({ ok: true, url: 'https://example.test/auth' }), { status: 200 }))
    await expect(readJson('/x')).resolves.toEqual({ ok: true, url: 'https://example.test/auth' })
  })

  it('非 2xx 且空正文 → 错误带路由与状态码，不是 JSON 解析错误', async () => {
    respond(new Response('', { status: 400 }))
    await expect(readJson('/acp-codex/login')).rejects.toThrow('/acp-codex/login 返回 400')
    await expect(readJson('/acp-codex/login')).rejects.not.toThrow('Unexpected end of JSON input')
  })

  it('非 2xx 带正文 → 错误带状态码与正文片段', async () => {
    respond(new Response('unauthorized', { status: 401 }))
    await expect(readJson('/acp-codex/session')).rejects.toThrow('/acp-codex/session 返回 401：unauthorized')
  })

  it('2xx 但空正文 → 明确说空正文', async () => {
    respond(new Response('', { status: 200 }))
    await expect(readJson('/acp-codex/models')).rejects.toThrow('空正文')
  })

  it('2xx 但不是 JSON → 说清不是 JSON 对象并带片段', async () => {
    respond(new Response('<html>nope</html>', { status: 200 }))
    await expect(readJson('/acp-codex/models')).rejects.toThrow('不是 JSON 对象：<html>nope</html>')
  })

  it('POST 的 init 原样透传', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    globalThis.fetch = fetchMock as unknown as typeof fetch
    await readJson('/acp-codex/login', { method: 'POST' })
    expect(fetchMock).toHaveBeenCalledWith('/acp-codex/login', { method: 'POST' })
  })
})

/**
 * 登录状态的读取：宿主判定「登录已过期」时要带原因并标成过期（按钮换成「重新登录」）。
 *
 * 2026-12-26 现场：宿主只在文件不存在时回未登录；凭据过期时状态行仍是「已登录」。
 */
describe('readSession', () => {
  it('宿主判定过期 → signedIn:false，带原因与 expired', async () => {
    respond(new Response(JSON.stringify({ ok: true, signedIn: false, reason: 'Codex 登录已过期，请重新登录' }), { status: 200 }))
    expect(await readSession()).toEqual({ signedIn: false, reason: 'Codex 登录已过期，请重新登录', expired: true })
  })

  it('从未登录（没有 reason）→ 只有 signedIn:false', async () => {
    respond(new Response(JSON.stringify({ ok: true, signedIn: false }), { status: 200 }))
    expect(await readSession()).toEqual({ signedIn: false })
  })

  it('已登录 → 只有 signedIn:true，不带旧原因', async () => {
    respond(new Response(JSON.stringify({ ok: true, signedIn: true, reason: '' }), { status: 200 }))
    expect(await readSession()).toEqual({ signedIn: true })
  })

  it('宿主拒绝（非 2xx）→ 抛带状态码的错误，由调用方落到 reason', async () => {
    respond(new Response('', { status: 401 }))
    await expect(readSession()).rejects.toThrow('/acp-codex/session 返回 401')
  })
})
