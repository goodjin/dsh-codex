import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

//#region src/codex/auth.ts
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
//#region src/codex/login.ts
/** OAuth client_id（与 Codex CLI 相同）。 */
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
/** OAuth 授权端点。 */
const AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
/** Token 交换端点。 */
const TOKEN_URL = "https://auth.openai.com/oauth/token";
/** 回调端口（用 1456 避免与 Codex 桌面版的 1455 冲突）。 */
const CALLBACK_PORT = 1456;
/** 当前活跃的登录会话（一次只允许一个）。 */
let activeSession;
/**
* 生成 PKCE 授权 URL 并启动本地回调服务器。
* 用户在浏览器里完成授权后，回调会自动换取 token 并写入 ~/.codex/auth.json。
*/
async function startCodexLogin(options) {
	if (activeSession !== void 0) throw new Error("已有登录流程进行中，请先在浏览器中完成授权");
	const verifier = randomBytes(48).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const state = randomBytes(16).toString("hex");
	const redirectUri = `http://127.0.0.1:${CALLBACK_PORT}/auth/callback`;
	const url = `${AUTHORIZE_URL}?${new URLSearchParams({
		response_type: "code",
		client_id: CLIENT_ID,
		redirect_uri: redirectUri,
		code_challenge: challenge,
		code_challenge_method: "S256",
		state,
		scope: "openid profile email offline_access api.connectors.read api.connectors.invoke",
		id_token_add_organizations: "true",
		codex_cli_simplified_flow: "true",
		originator: "codex_cli_rs"
	}).toString()}`;
	let onCredential;
	let onError;
	const waitUntilDone = new Promise((resolve, reject) => {
		onCredential = resolve;
		onError = reject;
	});
	const server = createServer((req, res) => {
		handleCallback(req, res, verifier, state, onCredential, onError);
	});
	await new Promise((resolve, reject) => {
		server.listen(CALLBACK_PORT, "127.0.0.1", () => resolve());
		server.on("error", (err) => {
			if (err.code === "EADDRINUSE") reject(/* @__PURE__ */ new Error(`本地回调端口 ${CALLBACK_PORT} 已被占用，请关闭占用该端口的进程后重试`));
			else reject(err);
		});
	});
	activeSession = {
		verifier,
		state,
		resolve: (cred) => {
			writeAuthJson(cred, options?.home).catch(() => {});
			onCredential();
			server.close();
			activeSession = void 0;
		},
		reject: (err) => {
			onError(err);
			server.close();
			activeSession = void 0;
		},
		server
	};
	const openFn = options?.openUrl ?? ((u) => {
		console.log(`[codex] 请在浏览器打开: ${u}`);
	});
	try {
		openFn(url);
	} catch {
		console.log(`[codex] 请在浏览器打开: ${url}`);
	}
	return {
		url,
		waitUntilDone
	};
}
/**
* 处理 OAuth 回调。
*/
async function handleCallback(req, res, verifier, expectedState, resolve, reject) {
	const url = new URL(req.url ?? "/", `http://127.0.0.1:${CALLBACK_PORT}`);
	if (url.pathname !== "/auth/callback") {
		res.writeHead(404);
		res.end("Not found");
		return;
	}
	const code = url.searchParams.get("code");
	const state = url.searchParams.get("state");
	const error = url.searchParams.get("error");
	if (error) {
		res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
		res.end(`<html><body><h2>授权失败</h2><p>${error}</p></body></html>`);
		reject(/* @__PURE__ */ new Error(`OAuth 授权失败: ${error}`));
		return;
	}
	if (!code || state !== expectedState) {
		res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
		res.end("<html><body><h2>授权失败</h2><p>无效的请求参数</p></body></html>");
		reject(/* @__PURE__ */ new Error("OAuth 回调参数无效"));
		return;
	}
	try {
		const tokenRes = await fetch(TOKEN_URL, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				client_id: CLIENT_ID,
				code,
				redirect_uri: `http://127.0.0.1:${CALLBACK_PORT}/auth/callback`,
				code_verifier: verifier
			}).toString()
		});
		if (!tokenRes.ok) {
			const text = await tokenRes.text();
			throw new Error(`Token 交换失败 (${tokenRes.status}): ${text}`);
		}
		const data = await tokenRes.json();
		let accountId = "";
		if (data.id_token) try {
			accountId = JSON.parse(Buffer.from(data.id_token.split(".")[1], "base64").toString())["sub"] ?? "";
		} catch {}
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
		res.end("<html><body><h2>登录成功！</h2><p>可以关闭此页面，回到 DeepSeek Harness。</p></body></html>");
		resolve({
			accessToken: data.access_token,
			refreshToken: data.refresh_token,
			accountId
		});
	} catch (err) {
		res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
		res.end(`<html><body><h2>登录失败</h2><p>${err instanceof Error ? err.message : String(err)}</p></body></html>`);
		reject(err instanceof Error ? err : new Error(String(err)));
	}
}
/**
* 写入凭据到 ~/.codex/auth.json。
*/
async function writeAuthJson(cred, home) {
	const { writeFile: writeFile$1, mkdir: mkdir$1, chmod: chmod$1 } = await import("node:fs/promises");
	const { join: join$1 } = await import("node:path");
	const { homedir: homedir$1 } = await import("node:os");
	const base = home ?? homedir$1();
	const authPath = join$1(base, ".codex", "auth.json");
	await mkdir$1(join$1(base, ".codex"), {
		recursive: true,
		mode: 448
	});
	let existing = {};
	try {
		const raw = await import("node:fs/promises").then((fs) => fs.readFile(authPath, "utf8"));
		existing = JSON.parse(raw);
	} catch {}
	existing.auth_mode = "chatgpt";
	existing.tokens = {
		access_token: cred.accessToken,
		refresh_token: cred.refreshToken,
		account_id: cred.accountId
	};
	existing.last_refresh = (/* @__PURE__ */ new Date()).toISOString();
	await writeFile$1(authPath, JSON.stringify(existing, null, 2), { mode: 384 });
	await chmod$1(authPath, 384);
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
* 用户是否显式关掉了整组（`hidden: true` 标记）。
*/
function currentHidden() {
	return hidden;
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
* 保存勾选：落盘 + 换内存快照（顺带清掉隐藏标记——用户又选了模型，就该显示）。
* @param ids - 用户勾的 id。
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
//#region ../../../../dsh-model-quota/lib/constants.js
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
//#region ../../../../dsh-model-quota/lib/normalize.js
const STATES = new Set(QUOTA_STATES);
const WINDOW_KINDS = new Set(QUOTA_WINDOW_KINDS);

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

//#endregion
//#region src/codex-routes.ts
const name = "acp-codex-routes";
const inject = ["webServer", "connection"];
function send(res, data, status = 200) {
	res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(data));
}
/**
* 注册 Codex 宿主路由。
*/
function apply(ctx) {
	ctx.effect(() => {
		ctx.webServer.register({
			kind: "exact",
			path: "/acp-codex/session",
			async handler(req, res) {
				const admission = ctx.connection.admit(req);
				if ("rejection" in admission) {
					res.writeHead(admission.rejection);
					res.end("unauthorized");
					return;
				}
				if (req.method !== "GET") {
					res.writeHead(405, { Allow: "GET" });
					res.end("method not allowed");
					return;
				}
				try {
					send(res, {
						ok: true,
						signedIn: await loadCredential() !== void 0
					});
				} catch {
					send(res, {
						ok: false,
						error: "读取凭据失败"
					});
				}
			}
		});
		ctx.webServer.register({
			kind: "exact",
			path: "/acp-codex/models",
			async handler(req, res) {
				const admission = ctx.connection.admit(req);
				if ("rejection" in admission) {
					res.writeHead(admission.rejection);
					res.end("unauthorized");
					return;
				}
				if (req.method !== "GET" && req.method !== "POST") {
					res.writeHead(405, { Allow: "GET, POST" });
					res.end("method not allowed");
					return;
				}
				try {
					const models = (await loadCatalog()).map((m) => ({
						id: m.id,
						name: m.name,
						contextWindow: m.contextWindow,
						efforts: m.efforts
					}));
					const all = models.map((m) => m.id);
					if (req.method === "POST") {
						const body = await readBody(req);
						if (body.action === "refresh") {
							await refreshCodexModels();
							const fresh = (await loadCatalog()).map((m) => ({
								id: m.id,
								name: m.name,
								contextWindow: m.contextWindow,
								efforts: m.efforts
							}));
							send(res, {
								ok: true,
								models: fresh,
								selected: currentSelection() ?? fresh.map((m) => m.id),
								custom: currentSelection() !== void 0,
								hidden: currentHidden(),
								default: fresh.map((m) => m.id)
							});
							return;
						}
						if (body.visible === false || body.visible === true) {
							if (body.visible) await showSelection();
							else await hideSelection();
							await refreshCodexModels();
							send(res, {
								ok: true,
								selected: currentSelection() ?? all,
								custom: currentSelection() !== void 0,
								hidden: currentHidden()
							});
							return;
						}
						const ids = body.ids;
						if (ids === void 0) await resetSelection();
						else await saveSelection(ids);
						refreshCodexModels().catch(() => {});
						send(res, {
							ok: true,
							selected: ids ?? all,
							custom: ids !== void 0,
							hidden: false
						});
						return;
					}
					const stored = currentSelection();
					send(res, {
						ok: true,
						models,
						selected: stored ?? all,
						custom: stored !== void 0,
						hidden: currentHidden(),
						default: all
					});
				} catch {
					send(res, {
						ok: false,
						error: "读取模型清单失败"
					});
				}
			}
		});
		ctx.webServer.register({
			kind: "exact",
			path: "/acp-codex/login",
			async handler(req, res) {
				const admission = ctx.connection.admit(req);
				if ("rejection" in admission) {
					res.writeHead(admission.rejection);
					res.end("unauthorized");
					return;
				}
				if (req.method !== "POST") {
					res.writeHead(405, { Allow: "POST" });
					res.end("method not allowed");
					return;
				}
				try {
					const { url } = await startCodexLogin();
					send(res, {
						ok: true,
						url
					});
				} catch (err) {
					send(res, {
						ok: false,
						error: err instanceof Error ? err.message : String(err)
					});
				}
			}
		});
	});
}
/**
* 读请求体。
*
* 四种意思：`ids` 数组 = 勾成这些；`action: 'refresh'` = 重读目录并重新发布；
* `visible: false/true` = 关掉/恢复「在模型选择器里显示 Codex」；都没有 = 回到默认那一份。
* @param req - 请求。
* @returns 请求体里的字段；没有或读不出来是空对象。
*/
async function readBody(req) {
	const chunks = [];
	for await (const chunk of req) chunks.push(Buffer.from(chunk));
	const text = Buffer.concat(chunks).toString("utf8");
	if (text.trim() === "") return {};
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed !== "object" || parsed === null) return {};
		const record = parsed;
		const action = typeof record.action === "string" ? record.action : void 0;
		const visible = typeof record.visible === "boolean" ? record.visible : void 0;
		const ids = Array.isArray(record.ids) ? record.ids.filter((id) => typeof id === "string" && id !== "") : void 0;
		return {
			...ids === void 0 ? {} : { ids },
			...action === void 0 ? {} : { action },
			...visible === void 0 ? {} : { visible }
		};
	} catch {
		return {};
	}
}

//#endregion
export { apply, inject, name };
//# sourceMappingURL=codex-routes.js.map