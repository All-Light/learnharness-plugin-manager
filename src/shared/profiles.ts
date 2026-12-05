/**
 * Plugin profiles: named sets of plugins to switch on together ("Exam prep",
 * "Language practice", "Minimal").
 *
 * A profile lists the plugins that are on in it. Switching to it turns those
 * on (installing what is missing, with their requirements) and turns every
 * other community plugin off. Core plugins it lists are turned on; Core
 * plugins in `coreOff` are turned off; other Core plugins are left alone, so a
 * Core plugin added by a later LearnHarness is not switched off by an old
 * profile. The Plugin Manager itself always stays on.
 *
 * Profiles record the LearnHarness version and each plugin's version they
 * were saved with. A plugin's version is a minimum: switching installs or
 * updates a plugin that is missing or older, and leaves a newer one alone
 * (registries offer only each plugin's newest version, so an exact older
 * version cannot be installed with a checksum). Where the newest available
 * is still older, or the LearnHarness here is older, the plan says so.
 *
 * Profiles are shared as small, readable JSON (a name, the LearnHarness
 * version and one "plugin": "version" per line), so they can be pasted into a
 * chat, read and edited by hand. A shared profile only names plugins;
 * installing still goes through the registries and the LearnHarness catalog,
 * never an address taken from the text.
 *
 * Pure (no Node or DOM APIs).
 */
import { PLUGIN_ID } from "./registry.ts";
import { isNewer, parseVersion } from "./semver.ts";
import {
  checkHealth,
  mergeRelations,
  planEnable,
  planInstall,
  type HealthIssue,
  type InstalledEntry,
  type PlanProblem,
  type PlanStep,
  type World,
} from "./resolve.ts";

export const MAX_PROFILES = 50;
const MAX_PLUGINS = 200;
const MAX_TEXT = 20_000;
/** Marks shared JSON as a profile; optional when importing, checked when present. */
export const PROFILE_MARKER = "learnharnessProfile";

export interface ProfilePlugin {
  id: string;
  /** Display name, for plugins this machine does not know. */
  name?: string;
  /** GitHub owner/name, shown when the plugin is not in any registry here. */
  repo?: string;
  /** Version it had when the profile was saved: the minimum switching aims for. */
  version?: string;
}
export interface Profile {
  /** Local identifier (not shared). */
  id: string;
  name: string;
  /** Plugins that are on in this profile (community and Core). */
  plugins: ProfilePlugin[];
  /** Core plugins this profile turns off. */
  coreOff: string[];
  /** LearnHarness version it was saved with, when known. */
  learnharnessVersion?: string;
  updatedAt: string;
}
/** A profile as shared: no local id or time. */
export type SharedProfile = Pick<
  Profile,
  "name" | "plugins" | "coreOff" | "learnharnessVersion"
>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const REPO =
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
/** A plain x.y.z version; "*", "" and null mean any version. */
const version = (raw: unknown, what: string): string | undefined => {
  if (raw === undefined || raw === null || raw === "" || raw === "*")
    return undefined;
  if (typeof raw !== "string" || !parseVersion(raw))
    fail(`${what} must be a version like 1.2.0`);
  return raw;
};

function fail(what: string): never {
  throw new Error(`Not a valid profile: ${what}.`);
}

export function cleanName(raw: unknown): string {
  if (typeof raw !== "string") fail("it has no name");
  const name = raw.replace(/\s+/g, " ").trim();
  if (!name) fail("the name is empty");
  if (name.length > 80) fail("the name is longer than 80 characters");
  return name;
}

/** Validate the shareable part of a profile (also used for stored profiles). */
export function parseSharedProfile(raw: unknown): SharedProfile {
  if (!isObject(raw)) fail("expected an object");
  const name = cleanName(raw.name);
  // { "id": "1.2.0", ... } as shared, or a list of ids or { id, version, name, repo }.
  const entries: unknown[] = isObject(raw.plugins)
    ? Object.entries(raw.plugins).map(([id, v]) => ({ id, version: v }))
    : Array.isArray(raw.plugins)
      ? raw.plugins
      : fail("plugins must list plugin ids");
  if (entries.length > MAX_PLUGINS) fail(`at most ${MAX_PLUGINS} plugins`);
  const seen = new Set<string>();
  const plugins: ProfilePlugin[] = [];
  for (const entry of entries) {
    const item = typeof entry === "string" ? { id: entry } : entry;
    if (
      !isObject(item) ||
      typeof item.id !== "string" ||
      !PLUGIN_ID.test(item.id) ||
      item.id.length > 128
    )
      fail("a plugin id is invalid");
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const v = version(item.version, `the version of ${item.id}`);
    plugins.push({
      id: item.id,
      ...(typeof item.name === "string" &&
      item.name.trim() &&
      item.name.length <= 200
        ? { name: item.name.trim() }
        : {}),
      ...(typeof item.repo === "string" && REPO.test(item.repo)
        ? { repo: item.repo }
        : {}),
      ...(v ? { version: v } : {}),
    });
  }
  const app = version(raw.learnharnessVersion, "learnharnessVersion");
  const coreOff = raw.coreOff === undefined ? [] : raw.coreOff;
  if (
    !Array.isArray(coreOff) ||
    coreOff.length > MAX_PLUGINS ||
    !coreOff.every((id) => typeof id === "string" && PLUGIN_ID.test(id))
  )
    fail("coreOff must be a list of plugin ids");
  return {
    name,
    plugins,
    coreOff: [...new Set(coreOff as string[])].filter((id) => !seen.has(id)),
    ...(app ? { learnharnessVersion: app } : {}),
  };
}

/** Validate the stored list; a broken entry is dropped rather than losing every profile. */
export function parseProfiles(raw: unknown): Profile[] {
  const list = isObject(raw) && Array.isArray(raw.profiles) ? raw.profiles : [];
  const out: Profile[] = [];
  for (const entry of list.slice(0, MAX_PROFILES)) {
    try {
      if (
        !isObject(entry) ||
        typeof entry.id !== "string" ||
        !/^[A-Za-z0-9-]{1,64}$/.test(entry.id)
      )
        continue;
      out.push({
        id: entry.id,
        ...parseSharedProfile(entry),
        updatedAt:
          typeof entry.updatedAt === "string"
            ? entry.updatedAt
            : new Date(0).toISOString(),
      });
    } catch {
      /* skip */
    }
  }
  return out;
}

/**
 * A profile as readable JSON, for example:
 *   {
 *     "learnharnessProfile": 1,
 *     "name": "Exam prep",
 *     "learnharnessVersion": "0.8.0",
 *     "plugins": {
 *       "learning-path": "1.0.1",
 *       "statistics": "0.1.1"
 *     },
 *     "coreOff": ["drawing-pad"]
 *   }
 * A plugin whose version is unknown is listed as "*" (any version).
 */
export function encodeProfile(profile: SharedProfile): string {
  const json = JSON.stringify(
    {
      [PROFILE_MARKER]: 1,
      name: profile.name,
      ...(profile.learnharnessVersion
        ? { learnharnessVersion: profile.learnharnessVersion }
        : {}),
      plugins: Object.fromEntries(
        profile.plugins.map((p) => [p.id, p.version ?? "*"]),
      ),
      ...(profile.coreOff.length ? { coreOff: profile.coreOff } : {}),
    },
    null,
    2,
  );
  // Short lists of ids read best on one line.
  return json.replace(
    /\[\n\s*("[^"\n]*"(?:,\n\s*"[^"\n]*")*)\n\s*\]/g,
    (_, items: string) => `[${items.replace(/,\n\s*/g, ", ")}]`,
  );
}

/**
 * Read a profile from pasted text: its JSON, also when it sits inside a longer
 * chat message or a ```json block. Plugins may also be a list of ids, or of
 * { id, version, name, repo }.
 */
export function decodeProfile(text: string): SharedProfile {
  const input = text.trim();
  if (input.length > MAX_TEXT) fail("the text is too long");
  const start = input.indexOf("{");
  const end = input.lastIndexOf("}");
  if (start < 0) fail('paste the profile text, which starts with "{"');
  let raw: unknown;
  try {
    if (end < start) throw new Error("unfinished");
    raw = JSON.parse(input.slice(start, end + 1));
  } catch {
    fail("the text is not complete JSON (was all of it copied?)");
  }
  if (
    isObject(raw) &&
    raw[PROFILE_MARKER] !== undefined &&
    raw[PROFILE_MARKER] !== 1
  )
    fail(
      "it was made by a newer Plugin Manager; update the Plugin Manager first",
    );
  return parseSharedProfile(raw);
}

/**
 * The current setup as a profile: every plugin that is on with its version,
 * the Core plugins that are off, and the LearnHarness version when known.
 */
export function captureProfile(
  world: World,
  selfId: string,
  describe: (id: string) => { name?: string; repo?: string } = () => ({}),
): Omit<SharedProfile, "name"> {
  const installed = [...world.installed.values()].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  return {
    plugins: installed
      .filter((p) => p.enabled && p.id !== selfId)
      .map((p) => {
        const d = describe(p.id);
        return {
          id: p.id,
          name: d.name ?? p.name,
          ...(d.repo ? { repo: d.repo } : {}),
          ...(parseVersion(p.version) ? { version: p.version } : {}),
        };
      }),
    coreOff: installed
      .filter((p) => p.origin === "core" && !p.enabled)
      .map((p) => p.id),
    ...(world.appVersion && parseVersion(world.appVersion)
      ? { learnharnessVersion: world.appVersion }
      : {}),
  };
}

export interface ProfilePlan {
  /** Installs, updates (only where a requirement needs it) and enables, requirements first. */
  steps: PlanStep[];
  /** Plugins that are on now and will be turned off. */
  disable: InstalledEntry[];
  /** Plugins of the profile that cannot be turned on here; they are skipped. */
  problems: PlanProblem[];
  /** Conflicts and broken requirements among the plugins that will be on afterwards. */
  warnings: HealthIssue[];
  /**
   * Where this machine falls short of the profile's versions: a plugin that
   * stays older than the profile's (nothing newer available, or a Core plugin),
   * or a LearnHarness older than the one it was saved with.
   */
  versionNotes: string[];
  /** Switching would change nothing: this profile is the current setup. */
  noop: boolean;
}

/**
 * What switching to `profile` does. An installed plugin is updated only when
 * it is older than the profile's version for it; otherwise it is just enabled.
 */
export function planProfile(
  world: World,
  profile: Omit<SharedProfile, "name">,
  selfId: string,
): ProfilePlan {
  const steps = new Map<string, PlanStep>();
  const problems: PlanProblem[] = [];
  const keep = new Set<string>([selfId]);
  for (const { id, version: wanted } of profile.plugins) {
    const installed = world.installed.get(id);
    let plan = installed ? planEnable(world, id) : planInstall(world, id);
    if (installed && wanted && isNewer(wanted, installed.version)) {
      // Older than in the profile: update it if that works here, else just turn it on.
      const update = planInstall(world, id);
      if (!update.problems.length) plan = update;
    }
    if (plan.problems.length) {
      for (const p of plan.problems)
        if (!problems.some((q) => q.id === p.id && q.message === p.message))
          problems.push(p);
      // Already on despite the problem: switching does not make it worse by turning it off.
      if (world.installed.get(id)?.enabled) keep.add(id);
      continue;
    }
    keep.add(id);
    for (const step of plan.steps) {
      keep.add(step.id);
      if (!steps.has(step.id)) steps.set(step.id, step);
    }
  }
  // Requirements that are already on stay on.
  const relations = (id: string) =>
    mergeRelations(world.installed.get(id), world.catalog.get(id));
  const pending = [...keep];
  while (pending.length) {
    for (const dep of relations(pending.pop()!).requires ?? [])
      if (!keep.has(dep.id)) {
        keep.add(dep.id);
        pending.push(dep.id);
      }
  }
  const coreOff = new Set(profile.coreOff);
  const disable = [...world.installed.values()].filter(
    (p) =>
      p.enabled &&
      !keep.has(p.id) &&
      (p.origin === "community" || coreOff.has(p.id)),
  );

  // The world after switching, to report conflicts among what will be on.
  const off = new Set(disable.map((p) => p.id));
  const after = new Map<string, InstalledEntry>();
  for (const p of world.installed.values())
    after.set(p.id, {
      ...p,
      version: steps.get(p.id)?.toVersion ?? p.version,
      enabled: (p.enabled && !off.has(p.id)) || steps.has(p.id),
    });
  for (const step of steps.values())
    if (!after.has(step.id)) {
      const c = world.catalog.get(step.id);
      after.set(step.id, {
        id: step.id,
        name: step.name,
        version: step.toVersion ?? c?.version ?? "0.0.0",
        enabled: true,
        origin: "community",
        ...mergeRelations(c),
      });
    }
  const warnings = checkHealth({ ...world, installed: after });

  const versionNotes: string[] = [];
  const have = world.appVersion;
  if (
    profile.learnharnessVersion &&
    have &&
    isNewer(profile.learnharnessVersion, have)
  )
    versionNotes.push(
      `It was saved with LearnHarness ${profile.learnharnessVersion}; you have ${have}. Some of its plugins may need the newer LearnHarness.`,
    );
  for (const { id, version: wanted } of profile.plugins) {
    const result = after.get(id);
    if (!wanted || !result || !isNewer(wanted, result.version)) continue;
    versionNotes.push(
      result.origin === "core"
        ? `${result.name}: the profile has ${wanted}; ${result.version} comes with your LearnHarness.`
        : `${result.name}: the profile has ${wanted}; the newest available here is ${result.version}.`,
    );
  }
  const ordered = [...steps.values()];
  return {
    steps: ordered,
    disable,
    problems,
    warnings,
    versionNotes,
    noop: !ordered.length && !disable.length,
  };
}
