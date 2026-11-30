/**
 * Step 2 (CI matrix job, no secrets): build one source-only plugin at an
 * exact commit and package its dist/ as <id>/dist/ in a zip.
 *
 *   tsx scripts/registry/build-source.ts <key> <repo|self> <sha> [path]
 *
 * Writes registry-out/builds/<key>/{package.zip,meta.json}. On failure writes
 * meta.json with an error instead, so the assemble step can keep the previous
 * package or list the plugin as not installable, and exits 0 so one broken
 * plugin never blocks the others.
 *
 * This runs the plugin's own npm install and build scripts. That is why it
 * runs in a job without secrets or write permissions.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import { OUT, ROOT, inspectZip, sha256, writeJson } from "./lib.ts";

const [key, repo, sha, sub] = process.argv.slice(2);
if (!key || !repo || !sha) {
  console.error("usage: build-source.ts <key> <repo|self> <sha> [path]");
  process.exit(2);
}
if (!/^[a-z0-9-]+$/.test(key) || !/^[0-9a-f]{40}$/.test(sha) || (sub && !/^[A-Za-z0-9._/-]+$/.test(sub) ) || sub?.includes(".."))
  throw new Error("bad arguments");
const outDir = path.join(OUT, "builds", key);
fs.mkdirSync(outDir, { recursive: true });

const run = (cmd: string, args: string[], cwd: string) => {
  console.log(`$ ${cmd} ${args.join(" ")}   (in ${cwd})`);
  execFileSync(cmd, args, { cwd, stdio: "inherit", env: { ...process.env, GITHUB_TOKEN: "", GH_TOKEN: "", CI: "true" } });
};

function provideSdkStubs(project: string) {
  const pkg = JSON.parse(fs.readFileSync(path.join(project, "package.json"), "utf8"));
  for (const deps of [pkg.dependencies, pkg.devDependencies])
    for (const [name, spec] of Object.entries<string>(deps ?? {})) {
      if (typeof spec !== "string" || !spec.startsWith("file:")) continue;
      const target = path.resolve(project, spec.slice(5));
      if (fs.existsSync(target)) continue;
      // The LearnHarness SDK is type-only; esbuild erases type imports, so an
      // empty package is enough to let npm ci and the bundle succeed.
      console.log(`[build] providing a type-only stub for ${name} at ${spec}`);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, "package.json"), JSON.stringify({ name, version: "1.0.0", types: "index.d.ts" }));
      fs.writeFileSync(path.join(target, "index.d.ts"), "export {};\n");
    }
}

function packageDist(dist: string): Uint8Array {
  const manifest = JSON.parse(fs.readFileSync(path.join(dist, "manifest.json"), "utf8"));
  const entries: Record<string, Uint8Array> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`symlink in dist: ${full}`);
      if (entry.isDirectory()) {
        if (["data", "node_modules", ".git"].includes(entry.name)) throw new Error(`refusing dist/${entry.name}`);
        walk(full);
      } else entries[`${manifest.id}/dist/${path.relative(dist, full).split(path.sep).join("/")}`] = fs.readFileSync(full);
    }
  };
  walk(dist);
  // Fixed timestamps: the same build produces the same bytes.
  return zipSync(
    Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, [v, { mtime: new Date("2026-01-01T00:00:00Z") }]])),
    { level: 9 },
  );
}

try {
  let checkout: string;
  if (repo === "self") checkout = ROOT;
  else {
    if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) throw new Error("bad repo");
    checkout = fs.mkdtempSync(path.join(os.tmpdir(), `build-${key}-`));
    run("git", ["init", "-q"], checkout);
    run("git", ["remote", "add", "origin", `https://github.com/${repo}.git`], checkout);
    run("git", ["fetch", "-q", "--depth", "1", "origin", sha], checkout);
    run("git", ["checkout", "-q", "FETCH_HEAD"], checkout);
  }
  const project = sub ? path.join(checkout, sub) : checkout;
  if (!fs.existsSync(path.join(project, "package.json"))) {
    if (!fs.existsSync(path.join(project, "dist", "manifest.json"))) throw new Error("no package.json and no committed dist/");
  } else {
    provideSdkStubs(project);
    const lock = fs.existsSync(path.join(project, "package-lock.json"));
    try {
      run("npm", [lock ? "ci" : "install", "--ignore-scripts", "--no-audit", "--no-fund"], project);
      run("npm", ["run", "build"], project);
    } catch {
      console.log("[build] retrying with install scripts enabled");
      run("npm", [lock ? "ci" : "install", "--no-audit", "--no-fund"], project);
      run("npm", ["run", "build"], project);
    }
  }
  const zip = packageDist(path.join(project, "dist"));
  const { manifest } = inspectZip(zip);
  fs.writeFileSync(path.join(outDir, "package.zip"), zip);
  writeJson(path.join(outDir, "meta.json"), {
    key,
    id: manifest.id,
    version: manifest.version,
    sha,
    sha256: sha256(zip),
    size: zip.byteLength,
  });
  console.log(`[build] ${key}: ${manifest.id} ${manifest.version} (${(zip.byteLength / 1024).toFixed(0)} KB)`);
} catch (error) {
  console.error(`[build] ${key} failed: ${(error as Error).message}`);
  writeJson(path.join(outDir, "meta.json"), { key, sha, error: (error as Error).message.slice(0, 500) });
}
