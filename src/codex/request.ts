/**
 * Build the Codex /responses request body from a DSH ModelTurnRequest.
 *
 * Maps DSH messages to the Codex input format:
 * - user messages → content: [{ type: 'input_text', text }]
 * - assistant messages → content: [{ type: 'output_text', text }]
 * - system prompt → instructions
 * - reasoning effort → reasoning: { effort, summary: 'auto' }
 */
export function buildResponsesBody(input: {
  model: string
  messages: readonly { role: string; content: unknown; toolCallId?: string; tool_call_id?: string }[]
  system?: string
  tools?: readonly { name: string; description?: string; parameters?: Record<string, unknown> }[]
  reasoningEffort?: string
  maxTokens?: number
}): Record<string, unknown> {
  // OpenAI Responses requires function_call.name to match ^[a-zA-Z0-9_-]{1,64}$.
  // DSH history can carry tool names that don't (e.g. "外部输出 · terminal/output",
  // "Web search:"), which made a /responses request fail with a 400 once Codex was
  // the active model. Sanitize deterministically: a per-request name mapper is shared
  // by the input tool-call replay and the tools array so replay and declaration agree,
  // and it keeps a reverse table so the model row can restore original names on the
  // Codex tool_call stream.
  const nameMap = createToolNameMapper()
  const sanitizeName = nameMap.sanitize
  // call_id has its own constraint, separate from tool name. DSH history carries
  // call_ids longer than the Responses limit or with characters outside [a-zA-Z0-9_-]
  // (e.g. 38-char ids containing '|', 43-49-char ids, 84-char ids), which made a
  // /responses request fail with a 400 "Invalid 'input[N].call_id': string too long"
  // once replay reached those items. Map illegal call_ids to short legal ones
  // (call_<n>), bijectively and per-request, so function_call and function_call_output
  // stay paired. The model's fresh tool_call ids are model-generated and legal, so
  // they need no remap and no reverse table.
  const callIdMap = createCallIdMapper()
  // Two call_id sets, both collected from a single pre-scan of assistant tool-call
  // parts, so the output-filtering rule below is order-independent:
  //  - retainedCallIds: call_ids that DO have a complete part (string id+name) and
  //    therefore will emit a function_call → their paired output must be kept.
  //  - malformedCallIds: call_ids seen only on malformed parts (missing id/name) that
  //    were skipped → their output is an orphan and dropped.
  // An output is dropped only when its call_id is malformed AND not retained: that is
  // exactly "every occurrence of this call_id was malformed". A call_id that is both
  // malformed and complete (duplicate id, malformed first) is retained, so its output
  // survives regardless of order. A call_id with no tool-call part at all (legacy
  // standalone result) is in neither set and is kept — we can't prove it's an orphan.
  const retainedCallIds = new Set<string>()
  const malformedCallIds = new Set<string>()
  // Pre-reserve every already-legal name from both the tools array and the message
  // history BEFORE any illegal name is mapped. This guarantees a legal name is never
  // displaced by an illegal name that happens to clean onto it: the illegal side gets
  // the sequence suffix, the legal name stays identity (see createToolNameMapper.reserve).
  if (Array.isArray(input.tools)) {
    for (const tool of input.tools) {
      if (tool == null || typeof tool.name !== 'string') continue
      nameMap.reserve(tool.name)
    }
  }
  for (const message of input.messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part?.type !== 'tool-call') continue
      const hasId = typeof part.id === 'string' && part.id !== ''
      const hasName = typeof part.name === 'string' && part.name !== ''
      if (hasId && hasName) {
        // Complete part: emits a function_call, so its call_id retains its paired
        // output regardless of where it appears relative to malformed duplicates.
        retainedCallIds.add(part.id as string)
      } else if (hasId) {
        // Malformed (missing name) but has an id: no call emitted, so its id is a
        // candidate orphan — dropped only if no complete part reuses the same id.
        malformedCallIds.add(part.id as string)
      }
      if (typeof part.name === 'string') {
        nameMap.reserve(part.name)
      }
    }
  }
  // Pre-reserve every already-legal call_id in the request — from BOTH assistant
  // tool-call parts AND tool-result messages — BEFORE any sanitize() runs during the
  // input map below. This guarantees a legal id (e.g. "call_1") is never displaced by
  // an illegal id whose call_<n> replacement would land on it: the illegal side skips
  // to the next free sequence number (see createCallIdMapper.reserve). Reserving a
  // legal id whose output later gets dropped is harmless — it only wastes a sequence
  // number the dropped id would have used, never causes a collision. This mirrors the
  // name mapper's pre-reservation and closes the same P1 class of bug for call_ids.
  for (const message of input.messages) {
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === 'tool-call' && typeof part.id === 'string' && part.id !== '') {
          callIdMap.reserve(part.id)
        }
      }
    } else if (message?.role === 'tool') {
      const toolCallId = (message as Record<string, unknown>)['toolCallId']
        ?? (message as Record<string, unknown>)['tool_call_id']
      if (typeof toolCallId === 'string' && toolCallId !== '') {
        callIdMap.reserve(toolCallId)
      }
    }
  }
  const body: Record<string, unknown> = {
    model: input.model,
    stream: true,
    store: false,
    input: input.messages
      .filter(m => m.role !== 'system')
      .map(m => {
        // Tool result messages → function_call_output items
        if (m.role === 'tool') {
          const raw = m as Record<string, unknown>
          const toolCallId = raw['toolCallId'] ?? raw['tool_call_id']
          // Drop outputs whose call_id was only ever on a malformed tool-call part:
          // no function_call will be emitted for it, so the output would be an orphan
          // Codex rejects. Order-independent (see retainedCallIds / malformedCallIds).
          if (typeof toolCallId === 'string' && malformedCallIds.has(toolCallId) && !retainedCallIds.has(toolCallId)) {
            return []
          }
          const output = typeof m.content === 'string'
            ? m.content
            : Array.isArray(m.content)
              ? (m.content as unknown[]).map(p => {
                  if (typeof p === 'string') return p
                  if (typeof p === 'object' && p !== null) {
                    const pp = p as Record<string, unknown>
                    if (typeof pp['text'] === 'string') return pp['text']
                  }
                  return ''
                }).join('')
              : String(m.content ?? '')
          return [{
            type: 'function_call_output' as const,
            call_id: typeof toolCallId === 'string' ? callIdMap.sanitize(toolCallId) : '',
            output,
          }]
        }
        // Preserve assistant tool calls for stateless Responses replay.
        if (m.role === 'assistant' && Array.isArray(m.content) && m.content.some(p => p?.type === 'tool-call')) {
          return m.content.flatMap((part): Record<string, unknown>[] => {
            if (part?.type === 'tool-call') {
              // Skip malformed parts (missing id or name) so we never emit a
              // function_call without a name; call_id pairing relies on part.id.
              const id = typeof part.id === 'string' ? part.id : ''
              const name = typeof part.name === 'string' ? part.name : ''
              if (id === '' || name === '') {
                // No call is emitted, so this call_id is not in retainedCallIds and
                // its paired output is dropped (if any). Order-independent: a complete
                // part with the same id elsewhere still emits the call and keeps its output.
                return []
              }
              return [{ type: 'function_call', call_id: callIdMap.sanitize(part.id), name: sanitizeName(part.name), arguments: part.arguments }]
            }
            if (part?.type === 'text') {
              return [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: part.text }] }]
            }
            return []
          })
        }
        // Regular messages
        let text: string
        if (typeof m.content === 'string') {
          text = m.content
        } else if (Array.isArray(m.content)) {
          text = (m.content as unknown[]).map(part => {
            if (typeof part === 'string') return part
            if (typeof part === 'object' && part !== null) {
              const p = part as Record<string, unknown>
              const textVal = p['text']
              if (typeof textVal === 'string') return textVal
              if (Array.isArray(textVal)) {
                return (textVal as unknown[]).map(t => typeof t === 'string' ? t : '').join('')
              }
              if (Array.isArray(p['content'])) {
                return (p['content'] as unknown[]).map(c => {
                  if (typeof c === 'string') return c
                  if (typeof c === 'object' && c !== null) {
                    return String((c as Record<string, unknown>)['text'] ?? '')
                  }
                  return ''
                }).join('')
              }
            }
            return ''
          }).join('')
        } else {
          text = String(m.content ?? '')
        }
        return [{
          type: 'message' as const,
          role: m.role,
          content: [{
            type: m.role === 'assistant' ? 'output_text' as const : 'input_text' as const,
            text,
          }],
        }]
      })
      .flat(),
  }
  if (input.system !== undefined) {
    body.instructions = input.system
  }
  if (input.reasoningEffort !== undefined) {
    body.reasoning = { effort: input.reasoningEffort, summary: 'auto' }
  }
  if (input.tools !== undefined && input.tools.length > 0) {
    body.tools = input.tools
      .filter(t => t != null)
      .map(t => {
        const params = normalizeSchema(t.parameters, t.name)
        // DSH tools include optional fields and open objects. Responses otherwise
        // attempts strict normalization, which changes/rejects these schemas.
        return { type: 'function', name: sanitizeName(t.name), description: t.description, parameters: params, strict: false }
      })
  }
  if (input.maxTokens !== undefined) {
    body.max_output_tokens = input.maxTokens
  }
  // Expose the cleaned-name → original-name table for names that changed, so the
  // model row can restore the host's original tool names when Codex echoes the
  // cleaned name on its tool_call stream. Non-enumerable + symbol key: this never
  // enters JSON.stringify(body) (the request payload) and is invisible to the
  // Responses API / any generic body consumer; only the model row reads it.
  if (nameMap.reverse.size > 0) {
    Object.defineProperty(body, Symbol.for('codex.toolNameReverse'), {
      value: nameMap.reverse, enumerable: false, configurable: true, writable: false,
    })
  }
  return body
}

/**
 * Build a deterministic function-name sanitizer for one /responses request.
 *
 * The OpenAI Responses API requires function_call / tool names to match
 * ^[a-zA-Z0-9_-]{1,64}$. DSH history can carry names outside that (Chinese,
 * '·', '/', ':', spaces). This maps any such name to a legal one while keeping
 * the invariants Codex needs for stateless replay:
 *  - the same raw name maps to the same legal name within this request;
 *  - replayed function_call names and tools[].name declarations stay identical;
 *  - already-legal names are reserved first, so an illegal name that would clean
 *    onto a legal one is the one that gets a sequence suffix (_2, _3, ...),
 *    never the legal name.
 *
 * The mapper carries a request-scoped cache and a `reverse` table (cleaned name
 * → original name) for names that actually changed, so the caller can undo the
 * renaming when Codex echoes the cleaned name back on the tool_call stream.
 */
function createToolNameMapper(): {
  sanitize: (rawName: string) => string
  reserve: (rawName: string) => void
  reverse: Map<string, string>
} {
  const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
  const cache = new Map<string, string>()
  const taken = new Set<string>()
  const reverse = new Map<string, string>()

  function take(result: string): string {
    let final = result
    let n = 2
    while (taken.has(final)) {
      const suffix = `_${n}`
      final = result.slice(0, 64 - suffix.length) + suffix
      n += 1
    }
    taken.add(final)
    return final
  }

  return {
    // Register an already-legal name as taken (identity), so later illegal
    // names that would clean onto it must yield the sequence suffix instead.
    reserve(rawName: string): void {
      if (!NAME_PATTERN.test(rawName)) return
      const cached = cache.get(rawName)
      if (cached !== undefined) { taken.add(cached); return }
      cache.set(rawName, rawName)
      taken.add(rawName)
    },
    sanitize(rawName: string): string {
      const cached = cache.get(rawName)
      if (cached !== undefined) return cached
      const cleaned = (() => {
        if (NAME_PATTERN.test(rawName)) return rawName
        let s = rawName.replace(/[^a-zA-Z0-9_-]/g, '_')
        s = s.replace(/_+/g, '_')
        s = s.replace(/^_+|_+$/g, '')
        s = s.slice(0, 64)
        s = s.replace(/^_+|_+$/g, '')
        return s === '' ? 'external_call' : s
      })()
      // A legal raw name is identity-mapped and reserved; never renumbered.
      const result = NAME_PATTERN.test(rawName) ? cleaned : take(cleaned)
      cache.set(rawName, result)
      taken.add(result)
      if (result !== rawName) reverse.set(result, rawName)
      return result
    },
    reverse,
  }
}

/**
 * Build a deterministic function-call-id sanitizer for one /responses request.
 *
 * The OpenAI Responses API requires function_call.call_id / function_call_output.call_id
 * to match ^[a-zA-Z0-9_-]{1,40}$. (The OpenAPI documents maxLength: 64 on the output
 * param; the runtime enforces the tighter 40 — confirmed by live 400s: 36-char UUIDs
 * pass, 38-char ids containing '|' and 43-84-char ids are rejected.) DSH history can
 * carry call_ids outside that (too long, or containing '|'), which made a /responses
 * request fail with a 400 "Invalid 'input[N].call_id': string too long" once replay
 * reached those items. This maps any illegal call_id to a short legal one (call_<n>),
 * bijectively and per-request, so function_call and function_call_output for the same
 * original call_id stay paired. Every already-legal call_id in the request (from either
 * an assistant tool-call part or a tool-result message) is pre-reserved BEFORE any
 * illegal id is mapped, so a legal id is never displaced by an illegal id that happens
 * to clean onto its call_<n> replacement — the illegal side yields the next free
 * sequence number instead. The model's fresh tool_call ids are model-generated and
 * legal, so they pass through here without a reverse table (store:false → the request
 * is self-contained; call_id is only an in-request pairing key).
 */
function createCallIdMapper(): { sanitize: (rawCallId: string) => string; reserve: (rawCallId: string) => void } {
  const CALL_ID_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/
  const cache = new Map<string, string>()
  const taken = new Set<string>()
  let nextSerial = 1
  return {
    // Register an already-legal call_id as taken (identity), so a later illegal id
    // whose call_<n> replacement would land on it must skip to the next free number.
    // Illegal raw ids are ignored here: they get a fresh sequence number on sanitize.
    reserve(rawCallId: string): void {
      if (!CALL_ID_PATTERN.test(rawCallId)) return
      if (cache.has(rawCallId)) { taken.add(cache.get(rawCallId)!); return }
      cache.set(rawCallId, rawCallId)
      taken.add(rawCallId)
    },
    sanitize(rawCallId: string): string {
      const cached = cache.get(rawCallId)
      if (cached !== undefined) return cached
      let result: string
      if (CALL_ID_PATTERN.test(rawCallId)) {
        // Already-legal id (covers 36-char UUIDs and '|'-free ids within 40 chars):
        // identity, never renumbered.
        result = rawCallId
      } else {
        // Illegal id (too long or contains a disallowed char like '|'): replace with
        // a fresh short legal id. Advance past any call_<n> already taken by a legal
        // id (reserved earlier), so distinct illegal ids get distinct replacements
        // and never collide with a legal id (bijective). The same illegal id is
        // cached, so repeated occurrences map identically.
        do {
          result = `call_${nextSerial}`
          nextSerial += 1
        } while (taken.has(result))
      }
      cache.set(rawCallId, result)
      taken.add(result)
      return result
    },
  }
}

/**
 * Normalize a JSON Schema to meet Codex API requirements:
 * - Top level must have type: "object"
 * - No oneOf/anyOf/allOf/enum/const/not at top level
 */
function normalizeSchema(schema: Record<string, unknown> | undefined, toolName: string): Record<string, unknown> {
  if (schema === undefined || schema === null) {
    return { type: 'object', properties: {} }
  }
  // Never wrap arguments in a synthetic `value` field or replace allOf/oneOf
  // with anyOf: the host executes the original tool contract, not that wrapper.
  const forbidden = ['oneOf', 'anyOf', 'allOf', 'enum', 'const', 'not']
  const keyword = forbidden.find(key => Object.hasOwn(schema, key))
  if (keyword !== undefined || (schema.type !== undefined && schema.type !== 'object')) {
    throw Object.assign(new Error(
      `Codex tool "${toolName}" requires an object parameter schema without top-level ${keyword ?? `type ${JSON.stringify(schema.type)}`}`,
    ), { code: 'unsupported-tool-schema' })
  }
  // Some raw DSH tools require metadata keys without declaring their schema.
  // Codex rejects those (even in non-strict mode) with a misleading root-type
  // error. Keep the key required and declare an unconstrained value; do not
  // guess its type or remove it from required.
  const properties = { ...(schema.properties as Record<string, unknown> | undefined) }
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (typeof key === 'string' && !Object.hasOwn(properties, key)) {
        Object.defineProperty(properties, key, { value: {}, enumerable: true, configurable: true, writable: true })
      }
    }
  }
  return { ...schema, type: 'object', properties }
}
