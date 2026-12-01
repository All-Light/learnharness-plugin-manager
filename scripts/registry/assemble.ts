/**
 * Step 3 (CI, has the signing key, runs no third-party code): combine the
 * resolved entries with the build results, write the final registry and sign
 * it. Package bytes are re-read and re-hashed here; nothing a build job wrote
 * about itself is trusted except the zip, which is inspected again.
 *
 * Output in registry-out/publish/: registry.json, registry.json.sig, every
 * newly built <id>-<version>-<commit>.zip and plugin-manager.zip (the stable
 * download link for new users).
 *
 * Signing key: REGISTRY_SIGNING_KEY (PEM text) or the file written by
 * npm run keygen. It must match src/registry-key.ts.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OUT, inspectZip, previousRegistryDoc, readSources, sha256, writeJson } from "./lib.ts";
import type { Resolved, ResolvedPlugin } from "./resolve.ts";
import { parseRegistry, type RegistryPlugin } from "../../src/shared/registry.ts";
import { REGISTRY_PUBLIC_KEY } from "../../src/registry-key.ts";

const sources = readSources();
const resolved: Resolved = JSON.parse(fs.readFileSync(path.join(OUT, "resolved.json"), "utf8"));
const publish = path.join(OUT, "publish");
fs.rmSync(publish, { recursive: true, force: true });
fs.mkdirSync(publish, { recursive: true });
const previousDoc = await previousRegistryDoc();
const previous = new Map(previousDoc?.plugins.map((p) => [p.id, p]) ?? []);
const assetUrl = (name: string) => `https://github.com/${sources.releaseRepo}/releases/download/${sources.releaseTag}/${name}`;

const plugins: RegistryPlugin[] = [];
const report: string[] = [];
for (const entry of resolved.plugins) {
  const { build, ...rest } = entry as ResolvedPlugin;
  if (!build) {
    plugins.push(rest as RegistryPlugin);
    continue;
  }
  const dir = path.join(OUT, "builds", build);
  let failure: string | undefined;
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    if (meta.error) throw new Error(meta.error);
    const zip = new Uint8Array(fs.readFileSync(path.join(dir, "package.zip")));
    const { root, manifest } = inspectZip(zip);
    // Curated entries name their id; auto-added ones only learn it from the build.
    if (sources.plugins.some((s) => s.id === rest.id) && manifest.id !== rest.id)
      throw new Error(`built “${manifest.id}”, expected “${rest.id}”`);
    const commit = rest.source?.ref.slice(0, 7) ?? "build";
    const name = `${manifest.id}-${manifest.version}-${commit}.zip`;
    fs.writeFileSync(path.join(publish, name), zip);
    if (manifest.id === "plugin-manager") fs.writeFileSync(path.join(publish, "plugin-manager.zip"), zip);
    plugins.push({
      ...rest,
      id: manifest.id,
      name: manifest.name ?? rest.name,
      description: manifest.description || rest.description,
      ...(manifest.author || rest.author ? { author: manifest.author || rest.author } : {}),
      version: manifest.version,
      minAppVersion: manifest.minAppVersion,
      package: { url: assetUrl(name), sha256: sha256(zip), size: zip.byteLength, root },
    } as RegistryPlugin);
    report.push(`built ${manifest.id} ${manifest.version}`);
    continue;
  } catch (error) {
    failure = (error as Error).message;
  }
  const old = previous.get(rest.id);
  if (old?.package) {
    plugins.push({ ...old, ...rest, name: old.name, description: old.description, version: old.version!, package: old.package } as RegistryPlugin);
    report.push(`${rest.id}: build failed (${failure}); kept ${old.version}`);
  } else {
    plugins.push({ ...rest, unavailable: `The automatic build failed, so this plugin cannot be installed right now (${failure}).` } as RegistryPlugin);
    report.push(`${rest.id}: build failed (${failure}); listed as not installable`);
  }
}

// Ids discovered only at build time could collide with a curated entry; keep the first.
const seen = new Set<string>();
const unique = plugins.filter((p) => !seen.has(p.id) && seen.add(p.id));
unique.sort((a, b) => a.name.localeCompare(b.name));
const registry = parseRegistry({
  schema: 1,
  name: resolved.name,
  generatedAt: new Date().toISOString(),
  plugins: unique,
  themes: resolved.themes,
});
// Nothing changed (same plugins, packages, counts and themes): publish nothing.
const content = (r: { name: string; plugins: unknown; themes: unknown }) => JSON.stringify([r.name, r.plugins, r.themes]);
const changed = !previousDoc || content(previousDoc) !== content(registry) || fs.readdirSync(publish).length > 0;
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
if (!changed) {
  console.log("[assemble] the registry is unchanged; nothing to publish");
  process.exit(0);
}
const bytes = Buffer.from(`${JSON.stringify(registry, null, 1)}\n`);
fs.writeFileSync(path.join(publish, "registry.json"), bytes);

const pem =
  process.env.REGISTRY_SIGNING_KEY ||
  fs.readFileSync(
    process.env.PLUGIN_MANAGER_SIGNING_KEY ??
      path.join(os.homedir(), ".config", "learnharness-plugin-manager", "registry-signing-key.pem"),
    "utf8",
  );
const privateKey = crypto.createPrivateKey(pem);
const derived = crypto.createPublicKey(privateKey).export({ type: "spki", format: "der" }).toString("base64");
if (derived !== REGISTRY_PUBLIC_KEY) throw new Error("The signing key does not match src/registry-key.ts; refusing to sign.");
fs.writeFileSync(path.join(publish, "registry.json.sig"), `${crypto.sign(null, bytes, privateKey).toString("base64")}\n`);
writeJson(path.join(OUT, "assemble-report.json"), report);
console.log(report.join("\n"));
console.log(
  `[assemble] ${registry.plugins.length} plugins (${registry.plugins.filter((p) => p.package).length} installable), ${registry.themes.length} themes → ${publish}`,
);
