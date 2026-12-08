import { describe, expect, it } from 'vitest'
import { buildResponsesBody } from '../src/codex/request.ts'

// OpenAI Responses API requires function_call.name to match ^[a-zA-Z0-9_-]{1,64}$.
// DSH history can carry tool names that don't (e.g. "外部输出 · terminal/output",
// "Web search:"), which made a /responses request fail with a 400 once Codex was the
// active model. buildResponsesBody must sanitize names deterministically.

const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
const functionCalls = (body: ReturnType<typeof buildResponsesBody>) =>
  (body.input as Record<string, unknown>[]).filter(item => item.type === 'function_call')

describe('buildResponsesBody tool-name sanitization', () => {
  it('passes already-valid names through unchanged (zero behavior change)', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [
          { type: 'text', text: 'ok' },
          { type: 'tool-call', id: 'call_1', name: 'terminal__output', arguments: '{"a":1}' },
        ] },
      ],
      tools: [{ name: 'inspect', description: 'read', parameters: { type: 'object' } }],
    })
    const call = functionCalls(body)[0]!
    expect(call.name).toBe('terminal__output')
    expect(NAME_PATTERN.test(String(call.name))).toBe(true)
    expect((body.tools as { name: string }[])[0]!.name).toBe('inspect')
  })

  it('sanitizes pure-Chinese tool-call names to a legal identifier', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: '外部输出', arguments: '{}' }] },
      ],
    })
    const call = functionCalls(body)[0]!
    expect(NAME_PATTERN.test(String(call.name))).toBe(true)
  })

  it('sanitizes names containing slashes, middot, spaces and colons', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [
          { type: 'tool-call', id: 'call_1', name: '外部输出 · terminal/output', arguments: '{}' },
        ] },
      ],
    })
    const call = functionCalls(body)[0]!
    expect(NAME_PATTERN.test(String(call.name))).toBe(true)
    expect(String(call.name)).toContain('terminal_output')
  })

  it('truncates names longer than 64 characters', () => {
    const long = 'a'.repeat(80)
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: long, arguments: '{}' }] },
      ],
    })
    const call = functionCalls(body)[0]!
    expect(String(call.name).length).toBeLessThanOrEqual(64)
    expect(NAME_PATTERN.test(String(call.name))).toBe(true)
  })

  it('maps the same illegal name to the same result within one request', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [
          { type: 'tool-call', id: 'call_1', name: '外部输出 · grok 每轮用量', arguments: '{}' },
        ] },
        { role: 'assistant', content: [
          { type: 'tool-call', id: 'call_2', name: '外部输出 · grok 每轮用量', arguments: '{}' },
        ] },
      ],
    })
    const calls = functionCalls(body)
    expect(calls.length).toBe(2)
    expect(calls[0]!.name).toBe(calls[1]!.name)
    expect(NAME_PATTERN.test(String(calls[0]!.name))).toBe(true)
  })

  it('appends a sequence suffix when two different names collide after cleaning', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: '外部输出 · terminal/output', arguments: '{}' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_2', name: '外部输出 · terminal__output', arguments: '{}' }] },
      ],
    })
    const calls = functionCalls(body)
    expect(calls.length).toBe(2)
    expect(calls[0]!.name).not.toBe(calls[1]!.name)
    expect(NAME_PATTERN.test(String(calls[0]!.name))).toBe(true)
    expect(NAME_PATTERN.test(String(calls[1]!.name))).toBe(true)
  })

  it('skips malformed tool-call parts missing name or id instead of emitting empty-name calls', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [
          { type: 'tool-call', id: 'call_1', name: '', arguments: '{}' },
          { type: 'tool-call', id: '', name: 'inspect', arguments: '{}' },
          { type: 'tool-call', name: 'inspect', arguments: '{}' },
          { type: 'tool-call', id: 'call_2', arguments: '{}' },
          { type: 'tool-call', id: 'call_3', name: 'valid_name', arguments: '{}' },
        ] },
      ],
    })
    const calls = functionCalls(body)
    expect(calls.length).toBe(1)
    expect(calls[0]!.name).toBe('valid_name')
    expect(calls[0]!.call_id).toBe('call_3')
  })

  it('sanitizes tools definitions so replay names match the tool declaration', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [
          { type: 'tool-call', id: 'call_1', name: '外部输出 · terminal/output', arguments: '{}' },
        ] },
      ],
      tools: [{ name: '外部输出 · terminal/output', description: 'read a terminal output', parameters: { type: 'object' } }],
    })
    const call = functionCalls(body)[0]!
    const tool = (body.tools as { name: string }[])[0]!
    expect(tool.name).toBe(call.name)
    expect(NAME_PATTERN.test(tool.name)).toBe(true)
  })

  it('keeps function_call name consistent with its function_call_output call_id (call_id untouched)', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [
          { type: 'tool-call', id: 'call_1', name: '外部输出 · terminal/output', arguments: '{"x":1}' },
        ] },
        { role: 'tool', toolCallId: 'call_1', content: 'result' },
      ],
    })
    const input = body.input as Record<string, unknown>[]
    const call = input.find(item => item.type === 'function_call')!
    const output = input.find(item => item.type === 'function_call_output')!
    expect(call.call_id).toBe('call_1')
    expect(output.call_id).toBe('call_1')
    expect(NAME_PATTERN.test(String(call.name))).toBe(true)
  })

  it('leaves a tool whose name is already valid unchanged when shared with tools array', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [],
      tools: [{ name: 'kernel_definition_publish', parameters: { type: 'object' } }],
    })
    expect((body.tools as { name: string }[])[0]!.name).toBe('kernel_definition_publish')
  })
})
