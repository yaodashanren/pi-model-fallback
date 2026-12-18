import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";

const pkgPath = new URL("../package.json", import.meta.url);
const root = new URL("../", import.meta.url);

test("package.json satisfies Pi Package and npm publication rules", async () => {
  const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.ok(pkg.keywords.includes("pi-package"));
  assert.deepEqual(pkg.pi.extensions, ["./model-fallback.ts"]);
  assert.equal(pkg.peerDependencies["@earendil-works/pi-coding-agent"], "*");
  assert.equal(pkg.peerDependencies["@earendil-works/pi-ai"], "*");
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.engines.node, ">=22.19.0");
  assert.ok(!pkg.files.includes("docs"));
  for (const required of ["model-fallback.ts", "fallback-core.ts", "README.md", "LICENSE", "CHANGELOG.md"]) {
    assert.ok(pkg.files.includes(required), `files missing ${required}`);
    await access(new URL(required, root));
  }
  const changelog = await readFile(new URL("CHANGELOG.md", root), "utf8");
  assert.ok(changelog.includes(`## [${pkg.version}]`));
});
