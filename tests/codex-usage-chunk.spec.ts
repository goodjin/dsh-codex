/**
 * chunk 层回归：codex-model 的 case 'usage' —— closeBlock 配对、usage 块先于 finish。
 *
 * 凭据走 vi.mock 的假值（绝不读 ~/.codex/auth.json），fetch 走假 SSE 流，
 * 不发真实请求。验证的是 ModelStreamChunk 序列层：usage 之前开着的文本块
 * 必须先 block-end 收尾，usage 必须在 finish 之前。
 */
import { describe, expect, it, vi } from 'vitest'
import type { ModelStreamChunk } from '../src/modelkit/index.ts'

vi.mock('../src/codex/auth.ts', () => ({
  loadCredential: async () => ({ accessToken: 'test-access', refreshToken: 'test-refresh', accountId: 'test-account' }),
  refreshCredential: async () => { throw new Error('no token refresh in tests') },
}))

const MODELS = [{ id: 'gpt-6.1-sol', name: 'Sol' }]

function stubSSE(lines: string[]): void {
  const bytes = new TextEncoder().encode(lines.join(''))
  vi.stubGlobal('fetch', vi.fn(async () => ({
    status: 200,
    ok: true,
    headers: new Headers({ 'x-request-id': 'req-test' }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
  })))
}

describe('codexModelStream 的 usage 块（chunk 层）', () => {
  it('closeBlock 配对：usage 前收掉开着的文本块，且 usage 先于 finish', async () => {
    stubSSE([
      'data: {"type":"response.output_text.delta","delta":"Hi"}\n',
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":34,"total_tokens":46}}}\n',
    ])
    const { codexModelStream } = await import('../src/codex-model.ts')
    const { setCurrentSelection } = await import('../src/codex/selection.ts')
    setCurrentSelection(['gpt-6.1-sol'])

    const streamFn = codexModelStream(
      { presets: { 'acp-codex-global': { agent: 'codex-global', models: MODELS } } },
      { onRuntimeModels: () => {} },
    )
    const gen = streamFn('acp-codex-global', { provider: 'acp:acp-codex-global', model: 'gpt-6.1-sol', messages: [] })
    const chunks: ModelStreamChunk[] = []
    for await (const chunk of gen!) chunks.push(chunk)

    expect(chunks.map((c) => c.type)).toEqual(['block-start', 'text-delta', 'block-end', 'usage', 'finish'])
    expect(chunks[3]).toStrictEqual({ type: 'usage', usage: { inputTokens: 12, outputTokens: 34, totalTokens: 46 } })
    // closeBlock 配对：usage 之前块已收尾，全流只有一个 block-end，没有悬挂或重复。
    const blockEnds = chunks.filter((c) => c.type === 'block-end')
    expect(blockEnds).toHaveLength(1)
    expect(blockEnds[0]).toStrictEqual({ type: 'block-end', index: 0, block: { type: 'text', text: 'Hi' } })
    // usage 严格先于 finish（finish 收尾后宿主不再收任何块）。
    const usageIndex = chunks.findIndex((c) => c.type === 'usage')
    const finishIndex = chunks.findIndex((c) => c.type === 'finish')
    expect(finishIndex).toBeGreaterThan(usageIndex)
  })
})
