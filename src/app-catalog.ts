/**
 * Download and cache the LearnHarness catalog feed (see shared/app-catalog.ts).
 * The feed is not signed; it comes over HTTPS from the LearnHarness website,
 * the same place the app itself reads it, and every release in it is pinned by
 * sha256. A failed download keeps showing the last good copy.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fetchBytes, type FetchLike } from "./net.ts";
import { APP_CATALOG_MAX_BYTES, APP_CATALOG_URL, parseAppCatalog, type AppCatalogListing } from "./shared/app-catalog.ts";
import { STALE_MS } from "./registries.ts";

const CACHE_FILE = "app-catalog-cache.json";

export interface AppCatalogStatus {
  url: string;
  fetchedAt?: string;
  error?: string;
  plugins: number;
  /** Listings that failed validation, with the reason. */
  skipped: string[];
  /** Ids the catalog and a registry use for different repositories. */
  clashes: string[];
}

interface Cache {
  fetchedAt: string;
  feed: unknown;
}

export class AppCatalog {
  private cache: Cache | null | undefined;
  private error: string | undefined;
  private inflight: Promise<void> | undefined;

  constructor(
    private readonly options: {
      dataDirectory: string;
      reservedIds: ReadonlySet<string>;
      fetchImpl?: FetchLike;
      url?: string;
      now?: () => number;
    },
  ) {}

  get url(): string {
    return this.options.url ?? APP_CATALOG_URL;
  }

  private async load(): Promise<Cache | null> {
    if (this.cache !== undefined) return this.cache;
    try {
      const raw = JSON.parse(await fs.readFile(path.join(this.options.dataDirectory, CACHE_FILE), "utf8"));
      parseAppCatalog(raw?.feed, this.options.reservedIds);
      this.cache = { fetchedAt: String(raw.fetchedAt), feed: raw.feed };
    } catch {
      this.cache = null;
    }
    return this.cache;
  }

  private async save(cache: Cache): Promise<void> {
    await fs.mkdir(this.options.dataDirectory, { recursive: true });
    const file = path.join(this.options.dataDirectory, CACHE_FILE);
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(cache), { mode: 0o600 });
    await fs.rename(temp, file);
  }

  /** Download the feed again when the cached copy is stale (or always with `force`). */
  async refresh(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const cached = await this.load();
      const now = (this.options.now ?? Date.now)();
      if (!options.force && cached && now - Date.parse(cached.fetchedAt) < STALE_MS) return;
      try {
        const bytes = await fetchBytes(this.url, {
          maxBytes: APP_CATALOG_MAX_BYTES,
          ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        });
        let feed: unknown;
        try {
          feed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        } catch {
          throw new Error("The LearnHarness catalog is not valid JSON.");
        }
        parseAppCatalog(feed, this.options.reservedIds);
        this.cache = { fetchedAt: new Date(now).toISOString(), feed };
        this.error = undefined;
        await this.save(this.cache);
      } catch (error) {
        this.error = (error as Error).message;
      }
    })().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  async listings(): Promise<{ listings: AppCatalogListing[]; status: AppCatalogStatus }> {
    const cached = await this.load();
    const parsed = cached ? parseAppCatalog(cached.feed, this.options.reservedIds) : { listings: [], skipped: [] };
    return {
      listings: parsed.listings,
      status: {
        url: this.url,
        ...(cached ? { fetchedAt: cached.fetchedAt } : {}),
        ...(this.error ? { error: this.error } : {}),
        plugins: parsed.listings.length,
        skipped: parsed.skipped,
        clashes: [],
      },
    };
  }

  async find(id: string): Promise<AppCatalogListing | undefined> {
    return (await this.listings()).listings.find((l) => l.id === id);
  }
}
