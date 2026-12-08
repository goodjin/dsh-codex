import { describe, expect, it } from 'vitest'
import { buildResponsesBody } from '../src/codex/request.ts'

// 第四轮：call_id 太长/含非法字符。Codex Responses 要求 function_call.call_id /
// function_call_output.call_id 匹配 ^[a-zA-Z0-9_-]{1,40}$（运行时按 40 卡；OpenAPI
// 文档写 maxLength 64）。DSH 历史里有 43/44/45/49/84 位超长 id、38 位含竖线 id，
// 重放时报 400 "Invalid 'input[N].call_id': string too long"。buildResponsesBody
// 必须把不合规 call_id 映射成请求内唯一的短合法 id（call_<n>），双射、两侧一致。

const CALL_ID_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/
const functionCalls = (body: ReturnType<typeof buildResponsesBody>) =>
  (body.input as Record<string, unknown>[]).filter(item => item.type === 'function_call')
const functionOutputs = (body: ReturnType<typeof buildResponsesBody>) =>
  (body.input as Record<string, unknown>[]).filter(item => item.type === 'function_call_output')
const uuid = (tag: string) => `545931f9-3af4-42c0-9903-${tag}` // 36-char UUID, known-accepted

describe('call_id 合法性：超长 / 含非法字符被替换', () => {
  it('36 位 UUID 原样保留（行为零变化）', () => {
    const id = uuid('43b5eeef617c')
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [{ type: 'tool-call', id, name: 'inspect', arguments: '{}' }] },
      { role: 'tool', toolCallId: id, content: 'r' },
    ] })
    expect(functionCalls(body)[0]!.call_id).toBe(id)
    expect(functionOutputs(body)[0]!.call_id).toBe(id)
  })

  it('44 位超长 id 被替换且两侧配对一致', () => {
    const long = 'call-f8f83a4f-2cb9-49a0-b76a-ff7e87d75f8d-10'
    expect(long.length).toBeGreaterThan(40)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [{ type: 'tool-call', id: long, name: 'inspect', arguments: '{}' }] },
      { role: 'tool', toolCallId: long, content: 'r' },
    ] })
    const call = functionCalls(body)[0]!
    const output = functionOutputs(body)[0]!
    expect(CALL_ID_PATTERN.test(String(call.call_id))).toBe(true)
    expect(call.call_id).toBe(output.call_id)
    expect(call.call_id).not.toBe(long)
  })

  it('84 位超长 id 被替换且两侧配对一致', () => {
    const ws = `ws_${'a'.repeat(40)}_call-${'b'.repeat(40)}`
    expect(ws.length).toBeGreaterThan(40)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [{ type: 'tool-call', id: ws, name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: ws, content: 'r' },
    ] })
    expect(functionCalls(body)[0]!.call_id).toBe(functionOutputs(body)[0]!.call_id)
    expect(CALL_ID_PATTERN.test(String(functionCalls(body)[0]!.call_id))).toBe(true)
  })

  it('38 位含竖线 id 被替换（竖线不在合法字符集）', () => {
    const piped = `call_81a46b357f388c68|9b679a8eacdba5b1`
    expect(piped.length).toBeLessThanOrEqual(40)
    expect(piped.includes('|')).toBe(true)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [{ type: 'tool-call', id: piped, name: 'inspect', arguments: '{}' }] },
      { role: 'tool', toolCallId: piped, content: 'r' },
    ] })
    const call = functionCalls(body)[0]!
    expect(String(call.call_id)).not.toContain('|')
    expect(CALL_ID_PATTERN.test(String(call.call_id))).toBe(true)
    expect(call.call_id).toBe(functionOutputs(body)[0]!.call_id)
  })
})

describe('call_id 替换的双射与一致映射', () => {
  it('同一非法 id 多次出现映射一致（function_call 与 function_call_output 相同）', () => {
    const long = 'x'.repeat(50)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [
        { type: 'tool-call', id: long, name: 'a', arguments: '{}' },
        { type: 'tool-call', id: long, name: 'b', arguments: '{}' },
      ] },
      { role: 'tool', toolCallId: long, content: 'r1' },
      { role: 'tool', toolCallId: long, content: 'r2' },
    ] })
    const callIds = functionCalls(body).map(c => String(c.call_id))
    const outIds = functionOutputs(body).map(o => String(o.call_id))
    expect(new Set(callIds).size).toBe(1)
    expect(callIds[0]).toBe(outIds[0])
    expect(callIds[0]).toBe(outIds[1])
  })

  it('两个不同非法 id 映射到不同结果（双射、不撞）', () => {
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [
        { type: 'tool-call', id: 'a'.repeat(45), name: 'a', arguments: '{}' },
        { type: 'tool-call', id: 'b'.repeat(45), name: 'b', arguments: '{}' },
      ] },
      { role: 'tool', toolCallId: 'a'.repeat(45), content: 'r1' },
      { role: 'tool', toolCallId: 'b'.repeat(45), content: 'r2' },
    ] })
    const callIds = functionCalls(body).map(c => String(c.call_id))
    expect(callIds[0]!).not.toBe(callIds[1])
    expect(CALL_ID_PATTERN.test(callIds[0]!) && CALL_ID_PATTERN.test(callIds[1]!)).toBe(true)
    // 每个 output 与其配对 call 一致。
    const outIds = functionOutputs(body).map(o => String(o.call_id))
    expect(outIds).toEqual(callIds)
  })
})

describe('call_id 与 name 清洗共存', () => {
  it('同一请求里既有非法名又有非法 id，两者各自清洗且配对正确', () => {
    const longId = 'c'.repeat(48)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [{ type: 'tool-call', id: longId, name: '外部输出 · terminal/output', arguments: '{}' }] },
      { role: 'tool', toolCallId: longId, content: 'r' },
    ] })
    const call = functionCalls(body)[0]!
    expect(CALL_ID_PATTERN.test(String(call.call_id))).toBe(true)
    expect(/^[a-zA-Z0-9_-]{1,64}$/.test(String(call.name))).toBe(true)
    expect(call.call_id).toBe(functionOutputs(body)[0]!.call_id)
  })

  it('合法 id 与非法 id 混合：合法的保留、非法的被替换、互不影响', () => {
    const legal = uuid('aaaaaaaaaaaa')
    const illegal = 'd'.repeat(44)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [
        { type: 'tool-call', id: legal, name: 'a', arguments: '{}' },
        { type: 'tool-call', id: illegal, name: 'b', arguments: '{}' },
      ] },
      { role: 'tool', toolCallId: legal, content: 'r1' },
      { role: 'tool', toolCallId: illegal, content: 'r2' },
    ] })
    const calls = functionCalls(body)
    const legalOut = String(calls[0]!.call_id)
    const illegalOut = String(calls[1]!.call_id)
    expect(legalOut).toBe(legal)
    expect(illegalOut).not.toBe(illegal)
    expect(CALL_ID_PATTERN.test(illegalOut)).toBe(true)
    expect(functionOutputs(body).map(o => String(o.call_id))).toEqual([legal, illegalOut])
  })
})
