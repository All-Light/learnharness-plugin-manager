/**
 * Registry format (schema 1). A registry is a JSON document listing plugins
 * and themes. The official one is built by CI (scripts/registry/) and signed
 * with Ed25519; the plugin refuses an official registry whose signature does
 * not verify. Every downloadable package carries a sha256 and exact size, so a
 * package that changes after the registry was signed is refused.
 *
 * This module is pure (no Node APIs) so the frontend, backend and CI scripts
 * share one definition and one validator.
 */
import { isValidRange, parseVersion } from "./semver.ts";

export const REGISTRY_SCHEMA = 1;
export const PLUGIN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const THEME_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const THEME_COLOR_KEYS = [
  "background",
  "accent",
  "surface",
  "bold",
  "border",
  "italic",
  "text",
  "code",
  "textMuted",
  "error",
  "success",
  "warning",
] as const;
export type ThemeColors = Record<(typeof THEME_COLOR_KEYS)[number], string>;

export interface Dependency {
  id: string;
  /** Version range, e.g. ">=1.2.0" or "^0.4.0". Omitted = any version. */
  version?: string;
}
export interface Recommendation {
  id: string;
  reason?: string;
}
export interface Conflict {
  id: string;
  reason: string;
}

/** Relationship metadata. Comes from the registry entry and, optionally, from
 * a `pluginManager` block in the plugin's own manifest.json. */
export interface Relations {
  requires?: Dependency[];
  recommends?: Recommendation[];
  conflicts?: Conflict[];
  /** Capability tags. Two enabled plugins that provide the same tag are
   * reported as overlapping (a soft conflict), e.g. "activity-calendar". */
  provides?: string[];
}

export interface PackageRef {
  /** HTTPS download URL of the zip. */
  url: string;
  sha256: string;
  size: number;
  /** Folder inside the zip that holds manifest.json ("" = zip root). */
  root: string;
}

export interface RegistryPlugin extends Relations {
  id: string;
  name: string;
  description: string;
  author?: string;
  homepage?: string;
  license?: string;
  tags?: string[];
  /** Shown as a badge; set for plugins their authors call beta/preview. */
  beta?: boolean;
  /** Extra information shown on the card. */
  note?: string;
  version?: string;
  minAppVersion?: string;
  /** Missing when the plugin cannot be installed from this registry. */
  package?: PackageRef;
  /** Why `package` is missing (shown instead of an Install button). */
  unavailable?: string;
  /** Downloads of this plugin's packages across all its releases (GitHub's counter). */
  downloads?: number;
  /** Result of the automatic load test of exactly this package (scripts/registry/health-check.ts). */
  health?: Health;
  source?: {
    kind: "release" | "build";
    repo: string;
    ref: string;
    path?: string;
    /** Identity of the author's release file when it was checked, so unchanged files are not downloaded again. */
    asset?: { id: number; updatedAt: string };
  };
}

export interface Health {
  /** LearnHarness version the package was tested on. */
  app: string;
  /** ok: loaded cleanly; warn: loaded, but the page logged errors; error: failed to load. */
  status: "ok" | "warn" | "error";
  /** ISO time of the test. */
  checked: string;
  /** What went wrong (error) or what the page logged (warn). */
  detail?: string;
}

export function parseHealth(raw: unknown, where: string): Health {
  if (!isObject(raw)) fail(where, "health");
  if (!parseVersion(raw.app)) fail(where, "health.app");
  if (raw.status !== "ok" && raw.status !== "warn" && raw.status !== "error") fail(where, "health.status");
  if (!str(raw.checked, 64)) fail(where, "health.checked");
  if (!optStr(raw.detail, 2000)) fail(where, "health.detail");
  return {
    app: raw.app as string,
    status: raw.status,
    checked: raw.checked as string,
    ...(raw.detail ? { detail: raw.detail as string } : {}),
  };
}

export interface RegistryTheme {
  id: string;
  name: string;
  mode: "dark" | "light";
  colors: ThemeColors;
  author?: string;
  homepage?: string;
}

export interface Registry {
  schema: 1;
  name: string;
  generatedAt: string;
  plugins: RegistryPlugin[];
  themes: RegistryTheme[];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, max = 2000): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max;
const optStr = (v: unknown, max = 2000) => v === undefined || str(v, max);
const httpsUrl = (v: unknown) => {
  if (!str(v, 2000)) return false;
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
};

function fail(where: string, what: string): never {
  throw new Error(`Invalid registry: ${where}: ${what}`);
}

/** Validate relation lists; shared with manifest `pluginManager` blocks. */
export function parseRelations(raw: unknown, where: string): Relations {
  if (raw === undefined) return {};
  if (!isObject(raw)) fail(where, "relations must be an object");
  const out: Relations = {};
  const list = <T>(key: string, item: (v: unknown, at: string) => T): T[] | undefined => {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 100) fail(where, `${key} must be a list`);
    return value.map((v, i) => item(v, `${where}.${key}[${i}]`));
  };
  const id = (v: unknown, at: string) => {
    if (!str(v, 128) || !PLUGIN_ID.test(v)) fail(at, "id must be a plugin id");
    return v;
  };
  const requires = list("requires", (v, at) => {
    if (typeof v === "string") return { id: id(v, at) };
    if (!isObject(v)) fail(at, "must be an id or { id, version }");
    if (v.version !== undefined && !isValidRange(v.version)) fail(at, "version must be a valid range");
    return { id: id(v.id, at), ...(v.version !== undefined ? { version: String(v.version) } : {}) };
  });
  const recommends = list("recommends", (v, at) => {
    if (typeof v === "string") return { id: id(v, at) };
    if (!isObject(v) || !optStr(v.reason, 500)) fail(at, "must be an id or { id, reason }");
    return { id: id(v.id, at), ...(v.reason ? { reason: v.reason as string } : {}) };
  });
  const conflicts = list("conflicts", (v, at) => {
    if (!isObject(v) || !str(v.reason, 500)) fail(at, "must be { id, reason }");
    return { id: id(v.id, at), reason: v.reason as string };
  });
  const provides = list("provides", (v, at) => {
    if (!str(v, 64) || !/^[a-z0-9][a-z0-9-]*$/.test(v)) fail(at, "must be a lowercase tag");
    return v;
  });
  if (requires) out.requires = requires;
  if (recommends) out.recommends = recommends;
  if (conflicts) out.conflicts = conflicts;
  if (provides) out.provides = provides;
  return out;
}

export function parseTheme(raw: unknown, where: string): RegistryTheme {
  if (!isObject(raw)) fail(where, "must be an object");
  if (!str(raw.id, 64) || !THEME_ID.test(raw.id)) fail(where, "id");
  if (!str(raw.name, 200)) fail(where, "name");
  if (raw.mode !== "dark" && raw.mode !== "light") fail(where, "mode");
  if (!isObject(raw.colors)) fail(where, "colors");
  const colors = {} as ThemeColors;
  for (const key of THEME_COLOR_KEYS) {
    const c = raw.colors[key];
    if (typeof c !== "string" || !/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(c))
      fail(where, `colors.${key} must be a #hex color`);
    colors[key] = c;
  }
  if (!optStr(raw.author, 200) || (raw.homepage !== undefined && !httpsUrl(raw.homepage)))
    fail(where, "author/homepage");
  return {
    id: raw.id,
    name: raw.name,
    mode: raw.mode,
    colors,
    ...(raw.author ? { author: raw.author as string } : {}),
    ...(raw.homepage ? { homepage: raw.homepage as string } : {}),
  };
}

export function parsePlugin(raw: unknown, where: string): RegistryPlugin {
  if (!isObject(raw)) fail(where, "must be an object");
  if (!str(raw.id, 128) || !PLUGIN_ID.test(raw.id)) fail(where, "id");
  where = `plugin ${raw.id}`;
  if (!str(raw.name, 200)) fail(where, "name");
  if (typeof raw.description !== "string" || raw.description.length > 4000) fail(where, "description");
  for (const key of ["author", "license", "note", "unavailable"] as const)
    if (!optStr(raw[key], 1000)) fail(where, key);
  if (raw.homepage !== undefined && !httpsUrl(raw.homepage)) fail(where, "homepage must be https");
  if (raw.tags !== undefined && (!Array.isArray(raw.tags) || !raw.tags.every((t) => str(t, 64))))
    fail(where, "tags");
  if (raw.beta !== undefined && typeof raw.beta !== "boolean") fail(where, "beta");
  for (const key of ["version", "minAppVersion"] as const)
    if (raw[key] !== undefined && !parseVersion(raw[key])) fail(where, `${key} must be x.y.z`);
  let pkg: PackageRef | undefined;
  if (raw.package !== undefined) {
    const p = raw.package;
    if (!isObject(p)) fail(where, "package");
    if (!httpsUrl(p.url)) fail(where, "package.url must be https");
    if (typeof p.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(p.sha256)) fail(where, "package.sha256");
    if (!Number.isSafeInteger(p.size) || (p.size as number) <= 0 || (p.size as number) > 200 * 1024 * 1024)
      fail(where, "package.size");
    if (typeof p.root !== "string" || p.root.includes("..") || p.root.startsWith("/") || (p.root && !p.root.endsWith("/")))
      fail(where, "package.root");
    if (!raw.version) fail(where, "a package needs a version");
    pkg = { url: p.url as string, sha256: p.sha256, size: p.size as number, root: p.root };
  } else if (!str(raw.unavailable, 1000)) {
    fail(where, "needs either package or unavailable");
  }
  let source: RegistryPlugin["source"];
  if (raw.source !== undefined) {
    const s = raw.source;
    if (!isObject(s) || (s.kind !== "release" && s.kind !== "build") || !str(s.repo, 200) || !str(s.ref, 200) || !optStr(s.path, 200))
      fail(where, "source");
    let asset: { id: number; updatedAt: string } | undefined;
    if (s.asset !== undefined) {
      const a = s.asset;
      if (!isObject(a) || !Number.isSafeInteger(a.id) || !str(a.updatedAt, 64)) fail(where, "source.asset");
      asset = { id: a.id as number, updatedAt: a.updatedAt as string };
    }
    source = {
      kind: s.kind,
      repo: s.repo as string,
      ref: s.ref as string,
      ...(s.path ? { path: s.path as string } : {}),
      ...(asset ? { asset } : {}),
    };
  }
  if (raw.downloads !== undefined && (!Number.isSafeInteger(raw.downloads) || (raw.downloads as number) < 0))
    fail(where, "downloads");
  return {
    id: raw.id,
    name: raw.name,
    description: raw.description,
    ...(raw.author ? { author: raw.author as string } : {}),
    ...(raw.homepage ? { homepage: raw.homepage as string } : {}),
    ...(raw.license ? { license: raw.license as string } : {}),
    ...(raw.tags ? { tags: raw.tags as string[] } : {}),
    ...(raw.beta ? { beta: true } : {}),
    ...(raw.note ? { note: raw.note as string } : {}),
    ...(raw.version ? { version: raw.version as string } : {}),
    ...(raw.minAppVersion ? { minAppVersion: raw.minAppVersion as string } : {}),
    ...(pkg ? { package: pkg } : { unavailable: raw.unavailable as string }),
    ...(raw.downloads !== undefined ? { downloads: raw.downloads as number } : {}),
    ...(raw.health !== undefined ? { health: parseHealth(raw.health, where) } : {}),
    ...(source ? { source } : {}),
    ...parseRelations(
      { requires: raw.requires, recommends: raw.recommends, conflicts: raw.conflicts, provides: raw.provides },
      where,
    ),
  };
}

/** Validate a whole registry document. Throws a readable error on anything off. */
export function parseRegistry(raw: unknown): Registry {
  if (!isObject(raw)) fail("root", "must be an object");
  if (raw.schema !== REGISTRY_SCHEMA) fail("root", `unsupported schema (expected ${REGISTRY_SCHEMA})`);
  if (!str(raw.name, 200)) fail("root", "name");
  if (!str(raw.generatedAt, 64)) fail("root", "generatedAt");
  if (!Array.isArray(raw.plugins) || raw.plugins.length > 5000) fail("root", "plugins");
  const themes = raw.themes ?? [];
  if (!Array.isArray(themes) || themes.length > 5000) fail("root", "themes");
  const plugins = raw.plugins.map((p, i) => parsePlugin(p, `plugins[${i}]`));
  const seen = new Set<string>();
  for (const p of plugins) {
    if (seen.has(p.id)) fail(`plugin ${p.id}`, "duplicate id");
    seen.add(p.id);
  }
  const parsedThemes = themes.map((t, i) => parseTheme(t, `themes[${i}]`));
  const seenThemes = new Set<string>();
  for (const t of parsedThemes) {
    if (seenThemes.has(t.id)) fail(`theme ${t.id}`, "duplicate id");
    seenThemes.add(t.id);
  }
  return {
    schema: 1,
    name: raw.name,
    generatedAt: raw.generatedAt,
    plugins,
    themes: parsedThemes,
  };
}
