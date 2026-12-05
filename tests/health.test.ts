import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHealthFile } from "../scripts/registry/lib.ts";
import { parseRegistry } from "../src/shared/registry.ts";

const sha = "a".repeat(64);
const ok = { sha256: sha, app: "0.7.0", status: "ok", checked: "2026-12-02T00:00:00Z" };

test("health results from the untrusted test job are validated entry by entry", () => {
  const parsed = parseHealthFile({
    schema: 1,
    results: {
      chess: ok,
      "Bad Id": ok,
      nosha: { ...ok, sha256: "xyz" },
      badstatus: { ...ok, status: "great" },
      longdetail: { ...ok, status: "error", detail: "x".repeat(5000) },
      roadmap: { ...ok, status: "error", detail: "Cannot find module" },
    },
  });
  assert.deepEqual(Object.keys(parsed.results).sort(), ["chess", "roadmap"]);
  assert.equal(parsed.results.roadmap!.detail, "Cannot find module");
  assert.throws(() => parseHealthFile({ schema: 2, results: {} }));
});

test("registry entries carry a validated health result", () => {
  const doc = {
    schema: 1,
    name: "t",
    generatedAt: "2026-12-02T00:00:00Z",
    plugins: [
      {
        id: "chess",
        name: "Chess",
        description: "",
        version: "1.0.0",
        package: { url: "https://x.test/c.zip", sha256: sha, size: 1, root: "" },
        health: { app: "0.7.0", status: "warn", checked: "2026-12-02T00:00:00Z", detail: "logged errors" },
      },
    ],
    themes: [],
  };
  assert.equal(parseRegistry(doc).plugins[0]!.health?.status, "warn");
  assert.throws(() => parseRegistry({ ...doc, plugins: [{ ...doc.plugins[0], health: { ...doc.plugins[0]!.health, app: "latest" } }] }), /health\.app/);
});
