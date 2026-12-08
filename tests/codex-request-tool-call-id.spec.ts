import { describe, expect, it } from 'vitest'
import { buildResponsesBody } from '../src/codex/request.ts'

// 第四轮：call_id 太长/含非法字符。Codex Responses 要求 function_call.call_id /
// function_call_output.call_id 匹配 ^[a-zA-Z0-9_-]{1,40}$（运行时按 40 卡；OpenAPI
// 文档写 maxLength 64，此处 40 是保守取值，未在线核对官方 schema）。DSH 历史里有
// 38 位含竖线 id、41/44/45/49/89 位超长 id，重放时报 400 "Invalid 'input[N].call_id':
// string too long"。buildResponsesBody 必须把不合规 call_id 映射成请求内唯一的短合法
// id（call_<n>），双射、两侧一致。
// 第五轮：call_id 替换不能与历史里已有的合法 id 碰撞（与第二轮 P1-1 名字挤占同构）。
// 历史已含合法 call_1 时，非法 id 的替换必须跳过 call_1、落到下一个空号（call_2）。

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

  it('89 位超长 id 被替换且两侧配对一致', () => {
    const ws = `ws_${'a'.repeat(40)}_call-${'b'.repeat(40)}`
    expect(ws.length).toBe(89)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [{ type: 'tool-call', id: ws, name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: ws, content: 'r' },
    ] })
    expect(functionCalls(body)[0]!.call_id).toBe(functionOutputs(body)[0]!.call_id)
    expect(CALL_ID_PATTERN.test(String(functionCalls(body)[0]!.call_id))).toBe(true)
  })

  it('40 位合法 id 原样保留（上边界，行为不变）', () => {
    const atLimit = `call_${'a'.repeat(35)}` // 5 + 35 = 40 chars
    expect(atLimit.length).toBe(40)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [{ type: 'tool-call', id: atLimit, name: 'inspect', arguments: '{}' }] },
      { role: 'tool', toolCallId: atLimit, content: 'r' },
    ] })
    expect(functionCalls(body)[0]!.call_id).toBe(atLimit)
    expect(functionOutputs(body)[0]!.call_id).toBe(atLimit)
  })

  it('41 位超长 id 被替换（刚越界）', () => {
    const overLimit = `call_${'a'.repeat(36)}` // 5 + 36 = 41 chars
    expect(overLimit.length).toBe(41)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [{ type: 'tool-call', id: overLimit, name: 'inspect', arguments: '{}' }] },
      { role: 'tool', toolCallId: overLimit, content: 'r' },
    ] })
    const call = functionCalls(body)[0]!
    expect(String(call.call_id)).not.toBe(overLimit)
    expect(CALL_ID_PATTERN.test(String(call.call_id))).toBe(true)
    expect(call.call_id).toBe(functionOutputs(body)[0]!.call_id)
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

describe('call_id 替换不与已有合法 id 碰撞（第五轮 P1）', () => {
  it('历史含合法 call_1 + 非法 44 位 id：合法保留、非法落到 call_2，互异且两侧配对', () => {
    const long = 'f'.repeat(44)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [
        { type: 'tool-call', id: 'call_1', name: 'a', arguments: '{}' },
        { type: 'tool-call', id: long, name: 'b', arguments: '{}' },
      ] },
      { role: 'tool', toolCallId: 'call_1', content: 'r1' },
      { role: 'tool', toolCallId: long, content: 'r2' },
    ] })
    const calls = functionCalls(body)
    const ids = calls.map(c => String(c.call_id))
    // 双射：两个不同调用映射到不同 id。
    expect(new Set(ids).size).toBe(2)
    // 合法 id 不被挤占。
    expect(ids).toContain('call_1')
    // 非法 id 跳过已被合法占用的 call_1，落到下一个空号。
    expect(ids).toContain('call_2')
    // 每个 output 与其配对 call 一致。
    const outs = functionOutputs(body).map(o => String(o.call_id))
    expect(outs).toEqual(ids)
  })

  it('两种出现顺序都成立：非法 id 在合法 call_1 之前', () => {
    const long = 'g'.repeat(44)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [
        { type: 'tool-call', id: long, name: 'b', arguments: '{}' },
        { type: 'tool-call', id: 'call_1', name: 'a', arguments: '{}' },
      ] },
      { role: 'tool', toolCallId: long, content: 'r2' },
      { role: 'tool', toolCallId: 'call_1', content: 'r1' },
    ] })
    const ids = functionCalls(body).map(c => String(c.call_id))
    expect(new Set(ids).size).toBe(2)
    expect(ids).toContain('call_1')
    expect(ids).toContain('call_2')
    expect(functionOutputs(body).map(o => String(o.call_id))).toEqual(ids)
  })

  it('合法 id 只出现在 tool 结果里（无对应 tool-call 调用）也预占，非法 id 仍避开', () => {
    const long = 'h'.repeat(44)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [
        { type: 'tool-call', id: long, name: 'b', arguments: '{}' },
      ] },
      // 合法 call_1 只作为结果出现（无对应调用部分）：仍须预占，不能被非法替换撞上。
      { role: 'tool', toolCallId: 'call_1', content: 'orphan' },
      { role: 'tool', toolCallId: long, content: 'r2' },
    ] })
    const ids = functionCalls(body).map(c => String(c.call_id))
    // 非法替换不能是 call_1（被结果里的合法 id 预占）。
    expect(ids).not.toContain('call_1')
    expect(ids[0]).toBe('call_2')
  })

  it('多个连续合法 call_1/call_2/call_3 都被保留，非法 id 落到 call_4', () => {
    const long = 'i'.repeat(44)
    const body = buildResponsesBody({ model: 'm', messages: [
      { role: 'assistant', content: [
        { type: 'tool-call', id: 'call_1', name: 'a', arguments: '{}' },
        { type: 'tool-call', id: 'call_2', name: 'b', arguments: '{}' },
        { type: 'tool-call', id: 'call_3', name: 'c', arguments: '{}' },
        { type: 'tool-call', id: long, name: 'd', arguments: '{}' },
      ] },
      { role: 'tool', toolCallId: 'call_1', content: 'r1' },
      { role: 'tool', toolCallId: 'call_2', content: 'r2' },
      { role: 'tool', toolCallId: 'call_3', content: 'r3' },
      { role: 'tool', toolCallId: long, content: 'r4' },
    ] })
    const ids = functionCalls(body).map(c => String(c.call_id))
    expect(ids).toEqual(['call_1', 'call_2', 'call_3', 'call_4'])
    expect(functionOutputs(body).map(o => String(o.call_id))).toEqual(ids)
  })
})
