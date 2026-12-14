import { c as buildHeaders, l as loadCredential, o as updateQuota, s as CODEX_RESPONSES_URL, u as refreshCredential } from "./quota.js";
import { dirname, join } from "node:path";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";

//#region src/modelkit/selection.ts
/**
* 勾选结果文件的位置。
* @param scope - 上游的名字（`workbuddy`、`codex`…）。
* @param env - 环境变量。
* @returns 路径。
*/
function selectionFilePath(scope, env = process.env) {
	return join(env["DSH_HOME"] !== void 0 && env["DSH_HOME"] !== "" ? env["DSH_HOME"] : join(homedir(), ".dsh"), scope, "selection.json");
}
/**
* 读出完整的勾选记录（含「显式隐藏」标记）。
* @param scope - 上游的名字。
* @param file - 文件；缺省用默认位置。
* @returns 勾选记录；没勾过（没有这个文件）是 `undefined`。
*/
async function readSelectionRecord(scope, file) {
	const path = file ?? selectionFilePath(scope);
	let text;
	try {
		text = await readFile(path, "utf8");
	} catch {
		return;
	}
	try {
		const parsed = JSON.parse(text);
		if (!isRecord(parsed)) return void 0;
		const ids = parsed["ids"];
		if (!Array.isArray(ids)) return void 0;
		return {
			ids: ids.filter((id) => typeof id === "string" && id !== ""),
			hidden: parsed["hidden"] === true
		};
	} catch {
		return;
	}
}
/**
* 把完整的勾选记录写下来（含「显式隐藏」标记）。
* @param scope - 上游的名字。
* @param record - 勾了的模型 id 与是否显式隐藏。
* @param file - 文件；缺省用默认位置。
*/
async function writeSelectionRecord(scope, record, file) {
	const path = file ?? selectionFilePath(scope);
	const body = { ids: [...record.ids] };
	if (record.hidden) body.hidden = true;
	await mkdir(dirname(path), {
		recursive: true,
		mode: 448
	});
	await chmod(dirname(path), 448).catch(() => {});
	await writeFile(path, JSON.stringify(body), {
		encoding: "utf8",
		mode: 384
	});
	await chmod(path, 384).catch(() => {});
}
/**
* 清掉勾选结果（回到挂载行里声明的那份）。
* @param scope - 上游的名字。
* @param file - 文件；缺省用默认位置。
*/
async function clearSelection(scope, file) {
	await rm(file ?? selectionFilePath(scope), { force: true }).catch(() => {});
}
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

//#endregion
//#region src/codex/request.ts
/**
* Build the Codex /responses request body from a DSH ModelTurnRequest.
*
* Maps DSH messages to the Codex input format:
* - user messages → content: [{ type: 'input_text', text }]
* - assistant messages → content: [{ type: 'output_text', text }]
* - system prompt → instructions
* - reasoning effort → reasoning: { effort, summary: 'auto' }
*/
function buildResponsesBody(input) {
	const nameMap = createToolNameMapper();
	const sanitizeName = nameMap.sanitize;
	const callIdMap = createCallIdMapper();
	const retainedCallIds = /* @__PURE__ */ new Set();
	const malformedCallIds = /* @__PURE__ */ new Set();
	if (Array.isArray(input.tools)) for (const tool of input.tools) {
		if (tool == null || typeof tool.name !== "string") continue;
		nameMap.reserve(tool.name);
	}
	for (const message of input.messages) {
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (part?.type !== "tool-call") continue;
			const hasId = typeof part.id === "string" && part.id !== "";
			const hasName = typeof part.name === "string" && part.name !== "";
			if (hasId && hasName) retainedCallIds.add(part.id);
			else if (hasId) malformedCallIds.add(part.id);
			if (typeof part.name === "string") nameMap.reserve(part.name);
		}
	}
	for (const message of input.messages) if (message?.role === "assistant" && Array.isArray(message.content)) {
		for (const part of message.content) if (part?.type === "tool-call" && typeof part.id === "string" && part.id !== "") callIdMap.reserve(part.id);
	} else if (message?.role === "tool") {
		const toolCallId = message["toolCallId"] ?? message["tool_call_id"];
		if (typeof toolCallId === "string" && toolCallId !== "") callIdMap.reserve(toolCallId);
	}
	const body = {
		model: input.model,
		stream: true,
		store: false,
		input: input.messages.filter((m) => m.role !== "system").map((m) => {
			if (m.role === "tool") {
				const raw = m;
				const toolCallId = raw["toolCallId"] ?? raw["tool_call_id"];
				if (typeof toolCallId === "string" && malformedCallIds.has(toolCallId) && !retainedCallIds.has(toolCallId)) return [];
				const output = typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map((p) => {
					if (typeof p === "string") return p;
					if (typeof p === "object" && p !== null) {
						const pp = p;
						if (typeof pp["text"] === "string") return pp["text"];
					}
					return "";
				}).join("") : String(m.content ?? "");
				return [{
					type: "function_call_output",
					call_id: typeof toolCallId === "string" ? callIdMap.sanitize(toolCallId) : "",
					output
				}];
			}
			if (m.role === "assistant" && Array.isArray(m.content) && m.content.some((p) => p?.type === "tool-call")) return m.content.flatMap((part) => {
				if (part?.type === "tool-call") {
					const id = typeof part.id === "string" ? part.id : "";
					const name = typeof part.name === "string" ? part.name : "";
					if (id === "" || name === "") return [];
					return [{
						type: "function_call",
						call_id: callIdMap.sanitize(part.id),
						name: sanitizeName(part.name),
						arguments: part.arguments
					}];
				}
				if (part?.type === "text") return [{
					type: "message",
					role: "assistant",
					content: [{
						type: "output_text",
						text: part.text
					}]
				}];
				return [];
			});
			let text;
			if (typeof m.content === "string") text = m.content;
			else if (Array.isArray(m.content)) text = m.content.map((part) => {
				if (typeof part === "string") return part;
				if (typeof part === "object" && part !== null) {
					const p = part;
					const textVal = p["text"];
					if (typeof textVal === "string") return textVal;
					if (Array.isArray(textVal)) return textVal.map((t) => typeof t === "string" ? t : "").join("");
					if (Array.isArray(p["content"])) return p["content"].map((c) => {
						if (typeof c === "string") return c;
						if (typeof c === "object" && c !== null) return String(c["text"] ?? "");
						return "";
					}).join("");
				}
				return "";
			}).join("");
			else text = String(m.content ?? "");
			return [{
				type: "message",
				role: m.role,
				content: [{
					type: m.role === "assistant" ? "output_text" : "input_text",
					text
				}]
			}];
		}).flat()
	};
	if (input.system !== void 0) body.instructions = input.system;
	if (input.reasoningEffort !== void 0) body.reasoning = {
		effort: input.reasoningEffort,
		summary: "auto"
	};
	if (input.tools !== void 0 && input.tools.length > 0) body.tools = input.tools.filter((t) => t != null).map((t) => {
		const params = normalizeSchema(t.parameters, t.name);
		return {
			type: "function",
			name: sanitizeName(t.name),
			description: t.description,
			parameters: params,
			strict: false
		};
	});
	if (input.maxTokens !== void 0) body.max_output_tokens = input.maxTokens;
	if (nameMap.reverse.size > 0) Object.defineProperty(body, Symbol.for("codex.toolNameReverse"), {
		value: nameMap.reverse,
		enumerable: false,
		configurable: true,
		writable: false
	});
	return body;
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
function createToolNameMapper() {
	const NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
	const cache = /* @__PURE__ */ new Map();
	const taken = /* @__PURE__ */ new Set();
	const reverse = /* @__PURE__ */ new Map();
	function take(result) {
		let final = result;
		let n = 2;
		while (taken.has(final)) {
			const suffix = `_${n}`;
			final = result.slice(0, 64 - suffix.length) + suffix;
			n += 1;
		}
		taken.add(final);
		return final;
	}
	return {
		reserve(rawName) {
			if (!NAME_PATTERN.test(rawName)) return;
			const cached = cache.get(rawName);
			if (cached !== void 0) {
				taken.add(cached);
				return;
			}
			cache.set(rawName, rawName);
			taken.add(rawName);
		},
		sanitize(rawName) {
			const cached = cache.get(rawName);
			if (cached !== void 0) return cached;
			const cleaned = (() => {
				if (NAME_PATTERN.test(rawName)) return rawName;
				let s = rawName.replace(/[^a-zA-Z0-9_-]/g, "_");
				s = s.replace(/_+/g, "_");
				s = s.replace(/^_+|_+$/g, "");
				s = s.slice(0, 64);
				s = s.replace(/^_+|_+$/g, "");
				return s === "" ? "external_call" : s;
			})();
			const result = NAME_PATTERN.test(rawName) ? cleaned : take(cleaned);
			cache.set(rawName, result);
			taken.add(result);
			if (result !== rawName) reverse.set(result, rawName);
			return result;
		},
		reverse
	};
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
function createCallIdMapper() {
	const CALL_ID_PATTERN = /^[a-zA-Z0-9_-]{1,40}$/;
	const cache = /* @__PURE__ */ new Map();
	const taken = /* @__PURE__ */ new Set();
	let nextSerial = 1;
	return {
		reserve(rawCallId) {
			if (!CALL_ID_PATTERN.test(rawCallId)) return;
			if (cache.has(rawCallId)) {
				taken.add(cache.get(rawCallId));
				return;
			}
			cache.set(rawCallId, rawCallId);
			taken.add(rawCallId);
		},
		sanitize(rawCallId) {
			const cached = cache.get(rawCallId);
			if (cached !== void 0) return cached;
			let result;
			if (CALL_ID_PATTERN.test(rawCallId)) result = rawCallId;
			else do {
				result = `call_${nextSerial}`;
				nextSerial += 1;
			} while (taken.has(result));
			cache.set(rawCallId, result);
			taken.add(result);
			return result;
		}
	};
}
/**
* Normalize a JSON Schema to meet Codex API requirements:
* - Top level must have type: "object"
* - No oneOf/anyOf/allOf/enum/const/not at top level
*/
function normalizeSchema(schema, toolName) {
	if (schema === void 0 || schema === null) return {
		type: "object",
		properties: {}
	};
	const keyword = [
		"oneOf",
		"anyOf",
		"allOf",
		"enum",
		"const",
		"not"
	].find((key) => Object.hasOwn(schema, key));
	if (keyword !== void 0 || schema.type !== void 0 && schema.type !== "object") throw Object.assign(/* @__PURE__ */ new Error(`Codex tool "${toolName}" requires an object parameter schema without top-level ${keyword ?? `type ${JSON.stringify(schema.type)}`}`), { code: "unsupported-tool-schema" });
	const properties = { ...schema.properties };
	if (Array.isArray(schema.required)) {
		for (const key of schema.required) if (typeof key === "string" && !Object.hasOwn(properties, key)) Object.defineProperty(properties, key, {
			value: {},
			enumerable: true,
			configurable: true,
			writable: true
		});
	}
	return {
		...schema,
		type: "object",
		properties
	};
}

//#endregion
//#region src/codex/stream.ts
/** Error thrown when the Codex /responses stream is truncated without a finish frame. */
var CodexStreamError = class extends Error {
	constructor(message) {
		super(message);
		this.name = "CodexStreamError";
	}
};
/**
* Defensively extract token usage from a `response.completed` frame's
* `response.usage` (OpenAI snake_case: input_tokens / output_tokens /
* total_tokens). Returns undefined — never throws — when the usage block is
* missing or the fields are not numbers, so a malformed frame silently skips
* the usage event instead of interrupting the stream.
*/
function parseUsage(response) {
	const usage = response?.usage;
	if (typeof usage !== "object" || usage === null) return void 0;
	const fields = usage;
	const inputTokens = fields.input_tokens;
	const outputTokens = fields.output_tokens;
	if (typeof inputTokens !== "number" || !Number.isFinite(inputTokens)) return void 0;
	if (typeof outputTokens !== "number" || !Number.isFinite(outputTokens)) return void 0;
	const totalTokens = fields.total_tokens;
	return typeof totalTokens === "number" && Number.isFinite(totalTokens) ? {
		inputTokens,
		outputTokens,
		totalTokens
	} : {
		inputTokens,
		outputTokens
	};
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
async function* parseResponsesStream(source, toolNameReverse) {
	let buffer = "";
	let sawFinish = false;
	const toolArgs = /* @__PURE__ */ new Map();
	const decoder = new TextDecoder();
	for await (const chunk of source) {
		const text = typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
		buffer += text;
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed.startsWith("data:")) continue;
			const payload = trimmed.slice(5).trim();
			if (!payload) continue;
			let parsed;
			try {
				parsed = JSON.parse(payload);
			} catch {
				continue;
			}
			const type = parsed.type;
			if (type === "response.output_text.delta") yield {
				type: "text",
				text: parsed.delta
			};
			else if (type === "response.reasoning_summary_text.delta") yield {
				type: "reasoning",
				text: parsed.delta
			};
			else if (type === "response.reasoning_text.delta") yield {
				type: "reasoning",
				text: parsed.delta
			};
			else if (type === "response.function_call_arguments.delta") {
				const itemId = parsed.item_id;
				const entry = toolArgs.get(itemId) ?? {
					id: itemId,
					name: "",
					args: ""
				};
				entry.args += parsed.delta;
				toolArgs.set(itemId, entry);
			} else if (type === "response.output_item.done") {
				const item = parsed.item;
				if (item?.type === "function_call") {
					const itemId = item.item_id ?? item.id ?? "";
					const rawName = item.name ?? "";
					const buffered = toolArgs.get(itemId);
					const args = item.arguments ?? buffered?.args ?? "";
					yield {
						type: "tool_call",
						id: item.call_id ?? itemId,
						name: toolNameReverse?.get(rawName) ?? rawName,
						arguments: args
					};
					toolArgs.delete(itemId);
				}
			} else if (type === "response.completed") {
				sawFinish = true;
				const response = parsed.response;
				const usage = parseUsage(response);
				if (usage !== void 0) yield {
					type: "usage",
					usage
				};
				const status = response?.status ?? "completed";
				yield {
					type: "finish",
					reason: status === "completed" ? "stop" : status
				};
				return;
			} else if (type === "error") {
				const error = parsed.error;
				yield {
					type: "error",
					code: error?.code ?? parsed.code ?? "unknown",
					message: error?.message ?? parsed.message ?? "未知错误"
				};
				sawFinish = true;
				return;
			} else if (type === "response.failed") {
				const error = parsed.error;
				yield {
					type: "error",
					code: error?.code ?? "response_failed",
					message: error?.message ?? "响应失败"
				};
				sawFinish = true;
				return;
			}
		}
	}
	if (!sawFinish) throw new CodexStreamError("Codex 流式响应中断：没有收到结束帧");
}

//#endregion
//#region src/codex/diagnostics.ts
/** Read only diagnostic fields; never serialize a request, response, or error object. */
function field(value, key) {
	try {
		return value !== null && (typeof value === "object" || typeof value === "function") ? Reflect.get(value, key) : void 0;
	} catch {
		return;
	}
}
function redactDiagnostic(text, secrets = []) {
	for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(secret).join("[REDACTED]");
	return text.replace(/Bearer\s+[^\s,"';]+/gi, "Bearer [REDACTED]").replace(/((?:access_token|refresh_token|api_key|authorization|chatgpt-account-id)["']?\s*[:=]\s*["']?)[^\s,"';&}]+/gi, "$1[REDACTED]").replace(/([?&](?:token|key|secret|password)=)[^\s&#]+/gi, "$1[REDACTED]").replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/gi, "https://[REDACTED]@").replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]").replace(/[\r\n\t]+/g, " ").slice(0, 2e3);
}
/** A bounded, cycle-safe cause chain suitable for both UI and persistent logs. */
function describeError(error, secrets = []) {
	const parts = [];
	const seen = /* @__PURE__ */ new Set();
	let current$1 = error;
	let code;
	for (let depth = 0; depth < 5 && current$1 !== void 0 && !seen.has(current$1); depth++) {
		seen.add(current$1);
		const name = field(current$1, "name");
		const message = field(current$1, "message");
		const errorCode = field(current$1, "code");
		if (typeof errorCode === "string" && errorCode.length > 0) code = errorCode;
		const label = typeof name === "string" ? name : "Error";
		const text = typeof message === "string" ? message : typeof current$1 === "string" ? current$1 : "未知异常（未提供 message）";
		parts.push(`${label}${typeof errorCode === "string" ? ` [${errorCode}]` : ""}: ${text}`);
		current$1 = field(current$1, "cause");
	}
	return {
		detail: redactDiagnostic(parts.join(" ← caused by: ") || "未知异常", secrets),
		...code === void 0 ? {} : { code: redactDiagnostic(code, secrets) }
	};
}
/** Match DSH's built-in retry codes without treating arbitrary parser errors as transient. */
function recoveryCode(code) {
	if (code && /^(UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT|ETIMEDOUT)$/.test(code)) return "TIMEOUT";
	if (code && /^(UND_ERR_SOCKET|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)$/.test(code)) return "TRANSPORT";
	return code;
}

//#endregion
//#region src/codex/catalog.ts
/**
* `/responses` 端点认的强度词表。
*
* 2026-11-23 实测：目录缓存（Codex CLI 写的 models_cache.json）里给一半型号标了
* `ultra`，端点一律不认，回 400 `invalid_request_error`
* （"Invalid value: 'ultra'. Supported values are: 'none', 'minimal', 'low',
* 'medium', 'high', 'xhigh', and 'max'."）。缓存比端点新，不等于端点认了它——
* 把 `ultra` 摆进选择器，用户一点就报错。
*
* `none` / `minimal` 只有部分型号认（实测 gpt-6-luna 认 none、三个型号都不认
* minimal），所以按词表过滤之后还要按型号：哪个型号给，就用哪个型号给的。
*/
const API_EFFORTS = [
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/**
* Load the model catalog from `~/.codex/models_cache.json`.
* Filters to visible, API-supported models, and to the efforts the endpoint accepts.
*
* Falls back to {@link BUILTIN_MODELS} when the cache is missing or malformed:
* the CLI rewrites that file in place, so a read can land mid-write. An empty
* list would empty the runtime ledger, drop the current model out of the
* catalog, and leave the composer without a reasoning axis.
*/
async function loadCatalog(options) {
	const cachePath = join(options?.home ?? homedir(), ".codex", "models_cache.json");
	let raw;
	try {
		raw = await readFile(cachePath, "utf8");
	} catch {
		return BUILTIN_MODELS;
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return BUILTIN_MODELS;
	}
	if (!Array.isArray(parsed.models)) return BUILTIN_MODELS;
	const models = parsed.models.filter((m) => m.visibility === "list" && m.supported_in_api === true && m.slug).map((m) => ({
		id: m.slug,
		name: m.display_name ?? m.slug,
		description: m.description,
		contextWindow: m.context_window ?? 0,
		efforts: (m.supported_reasoning_levels ?? []).map((l) => l.effort).filter((e) => e !== void 0 && API_EFFORTS.includes(e))
	}));
	return models.length > 0 ? models : BUILTIN_MODELS;
}
/**
* Static fallback model list — verified from the 2026-11-10 investigation.
* Used when models_cache.json is unavailable.
*
* The efforts here are the ones the endpoint accepts for every model
* (see {@link API_EFFORTS}); the older per-variant split is gone with `ultra`.
*/
const FULL_EFFORTS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
const BUILTIN_MODELS = [
	{
		id: "gpt-6.1-sol",
		name: "GPT-6.1-Sol",
		description: "最新旗舰 · 500k 上下文",
		contextWindow: 5e5,
		efforts: FULL_EFFORTS
	},
	{
		id: "gpt-6.1-terra",
		name: "GPT-6.1-Terra",
		contextWindow: 5e5,
		efforts: FULL_EFFORTS
	},
	{
		id: "gpt-6-astra",
		name: "GPT-6-Astra",
		contextWindow: 272e3,
		efforts: FULL_EFFORTS
	},
	{
		id: "gpt-6-sol",
		name: "GPT-6-Sol",
		contextWindow: 272e3,
		efforts: FULL_EFFORTS
	},
	{
		id: "gpt-6-luna",
		name: "GPT-6-Luna",
		contextWindow: 272e3,
		efforts: FULL_EFFORTS
	},
	{
		id: "gpt-5.6-sol",
		name: "GPT-5.6-Sol",
		contextWindow: 272e3,
		efforts: FULL_EFFORTS
	},
	{
		id: "gpt-5.6-terra",
		name: "GPT-5.6-Terra",
		contextWindow: 272e3,
		efforts: FULL_EFFORTS
	},
	{
		id: "gpt-5.6-luna",
		name: "GPT-5.6-Luna",
		contextWindow: 272e3,
		efforts: FULL_EFFORTS
	}
];

//#endregion
//#region src/codex/selection.ts
/** 勾选结果的作用域（决定落盘路径：`${DSH_HOME}/codex/selection.json`）。 */
const CODEX_SELECTION_SCOPE = "codex";
/**
* 当前生效的勾选。
*
* `undefined` = 用户没勾过（用默认那一份，全都在）；
* 数组 = 用户勾的那几个（**空数组 `[]` = 一个都不选，主动收起整组**）。
*/
let current;
/** 用户是否显式把整组从选择器里关掉（读盘/落盘的 `hidden` 标记）。 */
let hidden = false;
/**
* 勾选是否已「落定」（启动读盘跑完）。
*
* 注册生命周期要用它守住启动顺序：落定之前不据此决定注册，否则一次异步读盘
* 会把用户主动收起的空名单又显示成全量。没落定时 `currentSelection` 仍是
* `undefined`（= 默认全在），所以注册侧先按「未落定不注册」处理，不会误撤。
*/
let settled = false;
/**
* 读出当前勾选（内存快照；还没加载过是 undefined）。
*/
function currentSelection() {
	return current;
}
/**
* 用户是否显式关掉了整组（`hidden: true` 标记）。
*/
function currentHidden() {
	return hidden;
}
/**
* 勾选是否已落定（启动读盘 + 任何迁移跑完）。
* @returns 已落定是 `true`。
*/
function isSelectionSettled() {
	return settled;
}
/**
* 把勾选标记为「落定」（启动读盘跑完后调用一次）。
*/
function markSelectionSettled() {
	settled = true;
}
/**
* 把一份读回来的记录装进内存快照。
*
* 空名单且没有隐藏标记 = 显式收起（`current = []`，照实保留，不再折回全显）；
* 隐藏标记原样保留。
* @param record - 盘上那条记录；`undefined` 表示没有文件。
*/
function adopt(record) {
	hidden = record?.hidden === true;
	if (record === void 0) {
		current = void 0;
		return;
	}
	current = [...record.ids];
}
/**
* 从磁盘把勾选读进内存快照。
*
* 开机时调一次：模型行第一次发布清单之前就该知道用户勾了哪些。
* @returns 读到的勾选；没有文件是 `undefined`。
*/
async function loadSelection() {
	adopt(await readSelectionRecord(CODEX_SELECTION_SCOPE).catch(() => void 0));
	markSelectionSettled();
	return current;
}
/**
* 保存勾选：落盘 + 换内存快照（落盘不带隐藏标记——用户又动了勾选，hidden 让位）。
*
* 空数组是合法的「主动收起」：照实落盘 `{ ids: [] }`，adopt 后内存快照也是 `[]`，
* 模型行据此发布空清单、注册侧据此撤掉路由。
* @param ids - 用户勾的 id（空数组 = 一个都不选，主动收起整组）。
*/
async function saveSelection(ids) {
	await writeSelectionRecord(CODEX_SELECTION_SCOPE, {
		ids,
		hidden: false
	});
	adopt({
		ids,
		hidden: false
	});
}
/**
* 用户显式关掉整组：落「原勾选 + 隐藏标记」+ 换内存快照。
*
* 只有这条路径会真的让 Codex 组从模型选择器里消失；零模型事故的兜底
* （空名单 = 没勾过 = 全显）不会被它破坏，因为兜底只看「有没有隐藏标记」。
*
* 勾选原样保留在同一个文件里（`ids` 不动，只加 `hidden`）：关掉不是「清空勾选」，
* 重新打开时用户仍然拿到关掉前那一份。
*/
async function hideSelection() {
	const ids = current ?? [];
	await writeSelectionRecord(CODEX_SELECTION_SCOPE, {
		ids,
		hidden: true
	});
	adopt({
		ids,
		hidden: true
	});
}
/**
* 重新打开整组：去掉隐藏标记，恢复成关掉前那份勾选。
*
* 没有可恢复的自定义勾选（从没勾过、之前关掉落的是空名单）时删掉落盘文件，
* 回到「没勾过 = 全显」的老兜底。
*/
async function showSelection() {
	const ids = current ?? [];
	if (ids.length === 0) {
		await resetSelection();
		return;
	}
	await writeSelectionRecord(CODEX_SELECTION_SCOPE, {
		ids,
		hidden: false
	});
	adopt({
		ids,
		hidden: false
	});
}
/**
* 回到默认那一份：删掉落盘文件 + 清掉内存快照（隐藏标记一并清掉）。
*/
async function resetSelection() {
	await clearSelection(CODEX_SELECTION_SCOPE);
	adopt(void 0);
}
/**
* 按勾选过滤模型清单。
*
* 三种态，语义分清：
* - `undefined`（没勾过）→ 原样返回默认那一份（全都在）；
* - `[]`（显式空名单，全部不选）→ 返回空清单，**主动收起整组**（不再折回全显）；
* - hidden 标记（用户在「在模型选择器里显示 Codex」开关上关掉了整组）→ 返回空清单。
*
* 后两条都让模型行发布空清单、注册侧撤掉路由，但代码上分开维护：空名单是
* 「一个都没勾」，hidden 是「用户把整组从选择器隐藏」，互不影响对方的语义。
*
* @param models - 整份模型清单。
* @param selection - 勾选；`undefined` 表示没勾过。
* @param isHidden - 用户是否显式关掉了整组（hidden 通道）。
* @returns 过滤后的清单。
*/
function applySelection(models, selection = current, isHidden = hidden) {
	if (isHidden) return [];
	if (selection === void 0) return models;
	if (selection.length === 0) return [];
	const wanted = new Set(selection);
	return models.filter((model) => wanted.has(model.id));
}

//#endregion
//#region src/codex-model.ts
/** 每一行的清单发布口（写进目录的运行时账本）。 */
const publishers = /* @__PURE__ */ new Map();
/**
* 重新加载模型清单并发布到运行时账本。
*
* 发布的是用户勾过的那几个：设置里勾了什么，选择器里就只剩什么。
*/
async function refreshCodexModels() {
	const reported = applySelection((await loadCatalog()).map((m) => ({
		id: m.id,
		name: m.name,
		...m.description === void 0 ? {} : { description: m.description },
		contextWindow: m.contextWindow,
		efforts: m.efforts
	})), currentSelection());
	for (const publish of publishers.values()) publish(reported);
}
/**
* 创建 Codex 模型流函数。
* 检查 preset 的 agent 是否为 'codex-global'，是则返回流函数，否则返回 undefined。
*/
function codexModelStream(config, deps) {
	if (deps?.onRuntimeModels) {
		for (const [presetId, preset] of Object.entries(config.presets)) {
			if (preset.agent !== "codex-global") continue;
			if (!publishers.has(presetId)) publishers.set(presetId, (models) => deps.onRuntimeModels(presetId, models));
		}
		for (const presetId of publishers.keys()) loadCatalog().then((catalog) => {
			const reported = applySelection(catalog.map((m) => ({
				id: m.id,
				name: m.name,
				...m.description === void 0 ? {} : { description: m.description },
				contextWindow: m.contextWindow,
				efforts: m.efforts
			})), currentSelection());
			deps.onRuntimeModels(presetId, reported);
		}).catch(() => {});
	}
	return (presetId, request) => {
		const preset = config.presets[presetId];
		if (preset === void 0 || preset.agent !== "codex-global") return void 0;
		if (currentHidden() || currentSelection()?.length === 0) throw new Error("model-kit: this Codex group is deselected (no enabled models); tick at least one model in Settings to restore it");
		return streamWithDiagnostics(presetId, request);
	};
}
/** One attempt only: the host owns retry delays, attempt persistence and cancellation. */
async function* streamWithDiagnostics(presetId, request) {
	try {
		yield* streamCodex(presetId, request);
	} catch (error) {
		const diagnostic = describeError(error);
		const aborted = request.signal?.aborted === true || error instanceof Error && error.name === "AbortError";
		yield {
			type: "finish",
			reason: {
				kind: aborted ? "aborted" : "error",
				failure: {
					code: aborted ? "ABORTED" : recoveryCode(diagnostic.code) ?? "request-error",
					message: `Codex 请求失败：${diagnostic.detail}`
				}
			}
		};
	}
}
async function* streamCodex(_presetId, request) {
	let credential = await loadCredential();
	if (credential === void 0) {
		yield {
			type: "finish",
			reason: {
				kind: "error",
				failure: {
					message: "未找到 Codex 登录凭据，请在终端运行 codex login",
					code: "no-credential"
				}
			}
		};
		return;
	}
	const messages = request.messages ?? [];
	const body = buildResponsesBody({
		model: request.model,
		messages,
		system: typeof request.system === "string" ? request.system : void 0,
		tools: request.tools,
		reasoningEffort: typeof request.reasoningEffort === "string" ? request.reasoningEffort : void 0,
		maxTokens: typeof request.maxTokens === "number" ? request.maxTokens : void 0
	});
	const signal = request.signal;
	let res = await fetch(CODEX_RESPONSES_URL, {
		method: "POST",
		headers: buildHeaders(credential, request.model),
		body: JSON.stringify(body),
		signal
	});
	if (res.status === 401) {
		try {
			credential = await refreshCredential(credential);
		} catch {
			yield {
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: "Codex 登录已过期，请重新登录",
						code: "auth-expired"
					}
				}
			};
			return;
		}
		res = await fetch(CODEX_RESPONSES_URL, {
			method: "POST",
			headers: buildHeaders(credential, request.model),
			body: JSON.stringify(body),
			signal
		});
		if (res.status === 401) {
			yield {
				type: "finish",
				reason: {
					kind: "error",
					failure: {
						message: "Codex 登录已过期，请重新登录",
						code: "auth-expired"
					}
				}
			};
			return;
		}
	}
	const responseHeaders = {};
	res.headers.forEach((value, key) => {
		responseHeaders[key] = value;
	});
	updateQuota(responseHeaders, credential.accountId);
	if (!res.ok) {
		const errBody = await res.text().catch(() => "");
		console.error("[codex] request failed", res.status, request.model, errBody.slice(0, 200));
		yield {
			type: "finish",
			reason: {
				kind: "error",
				failure: {
					message: `Codex 请求失败 (${res.status}): ${errBody.slice(0, 100)}`,
					code: "http-error"
				}
			}
		};
		return;
	}
	const bodyStream = res.body;
	if (bodyStream === null) {
		yield {
			type: "finish",
			reason: {
				kind: "error",
				failure: {
					message: "Codex 响应没有 body",
					code: "no-body"
				}
			}
		};
		return;
	}
	const reader = bodyStream.getReader();
	const secrets = [
		credential.accessToken,
		credential.refreshToken,
		credential.accountId
	].filter((value) => typeof value === "string");
	const requestId = res.headers.get("x-request-id") ?? res.headers.get("openai-request-id");
	const toolNameReverse = body[Symbol.for("codex.toolNameReverse")];
	let readFailed = false;
	let nextIndex = 0;
	let sawToolCall = false;
	let active;
	function* closeBlock() {
		if (active === void 0) return;
		yield {
			type: "block-end",
			index: active.index,
			block: {
				type: active.type,
				text: active.text
			}
		};
		active = void 0;
	}
	async function* toAsyncIterable() {
		while (true) {
			let result;
			try {
				result = await reader.read();
			} catch (error) {
				readFailed = true;
				throw error;
			}
			const { done, value } = result;
			if (done) break;
			yield value;
		}
	}
	try {
		for await (const event of parseResponsesStream(toAsyncIterable(), toolNameReverse)) switch (event.type) {
			case "text":
			case "reasoning":
				if (active?.type !== event.type) {
					yield* closeBlock();
					active = {
						index: nextIndex++,
						type: event.type,
						text: ""
					};
					yield {
						type: "block-start",
						index: active.index,
						blockType: active.type
					};
				}
				active.text += event.text;
				yield {
					type: event.type === "text" ? "text-delta" : "reasoning-delta",
					index: active.index,
					text: event.text
				};
				break;
			case "tool_call": {
				yield* closeBlock();
				const index = nextIndex++;
				sawToolCall = true;
				yield {
					type: "block-start",
					index,
					blockType: "tool-call"
				};
				yield {
					type: "tool-call-delta",
					index,
					id: event.id,
					name: event.name,
					argumentsDelta: event.arguments
				};
				yield {
					type: "block-end",
					index,
					block: {
						type: "tool-call",
						id: event.id,
						name: event.name,
						arguments: event.arguments
					}
				};
				break;
			}
			case "usage":
				yield* closeBlock();
				yield {
					type: "usage",
					usage: event.usage
				};
				break;
			case "finish":
				yield* closeBlock();
				yield {
					type: "finish",
					reason: { kind: event.reason === "stop" && sawToolCall ? "tool-calls" : event.reason }
				};
				return;
			case "error":
				yield* closeBlock();
				yield {
					type: "finish",
					reason: {
						kind: "error",
						failure: {
							message: event.message,
							code: event.code
						}
					}
				};
				return;
		}
	} catch (err) {
		yield* closeBlock();
		const diagnostic = describeError(err, secrets);
		const aborted = signal?.aborted === true || err instanceof Error && err.name === "AbortError";
		const message = `Codex ${aborted ? "请求已取消" : err instanceof CodexStreamError ? "流式响应中断" : readFailed ? "响应流读取失败" : "流式响应解析失败"}：${diagnostic.detail}${requestId ? ` (request_id=${redactDiagnostic(requestId, secrets)})` : ""}`;
		const code = aborted ? "ABORTED" : recoveryCode(diagnostic.code) ?? (err instanceof CodexStreamError ? "TRANSPORT" : "stream-error");
		try {
			console.error("[codex]", message);
		} catch {}
		yield {
			type: "finish",
			reason: {
				kind: aborted ? "aborted" : "error",
				failure: {
					message,
					code
				}
			}
		};
	} finally {
		reader.releaseLock();
	}
}

//#endregion
//#region src/codex/reconcile.ts
/** 宿主行注入的协调实现；未注入前是 no-op。 */
let reconcile = () => void 0;
/**
* 宿主行注入注册协调实现。
* @param fn - 协调实现（读盘 → 按当前选择撤空 / 注册路由）。
*/
function setReconcileRegistration(fn) {
	reconcile = fn;
}
/**
* 路由行在保存勾选 / 切换 hidden 后调用：让宿主行重新协调注册。
*/
function reconcileProviderRoute() {
	reconcile();
}

//#endregion
export { applySelection as a, hideSelection as c, markSelectionSettled as d, resetSelection as f, selectionFilePath as g, loadCatalog as h, refreshCodexModels as i, isSelectionSettled as l, showSelection as m, setReconcileRegistration as n, currentHidden as o, saveSelection as p, codexModelStream as r, currentSelection as s, reconcileProviderRoute as t, loadSelection as u };
//# sourceMappingURL=reconcile.js.map