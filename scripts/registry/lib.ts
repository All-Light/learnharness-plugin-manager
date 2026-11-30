/** Shared helpers for the registry pipeline (CI). */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseRegistry, type RegistryPlugin, type Relations } from "../../src/shared/registry.ts";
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

/** The currently published registry (signature-checked), by plugin id. */
export async function previousRegistry(): Promise<Map<string, RegistryPlugin>> {
  try {
    const [doc, sig] = await Promise.all([download(REGISTRY_URL, 8 * 1024 * 1024), download(`${REGISTRY_URL}.sig`, 1024)]);
    if (!verifySignature(doc, new TextDecoder().decode(sig), REGISTRY_PUBLIC_KEY)) throw new Error("bad signature");
    const registry = parseRegistry(JSON.parse(new TextDecoder().decode(doc)));
    return new Map(registry.plugins.map((p) => [p.id, p]));
  } catch (error) {
    console.log(`[registry] no usable previous registry (${(error as Error).message})`);
    return new Map();
  }
}
