/**
 * Step 1 of the registry build (no secrets, runs no third-party code).
 *
 * Reads registry/sources.json and the live awesome-learnharness list, so every
 * plugin on the list ends up in the registry even before anyone curates it.
 * For each plugin:
 *   - "release": downloads the author's latest release zip, inspects it
 *     (layout, manifest) and records its URL, sha256 and size;
 *   - "build":   resolves the commit to build; unchanged commits reuse the
 *     package already published, changed ones go into the build matrix.
 * Writes registry-out/resolved.json, registry-out/matrix.json and a coverage
 * report (registry-out/coverage.md) mapping every awesome-list row to an entry.
 *
 * Env: GITHUB_TOKEN (rate limits), GITHUB_SHA (this repo's commit, for "self"),
 *      FORCE_REBUILD=1 (ignore previously published builds).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseAwesome, type AwesomeRow } from "./awesome.ts";
import { OUT, ROOT, download, gh, inspectZip, keyOf, previousRegistry, readSources, sha256, writeJson, type SourcePlugin } from "./lib.ts";
import { parseTheme, type RegistryPlugin, type RegistryTheme } from "../../src/shared/registry.ts";

export interface BuildJob {
  key: string;
  id?: string;
  repo: string;
  sha: string;
  path?: string;
}
export interface ResolvedPlugin extends Omit<RegistryPlugin, "package" | "unavailable"> {
  package?: RegistryPlugin["package"];
  unavailable?: string;
  /** Build key while the package is being built. */
  build?: string;
}
export interface Resolved {
  name: string;
  plugins: ResolvedPlugin[];
  themes: RegistryTheme[];
  builds: BuildJob[];
}

const sources = readSources();
const forceRebuild = process.env.FORCE_REBUILD === "1";
const selfRepo = sources.releaseRepo;

const slug = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);

function rowFor(rows: AwesomeRow[], s: SourcePlugin): AwesomeRow | undefined {
  return rows.find(
    (r) =>
      r.section === "plugins" &&
      ((s.awesome && r.name.toLowerCase() === s.awesome.toLowerCase()) ||
        (s.repo && r.repo?.toLowerCase() === s.repo.toLowerCase() && (r.path ?? "") === (s.path ?? ""))),
  );
}

function pickZip(assets: any[], pattern?: string): any | undefined {
  const zips = assets.filter((a) => /\.zip$/i.test(a.name) && !/source|src/i.test(a.name));
  if (pattern) return zips.find((a) => new RegExp(pattern).test(a.name));
  if (zips.length === 1) return zips[0];
  const versioned = zips.filter((a) => /\d+\.\d+\.\d+/.test(a.name));
  return versioned.length === 1 ? versioned[0] : undefined;
}

async function main() {
  const previous = await previousRegistry();
  const readme = await gh(`repos/${sources.awesomeRepo}/readme`);
  const rows = parseAwesome(Buffer.from(readme.content, "base64").toString("utf8"));
  const awesomeHead = (await gh(`repos/${sources.awesomeRepo}/commits/HEAD`)).sha as string;

  // Curated entries plus anything on the list nobody curated yet.
  const all: SourcePlugin[] = [...sources.plugins];
  const autoAdded: string[] = [];
  for (const row of rows.filter((r) => r.section === "plugins")) {
    if (sources.plugins.some((s) => rowFor([row], s))) continue;
    autoAdded.push(row.name);
    all.push(
      row.repo
        ? { id: "", awesome: row.name, repo: row.repo, ...(row.path ? { path: row.path } : {}) }
        : {
            id: slug(row.name),
            awesome: row.name,
            name: row.name,
            unavailable: "The awesome list does not link a public repository for this plugin yet.",
          },
    );
  }

  const plugins: ResolvedPlugin[] = [];
  const builds: BuildJob[] = [];
  const coverage: string[] = [];

  for (const s of all) {
    const row = rowFor(rows, s);
    const label = s.awesome ?? s.id;
    const base = (): ResolvedPlugin => ({
      id: s.id,
      name: s.name ?? row?.name ?? s.id,
      description: s.description ?? row?.description ?? "",
      ...(s.author ?? row?.author ? { author: (s.author ?? row?.author)! } : {}),
      ...(s.note ? { note: s.note } : {}),
      ...(s.beta ?? row?.beta ? { beta: true } : {}),
      tags: [...new Set([...(s.tags ?? []), ...(row ? [row.name] : []), ...(s.repo && s.repo !== "self" ? [s.repo.split("/")[1]!] : [])])],
      ...(s.requires ? { requires: s.requires } : {}),
      ...(s.recommends ? { recommends: s.recommends } : {}),
      ...(s.conflicts ? { conflicts: s.conflicts } : {}),
      ...(s.provides ? { provides: s.provides } : {}),
    });
    const fallback = (reason: string) => {
      const old = previous.get(s.id);
      if (old?.package) {
        console.log(`[resolve] ${label}: ${reason}; keeping the previously published ${old.version}`);
        plugins.push({ ...old, ...base(), name: old.name, description: old.description || base().description });
        coverage.push(`| ${label} | \`${s.id}\` | kept ${old.version} (${reason}) |`);
      } else {
        plugins.push({ ...base(), id: s.id || slug(label), unavailable: `Not installable right now: ${reason}` });
        coverage.push(`| ${label} | \`${s.id || slug(label)}\` | **not installable**: ${reason} |`);
      }
    };

    if (s.unavailable || !s.repo) {
      const showcase = row?.showcase ?? s.homepage;
      plugins.push({
        ...base(),
        unavailable: s.unavailable ?? "No public repository.",
        ...(showcase?.startsWith("https://") ? { homepage: showcase } : {}),
      });
      coverage.push(`| ${label} | \`${s.id}\` | listed, not installable: ${s.unavailable ?? "no repository"} |`);
      continue;
    }

    try {
      const repo = s.repo === "self" ? selfRepo : s.repo;
      const info = await gh(`repos/${repo}`);
      if (!info) throw new Error(`repository ${repo} not found (private or deleted)`);
      const branch = info.default_branch as string;
      const homepage =
        s.homepage ?? `https://github.com/${repo}${s.path ? `/tree/${branch}/${s.path}` : ""}`;
      const license = info.license?.spdx_id && info.license.spdx_id !== "NOASSERTION" ? info.license.spdx_id : undefined;
      let from = s.from;
      let release: any;
      if (from !== "build") {
        release = s.ref ? await gh(`repos/${repo}/releases/tags/${s.ref}`) : await gh(`repos/${repo}/releases/latest`);
        const asset = release && pickZip(release.assets ?? [], s.asset);
        if (asset) {
          from = "release";
          const bytes = await download(asset.browser_download_url);
          const { root, manifest } = inspectZip(bytes);
          if (s.id && manifest.id !== s.id) throw new Error(`release zip is for “${manifest.id}”, expected “${s.id}”`);
          plugins.push({
            ...base(),
            id: manifest.id,
            name: manifest.name ?? base().name,
            description: manifest.description || base().description,
            ...(manifest.author || s.author || row?.author ? { author: manifest.author || s.author || row?.author } : {}),
            homepage,
            ...(license ? { license } : {}),
            version: manifest.version,
            minAppVersion: manifest.minAppVersion,
            package: { url: asset.browser_download_url, sha256: sha256(bytes), size: bytes.byteLength, root },
            source: { kind: "release", repo, ref: release.tag_name, ...(s.path ? { path: s.path } : {}) },
          });
          coverage.push(`| ${label} | \`${manifest.id}\` | release ${release.tag_name} (${asset.name}) |`);
          continue;
        }
        if (from === "release") throw new Error("the latest release has no plugin zip");
      }
      // Build from source.
      const sha =
        s.repo === "self"
          ? (process.env.GITHUB_SHA ?? execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim())
          : (s.ref ?? (await gh(`repos/${repo}/commits/${branch}`)).sha);
      const old = s.id ? previous.get(s.id) : undefined;
      const entry: ResolvedPlugin = {
        ...base(),
        id: s.id || keyOf(repo, s.path),
        homepage,
        ...(license ? { license } : {}),
        source: { kind: "build", repo, ref: sha, ...(s.path ? { path: s.path } : {}) },
      };
      if (!forceRebuild && old?.package && old.source?.kind === "build" && old.source.ref === sha) {
        plugins.push({ ...entry, name: old.name, description: old.description || entry.description, version: old.version!, ...(old.minAppVersion ? { minAppVersion: old.minAppVersion } : {}), ...(old.author ? { author: old.author } : {}), package: old.package });
        coverage.push(`| ${label} | \`${entry.id}\` | built ${sha.slice(0, 7)} (unchanged, reused) |`);
        continue;
      }
      const key = s.id || keyOf(repo, s.path);
      builds.push({ key, ...(s.id ? { id: s.id } : {}), repo: s.repo === "self" ? "self" : repo, sha, ...(s.path ? { path: s.path } : {}) });
      plugins.push({ ...entry, build: key });
      coverage.push(`| ${label} | \`${entry.id}\` | build ${sha.slice(0, 7)} |`);
    } catch (error) {
      fallback((error as Error).message);
    }
  }

  // Themes: every JSON file in the awesome list's themes/ folder.
  const themes: RegistryTheme[] = [];
  const themeFiles = ((await gh(`repos/${sources.awesomeRepo}/contents/themes?ref=${awesomeHead}`)) ?? []).filter((f: any) =>
    f.name.endsWith(".json"),
  );
  for (const file of themeFiles) {
    try {
      const raw = JSON.parse(new TextDecoder().decode(await download(file.download_url, 64 * 1024)));
      const curated = sources.themes.find((t) => t.file === file.path);
      const row = rows.find(
        (r) =>
          r.section === "themes" &&
          (r.name.toLowerCase() === String(raw.name).toLowerCase() || r.name.toLowerCase() === curated?.awesome.toLowerCase()),
      );
      themes.push(
        parseTheme(
          {
            id: slug(String(raw.name)),
            name: raw.name,
            mode: raw.mode,
            colors: raw.colors,
            ...(row?.author ? { author: row.author } : {}),
            homepage: `https://github.com/${sources.awesomeRepo}/blob/${awesomeHead}/${file.path}`,
          },
          file.path,
        ),
      );
      coverage.push(`| ${row?.name ?? raw.name} (theme) | \`${slug(String(raw.name))}\` | theme ${file.path} |`);
    } catch (error) {
      coverage.push(`| ${file.path} (theme) | – | **invalid theme**: ${(error as Error).message} |`);
    }
  }
  for (const row of rows.filter((r) => r.section === "themes"))
    if (!themes.some((t) => t.name.toLowerCase() === row.name.toLowerCase() || t.author === row.author))
      coverage.push(`| ${row.name} (theme) | – | **no theme file in the list's themes/ folder** |`);

  const resolved: Resolved = { name: sources.registryName, plugins, themes, builds };
  writeJson(path.join(OUT, "resolved.json"), resolved);
  writeJson(path.join(OUT, "matrix.json"), { include: builds });
  const report = [
    `# Registry coverage`,
    ``,
    `awesome-learnharness @ ${awesomeHead.slice(0, 7)}: ${rows.filter((r) => r.section === "plugins").length} plugins, ${rows.filter((r) => r.section === "themes").length} themes.`,
    autoAdded.length ? `\nAdded automatically (consider curating in registry/sources.json): ${autoAdded.join(", ")}\n` : "",
    `| Awesome list entry | Registry id | Package |`,
    `| --- | --- | --- |`,
    ...coverage,
  ].join("\n");
  fs.writeFileSync(path.join(OUT, "coverage.md"), `${report}\n`);
  console.log(report);
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `matrix=${JSON.stringify({ include: builds })}\nbuilds=${builds.length}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
}

await main();
