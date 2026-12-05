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
 * A release zip is only downloaded when GitHub reports a different file than
 * the one checked last time (asset id, update time, size), so the registry
 * does not inflate authors' download counts or redo work every run.
 * Download counts (GitHub's own per-file counters, summed over all releases)
 * are recorded for every installable plugin.
 *
 * Env: GITHUB_TOKEN (rate limits), GITHUB_SHA (this repo's commit, for "self"),
 *      FORCE_REBUILD=1 (rebuild and re-download everything).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseAwesome, type AwesomeRow } from "./awesome.ts";
import {
  OUT,
  ROOT,
  allReleases,
  download,
  gh,
  inspectZip,
  keyOf,
  pluginZips,
  previousRegistry,
  publishedHealth,
  readSources,
  sha256,
  writeJson,
  type SourcePlugin,
} from "./lib.ts";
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
  // "self" is this repository, so its list row is found even if the row is renamed.
  const repo = s.repo === "self" ? selfRepo : s.repo;
  return rows.find(
    (r) =>
      r.section === "plugins" &&
      ((s.awesome && r.name.toLowerCase() === s.awesome.toLowerCase()) ||
        (repo && r.repo?.toLowerCase() === repo.toLowerCase() && (r.path ?? "") === (s.path ?? ""))),
  );
}

function pickZip(assets: any[], pattern?: string): any | undefined {
  const zips = pluginZips(assets, pattern);
  if (pattern) return zips[0];
  if (zips.length === 1) return zips[0];
  const versioned = zips.filter((a) => /\d+\.\d+\.\d+/.test(a.name));
  return versioned.length === 1 ? versioned[0] : undefined;
}

/**
 * GitHub's download counters, summed over every release: authors' releases for
 * plugins installed from them, this repository's registry release for plugins
 * built here. Counts every download of those files, not only the manager's.
 */
async function countDownloads(plugins: ResolvedPlugin[], zipPattern: Map<string, string | undefined>) {
  const ours = (await gh(`repos/${selfRepo}/releases/tags/${sources.releaseTag}`))?.assets ?? [];
  for (const p of plugins) {
    try {
      if (p.source?.kind === "release") {
        let total = 0;
        for (const release of await allReleases(p.source.repo))
          for (const a of pluginZips(release.assets ?? [], zipPattern.get(p.id))) total += a.download_count ?? 0;
        p.downloads = total;
      } else if (p.source?.kind === "build") {
        const own = new RegExp(`^${p.id.replace(/[^a-z0-9-]/g, "")}-\\d+\\.\\d+\\.\\d+-[0-9a-f]{7}\\.zip$`);
        p.downloads = ours
          .filter((a: any) => own.test(a.name) || (p.id === "plugin-manager" && a.name === "plugin-manager.zip"))
          .reduce((sum: number, a: any) => sum + (a.download_count ?? 0), 0);
      }
    } catch (error) {
      console.log(`[resolve] could not count downloads for ${p.id}: ${(error as Error).message}`);
    }
  }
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
  /** Release-asset pattern per plugin id, for counting downloads. */
  const zipPattern = new Map<string, string | undefined>();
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
          const identity = { id: asset.id as number, updatedAt: asset.updated_at as string };
          const old = s.id ? previous.get(s.id) : undefined;
          if (
            !forceRebuild &&
            old?.package &&
            old.version &&
            old.source?.kind === "release" &&
            // Entries published before identities were recorded match on URL and size alone.
            (old.source.asset
              ? old.source.asset.id === identity.id && old.source.asset.updatedAt === identity.updatedAt
              : true) &&
            old.package.url === asset.browser_download_url &&
            old.package.size === asset.size
          ) {
            // Same file as last time: reuse what was checked then, keep curation current.
            plugins.push({
              ...base(),
              id: old.id,
              name: old.name,
              description: old.description,
              ...(old.author ? { author: old.author } : {}),
              homepage,
              ...(license ? { license } : {}),
              version: old.version,
              ...(old.minAppVersion ? { minAppVersion: old.minAppVersion } : {}),
              package: old.package,
              source: { kind: "release", repo, ref: release.tag_name, ...(s.path ? { path: s.path } : {}), asset: identity },
            });
            zipPattern.set(old.id, s.asset);
            coverage.push(`| ${label} | \`${old.id}\` | release ${release.tag_name} (${asset.name}, unchanged) |`);
            continue;
          }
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
            source: { kind: "release", repo, ref: release.tag_name, ...(s.path ? { path: s.path } : {}), asset: identity },
          });
          zipPattern.set(manifest.id, s.asset);
          coverage.push(`| ${label} | \`${manifest.id}\` | release ${release.tag_name} (${asset.name}, downloaded) |`);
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

  await countDownloads(plugins, zipPattern);

  // Load-test results, for exactly the packages that were tested.
  const health = await publishedHealth(selfRepo, sources.releaseTag);
  for (const p of plugins) {
    const result = health.results[p.id];
    if (result && p.package && result.sha256 === p.package.sha256) {
      const { sha256: _tested, ...rest } = result;
      p.health = rest;
    } else delete p.health;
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
