/**
 * Decide which plugins the load test must (re)run: those whose exact package
 * (sha256) or the tested LearnHarness version changed since the last result.
 *
 *   tsx scripts/registry/health-plan.ts <learnharness version> <todo.json>
 *
 * Env: FORCE=1 retests everything. Writes `count=<n>` to GITHUB_OUTPUT.
 */
import fs from "node:fs";
import { previousRegistryDoc, publishedHealth, readSources, writeJson } from "./lib.ts";

const [app, out] = process.argv.slice(2);
if (!app || !/^\d+\.\d+\.\d+$/.test(app) || !out) {
  console.error("usage: health-plan.ts <learnharness version> <todo.json>");
  process.exit(2);
}
const sources = readSources();
const registry = await previousRegistryDoc();
if (!registry) throw new Error("No published registry to test.");
const health = await publishedHealth(sources.releaseRepo, sources.releaseTag);
const force = process.env.FORCE === "1";
const todo = registry.plugins
  // The test harness itself runs the Plugin Manager built from this repository.
  .filter((p) => p.package && p.id !== "plugin-manager")
  .filter((p) => {
    const r = health.results[p.id];
    return force || !r || r.sha256 !== p.package!.sha256 || r.app !== app;
  })
  .map((p) => ({ id: p.id, sha256: p.package!.sha256 }));
writeJson(out, todo);
console.log(`[health-plan] LearnHarness ${app}: ${todo.length} to test${todo.length ? `: ${todo.map((t) => t.id).join(", ")}` : ""}`);
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `count=${todo.length}\n`);
