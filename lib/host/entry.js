import Schema from "@deepseek-ai/schemastery";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import "node:crypto";

//#region src/modelkit/provider-route.ts
/**
* provider 路由命名。
*
* 一条模型行对应宿主目录里的一个 provider，路由 id 是 `acp:<行 id>`——由预设 id
* 派生而非存下来，所以跨调用稳定、且能把预设 id 自己带回来。
*/
const ROUTE_PREFIX = "acp:";
/**
* 一个预设对应的 provider 路由。
* @param presetId - 行 id。
* @returns `acp:<行 id>` 形态的路由。
*/
function providerRoute(presetId) {
	return `${ROUTE_PREFIX}${presetId}`;
}
/**
* 一条路由所代表的预设，非 acp 路由返回 `undefined`。
* @param route - provider 路由。
* @returns 行 id 或 undefined。
*/
function presetOfRoute(route) {
	return route.startsWith(ROUTE_PREFIX) ? route.slice(4) : void 0;
}

//#endregion
//#region src/modelkit/runtime-models.ts
/** 一份内存账本，供运行时上报与目录适配器共用。 */
function runtimeModels() {
	const byPreset = /* @__PURE__ */ new Map();
	return {
		record: (presetId, models) => {
			byPreset.set(presetId, models.filter((model) => typeof model?.id === "string"));
		},
		modelsOf: (presetId) => byPreset.get(presetId)
	};
}

//#endregion
//#region src/modelkit/efforts.ts
/**
* 强度的显示名：只写强度本身，不重复模型名。
* @param effort - `[suffix]` 里的原始写法。
* @returns 只含强度本身的标签。
*/
function effortLabelOf(effort) {
	const known = {
		none: "None",
		off: "Off",
		minimal: "Minimal",
		low: "Low",
		medium: "Medium",
		high: "High",
		xhigh: "xHigh",
		max: "Max",
		ultra: "Ultra"
	};
	const normalized = effort.trim().toLowerCase();
	const label = known[normalized];
	if (label !== void 0) return label;
	return normalized === "" ? effort : `${normalized.slice(0, 1).toUpperCase()}${normalized.slice(1)}`;
}
/**
* 把模型 id 拆成 base 与强度后缀。
*
* 有些 agent 按强度一个模型发一条 `base[effort]`；另一些只发裸 id。带后缀的拆出
* base 与 effort，裸 id 返回 undefined，调用方据此并条而不必假设固定的强度词表。
*/
function splitEffort(id) {
	const open = id.lastIndexOf("[");
	if (open === -1 || !id.endsWith("]")) return void 0;
	const base = id.slice(0, open);
	const effort = id.slice(open + 1, -1);
	if (base === "" || effort === "" || effort.includes("]") || effort.includes("[")) return void 0;
	return {
		base,
		effort
	};
}
/** 从带 ` (effort)` 后缀的显示名里剥出 base 模型的标签。 */
function baseName(name$1, effort) {
	const suffix = `(${effort})`;
	return name$1.endsWith(suffix) ? name$1.slice(0, -suffix.length).trim() : name$1;
}
/**
* 把同 base 的模型并成一条，收进各自的强度。
* @param models - 一行 agent 提供的模型，可能带 `[effort]` 后缀。
* @returns 每个 base 一条，首次出现的顺序；裸 id 按显示名并条。
*/
function collapseEffortModels(models) {
	const order = [];
	const byBase = /* @__PURE__ */ new Map();
	for (const model of models) {
		const split = splitEffort(model.id);
		if (split === void 0) {
			const existing$1 = byBase.get(model.name);
			if (existing$1 === void 0) {
				order.push(model.name);
				byBase.set(model.name, {
					wireId: model.id,
					displayName: model.name,
					count: 1,
					...model.description === void 0 ? {} : { description: model.description },
					...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow },
					efforts: [...model.efforts ?? []]
				});
			} else {
				existing$1.count += 1;
				if (existing$1.description === void 0 && model.description !== void 0) existing$1.description = model.description;
				if (existing$1.contextWindow === void 0 && model.contextWindow !== void 0) existing$1.contextWindow = model.contextWindow;
			}
			continue;
		}
		const existing = byBase.get(split.base);
		if (existing === void 0) {
			order.push(split.base);
			byBase.set(split.base, {
				displayName: baseName(model.name, split.effort),
				...model.description === void 0 ? {} : { description: model.description },
				...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow },
				count: 1,
				efforts: [split.effort]
			});
			continue;
		}
		existing.count += 1;
		if (existing.description === void 0 && model.description !== void 0) existing.description = model.description;
		if (existing.contextWindow === void 0 && model.contextWindow !== void 0) existing.contextWindow = model.contextWindow;
		if (!existing.efforts.includes(split.effort)) existing.efforts.push(split.effort);
	}
	return order.map((base) => {
		const entry = byBase.get(base);
		return {
			baseId: entry.wireId ?? base,
			displayName: entry.displayName,
			...entry.description === void 0 ? {} : { description: entry.description },
			...entry.contextWindow === void 0 ? {} : { contextWindow: entry.contextWindow },
			efforts: entry.efforts.length === 0 ? void 0 : entry.efforts
		};
	});
}
/**
* 把一条折叠后的 base 模型转成目录里发布的模型。
*
* 强度来源有两条：模型 id 里归并出来的（`base[effort]`），或者行声明的。前者
* 优先——它带着 wire id。任一来源都没有就不给强度轴。
*
* 行声明的强度可以带自定义显示名（`name`）；带了就用它，没带才回退到
* {@link effortLabelOf}。模型 id 归并出来的强度只带 wire 值，标签一律现算。
* @param provider - 目标 provider 路由。
* @param model - 折叠后的一条 base。
* @param declaredEfforts - 行声明的强度，仅在模型本身没带强度时兜底。
* @returns 目录里发布的模型。
*/
function collapsedToCatalog(provider, model, declaredEfforts) {
	const source = model.efforts !== void 0 ? model.efforts.map((id) => ({
		id,
		name: effortLabelOf(id)
	})) : declaredEfforts?.map((effort) => ({
		id: effort.id,
		name: effort.name ?? effortLabelOf(effort.id)
	}));
	const efforts = source === void 0 || source.length === 0 ? void 0 : source;
	return {
		provider,
		id: model.baseId,
		name: model.displayName,
		...model.description === void 0 ? {} : { description: model.description },
		...efforts === void 0 ? {} : { reasoning: { efforts } },
		...model.contextWindow === void 0 ? {} : { context: { contextWindow: model.contextWindow } }
	};
}

//#endregion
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
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

//#endregion
//#region src/modelkit/model-row-adapter.ts
/**
* 造一个模型行适配器。
* @param options - 见 {@link ModelRowAdapterOptions}。
* @returns 宿主运行时消费的适配器。
*/
function modelRowAdapter(options) {
	const deps = options;
	const modelsFor = (presetId) => deps.runtimeModelsOf?.(presetId) ?? deps.declaredModels;
	const adapter = {
		providerInfo: (provider) => ({
			id: provider,
			name: deps.displayName
		}),
		listModels: async (provider) => {
			const presetId = presetOfRoute(provider);
			if (presetId === void 0) return [];
			await deps.ensureModels?.(presetId);
			const models = modelsFor(presetId);
			const declaredEfforts = deps.efforts;
			if (deps.collapseEfforts === false) return models.map((model) => collapsedToCatalog(provider, {
				baseId: model.id,
				displayName: model.name,
				...model.description === void 0 ? {} : { description: model.description },
				efforts: void 0,
				...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow }
			}, declaredEfforts));
			return collapseEffortModels(models).map((model) => collapsedToCatalog(provider, model, declaredEfforts));
		},
		resolveModel: async (provider, model) => {
			if (presetOfRoute(provider) === void 0) return {
				provider,
				id: model,
				name: model
			};
			return (await adapter.listModels(provider)).find((candidate) => candidate.id === model) ?? {
				provider,
				id: model,
				name: model
			};
		},
		prepareCall: async (provider, model) => ({
			model: await adapter.resolveModel(provider, model),
			stream: (options$1) => adapter.stream(options$1)
		}),
		stream: function stream(options$1) {
			return (async function* modelRequest() {
				const presetId = presetOfRoute(options$1.provider);
				if (presetId === void 0) throw new Error(`model-kit: ${options$1.provider}/${options$1.model} 不是模型行路由，无法自行流式`);
				if (deps.modelStream === void 0) throw new Error(`model-kit: ${options$1.provider}/${options$1.model} 没有配 modelStream，模型行无法应答`);
				const direct = deps.modelStream(presetId, options$1);
				if (direct === void 0) throw new Error(`model-kit: ${options$1.provider}/${options$1.model} 的 modelStream 未应答这次请求`);
				yield* direct;
			})();
		},
		providerRetryPolicy: () => void 0,
		imageRequestPricing: () => void 0,
		imageRequestTarget: (_provider, _model, image) => ({
			width: image.width,
			height: image.height,
			maxBytes: image.bytes
		})
	};
	return adapter;
}

//#endregion
//#region src/codex/auth.ts
/** OAuth client_id extracted from Codex CLI's access token claims. */
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
/** OAuth token refresh endpoint. */
const CODEX_REFRESH_URL = "https://auth.openai.com/oauth/token";
/**
* Read the Codex CLI OAuth credential from `~/.codex/auth.json`.
* Returns `undefined` if the file is missing, malformed, or lacks required fields.
*/
async function loadCredential(options) {
	const authPath = join(options?.home ?? homedir(), ".codex", "auth.json");
	let raw;
	try {
		raw = await readFile(authPath, "utf8");
	} catch {
		return;
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return;
	}
	const tokens = parsed.tokens;
	if (!tokens?.access_token || !tokens?.account_id) return void 0;
	return {
		accessToken: tokens.access_token,
		refreshToken: tokens.refresh_token,
		accountId: tokens.account_id,
		expiresAt: tokens.expires_at
	};
}
/**
* Refresh the Codex OAuth token via the refresh_token grant.
* Writes the new token set back to `~/.codex/auth.json` with 0600 permissions.
* Throws if the credential has no refresh_token or the refresh request fails.
*/
async function refreshCredential(credential, options) {
	if (!credential.refreshToken) throw new Error("Codex 登录已过期，请重新登录");
	const res = await (options?.fetchImpl ?? fetch)(CODEX_REFRESH_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			client_id: CODEX_CLIENT_ID,
			grant_type: "refresh_token",
			refresh_token: credential.refreshToken
		})
	});
	if (!res.ok) throw new Error(`Codex token 刷新失败 (${res.status})`);
	const data = await res.json();
	const newCred = {
		accessToken: data.access_token,
		refreshToken: data.refresh_token ?? credential.refreshToken,
		accountId: credential.accountId,
		expiresAt: data.expires_in ? Date.now() + data.expires_in * 1e3 : void 0
	};
	const home = options?.home ?? homedir();
	const authPath = join(home, ".codex", "auth.json");
	let raw;
	try {
		raw = await readFile(authPath, "utf8");
	} catch {
		raw = "{}";
	}
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		parsed = {};
	}
	parsed.tokens = {
		access_token: newCred.accessToken,
		refresh_token: newCred.refreshToken,
		account_id: newCred.accountId,
		expires_at: newCred.expiresAt
	};
	parsed.last_refresh = (/* @__PURE__ */ new Date()).toISOString();
	await mkdir(join(home, ".codex"), {
		recursive: true,
		mode: 448
	});
	await writeFile(authPath, JSON.stringify(parsed, null, 2), { mode: 384 });
	await chmod(authPath, 384);
	return newCred;
}

//#endregion
//#region src/codex/endpoints.ts
/** Codex /responses endpoint URL. */
const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
/** User-Agent version string matching the Codex CLI. */
const CODEX_UA_VERSION = "0.166.0";
/** Build request headers for the Codex /responses endpoint. */
function buildHeaders(credential, _model) {
	return {
		"Authorization": `Bearer ${credential.accessToken}`,
		"chatgpt-account-id": credential.accountId,
		"originator": "codex_cli_rs",
		"user-agent": `codex_cli_rs/${CODEX_UA_VERSION}`,
		"Content-Type": "application/json",
		"Accept": "text/event-stream"
	};
}
function number(value) {
	if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return void 0;
	const n = Number(value);
	return Number.isFinite(n) && n >= 0 ? n : void 0;
}
function bool(value) {
	if (typeof value === "boolean") return value;
	if (typeof value === "string" && /^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
}
function compact(value) {
	const entries = Object.entries(value).filter(([, v]) => v !== void 0);
	return entries.length ? Object.fromEntries(entries) : void 0;
}
function reset(at, after, now) {
	const absolute = number(at), seconds = number(after);
	return absolute ?? (seconds === void 0 ? void 0 : Math.floor(now / 1e3) + seconds);
}
/** Official response header names, including absolute reset-at (not a sliding countdown). */
function parseQuotaHeaders(headers, now = Date.now()) {
	const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
	return compact({
		planType: h["x-codex-plan-type"] || void 0,
		primaryPercent: number(h["x-codex-primary-used-percent"]),
		primaryWindowMinutes: number(h["x-codex-primary-window-minutes"]),
		primaryResetAt: reset(h["x-codex-primary-reset-at"], h["x-codex-primary-reset-after-seconds"], now),
		secondaryPercent: number(h["x-codex-secondary-used-percent"]),
		secondaryWindowMinutes: number(h["x-codex-secondary-window-minutes"]),
		secondaryResetAt: reset(h["x-codex-secondary-reset-at"], h["x-codex-secondary-reset-after-seconds"], now),
		creditsHasCredits: bool(h["x-codex-credits-has-credits"]),
		creditsUnlimited: bool(h["x-codex-credits-unlimited"]),
		creditsBalance: number(h["x-codex-credits-balance"])
	});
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
					const name$1 = typeof part.name === "string" ? part.name : "";
					if (id === "" || name$1 === "") return [];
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
				const status = parsed.response?.status ?? "completed";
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
		const name$1 = field(current$1, "name");
		const message = field(current$1, "message");
		const errorCode = field(current$1, "code");
		if (typeof errorCode === "string" && errorCode.length > 0) code = errorCode;
		const label = typeof name$1 === "string" ? name$1 : "Error";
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
* 数组 = 用户勾的那几个（可能为空数组：一个都不选，但只有带隐藏标记时才真的隐藏）。
*/
let current;
/** 用户是否显式把整组从选择器里关掉（读盘/落盘的 `hidden` 标记）。 */
let hidden = false;
/**
* 读出当前勾选（内存快照；还没加载过是 undefined）。
*/
function currentSelection() {
	return current;
}
/**
* 把一份读回来的记录装进内存快照。
*
* 空名单且没有隐藏标记 = 没勾过（回到兜底全显）；隐藏标记原样保留。
* @param record - 盘上那条记录；`undefined` 表示没有文件。
*/
function adopt(record) {
	hidden = record?.hidden === true;
	if (record === void 0 || record.ids.length === 0 && !hidden) {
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
	return current;
}
/**
* 按勾选过滤模型清单。
*
* 用户显式关掉了整组（隐藏标记）→ 返回空清单，宿主据此把整组从目录里过滤掉；
* 用户没勾过（`undefined`）→ 原样返回（默认那一份全都在）；
* 勾过 → 只留勾中的那几个。
*
* 勾了一个都不剩、又没有隐藏标记 → 当作没勾过，清单照旧。一条模型行挂零个模型
* 是最坏的状态：当前型号从目录里消失，输入框里的强度轴跟着消失，宿主把那次选择
* 退回去并报错。想停用这一行，用「在模型选择器里显示 Codex」那个开关
* （落隐藏标记），而不是把模型全勾没了。
*
* @param models - 整份模型清单。
* @param selection - 勾选；`undefined` 表示没勾过。
* @param isHidden - 用户是否显式关掉了整组。
* @returns 过滤后的清单。
*/
function applySelection(models, selection = current, isHidden = hidden) {
	if (isHidden) return [];
	if (selection === void 0) return models;
	if (selection.length === 0) return models;
	const wanted = new Set(selection);
	return models.filter((model) => wanted.has(model.id));
}

//#endregion
//#region ../../../dsh-model-quota/lib/constants.js
/** 快照状态四态。 */
const QUOTA_STATES = [
	"ok",
	"no-credentials",
	"no-data",
	"error"
];
/** 窗口类型枚举。`unknown` = 上游没给窗口语义。 */
const QUOTA_WINDOW_KINDS = [
	"five-hour",
	"weekly",
	"monthly",
	"rolling",
	"unknown"
];
/** 保温节奏：默认每 5 分钟刷一次额度快照。 */
const DEFAULT_QUOTA_REFRESH_MS = 5 * 6e4;

//#endregion
//#region ../../../dsh-model-quota/lib/normalize.js
const STATES = new Set(QUOTA_STATES);
const WINDOW_KINDS = new Set(QUOTA_WINDOW_KINDS);

//#endregion
//#region src/codex/quota.ts
let owner;
let snapshot;
let lastAttempt = -Infinity;
let refreshError;
let pending;
let generation = 0;
function selectAccount(account) {
	if (owner === account) return;
	owner = account;
	snapshot = void 0;
	lastAttempt = -Infinity;
	refreshError = void 0;
	pending = void 0;
	generation++;
}
function updateQuota(headers, accountId) {
	selectAccount(accountId);
	const quota = parseQuotaHeaders(headers);
	if (quota) snapshot = {
		quota,
		updatedAt: Date.now(),
		source: "official-response"
	};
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
//#region src/entry.ts
const name = "@goodjin2/dsh-codex";
const inject = ["llm"];
/** 一个模型在目录/选择器里怎么显示。 */
const Model = Schema.object({
	id: Schema.string().required(),
	name: Schema.string().required(),
	description: Schema.string(),
	contextWindow: Schema.number()
});
/** 一档推理强度。 */
const Effort = Schema.object({
	id: Schema.string().required(),
	name: Schema.string()
});
const Config = Schema.object({
	presetId: Schema.string().required(),
	agent: Schema.string().required(),
	models: Schema.array(Model),
	collapseEfforts: Schema.boolean(),
	hideFromRoster: Schema.boolean(),
	efforts: Schema.array(Effort)
});
/**
* 把 Codex 这一行接进宿主的模型目录。
*/
function apply(ctx, config) {
	const presets = { presets: { [config.presetId]: {
		agent: config.agent,
		...config.models === void 0 ? {} : { models: config.models }
	} } };
	const ledger = runtimeModels();
	const onRuntimeModels = (presetId, models) => {
		ledger.record(presetId, models);
	};
	loadSelection().then(() => refreshCodexModels()).catch(() => {});
	const adapter = modelRowAdapter({
		presetId: config.presetId,
		displayName: "Codex (Direct)",
		declaredModels: config.models ?? [],
		runtimeModelsOf: (presetId) => ledger.modelsOf(presetId),
		modelStream: codexModelStream(presets, { onRuntimeModels }),
		collapseEfforts: config.collapseEfforts,
		efforts: config.efforts
	});
	const registry = registryOf(ctx);
	if (registry === void 0) {
		process.stderr.write(`[codex] no host model directory; the ${config.presetId} row is registered but invisible to the picker\n`);
		return;
	}
	registry.registerAdapter([providerRoute(config.presetId)], adapter);
}
/**
* 读宿主的 LLM 模型目录，或 `undefined`（这台宿主没有目录）。
*/
function registryOf(ctx) {
	if (typeof ctx !== "object" || ctx === null) return void 0;
	const getter = ctx;
	let llm;
	if (typeof getter.get === "function") try {
		llm = getter.get.call(ctx, "llm");
	} catch {
		return;
	}
	else try {
		llm = ctx.llm;
	} catch {
		return;
	}
	if (typeof llm !== "object" || llm === null) return void 0;
	return typeof llm.registerAdapter === "function" ? llm : void 0;
}

//#endregion
export { Config, apply, inject, name };
//# sourceMappingURL=entry.js.map