/**
 * Load test: does each registry plugin actually start in LearnHarness?
 *
 *   tsx scripts/registry/health-check.ts <learnharness checkout> <todo.json> <out.json>
 *
 * Starts a throwaway LearnHarness (its own data folder, port 3123), installs
 * this repository's built Plugin Manager into it, and then for each plugin in
 * todo.json ([{ id, sha256 }]) installs it through the Plugin Manager exactly as
 * a user would (including anything it requires), enables it, and records:
 *   error – it did not activate, the app crashed, or installing failed;
 *   warn  – it activated, but opening the app logged new browser errors;
 *   ok    – it activated and the app loaded without new errors.
 * Plugins are tested one at a time and disabled afterwards; nothing is
 * uninstalled (reinstalling a removed plugin needs an app restart).
 *
 * This executes third-party plugin code, so it runs in a job without secrets.
 * Env: CHROME_PATH (Chrome/Chromium binary for the page check).
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { ROOT, writeJson } from "./lib.ts";
import { mergeRelations, planInstall, type CatalogEntry, type InstalledEntry } from "../../src/shared/resolve.ts";
import type { Health, RegistryPlugin } from "../../src/shared/registry.ts";

const [lhDir, todoFile, outFile] = process.argv.slice(2);
if (!lhDir || !todoFile || !outFile) {
  console.error("usage: health-check.ts <learnharness checkout> <todo.json> <out.json>");
  process.exit(2);
}
const PORT = 3123;
const BASE = `http://localhost:${PORT}`;
const PLUGIN_TIMEOUT_MS = 120_000;
const PAGE_SETTLE_MS = 8_000;
const todo: { id: string; sha256: string }[] = JSON.parse(fs.readFileSync(todoFile, "utf8"));
const appVersion: string = JSON.parse(fs.readFileSync(path.join(lhDir, "package.json"), "utf8")).version;
const work = fs.mkdtempSync(path.join(os.tmpdir(), "lh-health-"));
const dataDir = path.join(work, "data");
fs.mkdirSync(path.join(dataDir, "plugins", "plugin-manager"), { recursive: true });
fs.cpSync(path.join(ROOT, "dist"), path.join(dataDir, "plugins", "plugin-manager", "dist"), { recursive: true });

let server: ChildProcess | undefined;
let serverLog = "";

async function startServer() {
  serverLog = "";
  server = spawn("npm", ["run", "dev", "--", "--port", String(PORT)], {
    cwd: lhDir,
    env: { ...process.env, LH_DATA_DIR: dataDir, LH_AUTH_FILE: path.join(work, "auth.json"), GITHUB_TOKEN: "", GH_TOKEN: "" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const log = (b: Buffer) => (serverLog = (serverLog + b.toString()).slice(-20_000));
  server.stdout!.on("data", log);
  server.stderr!.on("data", log);
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${BASE}/api/plugins`)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`LearnHarness did not start:\n${serverLog.slice(-3000)}`);
}

function stopServer() {
  if (server?.pid) {
    try {
      process.kill(-server.pid, "SIGKILL"); // the whole process group (npm, next, workers)
    } catch {
      /* already gone */
    }
  }
  server = undefined;
}

async function alive(): Promise<boolean> {
  try {
    return (await fetch(`${BASE}/api/plugins`, { signal: AbortSignal.timeout(15_000) })).ok;
  } catch {
    return false;
  }
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE}${url}`, {
    ...init,
    headers: { "content-type": "application/json", origin: BASE, ...init?.headers },
    signal: AbortSignal.timeout(PLUGIN_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? `${url}: ${response.status}`);
  return body as T;
}
interface HostPlugin {
  id: string;
  origin: "core" | "community";
  enabled: boolean;
  status: string;
  error?: string;
  manifest?: { name: string; version: string };
}
const hostPlugins = async () => (await api<{ plugins: HostPlugin[] }>("/api/plugins")).plugins;
const setEnabled = (id: string, enabled: boolean) =>
  api(`/api/plugins/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ enabled }) });
const call = async <T>(operation: string, input?: unknown) =>
  (await api<{ result: T }>("/api/plugins/plugin-manager/call", { method: "POST", body: JSON.stringify({ operation, input }) })).result;

let browser: Browser | undefined;
/**
 * Errors the app's page logs right now: uncaught exceptions, console errors,
 * and failed requests to a plugin's own endpoints (/api/plugins/<id>/...).
 * Other failed requests are the app's own (for example its speech-to-text
 * token without a key) and come and go between page loads, so they are not
 * counted; their generic console message ("Failed to load resource") is
 * dropped for the same reason.
 */
async function pageErrors(): Promise<string[]> {
  browser ??= await chromium.launch({ ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e.message ?? e)));
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(m.text());
  });
  page.on("response", (r) => {
    const m = /\/api\/plugins\/([a-z0-9-]+)\//.exec(new URL(r.url()).pathname);
    if (m && m[1] !== "plugin-manager" && r.status() >= 400) errors.push(`${r.status()} from ${new URL(r.url()).pathname}`);
  });
  try {
    await page.goto(`${BASE}/`, { waitUntil: "load", timeout: 120_000 });
    await page.waitForTimeout(PAGE_SETTLE_MS);
  } finally {
    await page.close();
  }
  // Resource-load failures differ in detail run to run; compare them by message only.
  return [...new Set(errors.map((e) => e.replace(/\s+/g, " ").slice(0, 300)))];
}

async function main() {
  await startServer();
  // LearnHarness 0.8.0+ starts in Restricted mode: community plugins are off until switched on.
  if ((await api<{ communityEnabled?: boolean }>("/api/plugins")).communityEnabled === false)
    await api("/api/plugins", { method: "PUT", body: JSON.stringify({ enabled: true }) });
  await setEnabled("plugin-manager", true);
  const overview = await call<{ plugins: RegistryPlugin[]; registries: { error?: string }[] }>("overview", { refresh: true });
  if (overview.registries[0]?.error) throw new Error(`Registry: ${overview.registries[0].error}`);
  const registry = new Map(overview.plugins.map((p) => [p.id, p]));
  const baseline = new Set(await pageErrors());
  console.log(`[health] LearnHarness ${appVersion}; baseline page errors: ${baseline.size}`);

  const results: Record<string, Health & { sha256: string }> = {};
  for (const { id, sha256 } of todo) {
    const entry = registry.get(id);
    const checked = new Date().toISOString();
    const record = (status: Health["status"], detail?: string) => {
      results[id] = { sha256, app: appVersion, status, checked, ...(detail ? { detail: detail.slice(0, 1500) } : {}) };
      console.log(`[health] ${id}: ${status}${detail ? ` — ${detail.slice(0, 300)}` : ""}`);
    };
    if (!entry?.package || entry.package.sha256 !== sha256) {
      console.log(`[health] ${id}: no longer in the registry as ${sha256.slice(0, 12)}; skipped`);
      continue;
    }
    let enabledHere: string[] = [];
    try {
      const hosts = await hostPlugins();
      const catalog = new Map<string, CatalogEntry>(
        overview.plugins.map((p) => [
          p.id,
          { id: p.id, name: p.name, installable: !!p.package, ...(p.version ? { version: p.version } : {}), ...mergeRelations(p) },
        ]),
      );
      const installed = new Map<string, InstalledEntry>(
        hosts
          .filter((h) => h.manifest)
          .map((h) => [
            h.id,
            {
              id: h.id,
              name: h.manifest!.name,
              version: h.manifest!.version,
              enabled: h.enabled,
              origin: h.origin,
              ...mergeRelations(registry.get(h.id)),
            },
          ]),
      );
      const plan = planInstall({ catalog, installed }, id);
      if (plan.problems.length) {
        record("error", `Cannot be installed: ${plan.problems.map((p) => p.message).join(" ")}`);
        continue;
      }
      for (const step of plan.steps)
        if (step.action === "install" || step.action === "update") await call("install", { id: step.id });
      await api("/api/plugins", { method: "POST", body: JSON.stringify({ action: "refresh" }) });
      for (const step of plan.steps) {
        await setEnabled(step.id, true);
        enabledHere.push(step.id);
      }
      const after = await hostPlugins();
      const failed = plan.steps
        .map((s) => after.find((h) => h.id === s.id))
        .filter((h): h is HostPlugin => !!h && h.status === "error");
      if (failed.length) {
        record("error", failed.map((h) => `${h.id}: ${h.error ?? "failed to activate"}`).join(" · "));
      } else {
        const fresh = (await pageErrors()).filter((e) => !baseline.has(e));
        if (!(await alive())) throw new Error("LearnHarness stopped responding while the page loaded.");
        if (fresh.length) record("warn", `The app logged errors with this plugin enabled: ${fresh.slice(0, 5).join(" | ")}`);
        else record("ok");
      }
    } catch (error) {
      const message = (error as Error).message;
      if (!(await alive())) {
        record("error", `LearnHarness crashed or stopped responding: ${message}`);
        stopServer();
        await startServer();
        enabledHere = [];
        continue;
      }
      record("error", message);
    }
    // Back to a clean slate: the target first, then what it needed.
    for (const pid of [...enabledHere].reverse()) await setEnabled(pid, false).catch(() => {});
  }
  writeJson(outFile!, { schema: 1, app: appVersion, results });
  console.log(`[health] wrote ${Object.keys(results).length} results to ${outFile}`);
}

try {
  await main();
} finally {
  await browser?.close().catch(() => {});
  stopServer();
}
