import { test } from "node:test";
import assert from "node:assert/strict";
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
} from "../fallback-core.ts";

test("normalizeConfig defaults autoActivate to true and keeps explicit false", () => {
  const missing = normalizeConfig({ primary: "a/b", fallbacks: ["c/d"], triesPerModel: 2 });
  assert.equal(missing.autoActivate, true);
  const off = normalizeConfig({ autoActivate: false });
  assert.equal(off.autoActivate, false);
  const invalid = normalizeConfig({ autoActivate: "yes" });
  assert.equal(invalid.autoActivate, true);
  assert.equal(normalizeConfig(null).triesPerModel, 1);
  assert.equal(normalizeConfig({ triesPerModel: 0 }).triesPerModel, 1);
});

test("modelKey and chainOf deduplicate primary against fallbacks", () => {
  assert.equal(modelKey({ provider: "p", id: "m" }), "p/m");
  const chain = chainOf({ ...DEFAULT_CONFIG, primary: "a/b", fallbacks: ["a/b", "c/d", "c/d", "e/f"] });
  assert.deepEqual(chain, ["a/b", "c/d", "e/f"]);
});

test("adoptPrimary replaces primary, removes it from fallbacks, keeps old primary, and does not mutate input", () => {
  const input = { ...DEFAULT_CONFIG, primary: "a/b", fallbacks: ["c/d", "e/f"] };
  const next = adoptPrimary(input, "e/f");
  assert.equal(next.primary, "e/f");
  assert.deepEqual(next.fallbacks, ["c/d", "a/b"]);
  assert.equal(input.primary, "a/b");
  assert.deepEqual(input.fallbacks, ["c/d", "e/f"]);

  const fresh = adoptPrimary(input, "g/h");
  assert.equal(fresh.primary, "g/h");
  assert.deepEqual(fresh.fallbacks, ["c/d", "e/f", "a/b"]);
});

test("failure accounting and candidate selection respect triesPerModel", () => {
  const chain = ["a/b", "c/d", "e/f"];
  const first = recordFailure({}, "a/b");
  assert.deepEqual(first, { "a/b": 1 });
  assert.equal(nextCandidateKey(chain, first, 1), "c/d");
  assert.equal(nextCandidateKey(chain, first, 2), "a/b");
  const exhausted = recordFailure({ ...first, "c/d": 1, "e/f": 1 }, "a/b");
  assert.equal(nextCandidateKey(chain, exhausted, 1), undefined);
  const original = { attempts: {} };
  recordFailure(undefined, "a/b");
  assert.deepEqual(original, { attempts: {} });
});

test("modelSelectAction handles set, cycle, recursion, virtual selection, and auto off", () => {
  const base = {
    autoActivate: true,
    switchingToVirtual: false,
    selectedKey: "p/m",
    virtualKey: "router/fallback",
    source: "set" as const,
  };
  assert.equal(modelSelectAction(base), "adopt-and-activate");
  assert.equal(modelSelectAction({ ...base, source: "cycle" }), "none");
  assert.equal(modelSelectAction({ ...base, switchingToVirtual: true }), "none");
  assert.equal(modelSelectAction({ ...base, selectedKey: "router/fallback" }), "none");
  assert.equal(modelSelectAction({ ...base, autoActivate: false }), "none");
});

test("shouldActivateOnStart only activates physical models when auto is on", () => {
  assert.equal(shouldActivateOnStart(true, "p/m", "router/fallback"), true);
  assert.equal(shouldActivateOnStart(true, "router/fallback", "router/fallback"), false);
  assert.equal(shouldActivateOnStart(true, undefined, "router/fallback"), false);
  assert.equal(shouldActivateOnStart(false, "p/m", "router/fallback"), false);
});
