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

test("interactive menu: all settings via native dialogs, subcommands kept", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pi-model-fallback-menu-"));
	process.env.PI_MODEL_FALLBACK_TEST_DIR = dir;
	const configPath = join(dir, "model-fallback.json");
	const settingsPath = join(dir, "settings.json");
	const initialConfig = {
		primary: "p/primary",
		fallbacks: ["p/backup"],
		triesPerModel: 1,
		autoActivate: true,
	};
	const initialSettings = `${JSON.stringify({ theme: "dark", enabledModels: ["p/primary"] }, null, 2)}\n`;
	await writeFile(configPath, `${JSON.stringify(initialConfig, null, 2)}\n`, "utf8");
	await writeFile(settingsPath, initialSettings, "utf8");

	const physicalPrimary = { provider: "p", id: "primary" };
	const physicalBackup = { provider: "p", id: "backup" };
	const physicalNew = { provider: "p", id: "new" };
	const virtual = { provider: "router", id: "fallback" };
	const available = [physicalPrimary, physicalBackup, physicalNew];

	let currentModel: AnyModel = virtual;
	const handlers = new Map<string, (event: any, ctx: any) => Promise<void>>();
	const commands = new Map<string, any>();
	const notifications: Array<{ message: string; level: string }> = [];
	const selectCalls: Array<{ title: string; options: string[] }> = [];
	const inputCalls: Array<{ title: string; placeholder?: string }> = [];
	const confirmCalls: Array<{ title: string; message?: string }> = [];
	const statusCalls: Array<{ key: string; text: string | undefined }> = [];
	const selectQueue: Array<string | undefined> = [];
	const inputQueue: Array<string | undefined> = [];
	const confirmQueue: Array<boolean | undefined> = [];
	const setModelCalls: string[] = [];

	const ctx: any = {
		hasUI: true,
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
			setStatus(key: string, text: string | undefined) {
				statusCalls.push({ key, text });
			},
			async select(title: string, options: string[]) {
				selectCalls.push({ title, options });
				return selectQueue.shift();
			},
			async input(title: string, placeholder?: string) {
				inputCalls.push({ title, placeholder });
				return inputQueue.shift();
			},
			async confirm(title: string, message?: string) {
				confirmCalls.push({ title, message });
				return confirmQueue.shift() ?? false;
			},
		},
	};

	const pi: any = {
		registerVirtualModel() {},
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
			currentModel = model;
			return true;
		},
	};

	const readConfig = async () => JSON.parse(await readFile(configPath, "utf8"));

	try {
		const extension = await import("../model-fallback.ts");
		await extension.default(pi);
		const command = commands.get("fallback");
		assert.ok(command);

		// Non-UI hosts keep the old `/fallback` status behavior and never open dialogs.
		ctx.hasUI = false;
		await command.handler("", ctx);
		assert.equal(notifications.at(-1)?.message.includes("Fallback chain"), true);
		assert.equal(selectCalls.length, 0);
		ctx.hasUI = true;

		// Phase 1: edit config through menu items, cancel a nested pick, Close.
		selectQueue.push(
			"Remove fallback model…",
			undefined, // cancel nested pick -> back to main menu
			"Set retries per model…",
			"Set retries per model…",
			"Add fallback model…",
			"p/new",
			"Remove fallback model…",
			"p/backup",
			"Set primary model…",
			"p/new",
			"Auto-activate: ON",
			"Auto-activate: OFF",
			"Use router/fallback in this session",
			"Close",
		);
		inputQueue.push("2.5", "3");

		await command.handler("", ctx);

		// Nested cancel left config untouched; invalid retries rejected; valid retries persisted.
		assert.equal(inputCalls.length, 2);
		assert.ok(notifications.some((n) => n.message.includes("integer >= 1")));

		// Add only offered eligible models, then remove, then set primary (dedupes fallbacks).
		const addPick = selectCalls.find((c) => c.title === "Select a fallback model to add");
		assert.deepEqual(addPick?.options, ["p/new"]);
		const primaryPick = selectCalls.find((c) => c.title.startsWith("Select primary model"));
		assert.ok(primaryPick?.title.includes("current: p/primary"));
		assert.deepEqual(primaryPick?.options, ["p/backup", "p/new", "p/primary"]);

		// Auto toggle persisted OFF then ON; menu label changed between calls.
		const mainTitles = selectCalls
			.filter((c) => c.options.includes("Close"))
			.map((c) => c.title);
		assert.ok(mainTitles.some((t) => t.includes("Auto-activate: ON")));
		assert.ok(mainTitles.some((t) => t.includes("Auto-activate: OFF")));
		assert.ok(notifications.some((n) => n.message.includes("Auto-activate disabled")));
		assert.ok(notifications.some((n) => n.message.includes("Auto-activate enabled")));

		// "Use" menu entry re-applied the virtual model and notified.
		assert.ok(setModelCalls.includes("router/fallback"));
		assert.ok(notifications.some((n) => n.message.includes("Current session switched")));

		const editedConfig = await readConfig();
		assert.equal(editedConfig.primary, "p/new");
		assert.deepEqual(editedConfig.fallbacks, []);
		assert.equal(editedConfig.triesPerModel, 3);
		assert.equal(editedConfig.autoActivate, true);
		// Footer status follows the new primary model while fallback is active.
		assert.equal(statusCalls.at(-1)?.key, "model-fallback");
		assert.equal(statusCalls.at(-1)?.text, "Current model: p/new (fallback active)");

		// Phase 2: confirm-gated default and reset actions.
		selectQueue.push("Set as default for new sessions", "Reset to defaults", "Status", "Close");
		confirmQueue.push(true, true);
		await command.handler("", ctx);

		assert.equal(confirmCalls.length, 2);
		assert.ok(notifications.some((n) => n.message.includes("Default fallback chain restored")));
		assert.ok(notifications.at(-1)?.message.includes("Fallback chain"));

		// Reset restored defaults after the default settings write wrote router/fallback.
		const resetConfig = await readConfig();
		assert.equal(resetConfig.primary, "opencode-go/deepseek-v4.1-flash");
		assert.deepEqual(resetConfig.fallbacks, ["zai-coding-cn/glm-5.3-flash"]);
		assert.equal(resetConfig.triesPerModel, 1);
		assert.equal(resetConfig.autoActivate, true);
		assert.equal(statusCalls.at(-1)?.text, "Current model: opencode-go/deepseek-v4.1-flash (fallback active)");

		// Default action updated settings.json and preserved enabledModels while adding router/fallback.
		const settings = JSON.parse(await readFile(settingsPath, "utf8"));
		assert.equal(settings.defaultProvider, "router");
		assert.equal(settings.defaultModel, "fallback");
		assert.deepEqual(settings.enabledModels, ["p/primary", "router/fallback"]);
		assert.equal(await readFile(`${settingsPath}.bak-model-fallback`, "utf8"), initialSettings);

		// Escape on the main menu also exits cleanly.
		selectQueue.push(undefined);
		await command.handler("", ctx);
	} finally {
		delete process.env.PI_MODEL_FALLBACK_TEST_DIR;
		await rm(dir, { recursive: true, force: true });
	}
});
