/**
 * The LearnHarness catalog: the community plugin list the LearnHarness
 * project publishes itself (Settings → Community plugins → Browse, since
 * LearnHarness 0.8.0). The Plugin Manager reads it as one more source.
 *
 * Plugins installed through that catalog belong to the app: it records a hash
 * of their dist/ folder and only updates or removes a build whose hash still
 * matches. So the manager installs, updates and removes those through the
 * app's own catalog endpoints and never writes their files itself; replacing
 * them would leave Settings → Community plugins unable to manage them.
 *
 * Pure (no Node or DOM APIs): shared by the backend, the frontend and tests.
 */
import { compareVersions, parseVersion } from "./semver.ts";

export const APP_CATALOG_URL = "https://learnharness.ai/community-plugins.json";
/** Name shown for the catalog in lists and on cards. */
export const APP_CATALOG_NAME = "LearnHarness catalog";
/** The app's own size limits for the feed and for a release zip. */
export const APP_CATALOG_MAX_BYTES = 256 * 1024;
export const APP_CATALOG_ZIP_MAX_BYTES = 16 * 1024 * 1024;
/** Plugin API version this manager (and LearnHarness) understands. */
export const PLUGIN_API_VERSION = 1;

export interface AppCatalogRelease {
  version: string;
  apiVersion: number;
  minAppVersion: string;
  publishedAt: string;
  tag: string;
  asset: string;
  sha256: string;
  /** The README at the commit the release was built from, as Settings → Community plugins → Browse shows it. */
  readme?: { commit: string; path: string };
}
export interface AppCatalogListing {
  id: string;
  name: string;
  author: string;
  description: string;
  /** GitHub owner/name. */
  repository: string;
  releases: AppCatalogRelease[];
}
/** What a registry entry carries about its listing in the LearnHarness catalog. */
export interface AppCatalogInfo {
  repository: string;
  releases: AppCatalogRelease[];
}

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._-]{0,123}\.zip$/;
const SHA256 = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max: number): v is string => typeof v === "string" && !!v.trim() && v.length <= max;
/** A file path inside a repository: relative, no "." or ".." segments, no control characters. */
export function isRepositoryPath(v: unknown): v is string {
  return (
    typeof v === "string" &&
    v.length <= 1024 &&
    !/[\\\u0000-\u001f\u007f]/.test(v) &&
    v.split("/").every((segment) => !!segment && segment !== "." && segment !== "..")
  );
}

function parseRelease(raw: unknown): AppCatalogRelease {
  if (!isObject(raw)) throw new Error("release is not an object");
  const { version, apiVersion, minAppVersion, publishedAt, tag, asset, sha256, readme } = raw;
  if (typeof version !== "string" || !parseVersion(version)) throw new Error("bad version");
  if (typeof apiVersion !== "number" || !Number.isSafeInteger(apiVersion) || apiVersion < 1) throw new Error("bad apiVersion");
  if (typeof minAppVersion !== "string" || !parseVersion(minAppVersion)) throw new Error("bad minAppVersion");
  if (!text(publishedAt, 64)) throw new Error("bad publishedAt");
  if (tag !== version && tag !== `v${version}`) throw new Error("tag does not match version");
  if (typeof asset !== "string" || !ASSET.test(asset)) throw new Error("bad asset");
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw new Error("bad sha256");
  // An unusable README location only costs the README, not the listing.
  const pinned =
    isObject(readme) && typeof readme.commit === "string" && COMMIT.test(readme.commit) && isRepositoryPath(readme.path)
      ? { readme: { commit: readme.commit, path: readme.path } }
      : {};
  return { version, apiVersion, minAppVersion, publishedAt, tag, asset, sha256, ...pinned };
}

/**
 * Validate the catalog feed (schema version 1). Unlike the app, which refuses
 * the whole feed over one bad entry, a bad listing is skipped here and named
 * in `skipped`, so one typo does not hide every other plugin.
 */
export function parseAppCatalog(
  raw: unknown,
  reservedIds: ReadonlySet<string> = new Set(),
): { listings: AppCatalogListing[]; skipped: string[] } {
  if (!isObject(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.plugins))
    throw new Error("The LearnHarness catalog has an unsupported format.");
  const listings: AppCatalogListing[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.plugins.slice(0, 1000).entries()) {
    const label = isObject(entry) && typeof entry.id === "string" ? entry.id.slice(0, 80) : `#${index + 1}`;
    try {
      if (!isObject(entry)) throw new Error("not an object");
      const { id, name, author, description, repository, releases } = entry;
      if (typeof id !== "string" || !ID.test(id) || id.length > 80) throw new Error("bad id");
      if (reservedIds.has(id)) throw new Error("reserved for a Core plugin");
      if (seen.has(id)) throw new Error("listed twice");
      if (!text(name, 128) || !text(author, 128) || !text(description, 512)) throw new Error("bad name, author or description");
      if (typeof repository !== "string" || !REPOSITORY.test(repository)) throw new Error("bad repository");
      if (!Array.isArray(releases) || releases.length > 24) throw new Error("bad releases");
      const parsed = releases.map(parseRelease);
      if (new Set(parsed.map((r) => r.version)).size !== parsed.length) throw new Error("a version is listed twice");
      seen.add(id);
      listings.push({ id, name, author, description, repository, releases: parsed });
    } catch (error) {
      skipped.push(`${label}: ${(error as Error).message}`);
    }
  }
  return { listings, skipped };
}

export function releaseUrl(repository: string, release: AppCatalogRelease): string {
  return `https://github.com/${repository}/releases/download/${encodeURIComponent(release.tag)}/${encodeURIComponent(release.asset)}`;
}

/**
 * The release the app would install: the newest one for this plugin API that
 * the running LearnHarness is new enough for. Without a known app version
 * (browser mode) the app version check is left to the app.
 */
export function compatibleRelease(info: Pick<AppCatalogInfo, "releases">, appVersion?: string): AppCatalogRelease | undefined {
  return info.releases
    .filter((r) => r.apiVersion === PLUGIN_API_VERSION && (!appVersion || !parseVersion(appVersion) || compareVersions(appVersion, r.minAppVersion) >= 0))
    .sort((a, b) => compareVersions(b.version, a.version))[0];
}

/** Why no release fits, for a card that cannot offer Install. */
export function incompatibleReason(info: Pick<AppCatalogInfo, "releases">): string {
  const forApi = info.releases.filter((r) => r.apiVersion === PLUGIN_API_VERSION);
  if (!info.releases.length) return "The LearnHarness catalog lists it without a release yet.";
  if (!forApi.length) return "It needs a plugin API this LearnHarness does not have.";
  const oldest = forApi.map((r) => r.minAppVersion).sort(compareVersions)[0]!;
  return `It needs LearnHarness ${oldest} or newer.`;
}

/**
 * Who looks after an installed plugin:
 *  - core: ships with LearnHarness;
 *  - developer: a source checkout, updated with git;
 *  - app-catalog: installed through the LearnHarness catalog (the app says so);
 *  - manager: everything else community (the manager's installs, manual copies).
 */
export type Owner = "none" | "core" | "developer" | "app-catalog" | "manager";
/**
 * How a package gets onto disk:
 *  - app-catalog: the app's own catalog installer (the app then owns the plugin);
 *  - registry: the manager's installer, from a registry package;
 *  - app-catalog-direct: the manager's installer, from the catalog's release zip
 *    (checked against the catalog's sha256), where the app cannot install it.
 */
export type Route = "app-catalog" | "registry" | "app-catalog-direct";
export interface Offer {
  version: string;
  minAppVersion?: string;
  route: Route;
}

/**
 * Pick the version to offer for one plugin and how to install it.
 * Plugins the app owns are only ever updated by the app. A new install goes
 * through the app when its catalog release is at least as new as the
 * registry's, so the app can manage it later too; otherwise the newer package
 * wins (the registry's on a tie, which carries the load test).
 */
export function chooseOffer(input: {
  owner: Owner;
  /** The registry's installable package, if any. */
  registry?: { version: string; minAppVersion?: string };
  /** The catalog release that fits this app (compatibleRelease). */
  app?: AppCatalogRelease;
  /** The running LearnHarness has the catalog installer (0.8.0 and newer). */
  appInstaller: boolean;
}): Offer | undefined {
  const { owner, registry, app, appInstaller } = input;
  if (owner === "core" || owner === "developer") return undefined;
  if (owner === "app-catalog")
    return app && appInstaller ? { version: app.version, minAppVersion: app.minAppVersion, route: "app-catalog" } : undefined;
  const fromRegistry: Offer | undefined = registry ? { ...registry, route: "registry" } : undefined;
  if (!app) return fromRegistry;
  const viaApp = owner === "none" && appInstaller;
  const fromApp: Offer = { version: app.version, minAppVersion: app.minAppVersion, route: viaApp ? "app-catalog" : "app-catalog-direct" };
  if (!fromRegistry) return fromApp;
  const order = compareVersions(app.version, fromRegistry.version);
  return order > 0 || (order === 0 && viaApp) ? fromApp : fromRegistry;
}

/** GitHub owner/name of a registry entry, from its source or homepage. */
export function repositoryOf(p: { source?: { repo: string }; homepage?: string }): string | undefined {
  if (p.source?.repo && REPOSITORY.test(p.source.repo)) return p.source.repo;
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/.exec(p.homepage ?? "");
  return m?.[1];
}

/**
 * Add the catalog to the registry list. An entry for the same plugin (same id,
 * and the same repository when the registry knows it) gets the catalog's
 * releases attached; catalog plugins no registry has become entries of their
 * own. An id the registry uses for a different repository is a clash: the
 * registry entry is kept unchanged and the clash reported.
 */
export function mergeAppCatalog<
  T extends { id: string; source?: { repo: string }; homepage?: string; appCatalog?: AppCatalogInfo },
>(plugins: T[], listings: AppCatalogListing[], create: (listing: AppCatalogListing) => T): { plugins: T[]; clashes: string[] } {
  const byId = new Map(plugins.map((p, i) => [p.id, i]));
  const out = [...plugins];
  const clashes: string[] = [];
  for (const listing of listings) {
    const info: AppCatalogInfo = { repository: listing.repository, releases: listing.releases };
    const index = byId.get(listing.id);
    if (index === undefined) {
      out.push({ ...create(listing), appCatalog: info });
      continue;
    }
    const existing = out[index]!;
    const repo = repositoryOf(existing);
    if (repo && repo.toLowerCase() !== listing.repository.toLowerCase()) {
      clashes.push(`${listing.id}: the LearnHarness catalog lists github.com/${listing.repository}, the registry github.com/${repo}`);
      continue;
    }
    out[index] = { ...existing, appCatalog: info };
  }
  return { plugins: out, clashes };
}
