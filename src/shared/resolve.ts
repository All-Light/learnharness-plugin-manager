/**
 * Dependency and conflict planning. Pure functions over two views of the
 * world: what the registries offer (catalog) and what is on disk (installed,
 * including Core plugins, which can be depended on but never installed or
 * updated from here).
 *
 *  - planInstall / planEnable: everything needed to end with the target
 *    enabled: required plugins installed, updated or enabled first (dependency
 *    order), version ranges checked, cycles and missing plugins reported, and
 *    conflicts with plugins that would be enabled at the same time listed.
 *  - planDisable: enabled plugins that (transitively) require the target, which
 *    must be disabled with it.
 *  - checkHealth: problems among the currently enabled set.
 *
 * Nothing here decides for the user: conflicts are returned for the UI to show
 * ("disable X and continue" / "continue anyway"), problems block the plan.
 */
import type { Conflict, Relations } from "./registry.ts";
import { compareVersions, isNewer, satisfies } from "./semver.ts";

export interface CatalogEntry extends Relations {
  id: string;
  name: string;
  version?: string;
  minAppVersion?: string;
  /** False when the registry lists it without a downloadable package. */
  installable: boolean;
}

export interface InstalledEntry extends Relations {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  origin: "core" | "community";
  /** Developer checkouts are never replaced by the manager. */
  managed?: boolean;
}

export interface World {
  catalog: ReadonlyMap<string, CatalogEntry>;
  installed: ReadonlyMap<string, InstalledEntry>;
  /** LearnHarness version when known; minAppVersion is checked against it. */
  appVersion?: string;
}

export type StepAction = "install" | "update" | "enable";
export interface PlanStep {
  id: string;
  name: string;
  action: StepAction;
  fromVersion?: string;
  toVersion?: string;
  reason: "requested" | "dependency" | "recommended";
  /** The plugin that needs this one (dependencies and recommendations). */
  requiredBy?: string;
}
export type ProblemKind =
  | "missing"
  | "unsatisfiable"
  | "cycle"
  | "app-version"
  | "not-installable"
  | "core"
  | "developer";
export interface PlanProblem {
  kind: ProblemKind;
  id: string;
  message: string;
}
export interface PlanConflict {
  /** Plugin in the plan. */
  id: string;
  name: string;
  /** Plugin it conflicts with (installed and enabled, or also in the plan). */
  other: string;
  otherName: string;
  kind: "declared" | "overlap";
  reason: string;
  /** True when `other` is part of this plan rather than already enabled. */
  otherInPlan: boolean;
  otherOrigin?: "core" | "community";
}
export interface Suggestion {
  id: string;
  name: string;
  reason?: string;
  requiredBy: string;
  installable: boolean;
}
export interface Plan {
  target: string;
  steps: PlanStep[];
  problems: PlanProblem[];
  conflicts: PlanConflict[];
  /** Recommended plugins that are not installed and not part of the plan. */
  suggestions: Suggestion[];
  /** Nothing to do: the target is already installed, current and enabled. */
  noop: boolean;
}

const nameOf = (world: World, id: string) =>
  world.installed.get(id)?.name ?? world.catalog.get(id)?.name ?? id;

/** Relations that apply to `id` once the plan has run. */
function relationsAfter(world: World, id: string, steps: Map<string, PlanStep>): Relations {
  const step = steps.get(id);
  const fromCatalog = step && (step.action === "install" || step.action === "update");
  if (fromCatalog) return world.catalog.get(id) ?? {};
  // An installed plugin: its own declarations, plus what the registry says about it.
  return mergeRelations(world.installed.get(id), world.catalog.get(id));
}

export function planInstall(
  world: World,
  target: string,
  options: { mode?: "install" | "enable"; withRecommended?: ReadonlySet<string> } = {},
): Plan {
  const mode = options.mode ?? "install";
  const withRecommended = options.withRecommended ?? new Set<string>();
  const steps = new Map<string, PlanStep>();
  /** Version each visited plugin will have after the plan (or undefined if unresolvable). */
  const resolved = new Map<string, string | undefined>();
  const problems: PlanProblem[] = [];
  const suggestions = new Map<string, Suggestion>();
  const order: string[] = [];
  const stack: string[] = [];

  const problem = (kind: ProblemKind, id: string, message: string) => {
    if (!problems.some((p) => p.kind === kind && p.id === id && p.message === message))
      problems.push({ kind, id, message });
  };

  const visit = (id: string, range: string | undefined, reason: PlanStep["reason"], requiredBy?: string) => {
    const cycleAt = stack.indexOf(id);
    if (cycleAt >= 0) {
      const loop = [...stack.slice(cycleAt), id].map((x) => nameOf(world, x)).join(" → ");
      problem("cycle", id, `Circular dependency: ${loop}.`);
      return;
    }
    const by = requiredBy ? nameOf(world, requiredBy) : undefined;
    if (resolved.has(id)) {
      const version = resolved.get(id);
      if (version && range && !satisfies(version, range))
        problem(
          "unsatisfiable",
          id,
          `${by} needs ${nameOf(world, id)} ${range}, but another plugin in this plan needs version ${version}.`,
        );
      return;
    }
    const inst = world.installed.get(id);
    const cat = world.catalog.get(id);
    const canDownload = !!cat?.installable && !!cat.version;
    let step: PlanStep | undefined;
    let version: string | undefined;

    if (reason === "requested" && mode === "install") {
      if (inst?.origin === "core") {
        problem("core", id, `${inst.name} is a Core plugin. Manage it in Settings → Core plugins.`);
      } else if (inst && (!cat?.version || !isNewer(cat.version, inst.version))) {
        version = inst.version;
        if (!inst.enabled) step = { id, name: inst.name, action: "enable", reason };
      } else if (!canDownload) {
        problem("not-installable", id, `${cat?.name ?? id} cannot be installed from the registry.`);
      } else if (inst && inst.managed === false) {
        problem("developer", id, `${inst.name} is a source checkout. Update it with git and npm run build instead.`);
      } else {
        version = cat!.version!;
        step = inst
          ? { id, name: cat!.name, action: "update", fromVersion: inst.version, toVersion: version, reason }
          : { id, name: cat!.name, action: "install", toVersion: version, reason };
      }
    } else if (reason === "requested") {
      // mode === "enable": the plugin is on disk; turn it on with its requirements.
      if (!inst) problem("missing", id, `${nameOf(world, id)} is not installed.`);
      else {
        version = inst.version;
        if (!inst.enabled) step = { id, name: inst.name, action: "enable", reason };
      }
    } else if (inst && satisfies(inst.version, range)) {
      version = inst.version;
      if (!inst.enabled) step = { id, name: inst.name, action: "enable", reason, ...(requiredBy ? { requiredBy } : {}) };
    } else if (canDownload && satisfies(cat!.version!, range) && inst?.origin !== "core" && inst?.managed !== false) {
      version = cat!.version!;
      step = inst
        ? { id, name: cat!.name, action: "update", fromVersion: inst.version, toVersion: version, reason }
        : { id, name: cat!.name, action: "install", toVersion: version, reason };
      if (requiredBy) step.requiredBy = requiredBy;
    } else if (inst || cat) {
      const have = [inst ? `installed ${inst.version}` : "", cat?.version ? `registry has ${cat.version}` : ""]
        .filter(Boolean)
        .join(", ");
      problem(
        "unsatisfiable",
        id,
        `${by} needs ${nameOf(world, id)}${range ? ` ${range}` : ""}${have ? ` (${have})` : ""}${
          inst?.origin === "core" ? "; Core plugins update with LearnHarness" : ""
        }.`,
      );
    } else {
      problem("missing", id, `${by} needs “${id}”, which is not in any registry. Install it manually first.`);
    }

    resolved.set(id, version);
    if (step && (step.action === "install" || step.action === "update")) {
      const min = world.catalog.get(id)?.minAppVersion;
      if (min && world.appVersion && compareVersions(world.appVersion, min) < 0)
        problem("app-version", id, `${step.name} needs LearnHarness ${min} or newer (you have ${world.appVersion}).`);
    }
    if (step) steps.set(id, step);
    if (version === undefined) return;

    stack.push(id);
    const rel = relationsAfter(world, id, steps);
    for (const dep of rel.requires ?? []) visit(dep.id, dep.version, "dependency", id);
    for (const rec of rel.recommends ?? []) {
      if (withRecommended.has(rec.id)) visit(rec.id, undefined, "recommended", id);
      else if (!world.installed.get(rec.id)?.enabled && !suggestions.has(rec.id))
        suggestions.set(rec.id, {
          id: rec.id,
          name: nameOf(world, rec.id),
          requiredBy: id,
          installable: !!world.installed.get(rec.id) || !!world.catalog.get(rec.id)?.installable,
          ...(rec.reason ? { reason: rec.reason } : {}),
        });
    }
    stack.pop();
    if (step) order.push(id); // post-order: requirements first
  };

  visit(target, undefined, "requested");
  const orderedSteps = order.map((id) => steps.get(id)!);
  for (const id of resolved.keys()) suggestions.delete(id);
  const conflicts = findConflicts(world, steps, new Set(resolved.keys()));
  return {
    target,
    steps: orderedSteps,
    problems,
    conflicts,
    suggestions: [...suggestions.values()],
    noop: !orderedSteps.length && !problems.length,
  };
}

export function planEnable(world: World, target: string): Plan {
  return planInstall(world, target, { mode: "enable" });
}

function declaredConflict(a: Relations, bId: string): Conflict | undefined {
  return a.conflicts?.find((c) => c.id === bId);
}

/** Conflicts between plugins the plan touches and everything that will be enabled. */
function findConflicts(world: World, steps: Map<string, PlanStep>, inPlan: Set<string>): PlanConflict[] {
  const active = new Set<string>(inPlan);
  for (const p of world.installed.values()) if (p.enabled) active.add(p.id);
  const out: PlanConflict[] = [];
  const seen = new Set<string>();
  for (const id of steps.keys()) {
    const mine = relationsAfter(world, id, steps);
    for (const other of active) {
      if (other === id) continue;
      const key = [id, other].sort().join("\u0000");
      if (seen.has(key)) continue;
      const theirs = relationsAfter(world, other, steps);
      const declared = declaredConflict(mine, other) ?? declaredConflict(theirs, id);
      const shared = (mine.provides ?? []).filter((t) => theirs.provides?.includes(t));
      if (!declared && !shared.length) continue;
      seen.add(key);
      const origin = world.installed.get(other)?.origin;
      out.push({
        id,
        name: nameOf(world, id),
        other,
        otherName: nameOf(world, other),
        kind: declared ? "declared" : "overlap",
        reason: declared
          ? declared.reason
          : `Both provide ${shared.map((t) => `“${t}”`).join(", ")}, so they may do the same job twice or get in each other's way.`,
        otherInPlan: inPlan.has(other) && !world.installed.get(other)?.enabled,
        ...(origin ? { otherOrigin: origin } : {}),
      });
    }
  }
  return out;
}

/** Enabled plugins that must be disabled along with `target`, dependents first. */
export function planDisable(world: World, target: string): InstalledEntry[] {
  const dependents: InstalledEntry[] = [];
  const seen = new Set<string>([target]);
  const visit = (id: string) => {
    for (const p of world.installed.values()) {
      if (!p.enabled || seen.has(p.id)) continue;
      if (!(mergeRelations(p, world.catalog.get(p.id)).requires ?? []).some((d) => d.id === id)) continue;
      seen.add(p.id);
      visit(p.id);
      dependents.push(p);
    }
  };
  visit(target);
  return dependents;
}

export interface HealthIssue {
  id: string;
  kind: "missing" | "disabled" | "version" | "conflict" | "overlap";
  message: string;
  /** For conflicts: the other plugin. For dependency problems: the dependency. */
  other: string;
}

/** Problems among the plugins that are enabled right now. */
export function checkHealth(world: World): HealthIssue[] {
  const issues: HealthIssue[] = [];
  const enabled = [...world.installed.values()]
    .filter((p) => p.enabled)
    .map((p) => ({ ...p, ...mergeRelations(p, world.catalog.get(p.id)) }));
  for (const p of enabled) {
    for (const dep of p.requires ?? []) {
      const d = world.installed.get(dep.id);
      const label = `${nameOf(world, dep.id)}${dep.version ? ` ${dep.version}` : ""}`;
      if (!d)
        issues.push({ id: p.id, other: dep.id, kind: "missing", message: `${p.name} needs ${label}, which is not installed.` });
      else if (!satisfies(d.version, dep.version))
        issues.push({ id: p.id, other: dep.id, kind: "version", message: `${p.name} needs ${label}; ${d.version} is installed.` });
      else if (!d.enabled)
        issues.push({ id: p.id, other: dep.id, kind: "disabled", message: `${p.name} needs ${d.name}, which is disabled.` });
    }
  }
  for (let i = 0; i < enabled.length; i++)
    for (let j = i + 1; j < enabled.length; j++) {
      const a = enabled[i]!;
      const b = enabled[j]!;
      const declared = declaredConflict(a, b.id) ?? declaredConflict(b, a.id);
      const shared = (a.provides ?? []).filter((t) => b.provides?.includes(t));
      if (declared)
        issues.push({ id: a.id, other: b.id, kind: "conflict", message: `${a.name} and ${b.name} conflict: ${declared.reason}` });
      else if (shared.length)
        issues.push({
          id: a.id,
          other: b.id,
          kind: "overlap",
          message: `${a.name} and ${b.name} both provide ${shared.map((t) => `“${t}”`).join(", ")}.`,
        });
    }
  return issues;
}

/** Merge relation lists (registry + manifest), first occurrence wins per id/tag. */
export function mergeRelations(...sources: (Relations | undefined)[]): Relations {
  const out: Relations = {};
  const byId = <T extends { id: string }>(key: "requires" | "recommends" | "conflicts") => {
    const map = new Map<string, T>();
    for (const s of sources) for (const item of (s?.[key] ?? []) as T[]) if (!map.has(item.id)) map.set(item.id, item);
    return map.size ? [...map.values()] : undefined;
  };
  const requires = byId<NonNullable<Relations["requires"]>[number]>("requires");
  const recommends = byId<NonNullable<Relations["recommends"]>[number]>("recommends");
  const conflicts = byId<NonNullable<Relations["conflicts"]>[number]>("conflicts");
  const provides = [...new Set(sources.flatMap((s) => s?.provides ?? []))];
  if (requires) out.requires = requires;
  if (recommends) out.recommends = recommends;
  if (conflicts) out.conflicts = conflicts;
  if (provides.length) out.provides = provides;
  return out;
}
