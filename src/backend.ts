/**
 * Backend: owns everything that touches the network or the disk. The
 * frontend plans (dependencies, conflicts) and drives LearnHarness's own
 * enable/refresh endpoints; it can only ask this side to install a plugin
 * *by id from a verified registry*, never to download an arbitrary URL
 * (the GitHub install takes a repository name and is labelled unreviewed).
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { PluginBackendContext } from "learnharness-plugin-api";
import { Installer, RESERVED_IDS } from "./installer.ts";
import { Registries, type CatalogPlugin, type RegistrySource } from "./registries.ts";
import { GitHubInstalls } from "./github.ts";
import { AppCatalog } from "./app-catalog.ts";
import { PLUGIN_ID } from "./shared/registry.ts";
import { APP_CATALOG_NAME, APP_CATALOG_ZIP_MAX_BYTES, compatibleRelease, mergeAppCatalog, releaseUrl, repositoryOf } from "./shared/app-catalog.ts";
import { compareVersions } from "./shared/semver.ts";
import { Readmes, type ReadmeCandidate } from "./readme.ts";
import { MAX_PROFILES, parseProfiles, parseSharedProfile, type Profile } from "./shared/profiles.ts";

export interface Settings {
  /** Extra registries the user added (the official one is always first). */
  extraRegistries: RegistrySource[];
  /** Download registry updates automatically (every 6 hours while open). */
  autoRefresh: boolean;
  /** The one-time "plugins are trusted code" notice was acknowledged. */
  trustAcknowledged: boolean;
  /**
   * Plugins to turn back on after the next LearnHarness restart. The app's
   * catalog only updates a plugin that is off, and enables the new version
   * only after a restart; the manager remembers what was on before.
   */
  reenable: string[];
}

const DEFAULT_SETTINGS: Settings = { extraRegistries: [], autoRefresh: true, trustAcknowledged: false, reenable: [] };

/**
 * The LearnHarness version, read the way the server reads it: from the
 * app's package.json in the server's working directory (the checkout for
 * `npm run dev`, the bundled server folder in the desktop app). The desktop
 * app also reports it in its user agent; in a browser this is the only way.
 */
async function detectAppVersion(): Promise<string | undefined> {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(process.cwd(), "package.json"), "utf8"));
    return pkg?.name === "learnharness" && typeof pkg.version === "string" && /^\d+\.\d+\.\d+$/.test(pkg.version)
      ? pkg.version
      : undefined;
  } catch {
    return undefined;
  }
}

const idList = (raw: unknown): string[] =>
  Array.isArray(raw) ? [...new Set(raw.filter((id): id is string => typeof id === "string" && PLUGIN_ID.test(id)))].slice(0, 200) : [];
const SETTINGS_FILE = "settings.json";
const PROFILES_FILE = "profiles.json";

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function parseSource(raw: unknown): RegistrySource {
  if (!isObject(raw) || typeof raw.url !== "string") throw new Error("A registry needs a url.");
  let url: URL;
  try {
    url = new URL(raw.url.trim());
  } catch {
    throw new Error(`Not a valid address: ${raw.url}`);
  }
  if (url.protocol !== "https:") throw new Error("Registry addresses must start with https://");
  const key = typeof raw.publicKey === "string" ? raw.publicKey.trim() : "";
  if (key) {
    try {
      crypto.createPublicKey({ key: Buffer.from(key, "base64"), format: "der", type: "spki" });
    } catch {
      throw new Error("The public key is not a base64 Ed25519 SPKI key.");
    }
  }
  return { url: url.href, ...(key ? { publicKey: key } : {}) };
}

export function activate(ctx: PluginBackendContext) {
  const dist = ctx.directory;
  // Community install layout: <plugins>/<id>/dist. The plugins folder is two levels up.
  const pluginsDirectory = path.dirname(path.dirname(dist));
  const installer = new Installer({
    pluginsDirectory,
    selfId: ctx.manifest.id,
    keptDirectory: path.join(ctx.dataDirectory, "kept"),
  });
  // PLUGIN_MANAGER_REGISTRY_URL points the official registry elsewhere for testing;
  // it must still be signed with the built-in key.
  const registryOverride = process.env.PLUGIN_MANAGER_REGISTRY_URL;
  const registries = new Registries({
    dataDirectory: ctx.dataDirectory,
    version: ctx.manifest.version,
    ...(registryOverride?.startsWith("https://") ? { officialUrl: registryOverride } : {}),
  });
  const github = new GitHubInstalls({ dataDirectory: ctx.dataDirectory, installer });
  // PLUGIN_MANAGER_APP_CATALOG_URL points the LearnHarness catalog elsewhere for testing.
  const appCatalogOverride = process.env.PLUGIN_MANAGER_APP_CATALOG_URL;
  const appCatalog = new AppCatalog({
    dataDirectory: ctx.dataDirectory,
    reservedIds: RESERVED_IDS,
    ...(appCatalogOverride?.startsWith("https://") ? { url: appCatalogOverride } : {}),
  });
  const readmes = new Readmes();
  const layoutOk = path.basename(dist) === "dist" && path.basename(path.dirname(dist)) === ctx.manifest.id;
  const appVersion = detectAppVersion();

  let settingsCache: Settings | undefined;
  const readSettings = async (): Promise<Settings> => {
    if (settingsCache) return settingsCache;
    try {
      const raw = JSON.parse(await fs.readFile(path.join(ctx.dataDirectory, SETTINGS_FILE), "utf8"));
      settingsCache = {
        extraRegistries: Array.isArray(raw.extraRegistries)
          ? raw.extraRegistries.flatMap((s: unknown) => {
              try {
                return [parseSource(s)];
              } catch {
                return [];
              }
            })
          : [],
        autoRefresh: raw.autoRefresh !== false,
        trustAcknowledged: raw.trustAcknowledged === true,
        reenable: idList(raw.reenable),
      };
    } catch {
      settingsCache = { ...DEFAULT_SETTINGS };
    }
    return settingsCache;
  };
  const writeSettings = async (next: Settings) => {
    await fs.mkdir(ctx.dataDirectory, { recursive: true });
    const file = path.join(ctx.dataDirectory, SETTINGS_FILE);
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(next, null, 2), { mode: 0o600 });
    await fs.rename(temp, file);
    settingsCache = next;
  };
  const writeJsonFile = async (name: string, value: unknown) => {
    await fs.mkdir(ctx.dataDirectory, { recursive: true });
    const file = path.join(ctx.dataDirectory, name);
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    await fs.rename(temp, file);
  };
  const readProfiles = async (): Promise<Profile[]> => {
    try {
      return parseProfiles(JSON.parse(await fs.readFile(path.join(ctx.dataDirectory, PROFILES_FILE), "utf8")));
    } catch {
      return [];
    }
  };
  const sources = async (): Promise<RegistrySource[]> => {
    const s = await readSettings();
    const official = registries.official();
    return [official, ...s.extraRegistries.filter((r) => r.url !== official.url)];
  };

  // Disk changes run one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  };
  const idOf = (input: unknown): string => {
    const id = isObject(input) ? input.id : undefined;
    if (typeof id !== "string" || !PLUGIN_ID.test(id)) throw new Error("Expected a plugin id.");
    return id;
  };

  const overview = async (input: unknown) => {
    const force = isObject(input) && input.refresh === true;
    const settings = await readSettings();
    const list = await sources();
    if (force || settings.autoRefresh)
      await Promise.all([registries.refresh(list, { force, signal: ctx.signal }), appCatalog.refresh({ force, signal: ctx.signal })]);
    const [catalog, app, disk, kept, githubSources, profiles, hostVersion] = await Promise.all([
      registries.catalog(list),
      appCatalog.listings(),
      installer.scan(),
      installer.keptData(),
      github.list(),
      readProfiles(),
      appVersion,
    ]);
    const merged = mergeAppCatalog<CatalogPlugin>(catalog.plugins, app.listings, (listing) => ({
      id: listing.id,
      name: listing.name,
      description: listing.description,
      author: listing.author,
      homepage: `https://github.com/${listing.repository}`,
      registry: APP_CATALOG_NAME,
      official: false,
    }));
    return {
      selfId: ctx.manifest.id,
      selfVersion: ctx.manifest.version,
      ...(hostVersion ? { appVersion: hostVersion } : {}),
      layoutOk,
      pluginsDirectory,
      settings,
      registries: catalog.statuses,
      appCatalog: { ...app.status, clashes: merged.clashes },
      plugins: merged.plugins,
      themes: catalog.themes,
      disk,
      kept,
      github: githubSources,
      profiles,
    };
  };

  ctx.handle("overview", overview);

  ctx.handle("install", (input) =>
    serial(async () => {
      if (!layoutOk) throw new Error("The Plugin Manager is not installed in a plugins folder, so it cannot install others.");
      const id = idOf(input);
      if (isObject(input) && input.source === "app-catalog") {
        // The app could not install it from its catalog (an older LearnHarness, or
        // a folder in the way): install the catalog's release zip, pinned by its sha256.
        const listing = await appCatalog.find(id);
        const release = listing?.releases.find((r) => r.version === input.version);
        if (!listing || !release) throw new Error(`${id} ${String(input.version)} is not in the LearnHarness catalog. Refresh the list and try again.`);
        const result = await installer.installVerified(
          { id, version: release.version, url: releaseUrl(listing.repository, release), sha256: release.sha256, maxBytes: APP_CATALOG_ZIP_MAX_BYTES, from: APP_CATALOG_NAME },
          ctx.signal,
        );
        await github.forget(id);
        return result;
      }
      const entry = await registries.find(await sources(), id);
      if (!entry) throw new Error(`${id} is not in any registry. Refresh the list and try again.`);
      if (!entry.package || !entry.version) throw new Error(entry.unavailable ?? `${entry.name} has no downloadable package.`);
      const result = await installer.installFromRegistry(
        { id: entry.id, version: entry.version, package: entry.package },
        ctx.signal,
      );
      await github.forget(id); // now tracked by the registry
      return result;
    }),
  );

  // The README shown when a plugin is opened: the one the LearnHarness catalog pins (as
  // Settings → Community plugins → Browse shows it), else the one at the version the
  // registry installs or it was installed from, else the copy in its folder on disk.
  ctx.handle("readme", async (input) => {
    const id = idOf(input);
    const [entry, listing, installedFromGitHub, hostVersion] = await Promise.all([
      registries.find(await sources(), id),
      appCatalog.find(id),
      github.list(),
      appVersion,
    ]);
    const release = listing
      ? (compatibleRelease(listing, hostVersion) ?? [...listing.releases].sort((a, b) => compareVersions(b.version, a.version))[0])
      : undefined;
    const candidates: ReadmeCandidate[] = [];
    if (listing && release?.readme)
      candidates.push({ from: "app-catalog", repository: listing.repository, ref: release.readme.commit, path: release.readme.path });
    if (entry?.source)
      candidates.push({ from: "registry", repository: entry.source.repo, ref: entry.source.ref, folder: entry.source.path ?? "" });
    if (listing && release) candidates.push({ from: "app-catalog", repository: listing.repository, ref: release.tag, folder: "" });
    const gh = installedFromGitHub.find((g) => g.id === id);
    if (gh) candidates.push({ from: "github", repository: gh.repo, ref: gh.tag, folder: "" });
    const home = entry && !entry.source ? repositoryOf(entry) : undefined;
    if (home) candidates.push({ from: "homepage", repository: home, ref: "HEAD", folder: "" });
    const folder = path.join(pluginsDirectory, id);
    return readmes.find(candidates, [path.join(folder, "dist"), folder], ctx.signal);
  });

  ctx.handle("install-github", (input) =>
    serial(async () => {
      if (!layoutOk) throw new Error("The Plugin Manager is not installed in a plugins folder, so it cannot install others.");
      const repo = isObject(input) && typeof input.repo === "string" ? input.repo : "";
      return github.install(repo, ctx.signal);
    }),
  );

  ctx.handle("check-github", async () => {
    const disk = await installer.scan();
    return github.checkUpdates(new Map(disk.flatMap((d) => (d.version ? [[d.id, d.version] as const] : []))), ctx.signal);
  });

  ctx.handle("uninstall", (input) =>
    serial(async () => {
      const id = idOf(input);
      const deleteData = isObject(input) && input.deleteData === true;
      const result = await installer.uninstall(id, { deleteData });
      await github.forget(id);
      return result;
    }),
  );

  ctx.handle("rollback", (input) => serial(() => installer.rollBack(idOf(input))));
  // After the app's catalog installed a plugin: bring back data kept from an earlier uninstall.
  ctx.handle("restore-kept", (input) => serial(() => installer.restoreKept(idOf(input))));
  ctx.handle("forget-data", (input) => serial(() => installer.forgetData(idOf(input))));

  // Profiles: saved as a whole list; edits run one at a time with the disk changes.
  ctx.handle("profile-save", (input) =>
    serial(async () => {
      if (!isObject(input)) throw new Error("Expected a profile.");
      const shared = parseSharedProfile(input);
      const profiles = await readProfiles();
      const id = typeof input.id === "string" && profiles.some((p) => p.id === input.id) ? input.id : crypto.randomUUID();
      const profile: Profile = { id, ...shared, updatedAt: new Date().toISOString() };
      const index = profiles.findIndex((p) => p.id === id);
      if (index >= 0) profiles[index] = profile;
      else if (profiles.length >= MAX_PROFILES) throw new Error(`At most ${MAX_PROFILES} profiles.`);
      else profiles.push(profile);
      await writeJsonFile(PROFILES_FILE, { profiles });
      return profile;
    }),
  );
  ctx.handle("profile-delete", (input) =>
    serial(async () => {
      const id = isObject(input) && typeof input.id === "string" ? input.id : "";
      await writeJsonFile(PROFILES_FILE, { profiles: (await readProfiles()).filter((p) => p.id !== id) });
    }),
  );

  ctx.handle("settings", async (input) => {
    const current = await readSettings();
    if (!isObject(input)) return current;
    const next: Settings = { ...current };
    if (typeof input.autoRefresh === "boolean") next.autoRefresh = input.autoRefresh;
    if (typeof input.trustAcknowledged === "boolean") next.trustAcknowledged = input.trustAcknowledged;
    if (Array.isArray(input.reenable)) next.reenable = idList(input.reenable);
    if (Array.isArray(input.extraRegistries)) {
      if (input.extraRegistries.length > 20) throw new Error("At most 20 extra registries.");
      const parsed = input.extraRegistries.map(parseSource);
      const urls = new Set<string>();
      next.extraRegistries = parsed.filter((s) => !urls.has(s.url) && urls.add(s.url));
    }
    await writeSettings(next);
    return next;
  });
}
