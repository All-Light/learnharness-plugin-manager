/**
 * Disk side of installing: verify a downloaded package, then place it at
 * <plugins>/<id>/dist the way LearnHarness expects, keeping the previous
 * version as dist.previous and never touching the sibling data/ folder.
 *
 * Source checkouts (a plugin folder with .git, src or package.json) belong to
 * a developer and are never modified.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { PLUGIN_ID, parseRelations, type PackageRef, type Relations } from "./shared/registry.ts";
import { parseVersion } from "./shared/semver.ts";
import { fetchBytes, type FetchLike } from "./net.ts";
import { findPackageRoot, readZip } from "./zip.ts";

/** Core plugin IDs are reserved by LearnHarness; community folders with these IDs are skipped. */
export const RESERVED_IDS = new Set(["flashcards", "coding-questions", "drawing-pad", "rich-code-blocks"]);
const DEVELOPER_MARKERS = [".git", "src", "package.json"];

export interface DiskPlugin {
  id: string;
  /** "managed": only dist/ (+ data/), safe to replace. "developer": a source checkout. */
  mode: "managed" | "developer";
  version?: string;
  name?: string;
  hasPrevious: boolean;
  previousVersion?: string;
  hasData: boolean;
  /** Optional `pluginManager` block from the plugin's own manifest.json. */
  relations: Relations;
  error?: string;
}

export interface InstalledResult {
  id: string;
  version: string;
  name: string;
  /** True when a previous version was replaced (an already-loaded plugin needs a restart). */
  replaced: boolean;
  previousVersion?: string;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function readManifest(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = JSON.parse(await fs.readFile(file, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

export function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

export class Installer {
  readonly pluginsDirectory: string;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly selfId: string;
  /** Where an uninstalled plugin's data/ waits until it is reinstalled. */
  private readonly keptDirectory: string;

  constructor(options: { pluginsDirectory: string; selfId: string; keptDirectory: string; fetchImpl?: FetchLike }) {
    this.pluginsDirectory = path.resolve(options.pluginsDirectory);
    this.fetchImpl = options.fetchImpl;
    this.selfId = options.selfId;
    this.keptDirectory = path.resolve(options.keptDirectory);
  }

  /**
   * IDs whose data was kept when they were uninstalled: by the manager (moved
   * into its own data folder), or by LearnHarness's catalog, which leaves
   * <plugins>/<id>/data in place without a dist/.
   */
  async keptData(): Promise<string[]> {
    const ids = new Set<string>();
    try {
      for (const id of await fs.readdir(this.keptDirectory)) if (PLUGIN_ID.test(id)) ids.add(id);
    } catch {
      /* nothing kept by the manager */
    }
    try {
      for (const id of await fs.readdir(this.pluginsDirectory))
        if (PLUGIN_ID.test(id) && id !== this.selfId && (await this.isDataOnly(path.join(this.pluginsDirectory, id)))) ids.add(id);
    } catch {
      /* no plugins folder */
    }
    return [...ids].sort();
  }

  /** A plugin folder that holds saved data but no build and no source checkout. */
  private async isDataOnly(folder: string): Promise<boolean> {
    const stat = await fs.lstat(folder).catch(() => undefined);
    if (!stat?.isDirectory()) return false;
    if (await exists(path.join(folder, "dist"))) return false;
    for (const marker of DEVELOPER_MARKERS) if (await exists(path.join(folder, marker))) return false;
    return exists(path.join(folder, "data"));
  }

  /**
   * After LearnHarness's catalog installed a plugin into a new folder, put back
   * the data the manager kept from an earlier uninstall.
   */
  async restoreKept(id: string): Promise<boolean> {
    const folder = this.folder(id);
    const kept = path.join(this.keptDirectory, id);
    if (!(await exists(kept)) || !(await exists(path.join(folder, "dist"))) || (await exists(path.join(folder, "data")))) return false;
    await fs.rename(kept, path.join(folder, "data"));
    return true;
  }

  private folder(id: string): string {
    if (!PLUGIN_ID.test(id) || id.length > 128) throw new Error(`Invalid plugin id: ${id}`);
    if (RESERVED_IDS.has(id)) throw new Error(`“${id}” is reserved for a LearnHarness Core plugin.`);
    return path.join(this.pluginsDirectory, id);
  }

  private async assertManaged(id: string): Promise<string> {
    const root = this.folder(id);
    const stat = await fs.lstat(root).catch(() => undefined);
    if (stat?.isSymbolicLink()) throw new Error(`The ${id} plugin folder is a symbolic link; not changing it.`);
    if (stat && !stat.isDirectory()) throw new Error(`${root} is not a folder; not changing it.`);
    for (const marker of DEVELOPER_MARKERS)
      if (await exists(path.join(root, marker)))
        throw new Error(
          `${id} is a source checkout (it has ${marker}). Update it with git and npm run build; the Plugin Manager leaves it alone.`,
        );
    for (const sub of ["dist", "dist.previous"]) {
      const s = await fs.lstat(path.join(root, sub)).catch(() => undefined);
      if (s?.isSymbolicLink()) throw new Error(`${id}/${sub} is a symbolic link; not changing it.`);
    }
    return root;
  }

  /** Every folder in the plugins directory, with what the manager knows about it. */
  async scan(): Promise<DiskPlugin[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.pluginsDirectory);
    } catch {
      return [];
    }
    const out: DiskPlugin[] = [];
    for (const id of names.sort()) {
      if (!PLUGIN_ID.test(id)) continue;
      const root = path.join(this.pluginsDirectory, id);
      const stat = await fs.lstat(root).catch(() => undefined);
      if (!stat?.isDirectory()) continue;
      let developer = false;
      for (const marker of DEVELOPER_MARKERS) if (await exists(path.join(root, marker))) developer = true;
      const manifest = await readManifest(path.join(root, "dist", "manifest.json"));
      const previous = await readManifest(path.join(root, "dist.previous", "manifest.json"));
      let relations: Relations = {};
      let error: string | undefined;
      try {
        relations = parseRelations(manifest?.pluginManager, `${id} manifest pluginManager`);
      } catch (e) {
        error = (e as Error).message;
      }
      out.push({
        id,
        mode: developer ? "developer" : "managed",
        ...(typeof manifest?.version === "string" ? { version: manifest.version } : {}),
        ...(typeof manifest?.name === "string" ? { name: manifest.name } : {}),
        hasPrevious: !!previous,
        ...(typeof previous?.version === "string" ? { previousVersion: previous.version } : {}),
        hasData: await exists(path.join(root, "data")),
        relations,
        ...(error ? { error } : {}),
        ...(!manifest ? { error: "No dist/manifest.json (not a built plugin)." } : {}),
      });
    }
    return out;
  }

  /** Download, verify against the registry's checksum, and install. */
  async installFromRegistry(
    entry: { id: string; version: string; package: PackageRef },
    signal?: AbortSignal,
  ): Promise<InstalledResult> {
    return this.installVerified(
      { id: entry.id, version: entry.version, url: entry.package.url, sha256: entry.package.sha256, size: entry.package.size, root: entry.package.root },
      signal,
    );
  }

  /**
   * Download a zip pinned by sha256 and install it. `size` is checked exactly
   * when known; otherwise the download is capped at `maxBytes`. `root`, when
   * given, is the folder in the zip the manifest must be in.
   */
  async installVerified(
    entry: { id: string; version: string; url: string; sha256: string; size?: number; maxBytes?: number; root?: string; from?: string },
    signal?: AbortSignal,
  ): Promise<InstalledResult> {
    await this.assertManaged(entry.id);
    const bytes = await fetchBytes(entry.url, {
      maxBytes: entry.size ?? entry.maxBytes ?? 100 * 1024 * 1024,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      ...(signal ? { signal } : {}),
    });
    if ((entry.size !== undefined && bytes.byteLength !== entry.size) || sha256(bytes) !== entry.sha256)
      throw new Error(
        `The download of ${entry.id} does not match the checksum in ${entry.from ?? "the registry"}. Nothing was installed.`,
      );
    return this.installZip(bytes, { id: entry.id, version: entry.version, ...(entry.root !== undefined ? { root: entry.root } : {}) });
  }

  /**
   * Install a package zip. `expect` pins what the zip must contain; without it
   * (installing from an arbitrary GitHub release) the manifest decides the id.
   */
  async installZip(
    bytes: Uint8Array,
    expect: { id?: string; version?: string; root?: string } = {},
  ): Promise<InstalledResult> {
    const files = readZip(bytes);
    const root = findPackageRoot(files);
    if (expect.root !== undefined && expect.root !== root)
      throw new Error(`The package layout changed (expected ${expect.root || "the zip root"}, found ${root || "the zip root"}).`);
    let manifest: Record<string, unknown>;
    try {
      manifest = JSON.parse(new TextDecoder().decode(files.get(`${root}manifest.json`)));
    } catch {
      throw new Error("The package's manifest.json is not valid JSON.");
    }
    const id = manifest?.id;
    if (typeof id !== "string" || !PLUGIN_ID.test(id)) throw new Error("The package's manifest has no valid id.");
    if (manifest.apiVersion !== 1) throw new Error(`${id} uses plugin API ${String(manifest.apiVersion)}; LearnHarness supports 1.`);
    if (expect.id !== undefined && id !== expect.id)
      throw new Error(`The package is for “${id}”, not “${expect.id}”. Nothing was installed.`);
    const version = manifest.version;
    if (typeof version !== "string" || !parseVersion(version)) throw new Error(`${id} has no valid version.`);
    if (expect.version !== undefined && version !== expect.version)
      throw new Error(`The package is version ${version}; the registry promised ${expect.version}.`);
    if (typeof manifest.name !== "string" || !manifest.name.trim()) throw new Error(`${id} has no name.`);
    if (!manifest.main && !manifest.backend) throw new Error(`${id} has neither a frontend nor a backend entry.`);

    const inner = new Map<string, Uint8Array>();
    for (const [name, data] of files) {
      if (!name.startsWith(root)) continue;
      const rel = name.slice(root.length);
      if (rel === "data" || rel.startsWith("data/")) throw new Error("Refusing a package that contains data/.");
      if (rel.split("/").some((p) => p === "node_modules" || p === ".git"))
        throw new Error("Refusing a package that contains node_modules or .git.");
      inner.set(rel, data);
    }
    for (const key of ["main", "backend", "styles"] as const) {
      const entry = manifest[key];
      if (entry === undefined) continue;
      if (typeof entry !== "string" || entry.includes("/") || !inner.has(entry))
        throw new Error(`${id}: the package is missing its ${key} file (${String(entry)}).`);
    }

    const folder = await this.assertManaged(id);
    const fresh = !(await exists(folder));
    await fs.mkdir(folder, { recursive: true });
    const staging = path.join(folder, `.pm-staging-${crypto.randomUUID()}`);
    try {
      for (const [rel, data] of inner) {
        const target = path.resolve(staging, rel);
        if (!target.startsWith(staging + path.sep)) throw new Error(`Unsafe path in package: ${rel}`);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, data, { flag: "wx" });
      }
      const previous = await readManifest(path.join(folder, "dist", "manifest.json"));
      await this.swapIn(folder, staging);
      const kept = path.join(this.keptDirectory, id);
      if (fresh && (await exists(kept)) && !(await exists(path.join(folder, "data"))))
        await fs.rename(kept, path.join(folder, "data")).catch(() => {});
      return {
        id,
        version,
        name: manifest.name,
        replaced: !!previous,
        ...(typeof previous?.version === "string" ? { previousVersion: previous.version } : {}),
      };
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** dist -> dist.previous, replacement -> dist; puts dist back if the swap fails. */
  private async swapIn(folder: string, replacement: string): Promise<void> {
    const dist = path.join(folder, "dist");
    const previous = path.join(folder, "dist.previous");
    const hadDist = await exists(dist);
    if (hadDist) {
      await fs.rm(previous, { recursive: true, force: true });
      await fs.rename(dist, previous);
    }
    try {
      await fs.rename(replacement, dist);
    } catch (error) {
      if (hadDist) await fs.rename(previous, dist).catch(() => {});
      throw error;
    }
  }

  /** Restore dist.previous. */
  async rollBack(id: string): Promise<InstalledResult> {
    const folder = await this.assertManaged(id);
    const previous = path.join(folder, "dist.previous");
    const manifest = await readManifest(path.join(previous, "manifest.json"));
    if (!manifest) throw new Error(`No previous version of ${id} is kept.`);
    const aside = path.join(folder, `.pm-rollback-${crypto.randomUUID()}`);
    await fs.rename(previous, aside);
    try {
      await this.swapIn(folder, aside);
    } finally {
      await fs.rm(aside, { recursive: true, force: true }).catch(() => {});
    }
    return {
      id,
      version: String(manifest.version),
      name: String(manifest.name ?? id),
      replaced: true,
    };
  }

  /**
   * Remove a plugin. Its data/ folder (settings and records) is moved into the
   * manager's own data unless `deleteData` is set, and moved back when the
   * plugin is installed again. (A plugin folder holding only data/ would show
   * up in LearnHarness as a broken package, so it cannot stay in place.)
   */
  async uninstall(id: string, options: { deleteData?: boolean } = {}): Promise<{ keptData: boolean }> {
    if (id === this.selfId)
      throw new Error("The Plugin Manager cannot uninstall itself. Remove it in Settings → Community plugins.");
    const folder = await this.assertManaged(id);
    if (!(await exists(folder))) throw new Error(`${id} is not installed.`);
    const data = path.join(folder, "data");
    let keptData = false;
    if (!options.deleteData && (await exists(data))) {
      const kept = path.join(this.keptDirectory, id);
      await fs.mkdir(this.keptDirectory, { recursive: true });
      await fs.rm(kept, { recursive: true, force: true });
      await fs.rename(data, kept);
      keptData = true;
    }
    await fs.rm(folder, { recursive: true, force: true });
    return { keptData };
  }

  /**
   * Permanently delete data kept from an uninstalled plugin, including a
   * folder LearnHarness's catalog left with only data/ in it.
   */
  async forgetData(id: string): Promise<void> {
    if (!PLUGIN_ID.test(id)) throw new Error(`Invalid plugin id: ${id}`);
    await fs.rm(path.join(this.keptDirectory, id), { recursive: true, force: true });
    if (RESERVED_IDS.has(id) || id === this.selfId) return;
    const folder = path.join(this.pluginsDirectory, id);
    if (await this.isDataOnly(folder)) await fs.rm(folder, { recursive: true, force: true });
  }
}
