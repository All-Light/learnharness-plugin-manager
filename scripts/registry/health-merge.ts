/**
 * Merge new load-test results into the published health.json.
 *
 *   tsx scripts/registry/health-merge.ts <new results.json> <health.json to write>
 *
 * The new results come from a job that ran third-party plugin code, so they are
 * treated as untrusted: strictly validated, size-capped, and kept only for
 * plugins and packages (sha256) that are in the published registry. They are
 * advisory: a result changes what users are told, never what is installed.
 * Writes `changed=true|false` to GITHUB_OUTPUT.
 */
import fs from "node:fs";
import { parseHealthFile, previousRegistryDoc, publishedHealth, readSources, writeJson, type HealthFile } from "./lib.ts";

const [input, out] = process.argv.slice(2);
if (!input || !out) {
  console.error("usage: health-merge.ts <new results.json> <health.json>");
  process.exit(2);
}
if (fs.statSync(input).size > 2 * 1024 * 1024) throw new Error("results file too large");
const fresh = parseHealthFile(JSON.parse(fs.readFileSync(input, "utf8")));
const sources = readSources();
const registry = await previousRegistryDoc();
if (!registry) throw new Error("No published registry.");
const current = await publishedHealth(sources.releaseRepo, sources.releaseTag);
const packages = new Map(registry.plugins.flatMap((p) => (p.package ? [[p.id, p.package.sha256] as const] : [])));
const merged: HealthFile = { schema: 1, results: {} };
for (const [id, r] of Object.entries({ ...current.results, ...fresh.results }))
  if (packages.get(id) === r.sha256) merged.results[id] = r;
const changed = JSON.stringify(merged) !== JSON.stringify(current);
writeJson(out, merged);
console.log(`[health-merge] ${Object.keys(merged.results).length} results; changed: ${changed}`);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
