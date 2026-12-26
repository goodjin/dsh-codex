import { c as hideSelection, f as resetSelection, h as loadCatalog, i as refreshCodexModels, m as showSelection, o as currentHidden, p as saveSelection, s as currentSelection, t as reconcileProviderRoute } from "./shared/reconcile.js";
import { n as authExpiredError, o as readQuota, u as loadCredential } from "./shared/quota.js";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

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
	const { writeFile, mkdir, chmod } = await import("node:fs/promises");
	const { join } = await import("node:path");
	const { homedir } = await import("node:os");
	const base = home ?? homedir();
	const authPath = join(base, ".codex", "auth.json");
	await mkdir(join(base, ".codex"), {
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
	await writeFile(authPath, JSON.stringify(existing, null, 2), { mode: 384 });
	await chmod(authPath, 384);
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
			async handler(req, res, peer) {
				const admission = peer !== void 0 ? { peer } : ctx.connection.admit(req);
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
					if (await loadCredential() === void 0) {
						send(res, {
							ok: true,
							signedIn: false
						});
						return;
					}
					const expired = authExpiredError(await readQuota());
					send(res, expired === void 0 ? {
						ok: true,
						signedIn: true
					} : {
						ok: true,
						signedIn: false,
						reason: expired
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
			async handler(req, res, peer) {
				const admission = peer !== void 0 ? { peer } : ctx.connection.admit(req);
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
							reconcileProviderRoute();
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
						reconcileProviderRoute();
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
			async handler(req, res, peer) {
				const admission = peer !== void 0 ? { peer } : ctx.connection.admit(req);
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