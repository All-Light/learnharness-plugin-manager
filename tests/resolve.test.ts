import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkHealth,
  mergeRelations,
  planDisable,
  planEnable,
  planInstall,
  type CatalogEntry,
  type InstalledEntry,
  type World,
} from "../src/shared/resolve.ts";
import { satisfies, parseRange, isNewer } from "../src/shared/semver.ts";

function world(
  catalog: (Partial<CatalogEntry> & { id: string })[],
  installed: (Partial<InstalledEntry> & { id: string })[] = [],
  appVersion?: string,
): World {
  return {
    catalog: new Map(
      catalog.map((c) => [c.id, { name: c.id, version: "1.0.0", installable: true, ...c } as CatalogEntry]),
    ),
    installed: new Map(
      installed.map((i) => [
        i.id,
        { name: i.id, version: "1.0.0", enabled: true, origin: "community", managed: true, ...i } as InstalledEntry,
      ]),
    ),
    ...(appVersion ? { appVersion } : {}),
  };
}

test("semver ranges", () => {
  assert.ok(satisfies("1.2.3", "^1.0.0"));
  assert.ok(!satisfies("2.0.0", "^1.0.0"));
  assert.ok(satisfies("0.4.9", "^0.4.0"));
  assert.ok(!satisfies("0.5.0", "^0.4.0"));
  assert.ok(satisfies("1.2.9", "~1.2.0"));
  assert.ok(!satisfies("1.3.0", "~1.2.0"));
  assert.ok(satisfies("1.5.0", ">=1.0.0 <2.0.0"));
  assert.ok(satisfies("3.0.0", "^1.0.0 || >=3.0.0"));
  assert.ok(satisfies("9.9.9", "*"));
  assert.ok(satisfies("1.0.0", undefined));
  assert.throws(() => parseRange(">=banana"));
  assert.ok(isNewer("1.10.0", "1.9.9"));
  assert.ok(!isNewer("1.0.0", "1.0.0"));
});

test("installs requirements first, in dependency order", () => {
  const w = world([
    { id: "app", requires: [{ id: "lib" }, { id: "ui" }] },
    { id: "ui", requires: [{ id: "lib", version: ">=1.0.0" }] },
    { id: "lib" },
  ]);
  const plan = planInstall(w, "app");
  assert.deepEqual(plan.problems, []);
  assert.deepEqual(
    plan.steps.map((s) => [s.id, s.action]),
    [
      ["lib", "install"],
      ["ui", "install"],
      ["app", "install"],
    ],
  );
  assert.equal(plan.steps[0]!.requiredBy, "app");
});

test("uses an installed dependency, enabling it if needed", () => {
  const w = world([{ id: "app", requires: [{ id: "lib" }] }, { id: "lib" }], [{ id: "lib", enabled: false }]);
  const plan = planInstall(w, "app");
  assert.deepEqual(
    plan.steps.map((s) => [s.id, s.action]),
    [
      ["lib", "enable"],
      ["app", "install"],
    ],
  );
});

test("updates a dependency whose installed version is too old", () => {
  const w = world(
    [{ id: "app", requires: [{ id: "lib", version: ">=2.0.0" }] }, { id: "lib", version: "2.1.0" }],
    [{ id: "lib", version: "1.0.0" }],
  );
  const plan = planInstall(w, "app");
  const lib = plan.steps.find((s) => s.id === "lib")!;
  assert.equal(lib.action, "update");
  assert.equal(lib.fromVersion, "1.0.0");
  assert.equal(lib.toVersion, "2.1.0");
});

test("reports missing and unsatisfiable dependencies", () => {
  const missing = planInstall(world([{ id: "app", requires: [{ id: "ghost" }] }]), "app");
  assert.equal(missing.problems[0]!.kind, "missing");
  const tooNew = planInstall(world([{ id: "app", requires: [{ id: "lib", version: ">=5.0.0" }] }, { id: "lib" }]), "app");
  assert.equal(tooNew.problems[0]!.kind, "unsatisfiable");
  assert.match(tooNew.problems[0]!.message, />=5\.0\.0/);
});

test("Core plugins can be required but never updated", () => {
  const w = world(
    [{ id: "app", requires: [{ id: "drawing-pad", version: ">=2.0.0" }] }],
    [{ id: "drawing-pad", origin: "core", version: "1.0.0" }],
  );
  const plan = planInstall(w, "app");
  assert.equal(plan.problems[0]!.kind, "unsatisfiable");
  assert.match(plan.problems[0]!.message, /Core plugins update with LearnHarness/);
  assert.equal(planInstall(w, "drawing-pad").problems[0]!.kind, "core");
});

test("detects dependency cycles", () => {
  const w = world([
    { id: "a", requires: [{ id: "b" }] },
    { id: "b", requires: [{ id: "c" }] },
    { id: "c", requires: [{ id: "a" }] },
  ]);
  const plan = planInstall(w, "a");
  assert.equal(plan.problems[0]!.kind, "cycle");
  assert.match(plan.problems[0]!.message, /a → b → c → a/);
});

test("conflicting version requirements inside one plan", () => {
  const w = world([
    { id: "app", requires: [{ id: "x" }, { id: "lib", version: "^1.0.0" }] },
    { id: "x", requires: [{ id: "lib", version: "^2.0.0" }] },
    { id: "lib", version: "1.5.0" },
  ]);
  const plan = planInstall(w, "app");
  assert.ok(plan.problems.some((p) => p.kind === "unsatisfiable" && p.id === "lib"));
});

test("declared conflicts work in both directions and only against enabled plugins", () => {
  const catalog = [
    { id: "roadmap", conflicts: [{ id: "learning-path", reason: "fork" }] },
    { id: "learning-path" },
  ];
  const enabled = planInstall(world(catalog, [{ id: "learning-path" }]), "roadmap");
  assert.equal(enabled.conflicts.length, 1);
  assert.equal(enabled.conflicts[0]!.other, "learning-path");
  assert.equal(enabled.conflicts[0]!.kind, "declared");
  assert.equal(enabled.conflicts[0]!.otherInPlan, false);

  const reverse = planInstall(world(catalog, [{ id: "roadmap" }]), "learning-path");
  assert.equal(reverse.conflicts[0]!.reason, "fork");

  const disabled = planInstall(world(catalog, [{ id: "learning-path", enabled: false }]), "roadmap");
  assert.equal(disabled.conflicts.length, 0);
});

test("overlapping capabilities are soft conflicts, including Core plugins", () => {
  const w = world(
    [{ id: "sketch", provides: ["whiteboard"] }],
    [{ id: "drawing-pad", origin: "core", provides: ["whiteboard"] }],
  );
  const plan = planInstall(w, "sketch");
  assert.equal(plan.conflicts[0]!.kind, "overlap");
  assert.equal(plan.conflicts[0]!.otherOrigin, "core");
});

test("a conflict between two plugins in the same plan is reported as in-plan", () => {
  const w = world([
    { id: "app", requires: [{ id: "a" }, { id: "b" }] },
    { id: "a", conflicts: [{ id: "b", reason: "same tool names" }] },
    { id: "b" },
  ]);
  const plan = planInstall(w, "app");
  const c = plan.conflicts.find((x) => [x.id, x.other].sort().join() === "a,b")!;
  assert.ok(c);
  assert.equal(c.otherInPlan, true);
});

test("recommendations become suggestions unless opted in", () => {
  const w = world([{ id: "statistics", recommends: [{ id: "roadmap", reason: "topics" }] }, { id: "roadmap" }]);
  const plain = planInstall(w, "statistics");
  assert.deepEqual(plain.suggestions.map((s) => s.id), ["roadmap"]);
  assert.equal(plain.steps.length, 1);
  const withRec = planInstall(w, "statistics", { withRecommended: new Set(["roadmap"]) });
  assert.deepEqual(withRec.steps.map((s) => s.id), ["roadmap", "statistics"]);
  assert.equal(withRec.suggestions.length, 0);
});

test("install of an installed, current, enabled plugin is a no-op; disabled gets enabled", () => {
  assert.ok(planInstall(world([{ id: "a" }], [{ id: "a" }]), "a").noop);
  const p = planInstall(world([{ id: "a" }], [{ id: "a", enabled: false }]), "a");
  assert.deepEqual(p.steps.map((s) => s.action), ["enable"]);
});

test("updates from the registry, but never over a source checkout", () => {
  const w = world([{ id: "a", version: "2.0.0" }], [{ id: "a", version: "1.0.0" }]);
  assert.equal(planInstall(w, "a").steps[0]!.action, "update");
  const dev = world([{ id: "a", version: "2.0.0" }], [{ id: "a", version: "1.0.0", managed: false }]);
  assert.equal(planInstall(dev, "a").problems[0]!.kind, "developer");
});

test("unavailable registry entries cannot be installed", () => {
  const plan = planInstall(world([{ id: "loom", installable: false }]), "loom");
  assert.equal(plan.problems[0]!.kind, "not-installable");
});

test("minAppVersion is checked when the app version is known", () => {
  const w = world([{ id: "a", minAppVersion: "0.9.0" }], [], "0.7.0");
  assert.equal(planInstall(w, "a").problems[0]!.kind, "app-version");
  assert.equal(planInstall(world([{ id: "a", minAppVersion: "0.9.0" }]), "a").problems.length, 0);
});

test("enable plan turns on disabled requirements first", () => {
  const w = world(
    [],
    [
      { id: "app", enabled: false, requires: [{ id: "lib" }] },
      { id: "lib", enabled: false },
    ],
  );
  assert.deepEqual(planEnable(w, "app").steps.map((s) => s.id), ["lib", "app"]);
});

test("disabling a plugin disables everything that (transitively) needs it, dependents first", () => {
  const w = world(
    [],
    [
      { id: "lib" },
      { id: "ui", requires: [{ id: "lib" }] },
      { id: "app", requires: [{ id: "ui" }] },
      { id: "other" },
      { id: "off", enabled: false, requires: [{ id: "lib" }] },
    ],
  );
  assert.deepEqual(planDisable(w, "lib").map((p) => p.id), ["app", "ui"]);
});

test("health check reports broken requirements and active conflicts", () => {
  const w = world(
    [],
    [
      { id: "app", requires: [{ id: "lib", version: ">=2.0.0" }, { id: "gone" }, { id: "off" }] },
      { id: "lib", version: "1.0.0" },
      { id: "off", enabled: false },
      { id: "roadmap", conflicts: [{ id: "learning-path", reason: "fork" }] },
      { id: "learning-path" },
      { id: "heatmap", provides: ["activity-calendar"] },
      { id: "statistics", provides: ["activity-calendar"] },
    ],
  );
  const kinds = checkHealth(w).map((i) => i.kind).sort();
  assert.deepEqual(kinds, ["conflict", "disabled", "missing", "overlap", "version"]);
});

test("mergeRelations unions sources, first wins per id", () => {
  const merged = mergeRelations(
    { requires: [{ id: "a", version: ">=1.0.0" }], provides: ["x"] },
    { requires: [{ id: "a" }, { id: "b" }], provides: ["x", "y"], conflicts: [{ id: "c", reason: "r" }] },
  );
  assert.deepEqual(merged.requires, [{ id: "a", version: ">=1.0.0" }, { id: "b" }]);
  assert.deepEqual(merged.provides, ["x", "y"]);
  assert.equal(merged.conflicts?.length, 1);
});
