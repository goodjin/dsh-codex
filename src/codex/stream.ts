/** Error thrown when the Codex /responses stream is truncated without a finish frame. */
export class CodexStreamError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CodexStreamError'
  }
}

/** A parsed event from the Codex /responses SSE stream. */
export type ResponsesEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | { type: 'usage'; usage: { inputTokens: number; outputTokens: number; totalTokens?: number } }
  | { type: 'finish'; reason: string }
  | { type: 'error'; code: string; message: string }

/**
 * Defensively extract token usage from a `response.completed` frame's
 * `response.usage` (OpenAI snake_case: input_tokens / output_tokens /
 * total_tokens). Returns undefined — never throws — when the usage block is
 * missing or the fields are not numbers, so a malformed frame silently skips
 * the usage event instead of interrupting the stream.
 */
function parseUsage(
  response: Record<string, unknown> | undefined,
): { inputTokens: number; outputTokens: number; totalTokens?: number } | undefined {
  // `usage` may be null or a non-object when the upstream misbehaves; only a
  // real object can carry the token fields. Never throw here — a malformed
  // frame must silently skip the usage event, not interrupt the stream.
  const usage: unknown = response?.usage
  if (typeof usage !== 'object' || usage === null) return undefined
  const fields = usage as Record<string, unknown>
  const inputTokens = fields.input_tokens
  const outputTokens = fields.output_tokens
  if (typeof inputTokens !== 'number' || !Number.isFinite(inputTokens)) return undefined
  if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens)) return undefined
  const totalTokens = fields.total_tokens
  return typeof totalTokens === 'number' && Number.isFinite(totalTokens)
    ? { inputTokens, outputTokens, totalTokens }
    : { inputTokens, outputTokens }
}

/**
 * Parse the Codex /responses SSE stream.
 *
 * Reads `data:` lines from the async source, parses JSON payloads,
 * and yields ResponsesEvent objects. Buffers function_call_arguments per
 * item_id and emits tool_call events on response.output_item.done.
 *
 * `toolNameReverse` restores the host's original tool names: when a tool name
 * had to be sanitized to satisfy the Responses API name pattern, the request
 * carried a cleaned→original table; Codex echoes the cleaned name back, so we
 * invert it here before the name reaches the host. Names absent from the map
 * pass through unchanged (legal names are never renamed).
 *
 * Throws CodexStreamError if the stream ends without a completed/finish event
 * and no finish_reason was salvaged from any frame.
 */
export async function* parseResponsesStream(
  source: AsyncIterable<string | Uint8Array>,
  toolNameReverse?: ReadonlyMap<string, string>,
): AsyncGenerator<ResponsesEvent> {
  let buffer = ''
  let sawFinish = false
  // Buffer for function_call_arguments per item_id
  const toolArgs = new Map<string, { id: string; name: string; args: string }>()

  const decoder = new TextDecoder()

  for await (const chunk of source) {
    const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    buffer += text

    // Process complete lines
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''

    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('data:')) continue
      const payload = trimmed.slice(5).trim()
      if (!payload) continue

      let parsed: Record<string, unknown>
      try {
        parsed = JSON.parse(payload) as Record<string, unknown>
      } catch {
        continue
      }

      const type = parsed.type as string | undefined

      if (type === 'response.output_text.delta') {
        yield { type: 'text', text: parsed.delta as string }
      } else if (type === 'response.reasoning_summary_text.delta') {
        yield { type: 'reasoning', text: parsed.delta as string }
      } else if (type === 'response.reasoning_text.delta') {
        yield { type: 'reasoning', text: parsed.delta as string }
      } else if (type === 'response.function_call_arguments.delta') {
        const itemId = parsed.item_id as string
        const entry = toolArgs.get(itemId) ?? { id: itemId, name: '', args: '' }
        entry.args += (parsed.delta as string)
        toolArgs.set(itemId, entry)
      } else if (type === 'response.output_item.done') {
        const item = parsed.item as Record<string, unknown> | undefined
        if (item?.type === 'function_call') {
          const itemId = (item.item_id as string) ?? (item.id as string) ?? ''
          const rawName = (item.name as string) ?? ''
          const buffered = toolArgs.get(itemId)
          const args = (item.arguments as string) ?? buffered?.args ?? ''
          const callId = (item.call_id as string) ?? itemId
          // Restore the host's original tool name when the request sanitized one.
          const name = toolNameReverse?.get(rawName) ?? rawName
          yield { type: 'tool_call', id: callId, name, arguments: args }
          toolArgs.delete(itemId)
        }
      } else if (type === 'response.completed') {
        sawFinish = true
        const response = parsed.response as Record<string, unknown> | undefined
        // Report token usage before finish: the host treats finish as the end
        // of this generation and would drop anything that follows it.
        const usage = parseUsage(response)
        if (usage !== undefined) yield { type: 'usage', usage }
        const status = (response?.status as string) ?? 'completed'
        yield { type: 'finish', reason: status === 'completed' ? 'stop' : status }
        return
      } else if (type === 'error') {
        const error = parsed.error as Record<string, unknown> | undefined
        yield {
          type: 'error',
          code: (error?.code as string) ?? (parsed.code as string) ?? 'unknown',
          message: (error?.message as string) ?? (parsed.message as string) ?? '未知错误',
        }
        sawFinish = true
        return
      } else if (type === 'response.failed') {
        const error = parsed.error as Record<string, unknown> | undefined
        yield {
          type: 'error',
          code: (error?.code as string) ?? 'response_failed',
          message: (error?.message as string) ?? '响应失败',
        }
        sawFinish = true
        return
      }
    }
  }

  // Stream ended without a completed/finish event
  if (!sawFinish) {
    throw new CodexStreamError('Codex 流式响应中断：没有收到结束帧')
  }
}
