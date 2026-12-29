export interface FallbackConfig {
	/** 主模型，形如 "provider/model-id" */
	primary: string;
	/** 备用模型，按顺序回落 */
	fallbacks: string[];
	/** 同一模型最多尝试几次后才换下一个（1 = 首次失败就换） */
	triesPerModel: number;
	/** 选择物理模型时是否自动切换到 router/fallback */
	autoActivate: boolean;
}

export const DEFAULT_CONFIG: FallbackConfig = {
	primary: "opencode-go/deepseek-v4.1-flash",
	fallbacks: ["zai-coding-cn/glm-5.3-flash"],
	triesPerModel: 1,
	autoActivate: true,
};

export function normalizeConfig(raw: unknown): FallbackConfig {
	const input = (raw ?? {}) as Partial<FallbackConfig>;
	const fallbacks = Array.isArray(input.fallbacks)
		? input.fallbacks.filter((x): x is string => typeof x === "string" && x.length > 0)
		: [...DEFAULT_CONFIG.fallbacks];
	const tries = Number(input.triesPerModel);
	return {
		primary: typeof input.primary === "string" && input.primary ? input.primary : DEFAULT_CONFIG.primary,
		fallbacks,
		triesPerModel: Number.isFinite(tries) && tries >= 1 ? Math.floor(tries) : DEFAULT_CONFIG.triesPerModel,
		autoActivate: typeof input.autoActivate === "boolean" ? input.autoActivate : DEFAULT_CONFIG.autoActivate,
	};
}

export const modelKey = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

export function chainOf(config: FallbackConfig): string[] {
	const out: string[] = [];
	if (config.primary) out.push(config.primary);
	for (const f of config.fallbacks) if (f && !out.includes(f)) out.push(f);
	return out;
}

export function adoptPrimary(config: FallbackConfig, key: string): FallbackConfig {
	// 会话级主模型取代原 primary 时，把原 primary 保留在备用链末尾，避免它被丢掉。
	const fallbacks = config.fallbacks.filter((f) => f !== key);
	if (config.primary && config.primary !== key && !fallbacks.includes(config.primary)) {
		fallbacks.push(config.primary);
	}
	return {
		...config,
		primary: key,
		fallbacks,
	};
}

/** 记录一次失败：把 failedKey 的尝试次数加一并返回新的计数表（不修改入参）。 */
export function recordFailure(
	attempts: Record<string, number> | undefined,
	failedKey: string | undefined,
): Record<string, number> {
	const next = { ...(attempts ?? {}) };
	if (failedKey) next[failedKey] = (next[failedKey] ?? 0) + 1;
	return next;
}

/** 按顺序找第一个失败次数还没达到 triesPerModel 的候选模型。 */
export function nextCandidateKey(
	chain: readonly string[],
	attempts: Record<string, number>,
	triesPerModel: number,
): string | undefined {
	return chain.find((key) => (attempts[key] ?? 0) < triesPerModel);
}

export type ModelSelectAction = "none" | "adopt-and-activate";

export function modelSelectAction(input: {
	autoActivate: boolean;
	switchingToVirtual: boolean;
	selectedKey: string;
	virtualKey: string;
	source: "set" | "cycle";
}): ModelSelectAction {
	if (
		!input.autoActivate ||
		input.switchingToVirtual ||
		input.selectedKey === input.virtualKey ||
		input.source === "cycle"
	) {
		return "none";
	}
	return "adopt-and-activate";
}

export function shouldActivateOnStart(
	autoActivate: boolean,
	currentKey: string | undefined,
	virtualKey: string,
): boolean {
	return autoActivate && !!currentKey && currentKey !== virtualKey;
}
