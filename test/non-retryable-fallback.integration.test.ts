import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@earendil-works/pi-coding-agent") {
			return { url: new URL("./pi-stub.ts", import.meta.url).href, shortCircuit: true };
		}
		return nextResolve(specifier, context);
	},
});

type AnyModel = { provider: string; id: string };

test("non-retryable error falls back via agent_before_settle and stops when chain is exhausted", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-model-fallback-nonretry-"));
	process.env.PI_MODEL_FALLBACK_TEST_DIR = dir;
	const configPath = join(dir, "model-fallback.json");
	await writeFile(
		configPath,
		`${JSON.stringify(
			{ primary: "p/bad", fallbacks: ["p/good"], triesPerModel: 1, autoActivate: true },
			null,
			2,
		)}\n`,
		"utf8",
	);

	const bad = { provider: "p", id: "bad" };
	const good = { provider: "p", id: "good" };
	const newModel = { provider: "p", id: "new" };
	const virtual = { provider: "router", id: "fallback" };
	const available = [bad, good, newModel];

	let currentModel: AnyModel = virtual;
	const handlers = new Map<string, (event: any, ctx: any) => Promise<any>>();
	const commands = new Map<string, any>();
	let virtualConfig: any;
	const notifications: Array<{ message: string; level: string }> = [];
	let sessionEntries: any[] = [];

	const ctx: any = {
		hasUI: true,
		sessionManager: {
			getBranch() {
				return sessionEntries;
			},
		},
		get model() {
			return currentModel;
		},
		modelRegistry: {
			find(provider: string, id: string) {
				if (provider === "router" && id === "fallback") return virtual;
				return available.find((m) => m.provider === provider && m.id === id);
			},
			getAvailable() {
				return available;
			},
			hasConfiguredAuth() {
				return true;
			},
		},
		ui: {
			notify(message: string, level = "info") {
				notifications.push({ message, level });
			},
			setStatus() {},
		},
	};

	const pi: any = {
		registerVirtualModel(config: any) {
			virtualConfig = config;
		},
		on(event: string, handler: (event: any, ctx: any) => Promise<any>) {
			handlers.set(event, handler);
		},
		registerCommand(_name: string, command: any) {
			commands.set(_name, command);
		},
		getThinkingLevel() {
			return "medium";
		},
		setThinkingLevel() {},
		appendEntry(customType: string, data?: unknown) {
			sessionEntries.push({ type: "custom", customType, data });
		},
		async setModel(model: AnyModel) {
			const previousModel = currentModel;
			currentModel = model;
			await handlers.get("model_select")?.(
				{ type: "model_select", model, previousModel, source: "set" },
				ctx,
			);
			return true;
		},
	};

	try {
		const extension = await import("../model-fallback.ts");
		await extension.default(pi);
		const route = (request: any) =>
			virtualConfig.route(
				{ thinkingLevel: "medium", ...request },
				{ modelRegistry: ctx.modelRegistry },
			);
		const keyOf = (result: any) => `${result.model.provider}/${result.model.id}`;

		const onMessageEnd = handlers.get("message_end");
		const onBeforeSettle = handlers.get("agent_before_settle");
		const onSettled = handlers.get("agent_settled");
		const onModelSelect = handlers.get("model_select");
		assert.ok(onMessageEnd && onBeforeSettle && onSettled && onModelSelect);

		// A 403-style error is not auto-retried by Pi: boundary requests one continuation on the next model.
		const first = route({ reason: "user" });
		assert.equal(keyOf(first), "p/bad");
		await onMessageEnd(
			{
				type: "message_end",
				message: { role: "assistant", provider: "p", model: "bad", stopReason: "error", errorMessage: "403 expired" },
			},
			ctx,
		);
		const boundary = await onBeforeSettle({ type: "agent_before_settle", outcome: "error", entries: [] }, ctx);
		assert.equal(boundary?.continue, true);
		assert.equal(boundary?.entries?.length, 1);
		assert.equal(boundary.entries[0].type, "custom_message");
		assert.equal(boundary.entries[0].customType, "model-fallback-retry");
		assert.equal(boundary.entries[0].display, false);
		assert.ok(notifications.at(-1)?.message.includes("falling back to p/good"));

		const recovered = route({ reason: "continuation", state: { attempts: {} } });
		assert.equal(keyOf(recovered), "p/good");
		assert.deepEqual(recovered.state, { attempts: { "p/bad": 1 } });

		// Success clears the error and does not request another continuation.
		await onMessageEnd(
			{ type: "message_end", message: { role: "assistant", provider: "p", model: "good", stopReason: "stop" } },
			ctx,
		);
		assert.equal(await onBeforeSettle({ type: "agent_before_settle", outcome: "completed", entries: [] }, ctx), undefined);

		// Chain exhausted: stop with an error notification instead of looping forever.
		route({ reason: "user" });
		await onMessageEnd(
			{ type: "message_end", message: { role: "assistant", provider: "p", model: "bad", stopReason: "error" } },
			ctx,
		);
		const secondBoundary = await onBeforeSettle({ type: "agent_before_settle", outcome: "error", entries: [] }, ctx);
		assert.equal(secondBoundary?.continue, true);
		const second = route({ reason: "continuation", state: { attempts: {} } });
		assert.equal(keyOf(second), "p/good");
		await onMessageEnd(
			{ type: "message_end", message: { role: "assistant", provider: "p", model: "good", stopReason: "error" } },
			ctx,
		);
		assert.equal(
			await onBeforeSettle({ type: "agent_before_settle", outcome: "error", entries: [] }, ctx),
			undefined,
		);
		assert.ok(notifications.at(-1)?.message.includes("All fallback models failed"));
		assert.equal(notifications.at(-1)?.level, "error");

		// Pi auto-retry path: do not add an extra synthetic continuation on top of it.
		route({ reason: "user" });
		const retried = route({ reason: "retry", failed: { model: bad }, state: { attempts: {} } });
		assert.equal(keyOf(retried), "p/good");
		await onMessageEnd(
			{ type: "message_end", message: { role: "assistant", provider: "p", model: "good", stopReason: "error" } },
			ctx,
		);
		assert.equal(
			await onBeforeSettle({ type: "agent_before_settle", outcome: "error", entries: [] }, ctx),
			undefined,
		);
		await onSettled({ type: "agent_settled", aborted: false }, ctx);

		// /model selecting an existing fallback keeps the configured primary in the session chain.
		await onModelSelect(
			{ type: "model_select", model: good, previousModel: virtual, source: "set" },
			ctx,
		);
		const adopted = route({ reason: "user" });
		assert.equal(keyOf(adopted), "p/good");
		const adoptedRetry = route({ reason: "retry", failed: { model: good }, state: { attempts: {} } });
		assert.equal(keyOf(adoptedRetry), "p/bad");
	} finally {
		delete process.env.PI_MODEL_FALLBACK_TEST_DIR;
		await rm(dir, { recursive: true, force: true });
	}
});
