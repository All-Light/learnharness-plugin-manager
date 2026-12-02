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
import { Installer } from "./installer.ts";
import { Registries, type RegistrySource } from "./registries.ts";
import { GitHubInstalls } from "./github.ts";
import { PLUGIN_ID } from "./shared/registry.ts";

export interface Settings {
  /** Extra registries the user added (the official one is always first). */
  extraRegistries: RegistrySource[];
  /** Download registry updates automatically (every 6 hours while open). */
  autoRefresh: boolean;
  /** The one-time "plugins are trusted code" notice was acknowledged. */
  trustAcknowledged: boolean;
}

const DEFAULT_SETTINGS: Settings = { extraRegistries: [], autoRefresh: true, trustAcknowledged: false };
const SETTINGS_FILE = "settings.json";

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
  const layoutOk = path.basename(dist) === "dist" && path.basename(path.dirname(dist)) === ctx.manifest.id;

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
    if (force || settings.autoRefresh) await registries.refresh(list, { force, signal: ctx.signal });
    const [catalog, disk, kept, githubSources] = await Promise.all([
      registries.catalog(list),
      installer.scan(),
      installer.keptData(),
      github.list(),
    ]);
    return {
      selfId: ctx.manifest.id,
      selfVersion: ctx.manifest.version,
      layoutOk,
      pluginsDirectory,
      settings,
      registries: catalog.statuses,
      plugins: catalog.plugins,
      themes: catalog.themes,
      disk,
      kept,
      github: githubSources,
    };
  };

  ctx.handle("overview", overview);

  ctx.handle("install", (input) =>
    serial(async () => {
      if (!layoutOk) throw new Error("The Plugin Manager is not installed in a plugins folder, so it cannot install others.");
      const id = idOf(input);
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
  ctx.handle("forget-data", (input) => serial(() => installer.forgetData(idOf(input))));

  ctx.handle("settings", async (input) => {
    const current = await readSettings();
    if (!isObject(input)) return current;
    const next: Settings = { ...current };
    if (typeof input.autoRefresh === "boolean") next.autoRefresh = input.autoRefresh;
    if (typeof input.trustAcknowledged === "boolean") next.trustAcknowledged = input.trustAcknowledged;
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
