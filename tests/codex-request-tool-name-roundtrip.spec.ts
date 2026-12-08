import { describe, expect, it } from 'vitest'
import { buildResponsesBody } from '../src/codex/request.ts'
import { parseResponsesStream } from '../src/codex/stream.ts'

// 代码评审「需修复后放行」第二轮补修：三个回归。
// - P1-1 合法名被挤占：非法历史名不应顶掉本身合法的 tools 声明名。
// - P1-2 无反向映射：Codex 流回清洗名时，模型行要能反查还原成宿主原始名。
// - P2 孤儿 output：残缺 tool-call part 被跳过，其同 call_id 的 output 一并跳过。

const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
const REVERSE_KEY = Symbol.for('codex.toolNameReverse')
const functionCalls = (body: Record<string, unknown>) =>
  (body.input as Record<string, unknown>[]).filter(item => item.type === 'function_call')
const functionOutputs = (body: Record<string, unknown>) =>
  (body.input as Record<string, unknown>[]).filter(item => item.type === 'function_call_output')

describe('P1-1 合法名不被非法历史名挤占', () => {
  it('tools 里本来就合法的声明名保持原样，历史非法名清洗后让位加序号', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'terminal/output', arguments: '{}' }] },
      ],
      tools: [{ name: 'terminal_output', parameters: { type: 'object' } }],
    })
    // 声明名 terminal_output 必须原样保留，不被改成 terminal_output_2。
    const tool = (body.tools as { name: string }[])[0]!
    expect(tool.name).toBe('terminal_output')
    expect(NAME_PATTERN.test(tool.name)).toBe(true)
    // 历史里非法的 terminal/output 清洗成 terminal_output，但被合法声明名占着 → 让位加序号。
    const call = functionCalls(body)[0]!
    expect(call.name).toBe('terminal_output_2')
    expect(NAME_PATTERN.test(String(call.name))).toBe(true)
  })

  it('两条历史非法名撞同一合法声明名时，让位序号稳定递增', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: 'terminal/output', arguments: '{}' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_2', name: 'terminal.output', arguments: '{}' }] },
      ],
      tools: [{ name: 'terminal_output', parameters: { type: 'object' } }],
    })
    const calls = functionCalls(body).map(c => String(c.name))
    // 合法声明名 terminal_output reserved；两条非法历史名（/ 和 . 都清洗成 terminal_output）
    // 按出现顺序拿 _2、_3。
    expect(calls).toEqual(['terminal_output_2', 'terminal_output_3'])
    for (const name of calls) expect(NAME_PATTERN.test(name)).toBe(true)
  })
})

describe('P1-2 反向映射还原 Codex 流回的名字', () => {
  function build() {
    return buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_1', name: '外部输出 · terminal/output', arguments: '{}' }] },
      ],
      tools: [{ name: 'terminal_output', parameters: { type: 'object' } }],
    })
  }

  it('buildResponsesBody 在非枚举符号键上挂清洗名→原始名映射，不进请求体', () => {
    const body = build()
    const reverse = (body as Record<symbol, Map<string, string>>)[REVERSE_KEY]
    expect(reverse).toBeInstanceOf(Map)
    expect(reverse!.size).toBeGreaterThan(0)
    // 清洗名 terminal_output_2（合法声明名 terminal_output 被 reserved）反查回原始名。
    expect(reverse!.get('terminal_output_2')).toBe('外部输出 · terminal/output')
    // 关键：序列化后的请求体不含该 symbol 键，Responses API 看到的是干净 payload。
    expect(JSON.parse(JSON.stringify(body))).not.toHaveProperty(REVERSE_KEY.toString())
    expect(Object.keys(body)).not.toContain(String(REVERSE_KEY))
  })

  it('未清洗的合法名不进反向表，流回时原样通过', async () => {
    const body = build()
    const reverse = (body as Record<symbol, Map<string, string>>)[REVERSE_KEY]!
    // 合法声明名 terminal_output 没被改名 → 不在反向表里。
    expect(reverse.has('terminal_output')).toBe(false)
    const sse = [
      'data: {"type":"response.output_item.done","item":{"type":"function_call","item_id":"fc_1","call_id":"call_1","name":"terminal_output","arguments":"{}"}}',
      'data: {"type":"response.completed","response":{"status":"completed"}}',
    ]
    async function* src() { for (const l of sse) yield l + '\n' }
    const events = []
    for await (const e of parseResponsesStream(src(), reverse)) events.push(e)
    const call = events.find(e => e.type === 'tool_call')!
    // 未命中映射 → 名字原样。
    expect((call as { name: string }).name).toBe('terminal_output')
  })

  it('Codex 回清洗名时经反向表还原成宿主原始名', async () => {
    const body = build()
    const reverse = (body as Record<symbol, Map<string, string>>)[REVERSE_KEY]!
    const sse = [
      'data: {"type":"response.output_item.done","item":{"type":"function_call","item_id":"fc_1","call_id":"call_1","name":"terminal_output_2","arguments":"{}"}}',
      'data: {"type":"response.completed","response":{"status":"completed"}}',
    ]
    async function* src() { for (const l of sse) yield l + '\n' }
    const events = []
    for await (const e of parseResponsesStream(src(), reverse)) events.push(e)
    const call = events.find(e => e.type === 'tool_call') as { name: string }
    expect(call.name).toBe('外部输出 · terminal/output')
  })

  it('不传反向表时 parseResponsesStream 仍可用（向后兼容，名字原样）', async () => {
    const sse = [
      'data: {"type":"response.output_item.done","item":{"type":"function_call","item_id":"fc_1","call_id":"call_1","name":"whatever","arguments":"{}"}}',
      'data: {"type":"response.completed","response":{"status":"completed"}}',
    ]
    async function* src() { for (const l of sse) yield l + '\n' }
    const events = []
    for await (const e of parseResponsesStream(src())) events.push(e)
    const call = events.find(e => e.type === 'tool_call') as { name: string }
    expect(call.name).toBe('whatever')
  })
})

describe('P2 孤儿 output 过滤', () => {
  it('残缺 part 的 call_id 对应 output 被跳过，其余 output 保留', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        // 残缺：有 id 缺 name → 跳过，其 output 也应被跳过。
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_broken', arguments: '{}' }] },
        // 残缺：有 name 缺 id → 跳过。
        { role: 'assistant', content: [{ type: 'tool-call', name: 'valid_name', arguments: '{}' }] },
        // 正常。
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_ok', name: 'valid_name', arguments: '{}' }] },
        // 孤儿：call_broken 没有配对调用。
        { role: 'tool', toolCallId: 'call_broken', content: 'orphan result' },
        // 正常配对。
        { role: 'tool', toolCallId: 'call_ok', content: 'ok result' },
      ],
    })
    const calls = functionCalls(body)
    const outputs = functionOutputs(body)
    // 只保留 call_ok 的调用。
    expect(calls.map(c => String(c.call_id))).toEqual(['call_ok'])
    // 只保留 call_ok 的 output，call_broken 的孤儿 output 被过滤。
    expect(outputs.map(o => String(o.call_id))).toEqual(['call_ok'])
    expect(outputs[0]!.output).toBe('ok result')
  })

  it('所有 output 都有配对调用时，行为与修复前一致（不过滤）', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'assistant', content: [
          { type: 'tool-call', id: 'call_1', name: 'inspect', arguments: '{}' },
          { type: 'tool-call', id: 'call_2', name: 'read', arguments: '{}' },
        ] },
        { role: 'tool', toolCallId: 'call_1', content: 'r1' },
        { role: 'tool', toolCallId: 'call_2', content: 'r2' },
      ],
    })
    const outputs = functionOutputs(body)
    expect(outputs.map(o => String(o.call_id))).toEqual(['call_1', 'call_2'])
  })

  it('重复 call_id：残缺在前 + 完整在后，完整调用与其 output 都保留（顺序无关）', () => {
    // 反例：同 call_id 先出现残缺 part（被跳过），后出现完整 part。
    // 完整调用与它的 output 都必须保留，不能因残缺在前而被旧跳过状态屏蔽。
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        // 残缺在前：有 id 缺 name → 这个 part 被跳过。
        { role: 'assistant', content: [{ type: 'tool-call', id: 'same', arguments: '{}' }] },
        // 完整在后：同 call_id，有 name/id → function_call 正常发出。
        { role: 'assistant', content: [{ type: 'tool-call', id: 'same', name: 'inspect', arguments: '{"x":1}' }] },
        // 完整调用的 output。
        { role: 'tool', toolCallId: 'same', content: 'result' },
      ],
    })
    expect(functionCalls(body).map(c => String(c.call_id))).toEqual(['same'])
    const outputs = functionOutputs(body)
    expect(outputs.map(o => String(o.call_id))).toEqual(['same'])
    expect(outputs[0]!.output).toBe('result')
  })

  it('重复 call_id：完整在前 + 残缺在后，结果与上一种顺序一致（顺序无关）', () => {
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        // 完整在前。
        { role: 'assistant', content: [{ type: 'tool-call', id: 'same', name: 'inspect', arguments: '{"x":1}' }] },
        // 残缺在后：同 call_id，缺 name → 跳过，但不影响已保留的调用与 output。
        { role: 'assistant', content: [{ type: 'tool-call', id: 'same', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'same', content: 'result' },
      ],
    })
    expect(functionCalls(body).map(c => String(c.call_id))).toEqual(['same'])
    const outputs = functionOutputs(body)
    expect(outputs.map(o => String(o.call_id))).toEqual(['same'])
    expect(outputs[0]!.output).toBe('result')
  })

  it('独立 legacy output（无任何配对 tool-call part）保留，不误删', () => {
    // 该 output 的 call_id 既不在 malformed 也不在 retained 集 → 无法证明是孤儿 → 保留。
    const body = buildResponsesBody({
      model: 'gpt-6-astra',
      messages: [
        { role: 'tool', tool_call_id: 'call_one', content: 'result' },
      ],
    })
    const outputs = functionOutputs(body)
    expect(outputs.map(o => String(o.call_id))).toEqual(['call_one'])
    expect(outputs[0]!.output).toBe('result')
  })
})
