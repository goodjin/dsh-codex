import { basename, join } from "node:path";
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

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
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
function record(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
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
/** Parse only the ordinary Codex limits; do not mix additional/model-specific limits into them. */
function parseUsageQuota(payload, now = Date.now()) {
	const p = record(payload), limit = record(p.rate_limit), primary = record(limit.primary_window), secondary = record(limit.secondary_window), credits = record(p.credits);
	const minutes = (value) => {
		const seconds = number(value);
		return seconds === void 0 ? void 0 : seconds / 60;
	};
	return compact({
		planType: typeof p.plan_type === "string" && p.plan_type ? p.plan_type : void 0,
		primaryPercent: number(primary.used_percent),
		primaryWindowMinutes: minutes(primary.limit_window_seconds),
		primaryResetAt: reset(primary.reset_at, primary.reset_after_seconds, now),
		secondaryPercent: number(secondary.used_percent),
		secondaryWindowMinutes: minutes(secondary.limit_window_seconds),
		secondaryResetAt: reset(secondary.reset_at, secondary.reset_after_seconds, now),
		creditsHasCredits: bool(credits.has_credits),
		creditsUnlimited: bool(credits.unlimited),
		creditsBalance: number(credits.balance)
	});
}

//#endregion
//#region ../../../dsh-model-quota/lib/constants.js
/**
* 额度快照契约的常量。
*
* 这些值是**契约的一部分**：写方（各模型行插件）与读方（dsh-router）必须用同一份，
* 所以它们住在共享包里，而不是各仓各写一遍。
*/
/** 快照 schema 版本。读方遇到 != 1 的版本整份忽略（向后兼容靠它）。 */
const QUOTA_SCHEMA_VERSION = 1;
/** 额度快照目录名（在 DSH_HOME 之下）。删掉这个目录 = 整体回滚开关。 */
const QUOTA_DIR_NAME = "model-quota";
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
/** 首跑延迟：装载后 5 秒才第一次打上游，避免装载瞬间打爆上游。 */
const DEFAULT_QUOTA_INITIAL_DELAY_MS = 5e3;
/**
* 单拍取数的超时上限：默认 15 秒。
*
* 上游卡住时，这一拍不再傻等；超时 = 本拍不写盘、只告警、不影响后续拍。
*/
const DEFAULT_QUOTA_FETCH_TIMEOUT_MS = 15e3;
/** 文件名用的 slug 白名单：只允许小写字母、数字与连字符（防路径穿越）。 */
const QUOTA_SLUG_PATTERN = /^[a-z0-9-]{1,40}$/;

//#endregion
//#region ../../../dsh-model-quota/lib/paths.js
/** 判断 slug 是否合法（文件名白名单，防路径穿越）。 */
function isValidQuotaSlug(slug) {
	return typeof slug === "string" && QUOTA_SLUG_PATTERN.test(slug);
}
/**
* 解析 DSH_HOME：`DSH_HOME` 环境变量优先，否则 `~/.dsh`。
*
* @param env 环境变量来源，默认 `process.env`。
*/
function resolveDshHome(env = process.env) {
	const configured = env["DSH_HOME"];
	if (typeof configured === "string" && configured.trim() !== "") return configured;
	return join(homedir(), ".dsh");
}
/** 额度快照目录：`<home>/model-quota`。 */
function quotaDirectory(options = {}) {
	return join(options.home && options.home.trim() !== "" ? options.home : resolveDshHome(), QUOTA_DIR_NAME);
}
/**
* 额度快照文件：`<home>/model-quota/<slug>.json`。
*
* slug 必须匹配 `/^[a-z0-9-]{1,40}$/`，否则抛错（防路径穿越）。
*/
function quotaFilePath(options) {
	const { slug } = options;
	if (!isValidQuotaSlug(slug)) throw new TypeError(`非法的额度快照 slug：${JSON.stringify(slug)}（只允许 /^[a-z0-9-]{1,40}$/）`);
	return join(quotaDirectory(options), `${slug}.json`);
}

//#endregion
//#region ../../../dsh-model-quota/lib/scrub.js
/**
* 脱敏工具：契约不允许出现绝对路径。
*
* 契约的隐私边界（见 README）：快照与问题描述里只允许出现数额、时间戳、枚举与插件名；
* **禁止**绝对路径、token、账号、上游原始应答。
*
* 为什么要放在包里而不是让各家自己小心：`node:fs` 的错误 message **一定带绝对路径**
* （`ENOENT: no such file or directory, open '/Users/good/.dsh/model-quota/x.json'`），
* 只要有人把 `error.message` 直接拼进返回值，泄漏就发生了。
* 共享包是十家共用的契约，所以边界由包自己兜住。
*/
/**
* POSIX 绝对路径：一个 `/` 出现在「边界位置」（串首、空白、引号、括号、逗号、冒号之后），
* 且后面紧跟 ASCII 路径字符。
*
* 为什么要这么挑：
* - `open '/Users/good/x.json'` → `/` 在引号后 → 命中；
* - `acp:/Users/good/x` → `/` 在冒号后 → 命中；
* - `已用/总量` → `/` 前面是中文，**不在边界集合里** → 不命中（中文里用斜杠是正常表达）；
* - `vendor/model-x` → 相对路径，前面是字母 → 不命中；
* - `https://example.com/a` → `//` 后面不是 ASCII 路径字符 → 不命中（URL 不是本机路径）。
*/
const POSIX_ABSOLUTE_PATH = /(?:^|[\s'"`([{,;:])(\/[A-Za-z0-9._~-])/;
/** Windows 盘符路径：`C:\` / `c:/`。 */
const WINDOWS_DRIVE_PATH = /(?:^|[\s'"`([{,;:])([A-Za-z]:[\\/])/;
/** Windows UNC 路径：`\\server\share`。 */
const UNC_PATH = /(?:^|[\s'"`([{,;])(\\\\)/;
/**
* 文本里是否含有绝对路径。
*
* 判据（保守，避免误伤正常文本）：
* - POSIX 绝对路径：以 `/` 开头的路径段；
* - Windows 盘符路径：`C:\` / `C:/` 开头；
* - Windows UNC：`\\` 开头。
*/
function containsAbsolutePath(text) {
	if (typeof text !== "string" || text === "") return false;
	return POSIX_ABSOLUTE_PATH.test(text) || WINDOWS_DRIVE_PATH.test(text) || UNC_PATH.test(text);
}
/**
* 把一个错误压成**不含绝对路径**的短描述。
*
* 优先用错误码（`EACCES` / `ENOENT` …）：机器可读、稳定、不带路径。
* 没有错误码时用 message，但若 message 含绝对路径就退化成「未知错误」。
*/
function describeError(error) {
	const code = error?.code;
	if (typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code)) return code;
	const message = error instanceof Error ? error.message : String(error ?? "");
	if (containsAbsolutePath(message)) return "未知错误";
	return message.slice(0, 200);
}

//#endregion
//#region ../../../dsh-model-quota/lib/normalize.js
const STATES = new Set(QUOTA_STATES);
const WINDOW_KINDS = new Set(QUOTA_WINDOW_KINDS);
/** stateDetail 的长度上限（契约要求 ≤200 字符）。 */
const STATE_DETAIL_MAX = 200;
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isFiniteNumber(value) {
	return typeof value === "number" && Number.isFinite(value);
}
/** 归一化一个窗口；不合法返回 undefined。 */
function normalizeWindow(raw) {
	if (!isRecord(raw)) return void 0;
	const kind = raw["kind"];
	if (typeof kind !== "string" || !WINDOW_KINDS.has(kind)) return void 0;
	const quotaWindow = { kind };
	const fraction = raw["remainingFraction"];
	if (fraction !== void 0 && fraction !== null) {
		if (!isFiniteNumber(fraction) || fraction < 0 || fraction > 1) return void 0;
		quotaWindow.remainingFraction = fraction;
	}
	const resetAt = raw["resetAt"];
	if (resetAt !== void 0 && resetAt !== null) {
		if (!isFiniteNumber(resetAt)) return void 0;
		quotaWindow.resetAt = resetAt;
	}
	const unlimited = raw["unlimited"];
	if (unlimited !== void 0 && unlimited !== null) {
		if (typeof unlimited !== "boolean") return void 0;
		quotaWindow.unlimited = unlimited;
	}
	return quotaWindow;
}
/** 归一化一个分组；不合法返回 undefined。 */
function normalizeGroup(raw) {
	if (!isRecord(raw)) return void 0;
	const id = raw["id"];
	if (typeof id !== "string" || id === "") return void 0;
	if (containsAbsolutePath(id)) return void 0;
	const models = raw["models"];
	if (!Array.isArray(models) || models.some((item) => typeof item !== "string")) return void 0;
	if (models.some((item) => containsAbsolutePath(item))) return void 0;
	const windowsRaw = raw["windows"];
	if (!Array.isArray(windowsRaw)) return void 0;
	const windows = [];
	for (const item of windowsRaw) {
		const quotaWindow = normalizeWindow(item);
		if (!quotaWindow) return void 0;
		windows.push(quotaWindow);
	}
	return {
		id,
		models,
		windows
	};
}
/** 归一化 balance；未知单位 → 不参与判定（丢弃）。 */
function normalizeBalance(raw) {
	if (!isRecord(raw)) return void 0;
	const remaining = raw["remaining"];
	if (!isFiniteNumber(remaining)) return void 0;
	const unit = raw["unit"];
	if (unit !== void 0 && unit !== null && unit !== "credit") return void 0;
	return {
		remaining,
		unit: "credit"
	};
}
/** 有没有「可判量」：至少一个带 remainingFraction 的窗口，或 balance，或 usesRemaining。 */
function hasMeasurableAmount(snapshot$1) {
	if (snapshot$1.windows.some((quotaWindow) => quotaWindow.remainingFraction !== void 0)) return true;
	if (snapshot$1.balance !== void 0) return true;
	if (snapshot$1.usesRemaining !== void 0) return true;
	return false;
}
/**
* 把任意来源的数据归一化成 `QuotaSnapshot`；不合法返回 `undefined`。
*
* 规则：
* - `schemaVersion` 必须等于 1；
* - `provider` 必须是非空字符串；
* - `state` 必须是四态之一；
* - `remainingFraction` 必须有限且落在 [0,1]；
* - `state === 'ok'` 但没有任何可判量 → 归一成 `no-data`（“上游给了形状但没法算”
*   属于“读不到”，不是“零”）。
*/
function normalizeSnapshot(raw) {
	if (!isRecord(raw)) return void 0;
	if (raw["schemaVersion"] !== QUOTA_SCHEMA_VERSION) return void 0;
	const provider = raw["provider"];
	if (typeof provider !== "string" || provider === "") return void 0;
	if (containsAbsolutePath(provider)) return void 0;
	const state = raw["state"];
	if (typeof state !== "string" || !STATES.has(state)) return void 0;
	const snapshot$1 = {
		schemaVersion: QUOTA_SCHEMA_VERSION,
		provider,
		state,
		windows: [],
		groups: []
	};
	const source = raw["source"];
	if (typeof source === "string" && source !== "") {
		if (containsAbsolutePath(source)) return void 0;
		snapshot$1.source = source;
	}
	const stateDetail = raw["stateDetail"];
	if (typeof stateDetail === "string" && stateDetail !== "") {
		if (!containsAbsolutePath(stateDetail)) snapshot$1.stateDetail = stateDetail.slice(0, STATE_DETAIL_MAX);
	}
	const fetchedAt = raw["fetchedAt"];
	if (fetchedAt !== void 0 && fetchedAt !== null) {
		if (!isFiniteNumber(fetchedAt)) return void 0;
		snapshot$1.fetchedAt = fetchedAt;
	}
	const writtenAt = raw["writtenAt"];
	if (writtenAt !== void 0 && writtenAt !== null) {
		if (!isFiniteNumber(writtenAt)) return void 0;
		snapshot$1.writtenAt = writtenAt;
	}
	const windowsRaw = raw["windows"];
	if (windowsRaw !== void 0 && windowsRaw !== null) {
		if (!Array.isArray(windowsRaw)) return void 0;
		for (const item of windowsRaw) {
			const quotaWindow = normalizeWindow(item);
			if (!quotaWindow) return void 0;
			snapshot$1.windows.push(quotaWindow);
		}
	}
	const balanceRaw = raw["balance"];
	if (balanceRaw !== void 0 && balanceRaw !== null) {
		const balance = normalizeBalance(balanceRaw);
		if (balance) snapshot$1.balance = balance;
	}
	const usesRemaining = raw["usesRemaining"];
	if (usesRemaining !== void 0 && usesRemaining !== null) {
		if (!isFiniteNumber(usesRemaining) || usesRemaining < 0) return void 0;
		snapshot$1.usesRemaining = usesRemaining;
	}
	const groupsRaw = raw["groups"];
	if (groupsRaw !== void 0 && groupsRaw !== null) {
		if (!Array.isArray(groupsRaw)) return void 0;
		for (const item of groupsRaw) {
			const group = normalizeGroup(item);
			if (!group) return void 0;
			snapshot$1.groups.push(group);
		}
	}
	if (snapshot$1.state === "ok" && !hasMeasurableAmount(snapshot$1)) {
		snapshot$1.state = "no-data";
		snapshot$1.stateDetail = snapshot$1.stateDetail ?? "无可判量";
	}
	return snapshot$1;
}

//#endregion
//#region ../../../dsh-model-quota/lib/state.js
/**
* 快照状态的语义判定。
*
* 四态里，`no-credentials` 与 `ok` 是**稳定状态**，`no-data` 与 `error` 是**瞬时状态**：
* 后者多半是上游这一次没给出可用余量（打嗝、形状认不出、网络抽风），
* 拿它去覆盖磁盘上上一次的好快照，会把一份「还准」的数据换成一份「这次没测到」的数据。
*/
/** 是否是瞬时状态（这一拍没测到可用余量，不该覆盖上一次的好快照）。 */
function isTransientQuotaState(state) {
	return state === "no-data" || state === "error";
}

//#endregion
//#region ../../../dsh-model-quota/lib/write.js
/**
* 写一份额度快照。
*
* 流程：归一化 → 目录 `mkdir -p`（0700）→ 同目录临时文件（0600，`wx`）→ `rename`。
* 同目录 rename 在 POSIX 上是原子的：读方只会看到「旧的完整文件」或「新的完整文件」。
* 任何一步失败都清理临时文件并返回 `{ok:false}`，**不抛**。
*/
async function writeQuotaSnapshot(input) {
	const now = typeof input.now === "number" && Number.isFinite(input.now) ? input.now : Date.now();
	if (!isValidQuotaSlug(input.slug)) return {
		ok: false,
		error: "非法的额度快照 slug（只允许 /^[a-z0-9-]{1,40}$/）"
	};
	const normalized = normalizeSnapshot({
		schemaVersion: QUOTA_SCHEMA_VERSION,
		provider: input.provider,
		source: input.source,
		state: input.state,
		stateDetail: input.stateDetail,
		fetchedAt: input.fetchedAt ?? now,
		writtenAt: now,
		windows: input.windows,
		balance: input.balance,
		usesRemaining: input.usesRemaining,
		groups: input.groups
	});
	if (!normalized) return {
		ok: false,
		error: "额度快照未通过契约校验（未落盘）"
	};
	let directory;
	let target;
	try {
		directory = quotaDirectory({ home: input.home });
		target = quotaFilePath({
			slug: input.slug,
			home: input.home
		});
	} catch (error) {
		return {
			ok: false,
			error: "额度快照路径非法"
		};
	}
	const temporary = join(directory, `.${input.slug}.json.${process.pid}.${randomUUID()}.tmp`);
	let payload;
	try {
		payload = `${JSON.stringify(normalized, null, 2)}\n`;
	} catch (error) {
		return {
			ok: false,
			error: `额度快照序列化失败（${describeError(error)}）`
		};
	}
	try {
		await mkdir(directory, {
			recursive: true,
			mode: 448
		});
		await writeFile(temporary, payload, {
			encoding: "utf8",
			mode: 384,
			flag: "wx"
		});
		await rename(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		return {
			ok: false,
			error: `额度快照写入失败（${describeError(error)}）`
		};
	}
	return {
		ok: true,
		path: target,
		snapshot: normalized
	};
}

//#endregion
//#region ../../../dsh-model-quota/lib/read.js
/**
* 读 `model-quota/` 目录下全部 `*.json` 快照。
*
* 文件名只决定「谁写的」，provider 认文件里的 `provider` 字段——
* 读方不维护「文件名 ↔ provider」映射，各家起名漂移不会变成读方的 bug。
*/
async function readQuotaSnapshots(options = {}) {
	const snapshots = /* @__PURE__ */ new Map();
	const problems = [];
	const directory = quotaDirectory({ home: options.home });
	let entries;
	try {
		entries = await readdir(directory);
	} catch {
		return {
			snapshots,
			problems
		};
	}
	for (const entry of entries.sort()) {
		if (!entry.endsWith(".json")) continue;
		if (entry.startsWith(".")) continue;
		if (!isValidQuotaSlug(basename(entry, ".json"))) continue;
		let text;
		try {
			text = await readFile(join(directory, entry), "utf8");
		} catch (error) {
			problems.push({
				file: entry,
				reason: "unreadable",
				detail: `读取失败（${describeError(error)}）`
			});
			continue;
		}
		let parsed;
		try {
			parsed = JSON.parse(text);
		} catch {
			problems.push({
				file: entry,
				reason: "invalid-json",
				detail: "JSON 解析失败"
			});
			continue;
		}
		const snapshot$1 = normalizeSnapshot(parsed);
		if (!snapshot$1) {
			problems.push({
				file: entry,
				reason: "invalid-schema",
				detail: "未通过契约校验"
			});
			continue;
		}
		snapshots.set(snapshot$1.provider, snapshot$1);
	}
	return {
		snapshots,
		problems
	};
}

//#endregion
//#region ../../../dsh-model-quota/lib/refresher.js
/** 取数超时的标记错误（内部用；与「上游自己抛的错」区分开）。 */
var QuotaFetchTimeoutError = class extends Error {
	constructor(timeoutMs) {
		super(`取数超时（${timeoutMs}ms）`);
		this.name = "QuotaFetchTimeoutError";
	}
};
/** 给一个 promise 加超时。超时后抛 `QuotaFetchTimeoutError`；原 promise 不受影响。 */
async function withTimeout(promise, timeoutMs) {
	let timer;
	try {
		return await Promise.race([promise, new Promise((_resolve, reject) => {
			timer = setTimeout(() => reject(new QuotaFetchTimeoutError(timeoutMs)), timeoutMs);
			timer.unref?.();
		})]);
	} finally {
		if (timer) {
			clearTimeout(timer);
			timer = void 0;
		}
	}
}
/**
* 起一个额度快照保温器。
*
* 返回的句柄必须 `dispose()`（通常挂在宿主的 `ctx.effect` 上）。
*/
function startQuotaSnapshotRefresher(options) {
	const everyMs = options.everyMs ?? DEFAULT_QUOTA_REFRESH_MS;
	const initialDelayMs = options.initialDelayMs ?? DEFAULT_QUOTA_INITIAL_DELAY_MS;
	const timeoutMs = options.fetchTimeoutMs ?? DEFAULT_QUOTA_FETCH_TIMEOUT_MS;
	const keepPreviousOnTransient = options.keepPreviousOnTransient ?? true;
	const warn = options.warn ?? ((message) => console.warn(message));
	const now = options.now ?? (() => Date.now());
	let disposed = false;
	let timer;
	/** 是否有取数请求还在路上（用于保证同一时刻最多一个在途取数）。 */
	let inFlight = false;
	const schedule = (delay) => {
		if (disposed) return;
		timer = setTimeout(() => {
			runOnce().finally(() => schedule(everyMs));
		}, delay);
		timer.unref?.();
	};
	const runOnce = async () => {
		if (disposed) return;
		if (inFlight) {
			warn(`[dsh-model-quota] 上一拍取数尚未结束，跳过本拍（${options.slug}）`);
			return;
		}
		inFlight = true;
		let raw;
		try {
			const pending$1 = (async () => options.fetch())();
			pending$1.then(() => {
				inFlight = false;
			}, () => {
				inFlight = false;
			});
			raw = await withTimeout(pending$1, timeoutMs);
		} catch (error) {
			if (error instanceof QuotaFetchTimeoutError) warn(`[dsh-model-quota] 取数超时（${options.slug}，${timeoutMs}ms）：本拍不写盘`);
			else warn(`[dsh-model-quota] 取数失败（${options.slug}）：${describeError(error)}`);
			return;
		}
		if (disposed) return;
		let fields;
		try {
			fields = options.toSnapshot(raw);
		} catch (error) {
			warn(`[dsh-model-quota] 换算失败（${options.slug}）：${describeError(error)}`);
			return;
		}
		if (!fields) return;
		if (keepPreviousOnTransient && isTransientQuotaState(fields.state)) {
			warn(`[dsh-model-quota] 本拍状态为 ${fields.state}（${options.slug}）：保留磁盘上已有的快照，不覆盖`);
			return;
		}
		const result = await writeQuotaSnapshot({
			...fields,
			provider: fields.provider ?? options.provider,
			source: fields.source ?? options.source,
			slug: options.slug,
			home: options.home,
			now: now()
		});
		if (!result.ok) warn(`[dsh-model-quota] 写盘失败（${options.slug}）：${result.error}`);
	};
	schedule(initialDelayMs);
	return {
		dispose() {
			disposed = true;
			if (timer) {
				clearTimeout(timer);
				timer = void 0;
			}
		},
		runOnce
	};
}

//#endregion
//#region src/codex-quota-snapshot.ts
/** 这份快照在 `~/.dsh/model-quota/` 下的文件名（slug）。 */
const QUOTA_SLUG = "codex";
/** 共享包读方认的 provider 标记。 */
const QUOTA_PROVIDER = "acp:acp-codex-global";
/** 写进快照的插件名，排障用。 */
const QUOTA_SOURCE = "dsh-codex";
/** 单个窗口 → 共享包契约的一个窗口（「已用 %」→「剩余比例」）。 */
function windowOf(window) {
	const out = { kind: windowKind(window.windowMinutes) };
	if (window.unlimited === true) out.unlimited = true;
	else if (window.percent !== void 0) out.remainingFraction = 1 - window.percent / 100;
	if (window.resetAt !== void 0) out.resetAt = window.resetAt * 1e3;
	return out;
}
/**
* 按窗口分钟数归类：5 分钟（=300 秒）→5 小时、168 分钟（=10080 秒）→周、
* 其余 rolling；拿不到则 unknown。
*
* 注：`CodexQuota` 的 `primaryWindowMinutes` / `secondaryWindowMinutes` 已由
* endpoints.ts 的 `parseUsageQuota` 把 `limit_window_seconds ÷ 60` 换算成分钟，
* 这里按**分钟**归类（不是秒）。响应头那条 `parseQuotaHeaders` 直接透传秒值，
* 但那不是本接入点的取数路径（本仓走 `/wham/usage` 的 `parseUsageQuota`）。
*/
function windowKind(windowMinutes) {
	if (windowMinutes === void 0) return "unknown";
	if (windowMinutes === 5) return "five-hour";
	if (windowMinutes === 168) return "weekly";
	return "rolling";
}
/** 把一份 CodexQuota → 契约的 `windows`（主窗在前、副窗在后）。 */
function windowsOf(quota) {
	const windows = [];
	if (quota.primaryPercent !== void 0 || quota.primaryWindowMinutes !== void 0 || quota.primaryResetAt !== void 0) windows.push(windowOf({
		percent: quota.primaryPercent,
		windowMinutes: quota.primaryWindowMinutes,
		resetAt: quota.primaryResetAt
	}));
	if (quota.secondaryPercent !== void 0 || quota.secondaryWindowMinutes !== void 0 || quota.secondaryResetAt !== void 0) windows.push(windowOf({
		percent: quota.secondaryPercent,
		windowMinutes: quota.secondaryWindowMinutes,
		resetAt: quota.secondaryResetAt
	}));
	return windows;
}
/** 积分余额 → balance（credit 口径；unlimited 时不写余额，由窗口的 unlimited 表达）。 */
function balanceOf(quota) {
	if (quota.creditsUnlimited === true) return void 0;
	if (typeof quota.creditsBalance === "number") return {
		remaining: quota.creditsBalance,
		unit: "credit"
	};
}
function toQuotaSnapshot(raw) {
	if (raw === null || raw === void 0) return {
		provider: QUOTA_PROVIDER,
		source: QUOTA_SOURCE,
		state: "no-data"
	};
	if (raw.ok === true && raw.snapshot !== void 0) {
		const balance = balanceOf(raw.snapshot.quota);
		return {
			provider: QUOTA_PROVIDER,
			source: QUOTA_SOURCE,
			state: "ok",
			windows: windowsOf(raw.snapshot.quota),
			...balance === void 0 ? {} : { balance }
		};
	}
	const error = raw.error;
	if (error === void 0) return {
		provider: QUOTA_PROVIDER,
		source: QUOTA_SOURCE,
		state: "no-data"
	};
	if (error.includes("未登录") || error.includes("登录已过期") || error.includes("重新登录")) return {
		provider: QUOTA_PROVIDER,
		source: QUOTA_SOURCE,
		state: "no-credentials"
	};
	if (error.includes("官方未返回可识别的额度数据")) return {
		provider: QUOTA_PROVIDER,
		source: QUOTA_SOURCE,
		state: "no-data"
	};
	return {
		provider: QUOTA_PROVIDER,
		source: QUOTA_SOURCE,
		state: "error"
	};
}
/**
* 把一份快照写进共享包。`home` 缺省走 `DSH_HOME`（本机 profile）。
*
* 永不 reject：调用点都是 fire-and-forget，写失败只返回结果对象。
*
* 直写路径（本函数）按共享包「瞬时态不覆盖上一次的好快照」规则保护：
* 本次是 no-data / error 时，磁盘上已有的快照原样保留；磁盘本来没有快照
* 时仍如实写一份（读不到 ≠ 零）。ok / no-credentials 稳定态照写。
*/
async function writeCodexQuotaSnapshot(fields, options = {}) {
	if (fields.state !== void 0 && isTransientQuotaState(fields.state)) {
		const previous = await readPreviousQuotaSnapshot({
			home: options.home,
			slug: QUOTA_SLUG
		});
		if (previous !== void 0) return {
			ok: true,
			path: previous.path
		};
	}
	const result = await writeQuotaSnapshot({
		slug: QUOTA_SLUG,
		provider: fields.provider ?? QUOTA_PROVIDER,
		source: fields.source ?? QUOTA_SOURCE,
		state: fields.state,
		...fields.stateDetail === void 0 ? {} : { stateDetail: fields.stateDetail },
		...fields.fetchedAt === void 0 ? {} : { fetchedAt: fields.fetchedAt },
		...fields.windows === void 0 ? {} : { windows: fields.windows },
		...fields.balance === void 0 ? {} : { balance: fields.balance },
		...options.home === void 0 ? {} : { home: options.home },
		...options.now === void 0 ? {} : { now: options.now }
	});
	return result.ok ? {
		ok: true,
		path: result.path
	} : {
		ok: false,
		error: result.error
	};
}
/**
* 直写前先看磁盘上有没有上一份快照：有就照旧留着（它的时间戳与内容原样
* 不动，读方按时间戳判新鲜），没有才落到下面的写盘。
*
* 用共享包的 `quotaFilePath` 拼路径，逐文件容错读（读不出视为「没有」）。
*/
async function readPreviousQuotaSnapshot(options) {
	try {
		const file = quotaFilePath({
			slug: options.slug,
			...options.home === void 0 ? {} : { home: options.home }
		});
		const { snapshots } = await readQuotaSnapshots({ ...options.home === void 0 ? {} : { home: options.home } });
		return snapshots.size > 0 ? { path: file } : void 0;
	} catch {
		return;
	}
}
/**
* 起 Codex 额度快照的 5 分钟保温器：装载时 5 秒后首跑，之后每 5 分钟一次。
*
* 取数复用本仓既有的 `readQuota`（自带 60 秒节流、密钥在内存解析、超时）。
* 生命周期：返回的句柄必须挂在宿主的 `ctx.effect` 上，`dispose()` 时停拍。
*/
function startCodexQuotaRefresher(options = {}) {
	const fetchImpl = options.fetch ?? defaultCodexQuotaFetch;
	return startQuotaSnapshotRefresher({
		slug: QUOTA_SLUG,
		provider: QUOTA_PROVIDER,
		source: QUOTA_SOURCE,
		everyMs: options.everyMs ?? DEFAULT_QUOTA_REFRESH_MS,
		initialDelayMs: options.initialDelayMs ?? DEFAULT_QUOTA_INITIAL_DELAY_MS,
		...options.home === void 0 ? {} : { home: options.home },
		...options.warn === void 0 ? {} : { warn: options.warn },
		fetch: async () => {
			try {
				return await fetchImpl();
			} catch (error) {
				return {
					ok: false,
					stale: false,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		},
		toSnapshot: (raw) => toQuotaSnapshot(raw)
	});
}
/** 生产取数器：复用本仓的取数实现，自带超时与密钥解析。 */
const defaultCodexQuotaFetch = () => readQuota();

//#endregion
//#region src/codex/quota.ts
const name = "acp-codex-quota";
const inject = ["webServer", "connection"];
const REFRESH_MS = 6e4;
/** 官方拒绝凭据（刷新后仍 401）时的那句：设置页的「检查授权」靠它判定登录已过期。 */
const AUTH_EXPIRED_ERROR = "Codex 登录已过期，请重新登录";
let owner;
/** 当前这份状态对应的 access_token：换了（终端重新登录、刷新、推理路径刷过）就当换了凭据，旧结论作废。 */
let token;
let snapshot;
let lastAttempt = -Infinity;
let refreshError;
let pending;
let generation = 0;
function selectAccount(account, accessToken) {
	if (owner === account && (accessToken === void 0 || token === void 0 || accessToken === token)) {
		if (accessToken !== void 0) token = accessToken;
		return;
	}
	owner = account;
	token = accessToken;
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
/** Retain the last official snapshot; callers use readQuota metadata to show freshness. */
function getQuota() {
	return snapshot?.quota;
}
async function readQuota() {
	const credential = await loadCredential();
	selectAccount(credential?.accountId, credential?.accessToken);
	if (!credential) return {
		ok: false,
		stale: false,
		error: "未登录 Codex"
	};
	if (!pending && Date.now() - lastAttempt >= REFRESH_MS) {
		lastAttempt = Date.now();
		const epoch = generation, startedAt = lastAttempt;
		const task = (async () => {
			try {
				let response = await fetchUsage(credential);
				if (response.status === 401) {
					const latest = await loadCredential();
					let renewed;
					if (latest !== void 0 && latest.accessToken !== credential.accessToken) renewed = latest;
					else try {
						renewed = await refreshCredential(credential);
					} catch {
						renewed = void 0;
					}
					if (epoch !== generation) return;
					if (renewed !== void 0) response = await fetchUsage(renewed);
				}
				if (epoch !== generation) return;
				if (!response.ok) {
					if (response.status === 401 || response.status === 403) snapshot = void 0;
					throw new Error(response.status === 401 ? AUTH_EXPIRED_ERROR : `官方额度读取失败（HTTP ${response.status}）`);
				}
				const quota = parseUsageQuota(await response.json());
				if (epoch !== generation) return;
				if (!quota) throw new Error("官方未返回可识别的额度数据");
				if (!snapshot || snapshot.updatedAt <= startedAt) snapshot = {
					quota,
					updatedAt: Date.now(),
					source: "official-usage"
				};
				refreshError = void 0;
			} catch (error) {
				if (epoch === generation) refreshError = error instanceof Error && (error.message.startsWith("官方") || error.message.startsWith("Codex 登录")) ? error.message : "官方额度暂时无法读取，请稍后重试";
			}
		})();
		pending = task;
		task.finally(() => {
			if (pending === task) pending = void 0;
		}).catch(() => {});
	}
	await pending;
	if (credential.accountId !== owner) return {
		ok: false,
		stale: true,
		error: "账号已切换，等待刷新"
	};
	const now = Date.now(), q = snapshot?.quota;
	const expiredWindow = [q?.primaryResetAt, q?.secondaryResetAt].some((at) => at !== void 0 && at * 1e3 <= now);
	return {
		ok: snapshot !== void 0,
		...snapshot ? { snapshot } : {},
		stale: snapshot !== void 0 && (refreshError !== void 0 || now - snapshot.updatedAt > 5 * REFRESH_MS || expiredWindow),
		...refreshError ? { error: refreshError } : {}
	};
}
function fetchUsage(credential) {
	return fetch(CODEX_USAGE_URL, {
		headers: {
			...buildHeaders(credential),
			Accept: "application/json"
		},
		signal: AbortSignal.timeout(1e4)
	});
}
/**
* 额度读取对登录态的结论：凭据在、刷新后官方仍拒绝 → 返回那句「登录已过期」；
* 其余情况（正常、未登录、网络失败、账号切换中）→ undefined。设置页的「检查授权」据此判定。
*/
function authExpiredError(reply) {
	return reply.error === AUTH_EXPIRED_ERROR ? reply.error : void 0;
}
function apply(ctx) {
	ctx.effect(() => ctx.webServer.register({
		kind: "exact",
		path: "/acp-codex/quota",
		async handler(req, res, peer) {
			try {
				const admission = peer !== void 0 ? { peer } : ctx.connection.admit(req);
				if ("rejection" in admission) {
					res.writeHead(admission.rejection);
					res.end("unauthorized");
					return;
				}
				const result = await readQuota();
				writeCodexQuotaSnapshot(toQuotaSnapshot(result));
				res.writeHead(200, {
					"Content-Type": "application/json; charset=utf-8",
					"Cache-Control": "no-store"
				});
				res.end(JSON.stringify(result));
			} catch {
				res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
				res.end(JSON.stringify({
					ok: false,
					stale: false,
					error: "额度服务暂不可用"
				}));
			}
		}
	}));
	const refresher = startCodexQuotaRefresher();
	ctx.effect(() => () => refresher.dispose(), "dsh-codex: snapshot refresher");
}

//#endregion
export { name as a, CODEX_RESPONSES_URL as c, refreshCredential as d, inject as i, buildHeaders as l, authExpiredError as n, readQuota as o, getQuota as r, updateQuota as s, apply as t, loadCredential as u };
//# sourceMappingURL=quota.js.map