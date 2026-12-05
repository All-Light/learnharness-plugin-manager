import { test } from "node:test";
import assert from "node:assert/strict";
import {
  captureProfile,
  decodeProfile,
  encodeProfile,
  parseProfiles,
  parseSharedProfile,
  planProfile,
} from "../src/shared/profiles.ts";
import type { CatalogEntry, InstalledEntry, World } from "../src/shared/resolve.ts";

function world(
  catalog: (Partial<CatalogEntry> & { id: string })[],
  installed: (Partial<InstalledEntry> & { id: string })[] = [],
  appVersion?: string,
): World {
  return {
    ...(appVersion ? { appVersion } : {}),
    catalog: new Map(catalog.map((c) => [c.id, { name: c.id, version: "1.0.0", installable: true, ...c } as CatalogEntry])),
    installed: new Map(
      installed.map((i) => [i.id, { name: i.id, version: "1.0.0", enabled: true, origin: "community", managed: true, ...i } as InstalledEntry]),
    ),
  };
}
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
const SELF = "plugin-manager";

test("shared profiles are readable JSON: LearnHarness version, then each plugin with its version", () => {
  const profile = {
    name: "Exam prep ✓",
    learnharnessVersion: "0.8.0",
    plugins: [{ id: "roadmap", name: "Roadmap", repo: "Doshhhh/roadmap-learnharness", version: "0.4.0" }, { id: "statistics" }],
    coreOff: ["drawing-pad", "flashcards"],
  };
  const text = encodeProfile(profile);
  assert.equal(
    text,
    [
      "{",
      '  "learnharnessProfile": 1,',
      '  "name": "Exam prep ✓",',
      '  "learnharnessVersion": "0.8.0",',
      '  "plugins": {',
      '    "roadmap": "0.4.0",',
      '    "statistics": "*"',
      "  },",
      '  "coreOff": ["drawing-pad", "flashcards"]',
      "}",
    ].join("\n"),
  );
  // Names and repositories stay local; the text only names plugins and versions.
  assert.deepEqual(decodeProfile(text), {
    name: profile.name,
    learnharnessVersion: "0.8.0",
    plugins: [{ id: "roadmap", version: "0.4.0" }, { id: "statistics" }],
    coreOff: ["drawing-pad", "flashcards"],
  });
  assert.equal(encodeProfile({ name: "x", plugins: [], coreOff: [] }).includes("coreOff"), false);
  assert.equal(encodeProfile({ name: "x", plugins: [], coreOff: [] }).includes("learnharnessVersion"), false);
});

test("import finds the profile in a chat message or code block, and accepts hand-written JSON", () => {
  const text = encodeProfile({ name: "x", plugins: [{ id: "a" }], coreOff: [] });
  const expected = { name: "x", plugins: [{ id: "a" }], coreOff: [] };
  assert.deepEqual(decodeProfile(`here is mine:\n\`\`\`json\n${text}\n\`\`\`\nhave fun`), expected);
  assert.deepEqual(decodeProfile('{ "name": "x", "plugins": ["a"] }'), expected);
  assert.deepEqual(decodeProfile('{ "name": "x", "plugins": [{ "id": "a", "repo": "o/a" }] }'), { ...expected, plugins: [{ id: "a", repo: "o/a" }] });
  assert.deepEqual(decodeProfile('{ "name": "x", "plugins": { "a": "1.2.0", "b": "*", "c": null } }'), {
    ...expected,
    plugins: [{ id: "a", version: "1.2.0" }, { id: "b" }, { id: "c" }],
  });
});

test("broken or foreign text is refused with a readable reason", () => {
  const text = encodeProfile({ name: "x", plugins: [{ id: "a" }], coreOff: [] });
  assert.throws(() => decodeProfile(text.slice(0, -12)), /not complete JSON/);
  assert.throws(() => decodeProfile("hello"), /starts with "\{"/);
  assert.throws(() => decodeProfile(JSON.stringify({ learnharnessProfile: 2, name: "x", plugins: [] })), /newer Plugin Manager/);
  assert.throws(() => decodeProfile(JSON.stringify({ name: "x", plugins: ["../etc"] })), /plugin id is invalid/);
  assert.throws(() => decodeProfile(JSON.stringify({ name: " ", plugins: [] })), /name is empty/);
  assert.throws(() => decodeProfile(JSON.stringify({ name: "x" })), /plugins must list plugin ids/);
  assert.throws(() => decodeProfile(JSON.stringify({ name: "x", plugins: { a: "latest" } })), /version of a must be a version/);
  assert.throws(() => decodeProfile(JSON.stringify({ name: "x", plugins: [], learnharnessVersion: "0.8" })), /learnharnessVersion must be a version/);
});

test("profile validation dedupes, drops unusable hints, and keeps a plugin out of coreOff", () => {
  const p = parseSharedProfile({
    name: "  Two   words ",
    plugins: ["a", { id: "a" }, { id: "b", name: "B", repo: "not a repo" }],
    coreOff: ["a", "drawing-pad", "drawing-pad"],
  });
  assert.deepEqual(p, { name: "Two words", plugins: [{ id: "a" }, { id: "b", name: "B" }], coreOff: ["drawing-pad"] });
  const stored = parseProfiles({ profiles: [{ id: "p1", name: "ok", plugins: [], updatedAt: "t" }, { id: "p2", name: "", plugins: [] }, "junk"] });
  assert.deepEqual(stored.map((s) => s.id), ["p1"]);
});

test("capture: what is on with versions, Core plugins that are off, the LearnHarness version, never the manager itself", () => {
  const w = world(
    [],
    [
      { id: SELF },
      { id: "roadmap", name: "Roadmap", version: "0.4.0" },
      { id: "statistics", enabled: false },
      { id: "flashcards", origin: "core", version: "0.8.0" },
      { id: "drawing-pad", origin: "core", enabled: false },
    ],
    "0.8.0",
  );
  const captured = captureProfile(w, SELF, (id) => (id === "roadmap" ? { repo: "o/roadmap" } : {}));
  assert.deepEqual(captured, {
    plugins: [
      { id: "flashcards", name: "flashcards", version: "0.8.0" },
      { id: "roadmap", name: "Roadmap", repo: "o/roadmap", version: "0.4.0" },
    ],
    coreOff: ["drawing-pad"],
    learnharnessVersion: "0.8.0",
  });
  // The current setup is always "active".
  assert.equal(planProfile(w, captured, SELF).noop, true);
});

test("switching: installs and enables the profile, turns other community plugins off, keeps requirements", () => {
  const w = world(
    [{ id: "roadmap", requires: [{ id: "base" }] }, { id: "base" }, { id: "chess" }],
    [
      { id: SELF },
      { id: "statistics", enabled: false },
      { id: "heatmap" },
      { id: "lib" },
      { id: "uses-lib", enabled: false, requires: [{ id: "lib" }] },
      { id: "flashcards", origin: "core" },
      { id: "drawing-pad", origin: "core" },
      { id: "rich-code-blocks", origin: "core" },
    ],
  );
  const plan = planProfile(w, { plugins: [{ id: "roadmap" }, { id: "statistics" }, { id: "uses-lib" }, { id: "flashcards" }], coreOff: ["drawing-pad"] }, SELF);
  assert.deepEqual(
    plan.steps.map((s) => `${s.action} ${s.id}`),
    ["install base", "install roadmap", "enable statistics", "enable uses-lib"],
  );
  // heatmap is not in the profile; drawing-pad is listed as off; lib stays on because uses-lib needs it;
  // the manager and Core plugins the profile does not mention are left alone.
  assert.deepEqual(ids(plan.disable).sort(), ["drawing-pad", "heatmap"]);
  assert.deepEqual(plan.problems, []);
  assert.equal(plan.noop, false);
});

test("switching: unavailable plugins are skipped and reported; one that is on despite a problem stays on", () => {
  const w = world([{ id: "unlisted", installable: false }], [{ id: SELF }, { id: "broken", requires: [{ id: "gone" }] }]);
  const plan = planProfile(w, { plugins: [{ id: "unlisted" }, { id: "nowhere" }, { id: "broken" }], coreOff: [] }, SELF);
  assert.deepEqual(plan.steps, []);
  assert.deepEqual(ids(plan.disable), []);
  assert.deepEqual([...new Set(plan.problems.map((p) => p.id))].sort(), ["gone", "nowhere", "unlisted"]);
  assert.equal(plan.noop, true);
});

test("switching: conflicts among what will be on afterwards are warned about", () => {
  const w = world(
    [{ id: "roadmap", conflicts: [{ id: "learning-path", reason: "fork" }] }],
    [{ id: SELF }, { id: "learning-path", enabled: false }, { id: "cal-a", provides: ["activity-calendar"] }],
  );
  const plan = planProfile(w, { plugins: [{ id: "roadmap" }, { id: "learning-path" }], coreOff: [] }, SELF);
  assert.deepEqual(ids(plan.disable), ["cal-a"]);
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0]!.message, /conflict: fork/);
});

test("versions are minimums: an older plugin is updated, a newer one left alone, shortfalls are noted", () => {
  const w = world(
    [{ id: "old", version: "1.2.0" }, { id: "new", version: "2.0.0" }, { id: "stuck", version: "1.0.0" }, { id: "fresh", version: "0.9.0" }],
    [
      { id: SELF },
      { id: "old", version: "1.0.0" },
      { id: "new", version: "2.0.0" },
      { id: "stuck", version: "1.0.0" },
      { id: "flashcards", origin: "core", version: "0.7.0" },
    ],
    "0.7.0",
  );
  const plan = planProfile(
    w,
    {
      learnharnessVersion: "0.8.0",
      plugins: [
        { id: "old", version: "1.1.0" },
        { id: "new", version: "1.0.0" },
        { id: "stuck", version: "1.5.0" },
        { id: "fresh", version: "1.0.0" },
        { id: "flashcards", version: "0.8.0" },
      ],
      coreOff: [],
    },
    SELF,
  );
  assert.deepEqual(
    plan.steps.map((s) => `${s.action} ${s.id} ${s.toVersion ?? ""}`.trim()),
    ["update old 1.2.0", "install fresh 0.9.0"],
  );
  assert.deepEqual(plan.versionNotes, [
    "It was saved with LearnHarness 0.8.0; you have 0.7.0. Some of its plugins may need the newer LearnHarness.",
    "stuck: the profile has 1.5.0; the newest available here is 1.0.0.",
    "fresh: the profile has 1.0.0; the newest available here is 0.9.0.",
    "flashcards: the profile has 0.8.0; 0.7.0 comes with your LearnHarness.",
  ]);
  // Nothing about versions forces a change once everything is as new as it gets here.
  const settled = world([{ id: "a", version: "1.0.0" }], [{ id: SELF }, { id: "a", version: "1.0.0" }]);
  const same = planProfile(settled, { plugins: [{ id: "a", version: "1.3.0" }], coreOff: [] }, SELF);
  assert.equal(same.noop, true);
  assert.equal(same.versionNotes.length, 1);
});
