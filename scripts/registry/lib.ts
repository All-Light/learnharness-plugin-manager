/** Shared helpers for the registry pipeline (CI). */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHealth, parseRegistry, type Health, type Registry, type RegistryPlugin, type Relations } from "../../src/shared/registry.ts";
import { verifySignature } from "../../src/registries.ts";
import { REGISTRY_PUBLIC_KEY, REGISTRY_URL } from "../../src/registry-key.ts";
import { findPackageRoot, readZip } from "../../src/zip.ts";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const OUT = path.join(ROOT, "registry-out");

export interface SourcePlugin extends Relations {
  id: string;
  /** Row name on the awesome list this entry covers. */
  awesome?: string;
  /** owner/repo, or "self" for this repository. */
  repo?: string;
  path?: string;
  from?: "release" | "build";
  /** Pin a release tag or commit; default: latest release / default-branch HEAD. */
  ref?: string;
  /** Regex selecting the release asset when a release has several zips. */
  asset?: string;
  name?: string;
  description?: string;
  author?: string;
  homepage?: string;
  note?: string;
  beta?: boolean;
  tags?: string[];
  unavailable?: string;
}
export interface Sources {
  registryName: string;
  releaseRepo: string;
  releaseTag: string;
  awesomeRepo: string;
  plugins: SourcePlugin[];
  themes: { awesome: string; file: string }[];
}

export function readSources(): Sources {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "registry", "sources.json"), "utf8"));
}

export function sha256(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;

export async function gh(pathname: string): Promise<any> {
  const response = await fetch(`https://api.github.com/${pathname.replace(/^\//, "")}`, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "learnharness-plugin-manager-registry",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`GitHub API ${pathname}: ${response.status} ${await response.text()}`);
  return response.json();
}

export async function download(url: string, maxBytes = 150 * 1024 * 1024): Promise<Uint8Array> {
  const response = await fetch(url, { headers: { "user-agent": "learnharness-plugin-manager-registry" } });
  if (!response.ok) throw new Error(`Download ${url}: ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new Error(`Download ${url}: too large`);
  return bytes;
}

export interface Inspected {
  root: string;
  manifest: Record<string, any>;
}

/** Read a plugin zip without executing anything; checks the manifest is installable. */
export function inspectZip(bytes: Uint8Array): Inspected {
  const files = readZip(bytes);
  const root = findPackageRoot(files);
  const manifest = JSON.parse(new TextDecoder().decode(files.get(`${root}manifest.json`)));
  if (manifest?.apiVersion !== 1) throw new Error(`apiVersion ${manifest?.apiVersion}`);
  if (typeof manifest.id !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(manifest.id)) throw new Error("bad id");
  if (!/^\d+\.\d+\.\d+$/.test(String(manifest.version))) throw new Error("bad version");
  for (const key of ["main", "backend", "styles"])
    if (manifest[key] !== undefined && !files.has(`${root}${manifest[key]}`)) throw new Error(`missing ${key} ${manifest[key]}`);
  for (const name of files.keys())
    if (name.startsWith(`${root}data/`)) throw new Error("package contains data/");
  return { root, manifest };
}

export function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Stable key for a source, usable as an artifact name. */
export function keyOf(repo: string, sub?: string): string {
  return `${repo}${sub ? `-${sub}` : ""}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

/** The currently published registry, signature-checked; undefined if there is none. */
export async function previousRegistryDoc(): Promise<Registry | undefined> {
  try {
    const [doc, sig] = await Promise.all([download(REGISTRY_URL, 8 * 1024 * 1024), download(`${REGISTRY_URL}.sig`, 1024)]);
    if (!verifySignature(doc, new TextDecoder().decode(sig), REGISTRY_PUBLIC_KEY)) throw new Error("bad signature");
    return parseRegistry(JSON.parse(new TextDecoder().decode(doc)));
  } catch (error) {
    console.log(`[registry] no usable previous registry (${(error as Error).message})`);
    return undefined;
  }
}

/** The currently published registry's plugins, by id. */
export async function previousRegistry(): Promise<Map<string, RegistryPlugin>> {
  return new Map((await previousRegistryDoc())?.plugins.map((p) => [p.id, p]) ?? []);
}

/** Every release of a repository (newest first), following pagination. */
export async function allReleases(repo: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await gh(`repos/${repo}/releases?per_page=100&page=${page}`);
    if (!Array.isArray(batch) || !batch.length) break;
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

/** Plugin zips among a release's files: .zip, not a source archive, optionally matching a pattern. */
export function pluginZips(assets: any[], pattern?: string): any[] {
  return assets.filter(
    (a) => /\.zip$/i.test(a.name) && !/source|src/i.test(a.name) && (!pattern || new RegExp(pattern).test(a.name)),
  );
}

/**
 * Load-test results, published by the plugin-health workflow as health.json on
 * the registry release: { schema: 1, results: { [id]: { sha256, app, status, checked, detail? } } }.
 * A result applies only to the exact package (sha256) that was tested.
 */
export interface HealthFile {
  schema: 1;
  results: Record<string, Health & { sha256: string }>;
}

export function parseHealthFile(raw: unknown): HealthFile {
  const results: HealthFile["results"] = {};
  const obj = raw as { schema?: unknown; results?: Record<string, unknown> } | undefined;
  if (!obj || obj.schema !== 1 || typeof obj.results !== "object" || !obj.results) throw new Error("invalid health.json");
  for (const [id, value] of Object.entries(obj.results)) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) continue;
    const sha = (value as { sha256?: unknown })?.sha256;
    if (typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha)) continue;
    try {
      results[id] = { ...parseHealth(value, `health ${id}`), sha256: sha };
    } catch {
      /* drop a malformed result */
    }
  }
  return { schema: 1, results };
}

export async function publishedHealth(releaseRepo: string, tag: string): Promise<HealthFile> {
  try {
    const bytes = await download(`https://github.com/${releaseRepo}/releases/download/${tag}/health.json`, 2 * 1024 * 1024);
    return parseHealthFile(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return { schema: 1, results: {} };
  }
}
