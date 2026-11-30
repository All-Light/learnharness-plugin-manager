/**
 * Install any plugin straight from a public GitHub repository's latest
 * release, for plugins that are not (yet) in a registry: your own plugins,
 * or something a friend just published. The release must contain a built
 * plugin zip. GitHub's published sha256 digest is checked when available.
 *
 * These installs are not reviewed by anyone; the UI says so.
 */
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fetchBytes, fetchJson, type FetchLike } from "./net.ts";
import { sha256, type Installer, type InstalledResult } from "./installer.ts";
import { isNewer } from "./shared/semver.ts";

const MAX_PACKAGE_BYTES = 100 * 1024 * 1024;
const SOURCES_FILE = "github-sources.json";

export interface GitHubSource {
  /** owner/repo */
  repo: string;
  id: string;
  version: string;
  tag: string;
  installedAt: string;
  latestVersion?: string;
  latestTag?: string;
  checkedAt?: string;
}

interface Release {
  tag: string;
  asset: { name: string; url: string; size: number; digest?: string };
}

export function parseRepo(input: string): string {
  const text = input.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const m =
    /^(?:https:\/\/github\.com\/)?([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})(?:\/.*)?$/.exec(text);
  if (!m || m[2] === "." || m[2] === "..") throw new Error("Enter a GitHub repository as owner/name or its https://github.com/… address.");
  return `${m[1]}/${m[2]}`;
}

/** Pick the plugin zip among a release's assets. */
export function pickAsset(
  assets: { name: string; browser_download_url: string; size: number; digest?: string | null }[],
): Release["asset"] {
  const zips = assets.filter((a) => /\.zip$/i.test(a.name) && !/source|src/i.test(a.name));
  if (!zips.length) throw new Error("The latest release has no plugin .zip attached.");
  const versioned = zips.filter((a) => /\d+\.\d+\.\d+/.test(a.name));
  const chosen = (versioned.length === 1 ? versioned : zips)[0]!;
  if (zips.length > 1 && versioned.length !== 1)
    throw new Error(`The latest release has several zips (${zips.map((z) => z.name).join(", ")}); cannot tell which is the plugin.`);
  return {
    name: chosen.name,
    url: chosen.browser_download_url,
    size: chosen.size,
    ...(chosen.digest ? { digest: chosen.digest } : {}),
  };
}

export class GitHubInstalls {
  constructor(
    private readonly options: {
      dataDirectory: string;
      installer: Installer;
      fetchImpl?: FetchLike;
      apiBase?: string;
    },
  ) {}

  private get net() {
    return this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {};
  }

  async list(): Promise<GitHubSource[]> {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(this.options.dataDirectory, SOURCES_FILE), "utf8"));
      return Array.isArray(raw) ? raw : [];
    } catch {
      return [];
    }
  }

  private async save(list: GitHubSource[]) {
    await fs.mkdir(this.options.dataDirectory, { recursive: true });
    const file = path.join(this.options.dataDirectory, SOURCES_FILE);
    const temp = `${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(list, null, 2), { mode: 0o600 });
    await fs.rename(temp, file);
  }

  private async latest(repo: string, signal?: AbortSignal): Promise<Release> {
    const base = this.options.apiBase ?? "https://api.github.com";
    let raw: any;
    try {
      raw = await fetchJson(`${base}/repos/${repo}/releases/latest`, {
        maxBytes: 2 * 1024 * 1024,
        headers: { accept: "application/vnd.github+json" },
        ...this.net,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if ((error as { status?: number }).status === 404)
        throw new Error(`${repo} has no published release (or the repository is private).`);
      throw error;
    }
    if (!Array.isArray(raw?.assets) || typeof raw?.tag_name !== "string")
      throw new Error("GitHub returned an unexpected release format.");
    return { tag: raw.tag_name, asset: pickAsset(raw.assets) };
  }

  async install(input: string, signal?: AbortSignal): Promise<InstalledResult & { repo: string }> {
    const repo = parseRepo(input);
    const release = await this.latest(repo, signal);
    if (release.asset.size > MAX_PACKAGE_BYTES) throw new Error("The release zip is too large.");
    const bytes = await fetchBytes(release.asset.url, {
      maxBytes: release.asset.size,
      ...this.net,
      ...(signal ? { signal } : {}),
    });
    const digest = release.asset.digest;
    if (digest?.startsWith("sha256:") && digest.slice(7) !== sha256(bytes))
      throw new Error("The download does not match the checksum GitHub published for it. Nothing was installed.");
    const result = await this.options.installer.installZip(bytes);
    const list = (await this.list()).filter((s) => s.id !== result.id);
    list.push({ repo, id: result.id, version: result.version, tag: release.tag, installedAt: new Date().toISOString() });
    await this.save(list);
    return { ...result, repo };
  }

  /** Look up each GitHub-installed plugin's latest release. */
  async checkUpdates(installedVersions: Map<string, string>, signal?: AbortSignal): Promise<GitHubSource[]> {
    const list = await this.list();
    for (const source of list) {
      try {
        const release = await this.latest(source.repo, signal);
        const v = /(\d+\.\d+\.\d+)/.exec(release.tag)?.[1];
        source.latestTag = release.tag;
        if (v) source.latestVersion = v;
        source.checkedAt = new Date().toISOString();
      } catch {
        /* keep the previous answer; shown as unknown */
      }
      const current = installedVersions.get(source.id);
      if (current) source.version = current;
    }
    await this.save(list);
    return list;
  }

  async forget(id: string): Promise<void> {
    await this.save((await this.list()).filter((s) => s.id !== id));
  }
}

export function hasGitHubUpdate(source: GitHubSource): boolean {
  return !!source.latestVersion && isNewer(source.latestVersion, source.version);
}
