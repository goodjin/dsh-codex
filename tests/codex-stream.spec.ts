import { describe, it, expect } from 'vitest'
import { parseResponsesStream, CodexStreamError } from '../src/codex/stream.ts'

async function* mockSSE(lines: string[]): AsyncGenerator<string> {
  for (const line of lines) yield line
}

describe('parseResponsesStream', () => {
  it('parses text delta events', async () => {
    const events: unknown[] = []
    for await (const e of parseResponsesStream(mockSSE([
      'data: {"type":"response.output_text.delta","delta":"Hello"}\n',
      'data: {"type":"response.output_text.delta","delta":" world"}\n',
      'data: {"type":"response.completed","response":{"status":"completed"}}\n',
    ]))) events.push(e)
    expect(events).toEqual([
      { type: 'text', text: 'Hello' },
      { type: 'text', text: ' world' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('parses reasoning delta events', async () => {
    const events: unknown[] = []
    for await (const e of parseResponsesStream(mockSSE([
      'data: {"type":"response.reasoning_summary_text.delta","delta":"Thinking..."}\n',
      'data: {"type":"response.completed","response":{"status":"completed"}}\n',
    ]))) events.push(e)
    expect(events).toEqual([
      { type: 'reasoning', text: 'Thinking...' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('parses error events', async () => {
    const events: unknown[] = []
    for await (const e of parseResponsesStream(mockSSE([
      'data: {"type":"error","error":{"code":"invalid_request","message":"Bad request"}}\n',
    ]))) events.push(e)
    expect(events).toEqual([{ type: 'error', code: 'invalid_request', message: 'Bad request' }])
  })

  it('throws CodexStreamError on truncated stream without finish', async () => {
    const gen = parseResponsesStream(mockSSE([
      'data: {"type":"response.output_text.delta","delta":"partial"}\n',
    ]))
    const events: unknown[] = []
    let err: Error | undefined
    try {
      for await (const e of gen) events.push(e)
    } catch (e) { err = e as Error }
    expect(err).toBeInstanceOf(CodexStreamError)
    expect(err!.message).toContain('没有收到结束帧')
  })

  it('parses finish event', async () => {
    const events: unknown[] = []
    for await (const e of parseResponsesStream(mockSSE([
      'data: {"type":"response.completed","response":{"status":"completed"}}\n',
    ]))) events.push(e)
    expect(events).toHaveLength(1)
    expect((events[0] as { type: string }).type).toBe('finish')
  })

  it('yields usage event before finish when response.usage is complete', async () => {
    const events: unknown[] = []
    for await (const e of parseResponsesStream(mockSSE([
      'data: {"type":"response.output_text.delta","delta":"Hi"}\n',
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":34,"total_tokens":46}}}\n',
    ]))) events.push(e)
    expect(events).toEqual([
      { type: 'text', text: 'Hi' },
      { type: 'usage', usage: { inputTokens: 12, outputTokens: 34, totalTokens: 46 } },
      { type: 'finish', reason: 'stop' },
    ])
    // usage must come before finish: the host treats finish as the end of the
    // generation and would drop anything after it.
    const usageIndex = events.findIndex((e) => (e as { type: string }).type === 'usage')
    const finishIndex = events.findIndex((e) => (e as { type: string }).type === 'finish')
    expect(usageIndex).toBeGreaterThanOrEqual(0)
    expect(finishIndex).toBeGreaterThan(usageIndex)
  })

  it('skips usage event when response.completed carries no usage (backward compatible)', async () => {
    const events: unknown[] = []
    for await (const e of parseResponsesStream(mockSSE([
      'data: {"type":"response.output_text.delta","delta":"Hi"}\n',
      'data: {"type":"response.completed","response":{"status":"completed"}}\n',
    ]))) events.push(e)
    expect(events).toEqual([
      { type: 'text', text: 'Hi' },
      { type: 'finish', reason: 'stop' },
    ])
    expect(events.some((e) => (e as { type: string }).type === 'usage')).toBe(false)
  })

  it('silently skips usage with non-numeric fields and still finishes', async () => {
    const events: unknown[] = []
    for await (const e of parseResponsesStream(mockSSE([
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":"12","output_tokens":null}}}\n',
    ]))) events.push(e)
    expect(events).toEqual([{ type: 'finish', reason: 'stop' }])
  })

  it('silently skips a null usage block and still finishes', async () => {
    const events: unknown[] = []
    for await (const e of parseResponsesStream(mockSSE([
      'data: {"type":"response.output_text.delta","delta":"Hi"}\n',
      'data: {"type":"response.completed","response":{"status":"completed","usage":null}}\n',
    ]))) events.push(e)
    // regression: null usage must not throw (property reads on null used to
    // crash the parser and turn an already-streamed generation into an error).
    expect(events).toEqual([
      { type: 'text', text: 'Hi' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('omits totalTokens when total_tokens is not a number', async () => {
    const events: unknown[] = []
    for await (const e of parseResponsesStream(mockSSE([
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":12,"output_tokens":34,"total_tokens":"46"}}}\n',
    ]))) events.push(e)
    expect(events).toHaveLength(2)
    expect(events[0]).toStrictEqual({ type: 'usage', usage: { inputTokens: 12, outputTokens: 34 } })
    expect(events[1]).toStrictEqual({ type: 'finish', reason: 'stop' })
  })
})
