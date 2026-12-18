import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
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

test("auto-activation wiring: session_start, /model adopt, cycle, auto off/on", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-model-fallback-"));
	process.env.PI_MODEL_FALLBACK_TEST_DIR = dir;
	const configPath = join(dir, "model-fallback.json");
	const initialConfig = {
		primary: "p/primary",
		fallbacks: ["p/backup"],
		triesPerModel: 1,
		autoActivate: true,
	};
	await writeFile(configPath, `${JSON.stringify(initialConfig, null, 2)}\n`, "utf8");

	const physicalPrimary = { provider: "p", id: "primary" };
	const physicalBackup = { provider: "p", id: "backup" };
	const physicalNew = { provider: "p", id: "new" };
	const virtual = { provider: "router", id: "fallback" };
	const available = [physicalPrimary, physicalBackup, physicalNew];

	let currentModel: AnyModel | undefined = physicalBackup;
	const handlers = new Map<string, (event: any, ctx: any) => Promise<void>>();
	const commands = new Map<string, any>();
	let virtualRegistered = false;
	const setModelCalls: string[] = [];
	const notifications: Array<{ message: string; level: string }> = [];

	const ctx: any = {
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
		},
	};

	const pi: any = {
		registerVirtualModel() {
			virtualRegistered = true;
		},
		on(event: string, handler: (event: any, ctx: any) => Promise<void>) {
			handlers.set(event, handler);
		},
		registerCommand(_name: string, command: any) {
			commands.set(_name, command);
		},
		getThinkingLevel() {
			return "medium";
		},
		setThinkingLevel() {},
		async setModel(model: AnyModel) {
			setModelCalls.push(`${model.provider}/${model.id}`);
			const previousModel = currentModel;
			currentModel = model;
			await handlers.get("model_select")?.(
				{ type: "model_select", model, previousModel, source: "set" },
				ctx,
			);
			return true;
		},
	};

	const readConfig = async () => JSON.parse(await readFile(configPath, "utf8"));

	try {
		const extension = await import("../model-fallback.ts");
		await extension.default(pi);

		assert.equal(virtualRegistered, true);
		const command = commands.get("fallback");
		assert.ok(command);
		const onModelSelect = handlers.get("model_select");
		const onSessionStart = handlers.get("session_start");
		assert.ok(onModelSelect);
		assert.ok(onSessionStart);

		// session_start: physical model -> switch to virtual, but do not rewrite primary
		await onSessionStart({ type: "session_start", reason: "startup" }, ctx);
		assert.equal(currentModel, virtual);
		assert.equal((await readConfig()).primary, "p/primary");

		// /model selecting a physical model -> adopt as primary and switch back once
		currentModel = physicalNew;
		const callsBefore = setModelCalls.length;
		await onModelSelect(
			{ type: "model_select", model: physicalNew, previousModel: physicalBackup, source: "set" },
			ctx,
		);
		assert.equal(currentModel, virtual);
		assert.equal(setModelCalls.length, callsBefore + 1);
		const adopted = await readConfig();
		assert.equal(adopted.primary, "p/new");
		assert.deepEqual(adopted.fallbacks, ["p/backup"]);

		// Ctrl+P cycle -> stay on physical model, no switch
		currentModel = physicalPrimary;
		const callsBeforeCycle = setModelCalls.length;
		await onModelSelect(
			{ type: "model_select", model: physicalPrimary, previousModel: virtual, source: "cycle" },
			ctx,
		);
		assert.equal(currentModel, physicalPrimary);
		assert.equal(setModelCalls.length, callsBeforeCycle);
		assert.ok(notifications.some((n) => n.message.includes("/fallback use")));

		// /fallback auto off -> persists and disables auto activation
		await command.handler("auto off", ctx);
		assert.equal((await readConfig()).autoActivate, false);
		currentModel = physicalPrimary;
		const callsBeforeOff = setModelCalls.length;
		await onModelSelect(
			{ type: "model_select", model: physicalPrimary, previousModel: physicalBackup, source: "set" },
			ctx,
		);
		assert.equal(currentModel, physicalPrimary);
		assert.equal(setModelCalls.length, callsBeforeOff);
		assert.equal((await readConfig()).primary, "p/new");

		// /fallback auto ON is case-insensitive and re-enables from physical model
		await command.handler("auto ON", ctx);
		assert.equal((await readConfig()).autoActivate, true);
		assert.equal(currentModel, virtual);
		assert.equal((await readConfig()).primary, "p/new");

		// /fallback status reports auto state and active router
		await command.handler("status", ctx);
		const status = notifications.at(-1)?.message ?? "";
		assert.ok(status.includes("Auto-activate: ON"));
		assert.ok(status.includes("(fallback active)"));
	} finally {
		delete process.env.PI_MODEL_FALLBACK_TEST_DIR;
		await rm(dir, { recursive: true, force: true });
	}
});
