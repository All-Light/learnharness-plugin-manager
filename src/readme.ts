/**
 * Find a plugin's README (see shared/readme.ts). Candidates are tried in
 * order; the first README found wins. A README pinned by the LearnHarness
 * catalog is read from that exact commit, the others from the release or
 * commit the plugin is installed from. When GitHub cannot be reached, the
 * README in the installed plugin's folder is shown instead.
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fetchBytes, fetchJson, HttpError, type FetchLike } from "./net.ts";
import { isRepositoryPath } from "./shared/app-catalog.ts";
import { README_MAX_BYTES, REPOSITORY, rawFile, type Readme, type ReadmeSource } from "./shared/readme.ts";

export type ReadmeCandidate = {
  from: Exclude<Readme["from"], "local">;
  repository: string;
  ref: string;
} & (
  | { /** The README's exact path. */ path: string }
  | { /** The folder whose README to show ("" = the repository's root). */ folder: string }
);

/** Results are kept this long; most refs are commits or release tags and never change. */
const CACHE_MS = 60 * 60 * 1000;
const CACHE_ENTRIES = 64;
const TIMEOUT_MS = 20_000;
const README_FILE = /^readme(?:\.(?:md|markdown|txt))?$/i;

function decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes).replace(/^﻿/, "");
}

function valid(c: ReadmeCandidate): boolean {
  if (!REPOSITORY.test(c.repository) || !c.ref || c.ref.length > 256 || !isRepositoryPath(c.ref)) return false;
  return "path" in c ? isRepositoryPath(c.path) : c.folder === "" || isRepositoryPath(c.folder);
}

export class Readmes {
  private readonly cache = new Map<string, { at: number; readme: Promise<Readme | null> }>();

  constructor(
    private readonly options: { fetchImpl?: FetchLike; apiBase?: string; now?: () => number } = {},
  ) {}

  private now() {
    return (this.options.now ?? Date.now)();
  }

  /**
   * The first README among the candidates, else one in the given folders on
   * disk. Null when there is none; throws when GitHub failed and no copy is on disk.
   */
  async find(candidates: ReadmeCandidate[], folders: string[], signal?: AbortSignal): Promise<Readme | null> {
    let failure: unknown;
    const seen = new Set<string>();
    for (const candidate of candidates.filter(valid)) {
      const key = JSON.stringify(candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const readme = await this.cached(key, () => this.fetch(candidate, signal));
        if (readme) return readme;
      } catch (error) {
        failure ??= error;
      }
    }
    for (const folder of folders) {
      const readme = await readLocal(folder);
      if (readme) return readme;
    }
    if (failure) throw failure;
    return null;
  }

  private cached(key: string, load: () => Promise<Readme | null>): Promise<Readme | null> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < CACHE_MS) return hit.readme;
    const readme = load();
    this.cache.delete(key);
    this.cache.set(key, { at: this.now(), readme });
    if (this.cache.size > CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    // Failures are not kept: the next attempt asks GitHub again.
    readme.catch(() => this.cache.get(key)?.readme === readme && this.cache.delete(key));
    return readme;
  }

  private net(signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(TIMEOUT_MS);
    return {
      maxBytes: README_MAX_BYTES,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    };
  }

  private async fetch(c: ReadmeCandidate, signal?: AbortSignal): Promise<Readme | null> {
    const exact = "path" in c ? c.path : [c.folder, "README.md"].filter(Boolean).join("/");
    const source = (p: string): ReadmeSource => ({ repository: c.repository, ref: c.ref, path: p });
    try {
      const bytes = await fetchBytes(rawFile(c.repository, c.ref, exact), this.net(signal));
      return { markdown: decode(bytes), source: source(exact), from: c.from };
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 404)) throw error;
      if ("path" in c) return null;
    }
    // Not README.md: ask GitHub which file is the folder's README (readme.md, README.rst, …).
    const base = this.options.apiBase ?? "https://api.github.com";
    const folder = c.folder ? `/${c.folder.split("/").map(encodeURIComponent).join("/")}` : "";
    let raw: unknown;
    try {
      raw = await fetchJson(`${base}/repos/${c.repository}/readme${folder}?ref=${encodeURIComponent(c.ref)}`, {
        ...this.net(signal),
        maxBytes: README_MAX_BYTES * 2,
        headers: { accept: "application/vnd.github+json" },
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      if (error instanceof HttpError && (error.status === 403 || error.status === 429))
        throw new Error("GitHub is limiting requests right now. Try again in a few minutes.");
      throw error;
    }
    const body = raw as { path?: unknown; content?: unknown; encoding?: unknown };
    if (typeof body?.content !== "string" || body.encoding !== "base64" || !isRepositoryPath(body.path))
      throw new Error("GitHub returned an unexpected README format.");
    const bytes = Buffer.from(body.content, "base64");
    if (bytes.byteLength > README_MAX_BYTES) throw new Error("The README is too large to show.");
    return { markdown: decode(bytes), source: source(body.path), from: c.from };
  }
}

/** The README in a plugin's folder on disk, if it has one. */
export async function readLocal(folder: string): Promise<Readme | null> {
  let names: string[];
  try {
    names = await fs.readdir(folder);
  } catch {
    return null;
  }
  for (const name of names.filter((n) => README_FILE.test(n)).sort()) {
    const file = path.join(folder, name);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > README_MAX_BYTES) continue;
      return { markdown: decode(await fs.readFile(file)), from: "local" };
    } catch {
      /* try the next one */
    }
  }
  return null;
}
