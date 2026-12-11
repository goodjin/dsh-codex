import { a as applySelection, d as markSelectionSettled, g as selectionFilePath, i as refreshCodexModels, l as isSelectionSettled, n as setReconcileRegistration, o as currentHidden, r as codexModelStream, s as currentSelection, u as loadSelection } from "./shared/reconcile.js";
import "./shared/quota.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Schema from "@deepseek-ai/schemastery";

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
//#region src/modelkit/model-row-adapter.ts
/**
* 造一个模型行适配器。
* @param options - 见 {@link ModelRowAdapterOptions}。
* @returns 宿主运行时消费的适配器。
*/
function modelRowAdapter(options) {
	const deps = options;
	const modelsFor = (presetId) => deps.runtimeModelsOf?.(presetId) ?? deps.declaredModels;
	const selectedFor = (presetId, models) => {
		const select = deps.selectModels;
		if (select === void 0) return models;
		let selected;
		try {
			selected = select(presetId, models);
		} catch (error) {
			console.warn(`model-kit: ${presetId} 读取模型勾选失败，按未勾选处理，发布全部模型: ${error instanceof Error ? error.message : String(error)}`);
			return models;
		}
		if (models.length > 0 && selected.length === 0) console.warn(`model-kit: ${presetId} 按勾选过滤后没有可发布的模型（全部不选，或勾选的模型都不在当前清单里）`);
		return selected;
	};
	/** 把一条模型清单变成宿主目录条目；清单发布与解析共用，保证两边宣告的能力一致。 */
	const catalogOf = (provider, models) => {
		const declaredEfforts = deps.efforts;
		if (deps.collapseEfforts === false) return models.map((model) => collapsedToCatalog(provider, {
			baseId: model.id,
			displayName: model.name,
			...model.description === void 0 ? {} : { description: model.description },
			efforts: void 0,
			...model.contextWindow === void 0 ? {} : { contextWindow: model.contextWindow }
		}, declaredEfforts));
		return collapseEffortModels(models).map((model) => collapsedToCatalog(provider, model, declaredEfforts));
	};
	const adapter = {
		providerInfo: (provider) => ({
			id: provider,
			name: deps.displayName
		}),
		listModels: async (provider) => {
			const presetId = presetOfRoute(provider);
			if (presetId === void 0) return [];
			await deps.ensureModels?.(presetId);
			return catalogOf(provider, selectedFor(presetId, modelsFor(presetId)));
		},
		resolveModel: async (provider, model) => {
			const presetId = presetOfRoute(provider);
			if (presetId === void 0) return {
				provider,
				id: model,
				name: model
			};
			await deps.ensureModels?.(presetId);
			return catalogOf(provider, modelsFor(presetId)).find((candidate) => candidate.id === model) ?? {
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
* 把启动链的断点写进 `~/.dsh/codex/diag.json`（覆盖写，只留最近一次）。
*
* 为什么需要它：这一行的启动链是静默的——读盘失败、拿不到宿主目录、注册没发生，
* 全都 `.catch(() => {})` 吞掉或只写 stderr，而桌面版 stderr 不落盘。2026-12-09
* 现场「勾着却整组不出现」查了四轮都拿不到直接证据，就是缺这个自报入口。文件里
* 只有阶段、勾选、发布条数与错误文本，不含任何凭据。
*/
function writeDiag(patch) {
	try {
		const path = join(dirname(selectionFilePath("codex")), "diag.json");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({
			at: (/* @__PURE__ */ new Date()).toISOString(),
			...patch
		}), "utf8");
	} catch {}
}
/**
* 把 Codex 这一行接进宿主的模型目录。
*/
function apply(ctx, config) {
	writeDiag({
		phase: "apply",
		presetId: config.presetId
	});
	const presets = { presets: { [config.presetId]: {
		agent: config.agent,
		...config.models === void 0 ? {} : { models: config.models }
	} } };
	const ledger = runtimeModels();
	const onRuntimeModels = (presetId, models) => {
		ledger.record(presetId, models);
	};
	const provider = providerRoute(config.presetId);
	let registryRef;
	let registration;
	let mounted = false;
	/**
	* 路由当前是不是「已撤空」状态（句柄还在、路由集合里没有本组）。
	*
	* 撤空用 `replace([])` 做，句柄不会因此消失；所以「已注册」不等于「路由在」。
	* 恢复勾选时必须靠这个标记把 `replace([provider])` 补回去——只凭
	* `registration === undefined` 判断，会把「撤空过」当成「注册着」，路由永远回不来。
	*/
	let retracted = false;
	/** 非空清单变更时补发一次目录变更事件：宿主靠它重载快照，否则旧目录缓存会继续展示。 */
	const publishModelsUpdated = () => {
		try {
			registryRef?.emit?.("llm/models-updated", provider);
		} catch {}
	};
	/**
	* 按当前生效的勾选协调注册（宿主行自己读盘决定撤空 / 注册）：显式空名单 → 撤空路由；
	* 未落定 → 不动作；其余 → 注册 / 保持路由。落定之前绝不据此决定注册，否则一次异步
	* 读盘会把用户主动收起的空名单又显示成全量。撤空与注册都只在状态真正变化时动作。
	* 经跨入口桥交给路由行：保存勾选 / 切换 hidden 后触发它重新协调一次。
	*/
	const reconcileRegistration = () => {
		if (!mounted) return;
		const selection = currentSelection();
		if (selection !== void 0 && selection.length === 0) {
			if (registration === void 0) return;
			if (retracted) return;
			registration.replace([]);
			retracted = true;
			return;
		}
		if (registration === void 0) {
			const handle = registryRef?.registerAdapter([provider], adapter);
			if (handle !== void 0) registration = handle;
			retracted = false;
			publishModelsUpdated();
			return;
		}
		if (retracted) {
			registration.replace([provider]);
			retracted = false;
			publishModelsUpdated();
		}
	};
	setReconcileRegistration(reconcileRegistration);
	/** 启动读盘跑完后调一次：放行注册，并按落定后的选择协调一次。 */
	const settleStartup = () => {
		markSelectionSettled();
		if (!isSelectionSettled()) return;
		const selection = currentSelection();
		if (selection !== void 0 && selection.length === 0) {
			if (registration === void 0) {
				const handle = registryRef?.registerAdapter([provider], adapter);
				if (handle !== void 0) registration = handle;
			}
			registration?.replace([]);
			retracted = registration !== void 0;
			return;
		}
		reconcileRegistration();
	};
	const adapter = modelRowAdapter({
		presetId: config.presetId,
		displayName: "Codex (Direct)",
		declaredModels: config.models ?? [],
		runtimeModelsOf: (presetId) => ledger.modelsOf(presetId),
		modelStream: codexModelStream(presets, { onRuntimeModels }),
		collapseEfforts: config.collapseEfforts,
		efforts: config.efforts,
		selectModels: (_presetId, models) => applySelection(models, currentSelection(), currentHidden())
	});
	const registry = registryOf(ctx);
	registryRef = registry;
	if (registry === void 0) {
		writeDiag({
			phase: "no-host-directory",
			presetId: config.presetId
		});
		process.stderr.write(`[codex] no host model directory; the ${config.presetId} row is registered but invisible to the picker\n`);
		return;
	}
	mounted = true;
	/** 启动链跑完后把「注册了没有、发布了哪些」落盘，供现场排查。 */
	const dumpPublished = async () => {
		let models;
		try {
			models = await adapter.listModels(provider);
		} catch (error) {
			models = `threw: ${error instanceof Error ? error.message : String(error)}`;
		}
		writeDiag({
			phase: "published",
			presetId: config.presetId,
			registered: registration !== void 0,
			selection: currentSelection() === void 0 ? null : currentSelection(),
			hidden: currentHidden(),
			models: Array.isArray(models) ? models.map((model) => model.id) : models
		});
	};
	loadSelection().then(() => settleStartup()).then(() => refreshCodexModels()).then(() => dumpPublished()).catch((error) => {
		writeDiag({
			phase: "chain-error",
			presetId: config.presetId,
			error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
			...error instanceof Error && typeof error.stack === "string" ? { stack: error.stack.split("\n").slice(0, 8) } : {}
		});
	});
}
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
	const register = llm.registerAdapter;
	const emit = llm.emit;
	if (typeof register !== "function") return void 0;
	const registry = llm;
	if (typeof emit === "function") return registry;
	return { registerAdapter: registry.registerAdapter.bind(registry) };
}

//#endregion
export { Config, apply, inject, name };
//# sourceMappingURL=entry.js.map