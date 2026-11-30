import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseAwesome, parseGitHubUrl } from "../scripts/registry/awesome.ts";
import sources from "../registry/sources.json" with { type: "json" };

const rows = parseAwesome(fs.readFileSync(new URL("./fixtures/awesome-README.md", import.meta.url), "utf8"));

test("parses every plugin and theme row of the awesome list snapshot", () => {
  const plugins = rows.filter((r) => r.section === "plugins");
  assert.equal(plugins.length, 22);
  assert.equal(rows.filter((r) => r.section === "themes").length, 2);
  const sketch = plugins.find((r) => r.name === "sketch")!;
  assert.deepEqual([sketch.repo, sketch.path, sketch.branch], ["Jeshroop/learnharness-plugins", "sketch", "main"]);
  assert.equal(plugins.find((r) => r.name === "loom")!.repo, undefined);
  assert.ok(plugins.find((r) => r.name === "roadmap-learnharness")!.beta);
});

test("every row on the snapshot is curated in registry/sources.json", () => {
  for (const row of rows.filter((r) => r.section === "plugins")) {
    const hit = sources.plugins.some(
      (s: { awesome?: string; repo?: string; path?: string }) =>
        s.awesome?.toLowerCase() === row.name.toLowerCase() ||
        (s.repo && s.repo.toLowerCase() === row.repo?.toLowerCase() && (s.path ?? "") === (row.path ?? "")),
    );
    assert.ok(hit, `${row.name} is missing from sources.json`);
  }
});

test("GitHub URLs: only plain repository and tree links, no shell metacharacters", () => {
  assert.deepEqual(parseGitHubUrl("https://github.com/a/b"), { repo: "a/b" });
  assert.deepEqual(parseGitHubUrl("https://github.com/a/b/tree/main/x/y"), { repo: "a/b", path: "x/y", branch: "main" });
  assert.equal(parseGitHubUrl("https://github.com/a/b/tree/main/`id`"), undefined);
  assert.equal(parseGitHubUrl("https://gitlab.com/a/b"), undefined);
});
