/**
 * model-fallback — 主模型失败时自动回落到备用模型。
 *
 * 注册一个虚拟模型 `router/fallback`，它按链 `primary -> fallbacks...` 派发每个请求：
 *  - 用户新消息：从主模型开始
 *  - 工具续写 (continuation)：沿用上一轮成功的模型，保住 prompt cache
 *  - 自动重试 (retry)：同一模型失败 triesPerModel 次后切到下一个，一圈都试过则从头开始
 *  - direct（压缩摘要等）：优用主模型，无凭证时退回上一个成功模型
 *
 * 配置存于 <agent-dir>/model-fallback.json，用 `/fallback` 命令管理。
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	DEFAULT_CONFIG,
	normalizeConfig,
	modelKey,
	chainOf,
	adoptPrimary,
	modelSelectAction,
	shouldActivateOnStart,
	recordFailure,
	nextCandidateKey,
	type FallbackConfig,
} from "./fallback-core.ts";

type AnyModel = Model<Api>;

const PROVIDER = "router";
const ID = "fallback";
const FULL_ID = `${PROVIDER}/${ID}`;

const CONFIG_PATH = join(getAgentDir(), "model-fallback.json");

let cfg: FallbackConfig = { ...DEFAULT_CONFIG, fallbacks: [...DEFAULT_CONFIG.fallbacks] };
/** 会话级主模型覆盖（由 /model 选择产生），不写入全局配置 */
let sessionPrimary: string | undefined;
const SESSION_ENTRY_TYPE = "model-fallback";
/** session_start 时刷新的可选模型列表，供命令补全 */
let knownModelIds: string[] = [];
/** 防止 pi.setModel() 触发的 model_select 再次自动切换 */
let switchingToVirtual = false;
/** 底部状态栏中显示的当前物理模型 */
const STATUS_KEY = "model-fallback";
let lastRoutedKey: string | undefined;
let lastUi: ExtensionContext["ui"] | undefined;
/** 当前会话最近一次路由状态（失败计数） */
let routerAttempts: Record<string, number> = {};
/** Pi 自动重试是否已经介入过最近一轮运行 */
let sawAutoRetry = false;
/** 最近一次助手错误（用于在 Pi 不自动重试时主动回落） */
let runError: { failedKey: string; errorMessage: string } | undefined;
/** agent_before_settle 请求续写后，下一次 route 应立即采用的候选与计数 */
let pendingRecovery: { key: string; attempts: Record<string, number> } | undefined;

function formatStatus(model: string, virtual: boolean): string {
	return `Current model: ${model}${virtual ? " (fallback active)" : ""}`;
}

/** 根据当前会话模型刷新底部状态栏：虚拟模型显示实际路由/主模型，物理模型显示自身 */
function refreshStatus(ctx: ExtensionContext): void {
	lastUi = ctx.ui;
	if (!ctx.model) {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		return;
	}
	const virtual = isOurVirtualModel(ctx.model);
	const active = virtual ? (lastRoutedKey ?? effectiveConfig().primary) : modelKey(ctx.model);
	ctx.ui.setStatus(STATUS_KEY, formatStatus(active, virtual));
}

/** route() 决定实际请求模型后，立即把新模型名同步到底部状态栏 */
function updateStatusAfterRoute(key: string): void {
	lastRoutedKey = key;
	lastUi?.setStatus(STATUS_KEY, formatStatus(key, true));
}

async function loadConfig(): Promise<FallbackConfig> {
	try {
		cfg = normalizeConfig(JSON.parse(await readFile(CONFIG_PATH, "utf8")));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") {
			console.error(`[model-fallback] Failed to read ${CONFIG_PATH}, using default config: ${String(error)}`);
		}
		cfg = normalizeConfig(DEFAULT_CONFIG);
	}
	return cfg;
}

async function saveConfig(): Promise<void> {
	await writeFile(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
}

/** 当前会话生效的回落配置：仅在会话级覆盖存在时优先使用它 */
function effectiveConfig(): FallbackConfig {
	return sessionPrimary ? adoptPrimary(cfg, sessionPrimary) : cfg;
}

/** 从会话分支中恢复 /model 临时选择的主模型 */
function readSessionPrimary(ctx: ExtensionContext): string | undefined {
	const branch = ctx.sessionManager?.getBranch?.() ?? [];
	let found: string | undefined;
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== SESSION_ENTRY_TYPE) continue;
		const primary = (entry.data as { primary?: unknown } | undefined)?.primary;
		found = typeof primary === "string" && primary ? primary : undefined;
	}
	return found;
}

function setSessionPrimary(pi: ExtensionAPI, key: string | undefined): void {
	sessionPrimary = key;
	pi.appendEntry(SESSION_ENTRY_TYPE, key ? { primary: key } : {});
}

/** 把 "provider/model" 或唯一的裸 model id 解析成目录里的模型 */
function resolveModel(registry: ExtensionContext["modelRegistry"], spec: string): AnyModel | undefined {
	const trimmed = spec.trim();
	const slash = trimmed.indexOf("/");
	if (slash > 0) {
		return registry.find(trimmed.slice(0, slash), trimmed.slice(slash + 1));
	}
	const matches = registry.getAll().filter((m) => m.id === trimmed);
	if (matches.length === 1) return matches[0];
	const authed = matches.filter((m) => registry.hasConfiguredAuth(m));
	return authed.length === 1 ? authed[0] : undefined;
}

function describe(registry: ExtensionContext["modelRegistry"], spec: string): string {
	const model = resolveModel(registry, spec);
	if (!model) return `${spec} (not in model catalog)`;
	const auth = registry.hasConfiguredAuth(model) ? "available" : "no credentials";
	return `${modelKey(model)} (${auth})`;
}

function statusText(ctx: ExtensionContext): string {
	const registry = ctx.modelRegistry;
	const active = effectiveConfig();
	const lines = [`Fallback chain (triesPerModel=${cfg.triesPerModel})`];
	lines.push(`Auto-activate: ${cfg.autoActivate ? "ON" : "OFF"}`);
	lines.push(`  1. Primary   ${describe(registry, active.primary)}`);
	if (active.fallbacks.length === 0) lines.push("  Fallback   (none)");
	active.fallbacks.forEach((f, i) => lines.push(`  ${i + 2}. Fallback  ${describe(registry, f)}`));
	const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "(none)";
	const state = ctx.model ? (isOurVirtualModel(ctx.model) ? " (fallback active)" : " (fallback inactive)") : "";
	lines.push(`Current session model: ${current}${state}`);
	lines.push(`Config: ${CONFIG_PATH}`);
	return lines.join("\n");
}

interface RouterState {
	attempts: Record<string, number>;
}

/** 从当前会话模型是否就是我们注册的虚拟模型 */
const isOurVirtualModel = (model: { provider: string; id: string } | undefined) =>
	!!model && model.provider === PROVIDER && model.id === ID;

/** 解析并筛选可路由的物理候选模型，route() 与非重试错误回落共用 */
function resolveCandidates(
	registry: ExtensionContext["modelRegistry"],
	active: FallbackConfig,
	previousModel: AnyModel | undefined,
): AnyModel[] {
	const resolved = chainOf(active)
		.map((spec) => resolveModel(registry, spec))
		.filter((m): m is AnyModel => !!m);
	const usable = resolved.filter((m) => registry.hasConfiguredAuth(m));
	// 端口迁移友好：本机没有配置里的任何模型时，退回上一个成功模型或第一个可用模型
	return usable.length > 0
		? usable
		: resolved.length > 0
			? resolved
			: [previousModel, registry.getAvailable()[0]].filter((m): m is AnyModel => !!m);
}

async function maybeActivateVirtual(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	opts: { adoptPrimary: boolean; selectedModel?: AnyModel },
): Promise<boolean> {
	if (!cfg.autoActivate) return false;
	const target = opts.selectedModel ?? ctx.model;
	if (isOurVirtualModel(target)) return false;
	const virtual = ctx.modelRegistry.find(PROVIDER, ID);
	if (!virtual) {
		ctx.ui.notify("model-fallback: virtual model is not registered; cannot auto-enable fallback", "warning");
		return false;
	}
	if (opts.adoptPrimary && target) {
		lastRoutedKey = undefined;
		setSessionPrimary(pi, modelKey(target));
	}
	const level = pi.getThinkingLevel();
	let ok = false;
	switchingToVirtual = true;
	try {
		ok = await pi.setModel(virtual);
	} finally {
		switchingToVirtual = false;
	}
	if (!ok) {
		ctx.ui.notify("Failed to switch to router/fallback (missing credentials or virtual model not registered)", "error");
		return false;
	}
	if (pi.getThinkingLevel() !== level) pi.setThinkingLevel(level);
	refreshStatus(ctx);
	return true;
}

/** 保持原文件风格：单行文件继续单行，多行文件用 2 空格缩进 */
function formatJson(value: unknown, original: string): string {
	const compact = !original.includes("\n");
	if (compact) return JSON.stringify(value);
	return `${JSON.stringify(value, null, 2)}\n`;
}

async function applyAsDefault(): Promise<string> {
	const settingsPath = join(getAgentDir(), "settings.json");
	const raw = await readFile(settingsPath, "utf8");
	const settings = JSON.parse(raw) as Record<string, unknown>;
	await writeFile(`${settingsPath}.bak-model-fallback`, raw, "utf8");
	settings.defaultProvider = PROVIDER;
	settings.defaultModel = ID;
	const enabled = settings.enabledModels;
	if (Array.isArray(enabled) && enabled.length > 0 && !enabled.includes(FULL_ID)) {
		enabled.push(FULL_ID);
	}
	await writeFile(settingsPath, formatJson(settings, raw), "utf8");
	return `Default model for new sessions set to ${FULL_ID} (previous settings.json backed up to settings.json.bak-model-fallback; restart pi to apply)`;
}

function availableModelIds(ctx: ExtensionContext): string[] {
	return ctx.modelRegistry.getAvailable().map(modelKey).sort();
}

async function setPrimaryInConfig(pi: ExtensionAPI, ctx: ExtensionContext, key: string): Promise<void> {
	cfg.primary = key;
	cfg.fallbacks = cfg.fallbacks.filter((f) => f !== key);
	lastRoutedKey = undefined;
	if (sessionPrimary) setSessionPrimary(pi, undefined);
	await saveConfig();
	refreshStatus(ctx);
	ctx.ui.notify(`Primary model set to ${cfg.primary}`, "info");
}

async function addFallbackToConfig(ctx: ExtensionContext, key: string): Promise<void> {
	cfg.fallbacks.push(key);
	await saveConfig();
	ctx.ui.notify(`Added fallback model ${key}`, "info");
}

async function removeFallbackFromConfig(ctx: ExtensionContext, key: string): Promise<boolean> {
	const before = cfg.fallbacks.length;
	cfg.fallbacks = cfg.fallbacks.filter((f) => f !== key);
	if (cfg.fallbacks.length === before) return false;
	await saveConfig();
	ctx.ui.notify(`Removed fallback model ${key}`, "info");
	return true;
}

async function useVirtualModel(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	const model = ctx.modelRegistry.find(PROVIDER, ID);
	if (!model) {
		ctx.ui.notify("Virtual model router/fallback is not registered", "error");
		return;
	}
	const ok = await pi.setModel(model);
	if (ok) lastRoutedKey = undefined;
	refreshStatus(ctx);
	ctx.ui.notify(ok ? `Current session switched to ${FULL_ID}` : `Failed to switch to ${FULL_ID} (missing credentials?)`, ok ? "info" : "error");
}

async function setAutoActivate(pi: ExtensionAPI, ctx: ExtensionContext, enabled: boolean): Promise<void> {
	cfg.autoActivate = enabled;
	await saveConfig();
	ctx.ui.notify(`Auto-activate ${enabled ? "enabled" : "disabled"}`, "info");
	if (enabled && !isOurVirtualModel(ctx.model)) {
		await maybeActivateVirtual(pi, ctx, { adoptPrimary: false });
	}
	refreshStatus(ctx);
}

const MENU_STATUS = "Status";
const MENU_PRIMARY = "Set primary model…";
const MENU_ADD = "Add fallback model…";
const MENU_REMOVE = "Remove fallback model…";
const MENU_TRIES = "Set retries per model…";
const MENU_USE = "Use router/fallback in this session";
const MENU_DEFAULT = "Set as default for new sessions";
const MENU_RESET = "Reset to defaults";
const MENU_CLOSE = "Close";

function menuAutoLabel(): string {
	return `Auto-activate: ${cfg.autoActivate ? "ON" : "OFF"}`;
}

function menuOptions(): string[] {
	return [
		MENU_STATUS,
		MENU_PRIMARY,
		MENU_ADD,
		MENU_REMOVE,
		MENU_TRIES,
		menuAutoLabel(),
		MENU_USE,
		MENU_DEFAULT,
		MENU_RESET,
		MENU_CLOSE,
	];
}

/** `/fallback` 无参数时的交互主菜单；所有操作复用子命令的底层逻辑 */
async function runFallbackMenu(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
	while (true) {
		const choice = await ctx.ui.select(`Fallback settings — ${menuAutoLabel()}`, menuOptions());
		if (!choice || choice === MENU_CLOSE) return;

		switch (choice) {
			case MENU_STATUS:
				ctx.ui.notify(statusText(ctx), "info");
				continue;

			case MENU_PRIMARY: {
				const choices = availableModelIds(ctx);
				if (choices.length === 0) {
					ctx.ui.notify("No models with configured credentials are available", "error");
					continue;
				}
				const picked = await ctx.ui.select(`Select primary model (current: ${effectiveConfig().primary})`, choices);
				if (!picked) continue;
				await setPrimaryInConfig(pi, ctx, picked);
				continue;
			}

			case MENU_ADD: {
				const active = effectiveConfig();
				const choices = availableModelIds(ctx).filter(
					(id) => id !== active.primary && !active.fallbacks.includes(id),
				);
				if (choices.length === 0) {
					ctx.ui.notify("No other models with configured credentials are available to add", "warning");
					continue;
				}
				const picked = await ctx.ui.select("Select a fallback model to add", choices);
				if (!picked) continue;
				await addFallbackToConfig(ctx, picked);
				continue;
			}

			case MENU_REMOVE: {
				if (cfg.fallbacks.length === 0) {
					ctx.ui.notify("No fallback models to remove", "info");
					continue;
				}
				const picked = await ctx.ui.select("Select a fallback model to remove", [...cfg.fallbacks]);
				if (!picked) continue;
				await removeFallbackFromConfig(ctx, picked);
				continue;
			}

			case MENU_TRIES: {
				const value = await ctx.ui.input("Retries per model (integer >= 1)", String(cfg.triesPerModel));
				if (value === undefined) continue;
				const trimmed = value.trim();
				const parsed = Number(trimmed);
				if (!trimmed || !Number.isInteger(parsed) || parsed < 1) {
					ctx.ui.notify("Retries per model must be an integer >= 1", "warning");
					continue;
				}
				cfg.triesPerModel = parsed;
				await saveConfig();
				ctx.ui.notify(`Retry limit per model: ${cfg.triesPerModel}; moving to the next model after that`, "info");
				continue;
			}

			case "Auto-activate: ON":
			case "Auto-activate: OFF":
				await setAutoActivate(pi, ctx, !cfg.autoActivate);
				continue;

			case MENU_USE:
				await useVirtualModel(pi, ctx);
				continue;

			case MENU_DEFAULT: {
				const ok = await ctx.ui.confirm(
					"Set default model",
					`Set ${FULL_ID} as the default model for new sessions? Previous settings.json will be backed up.`,
				);
				if (!ok) continue;
				try {
					ctx.ui.notify(await applyAsDefault(), "info");
				} catch (error) {
					ctx.ui.notify(`Failed to write settings.json: ${String(error)}`, "error");
				}
				continue;
			}

			case MENU_RESET: {
				const ok = await ctx.ui.confirm(
					"Reset fallback settings",
					"Restore the default fallback chain and retry settings?",
				);
				if (!ok) continue;
				cfg = normalizeConfig(DEFAULT_CONFIG);
				lastRoutedKey = undefined;
				if (sessionPrimary) setSessionPrimary(pi, undefined);
				await saveConfig();
				refreshStatus(ctx);
				ctx.ui.notify(`Default fallback chain restored:\n${statusText(ctx)}`, "info");
				continue;
			}
		}
	}
}

export default async function (pi: ExtensionAPI) {
	await loadConfig();

	pi.registerVirtualModel<RouterState>({
		provider: PROVIDER,
		id: ID,
		name: "Fallback chain",
		thinkingLevels: ["off", "minimal", "low", "medium", "high"] as ModelThinkingLevel[],
		route(request, ctx) {
			const registry = ctx.modelRegistry;
			const active = effectiveConfig();
			const candidates = resolveCandidates(registry, active, request.previous?.model);
			const primary = candidates[0];
			const previous = request.previous?.model;

			if (request.reason !== "direct") {
				routerAttempts = { ...(request.state?.attempts ?? {}) };
			}

			const pick = (model: AnyModel | undefined, state?: RouterState) => {
				if (!model) throw new Error("No available models: check /fallback configuration and provider credentials");
				updateStatusAfterRoute(modelKey(model));
				return { model, thinkingLevel: request.thinkingLevel, ...(state ? { state } : {}) };
			};

			// 上一轮因非自动重试错误结束，agent_before_settle 已请求续写：直接切到选定候选
			if (request.reason !== "direct" && pendingRecovery) {
				const recovery = pendingRecovery;
				pendingRecovery = undefined;
				const target = candidates.find((m) => modelKey(m) === recovery.key);
				if (target) {
					routerAttempts = { ...recovery.attempts };
					sawAutoRetry = false;
					return pick(target, { attempts: routerAttempts });
				}
			}

			// 新一轮用户消息：清空计数，从主模型开始
			if (request.reason === "user") {
				pendingRecovery = undefined;
				sawAutoRetry = false;
				runError = undefined;
				routerAttempts = {};
				return pick(primary, { attempts: {} });
			}

			// 压缩摘要等非对话请求：不计状态
			if (request.reason === "direct") {
				return pick(primary ?? previous);
			}

			// 工具续写：沿用上一轮成功模型，保住 prompt cache
			if (request.reason === "continuation") {
				return pick(previous ?? primary, { attempts: { ...(request.state?.attempts ?? {}) } });
			}

			// 自动重试：由 Pi 自身重试机制驱动，累加失败计数并切换候选
			sawAutoRetry = true;
			const attempts = recordFailure(routerAttempts, request.failed ? modelKey(request.failed.model) : undefined);
			const nextKey = nextCandidateKey(candidates.map(modelKey), attempts, active.triesPerModel);
			const next = nextKey ? candidates.find((m) => modelKey(m) === nextKey) : undefined;
			if (next) {
				routerAttempts = attempts;
				return pick(next, { attempts });
			}
			// 一轮都试过了：重置计数，再从头来
			routerAttempts = {};
			return pick(primary, { attempts: {} });
		},
	});

	pi.on("message_end", async (event, ctx) => {
		const message = event.message as {
			role?: string;
			provider?: string;
			model?: string;
			stopReason?: string;
			errorMessage?: string;
		};
		if (message?.role !== "assistant") return;
		if (message.stopReason === "error") {
			const key = `${message.provider}/${message.model}`;
			if (isOurVirtualModel(ctx.model) && (!lastRoutedKey || lastRoutedKey === key)) {
				runError = { failedKey: key, errorMessage: message.errorMessage ?? "" };
			}
			return;
		}
		if (message.stopReason) runError = undefined;
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		const autoRetried = sawAutoRetry;
		sawAutoRetry = false;
		const failure = runError;
		runError = undefined;
		// Pi 的自动重试路径已经处理过本轮失败；由自动重试内的 route 决定回落
		if (autoRetried || !failure) return;
		if (!isOurVirtualModel(ctx.model)) return;
		if (event.outcome && event.outcome !== "error") return;

		const active = effectiveConfig();
		const registry = ctx.modelRegistry;
		const previousFailed = resolveModel(registry, failure.failedKey);
		const candidates = resolveCandidates(registry, active, previousFailed);
		if (candidates.length === 0) return;
		const attempts = recordFailure(routerAttempts, failure.failedKey);
		const nextKey = nextCandidateKey(candidates.map(modelKey), attempts, active.triesPerModel);
		routerAttempts = attempts;
		if (!nextKey) {
			const detail = failure.errorMessage ? `: ${failure.errorMessage}` : "";
			ctx.ui.notify(`All fallback models failed (last: ${failure.failedKey}${detail})`, "error");
			return;
		}
		const target = candidates.find((m) => modelKey(m) === nextKey);
		if (!target) return;
		pendingRecovery = { key: nextKey, attempts };
		ctx.ui.notify(
			nextKey === failure.failedKey
				? `Model ${failure.failedKey} failed; retrying (${attempts[nextKey]}/${active.triesPerModel})`
				: `Model ${failure.failedKey} failed; falling back to ${nextKey}`,
			"warning",
		);
		return {
			entries: [
				...(event.entries ?? []),
				{
					type: "custom_message" as const,
					customType: "model-fallback-retry",
					content: "The previous model request failed. Continue and answer the most recent user request.",
					display: false,
				},
			],
			continue: true,
		};
	});

	pi.on("agent_settled", async () => {
		sawAutoRetry = false;
		runError = undefined;
		pendingRecovery = undefined;
	});

	pi.on("session_start", async (_event, ctx) => {
		await loadConfig();
		sessionPrimary = readSessionPrimary(ctx);
		lastRoutedKey = undefined;
		routerAttempts = {};
		sawAutoRetry = false;
		runError = undefined;
		pendingRecovery = undefined;
		knownModelIds = ctx.modelRegistry
			.getAvailable()
			.map((m) => modelKey(m))
			.sort();
		if (isOurVirtualModel(ctx.model) && !ctx.modelRegistry.find(PROVIDER, ID)) {
			ctx.ui.notify("model-fallback: virtual model failed to register", "warning");
		}
		const currentKey = ctx.model ? modelKey(ctx.model) : undefined;
		if (shouldActivateOnStart(cfg.autoActivate, currentKey, FULL_ID)) {
			// 以 Pi 起始物理模型（settings.json 默认模型或 --model）作为本会话主模型，不写全局配置
			await maybeActivateVirtual(pi, ctx, { adoptPrimary: true, selectedModel: ctx.model });
		}
		refreshStatus(ctx);
	});

	pi.on("model_select", async (event, ctx) => {
		const action = modelSelectAction({
			autoActivate: cfg.autoActivate,
			switchingToVirtual,
			selectedKey: modelKey(event.model),
			virtualKey: FULL_ID,
			source: event.source,
		});
		if (action === "adopt-and-activate") {
			await maybeActivateVirtual(pi, ctx, { adoptPrimary: true, selectedModel: event.model });
			refreshStatus(ctx);
			return;
		}
		if (event.source === "cycle" && cfg.autoActivate && !isOurVirtualModel(event.model)) {
			ctx.ui.notify("Current model is a physical model and fallback is inactive; run /fallback use to re-enable", "info");
		}
		refreshStatus(ctx);
	});

	pi.registerCommand("fallback", {
		description:
			"Configure fallback: /fallback opens menu; subcommands: status / primary <m> / add <m> / rm <m> / tries <n> / pick / use / default / auto [on|off] / reset",
		getArgumentCompletions: (prefix: string) => {
			const subcommands = [
				"status",
				"primary",
				"add",
				"rm",
				"tries",
				"pick",
				"use",
				"default",
				"auto",
				"reset",
			];
			const head = prefix.trimEnd();
			if (head.startsWith("auto ")) {
				const query = head.slice(5).trim();
				const items = ["on", "off"]
					.filter((value) => value.startsWith(query))
					.map((value) => ({ value: `auto ${value}`, label: value }));
				return items.length > 0 ? items : null;
			}
			if (head.includes(" ")) {
				const items = knownModelIds
					.filter((id) => id.startsWith(head.slice(head.indexOf(" ") + 1).trim()))
					.map((id) => ({ value: id, label: id }));
				return items.length > 0 ? items : null;
			}
			if (head === "rm" || head === "primary" || head === "add") {
				const items = knownModelIds.map((id) => ({ value: `${head} ${id}`, label: id }));
				return [{ value: `${head} `, label: head }, ...items];
			}
			const items = subcommands.filter((s) => s.startsWith(head)).map((s) => ({ value: s, label: s }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
		await loadConfig();
		sessionPrimary = readSessionPrimary(ctx);
			refreshStatus(ctx);
			const input = args.trim();
			if (!input) {
				if (ctx.hasUI) {
					await runFallbackMenu(pi, ctx);
				} else {
					ctx.ui.notify(statusText(ctx), "info");
				}
				return;
			}
			const [sub = "status", ...rest] = input.split(/\s+/);
			const spec = rest.join(" ").trim();

			switch (sub) {
				case "status":
					ctx.ui.notify(statusText(ctx), "info");
					return;

				case "primary":
				case "set": {
					if (!spec) {
						ctx.ui.notify(`Usage: /fallback primary <provider/model>\nCurrent: ${cfg.primary}`, "warning");
						return;
					}
					const model = resolveModel(ctx.modelRegistry, spec);
					if (!model) {
						ctx.ui.notify(`Model ${spec} not found; run /fallback status to see current configuration`, "error");
						return;
					}
					await setPrimaryInConfig(pi, ctx, modelKey(model));
					return;
				}

				case "add":
				case "fallback": {
					if (!spec) {
						ctx.ui.notify("Usage: /fallback add <provider/model>", "warning");
						return;
					}
					const model = resolveModel(ctx.modelRegistry, spec);
					if (!model) {
						ctx.ui.notify(`Model ${spec} not found`, "error");
						return;
					}
					const key = modelKey(model);
					const active = effectiveConfig();
					if (key === active.primary || active.fallbacks.includes(key)) {
						ctx.ui.notify(`${key} is already in the fallback chain`, "info");
						return;
					}
					await addFallbackToConfig(ctx, key);
					return;
				}

				case "rm":
				case "remove": {
					if (!spec) {
						ctx.ui.notify("Usage: /fallback rm <provider/model>", "warning");
						return;
					}
					const model = resolveModel(ctx.modelRegistry, spec);
					const key = model ? modelKey(model) : spec;
					if (!(await removeFallbackFromConfig(ctx, key))) {
						ctx.ui.notify(`${key} is not in the fallback list`, "warning");
						return;
					}
					return;
				}

				case "tries": {
					const value = Number(spec);
					if (!Number.isFinite(value) || value < 1) {
						ctx.ui.notify(`Usage: /fallback tries <count>=1\nCurrent: ${cfg.triesPerModel}`, "warning");
						return;
					}
					cfg.triesPerModel = Math.floor(value);
					await saveConfig();
					ctx.ui.notify(`Retry limit per model: ${cfg.triesPerModel}; moving to the next model after that`, "info");
					return;
				}

				case "pick": {
					const target = rest[0] === "add" || rest[0] === "fallback" ? "add" : "primary";
					const choices = ctx.modelRegistry
						.getAvailable()
						.map(modelKey)
						.sort();
					if (choices.length === 0) {
						ctx.ui.notify("No models with configured credentials are available", "error");
						return;
					}
					const picked = await ctx.ui.select(
						target === "add" ? "Select a fallback model to add" : "Select primary model",
						choices,
					);
					if (!picked) return;
					if (target === "add") {
						const active = effectiveConfig();
						if (picked !== active.primary && !active.fallbacks.includes(picked)) cfg.fallbacks.push(picked);
					} else {
						cfg.primary = picked;
						cfg.fallbacks = cfg.fallbacks.filter((f) => f !== picked);
						lastRoutedKey = undefined;
						if (sessionPrimary) setSessionPrimary(pi, undefined);
					}
					await saveConfig();
					refreshStatus(ctx);
					ctx.ui.notify(`Fallback chain updated:\n${statusText(ctx)}`, "info");
					return;
				}

				case "use":
					await useVirtualModel(pi, ctx);
					return;

				case "default": {
					try {
						ctx.ui.notify(await applyAsDefault(), "info");
					} catch (error) {
						ctx.ui.notify(`Failed to write settings.json: ${String(error)}`, "error");
					}
					return;
				}

				case "auto": {
					if (!spec) {
						ctx.ui.notify(`Auto-activate: ${cfg.autoActivate ? "ON" : "OFF"}`, "info");
						return;
					}
					const mode = spec.toLowerCase();
					if (mode !== "on" && mode !== "off") {
						ctx.ui.notify("Usage: /fallback auto [on|off]", "warning");
						return;
					}
					await setAutoActivate(pi, ctx, mode === "on");
					return;
				}

				case "reset": {
					cfg = normalizeConfig(DEFAULT_CONFIG);
					lastRoutedKey = undefined;
					if (sessionPrimary) setSessionPrimary(pi, undefined);
					await saveConfig();
					refreshStatus(ctx);
					ctx.ui.notify(`Default fallback chain restored:\n${statusText(ctx)}`, "info");
					return;
				}

				default:
					ctx.ui.notify(
						`Unknown subcommand ${sub}. Available: status / primary / add / rm / tries / pick / use / default / auto / reset`,
						"warning",
					);
			}
		},
	});
}
