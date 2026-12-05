/**
 * Fetch, verify, cache and merge registries.
 *
 * The official registry must carry a valid Ed25519 signature from the key
 * built into this plugin. Registries the user adds may name their own public
 * key (then the signature is required) or be unsigned (shown as such). Every
 * package is still checked against the sha256 its registry lists.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fetchBytes, type FetchLike } from "./net.ts";
import { parseRegistry, type Registry, type RegistryPlugin, type RegistryTheme } from "./shared/registry.ts";
import type { AppCatalogInfo } from "./shared/app-catalog.ts";
import { REGISTRY_PUBLIC_KEY, REGISTRY_URL } from "./registry-key.ts";

const MAX_REGISTRY_BYTES = 8 * 1024 * 1024;
const MAX_SIG_BYTES = 1024;
export const STALE_MS = 6 * 60 * 60 * 1000;
const CACHE_FILE = "registry-cache.json";

export interface RegistrySource {
  url: string;
  /** Base64 SPKI Ed25519 key; when set, `<url>.sig` must verify. */
  publicKey?: string;
  official?: boolean;
}

export interface RegistryStatus {
  url: string;
  name: string;
  official: boolean;
  signed: boolean;
  fetchedAt?: string;
  generatedAt?: string;
  error?: string;
  plugins: number;
  themes: number;
}

interface CacheEntry {
  fetchedAt: string;
  signed: boolean;
  registry: Registry;
  /** Plugin Manager version that parsed and saved this copy. A copy saved by
   * another version may lack fields that version did not know, so it is
   * downloaded again (and shown until the new copy arrives). */
  writtenBy?: string;
}

export interface CatalogPlugin extends RegistryPlugin {
  registry: string;
  official: boolean;
  /** Its listing in the LearnHarness catalog, when it has one (added by the backend). */
  appCatalog?: AppCatalogInfo;
}
export interface CatalogTheme extends RegistryTheme {
  registry: string;
}

export function verifySignature(bytes: Uint8Array, signatureBase64: string, publicKey: string): boolean {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    const signature = Buffer.from(signatureBase64.trim(), "base64");
    return signature.length === 64 && crypto.verify(null, bytes, key, signature);
  } catch {
    return false;
  }
}

export class Registries {
  private cache: Record<string, CacheEntry> | undefined;
  private errors: Record<string, string> = {};
  private inflight: Promise<void> | undefined;

  constructor(
    private readonly options: {
      dataDirectory: string;
      fetchImpl?: FetchLike;
      officialUrl?: string;
      officialKey?: string;
      now?: () => number;
      /** This Plugin Manager's version, recorded in the cache. */
      version?: string;
    },
  ) {}

  official(): RegistrySource {
    return {
      url: this.options.officialUrl ?? REGISTRY_URL,
      publicKey: this.options.officialKey ?? REGISTRY_PUBLIC_KEY,
      official: true,
    };
  }

  private async load(): Promise<Record<string, CacheEntry>> {
    if (this.cache) return this.cache;
    try {
      const raw = JSON.parse(await fs.readFile(path.join(this.options.dataDirectory, CACHE_FILE), "utf8"));
      const cache: Record<string, CacheEntry> = {};
      for (const [url, entry] of Object.entries(raw ?? {})) {
        try {
          const e = entry as CacheEntry;
          cache[url] = {
            fetchedAt: String(e.fetchedAt),
            signed: !!e.signed,
            registry: parseRegistry(e.registry),
            ...(typeof e.writtenBy === "string" ? { writtenBy: e.writtenBy } : {}),
          };
        } catch {
          /* drop a cache entry this version cannot read */
        }
      }
      this.cache = cache;
    } catch {
      this.cache = {};
    }
    return this.cache;
  }

  private async save(): Promise<void> {
    await fs.mkdir(this.options.dataDirectory, { recursive: true });
    const file = path.join(this.options.dataDirectory, CACHE_FILE);
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(this.cache ?? {}), { mode: 0o600 });
    await fs.rename(temp, file);
  }

  private async fetchOne(source: RegistrySource, signal?: AbortSignal): Promise<CacheEntry> {
    const net = { ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}), ...(signal ? { signal } : {}) };
    const bytes = await fetchBytes(source.url, { maxBytes: MAX_REGISTRY_BYTES, ...net });
    let signed = false;
    if (source.publicKey) {
      const sig = await fetchBytes(`${source.url}.sig`, { maxBytes: MAX_SIG_BYTES, ...net });
      if (!verifySignature(bytes, new TextDecoder().decode(sig), source.publicKey))
        throw new Error("The registry's signature is invalid; ignoring this download.");
      signed = true;
    } else if (source.official) {
      throw new Error("This build has no registry key.");
    }
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      throw new Error("The registry is not valid JSON.");
    }
    return {
      fetchedAt: new Date((this.options.now ?? Date.now)()).toISOString(),
      signed,
      registry: parseRegistry(raw),
      ...(this.options.version ? { writtenBy: this.options.version } : {}),
    };
  }

  /** Re-download registries that are stale (or all of them with `force`). */
  async refresh(sources: RegistrySource[], options: { force?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const cache = await this.load();
      const now = (this.options.now ?? Date.now)();
      let changed = false;
      await Promise.all(
        sources.map(async (source) => {
          const cached = cache[source.url];
          const sameVersion = cached?.writtenBy === this.options.version;
          if (!options.force && cached && sameVersion && now - Date.parse(cached.fetchedAt) < STALE_MS) return;
          try {
            cache[source.url] = await this.fetchOne(source, options.signal);
            delete this.errors[source.url];
            changed = true;
          } catch (error) {
            this.errors[source.url] = (error as Error).message;
          }
        }),
      );
      for (const url of Object.keys(cache))
        if (!sources.some((s) => s.url === url)) {
          delete cache[url];
          changed = true;
        }
      if (changed) await this.save();
    })().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  /** Merged catalog; earlier sources win when two registries list the same id. */
  async catalog(sources: RegistrySource[]): Promise<{
    plugins: CatalogPlugin[];
    themes: CatalogTheme[];
    statuses: RegistryStatus[];
  }> {
    const cache = await this.load();
    const plugins = new Map<string, CatalogPlugin>();
    const themes = new Map<string, CatalogTheme>();
    const statuses: RegistryStatus[] = [];
    for (const source of sources) {
      const entry = cache[source.url];
      const error = this.errors[source.url];
      statuses.push({
        url: source.url,
        name: entry?.registry.name ?? source.url,
        official: !!source.official,
        signed: !!entry?.signed,
        ...(entry ? { fetchedAt: entry.fetchedAt, generatedAt: entry.registry.generatedAt } : {}),
        ...(error ? { error } : {}),
        plugins: entry?.registry.plugins.length ?? 0,
        themes: entry?.registry.themes.length ?? 0,
      });
      if (!entry) continue;
      for (const p of entry.registry.plugins)
        if (!plugins.has(p.id)) plugins.set(p.id, { ...p, registry: entry.registry.name, official: !!source.official });
      for (const t of entry.registry.themes)
        if (!themes.has(t.id)) themes.set(t.id, { ...t, registry: entry.registry.name });
    }
    return { plugins: [...plugins.values()], themes: [...themes.values()], statuses };
  }

  async find(sources: RegistrySource[], id: string): Promise<CatalogPlugin | undefined> {
    return (await this.catalog(sources)).plugins.find((p) => p.id === id);
  }
}
