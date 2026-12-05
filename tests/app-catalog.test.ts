import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zipSync, strToU8 } from "fflate";
import {
  chooseOffer,
  compatibleRelease,
  incompatibleReason,
  mergeAppCatalog,
  parseAppCatalog,
  releaseUrl,
  repositoryOf,
  type AppCatalogRelease,
} from "../src/shared/app-catalog.ts";
import { AppCatalog } from "../src/app-catalog.ts";
import { Installer, sha256 } from "../src/installer.ts";

const SHA = "a".repeat(64);
const release = (version: string, extra: Partial<AppCatalogRelease> = {}): AppCatalogRelease => ({
  version,
  apiVersion: 1,
  minAppVersion: "0.7.0",
  publishedAt: "2026-12-01T10:00:00Z",
  tag: `v${version}`,
  asset: `plugin-${version}.zip`,
  sha256: SHA,
  ...extra,
});
const listing = (id: string, releases: unknown[] = [release("1.0.0")], extra: object = {}) => ({
  id,
  name: `${id} name`,
  author: "someone",
  description: `${id} does things`,
  repository: `someone/${id}`,
  releases,
  ...extra,
});

test("feed: valid listings are kept, a bad one is skipped and named", () => {
  const { listings, skipped } = parseAppCatalog({
    schemaVersion: 1,
    plugins: [
      listing("good"),
      listing("bad-tag", [{ ...release("1.0.0"), tag: "release-1" }]),
      listing("flashcards"),
      listing("good"),
      listing("Not-An-Id"),
      listing("bad-repo", undefined, { repository: "not a repo" }),
    ],
  }, new Set(["flashcards"]));
  assert.deepEqual(listings.map((l) => l.id), ["good"]);
  assert.equal(skipped.length, 5);
  assert.match(skipped.join("\n"), /bad-tag: tag does not match version/);
  assert.match(skipped.join("\n"), /flashcards: reserved/);
  assert.match(skipped.join("\n"), /good: listed twice/);
});

test("feed: an unknown format is refused as a whole", () => {
  assert.throws(() => parseAppCatalog({ schemaVersion: 2, plugins: [] }), /unsupported format/);
  assert.throws(() => parseAppCatalog([]), /unsupported format/);
});

test("release choice: newest release for this plugin API that the app is new enough for", () => {
  const info = { releases: [release("1.0.0"), release("1.2.0", { minAppVersion: "0.9.0" }), release("1.1.0"), release("2.0.0", { apiVersion: 2 })] };
  assert.equal(compatibleRelease(info, "0.8.0")?.version, "1.1.0");
  assert.equal(compatibleRelease(info, "0.9.1")?.version, "1.2.0");
  // Unknown app version (browser mode): the app checks it when installing.
  assert.equal(compatibleRelease(info, undefined)?.version, "1.2.0");
  assert.equal(compatibleRelease({ releases: [release("1.0.0", { minAppVersion: "0.9.0" })] }, "0.8.0"), undefined);
  assert.match(incompatibleReason({ releases: [release("1.0.0", { minAppVersion: "0.9.0" })] }), /needs LearnHarness 0\.9\.0/);
  assert.match(incompatibleReason({ releases: [release("1.0.0", { apiVersion: 2 })] }), /plugin API/);
  assert.match(incompatibleReason({ releases: [] }), /without a release/);
});

test("release URL is the GitHub release download", () => {
  assert.equal(releaseUrl("o/r", release("1.0.0")), "https://github.com/o/r/releases/download/v1.0.0/plugin-1.0.0.zip");
});

test("offer: plugins the app owns are only updated by the app", () => {
  const app = release("1.1.0");
  assert.deepEqual(chooseOffer({ owner: "app-catalog", registry: { version: "2.0.0" }, app, appInstaller: true }), {
    version: "1.1.0",
    minAppVersion: "0.7.0",
    route: "app-catalog",
  });
  assert.equal(chooseOffer({ owner: "app-catalog", registry: { version: "2.0.0" }, appInstaller: true }), undefined);
  assert.equal(chooseOffer({ owner: "developer", registry: { version: "2.0.0" }, app, appInstaller: true }), undefined);
  assert.equal(chooseOffer({ owner: "core", app, appInstaller: true }), undefined);
});

test("offer: a new install goes through the app unless the registry has a newer version", () => {
  const app = release("1.1.0");
  assert.equal(chooseOffer({ owner: "none", registry: { version: "1.1.0" }, app, appInstaller: true })?.route, "app-catalog");
  assert.equal(chooseOffer({ owner: "none", registry: { version: "1.0.0" }, app, appInstaller: true })?.route, "app-catalog");
  assert.equal(chooseOffer({ owner: "none", registry: { version: "1.2.0" }, app, appInstaller: true })?.route, "registry");
  assert.equal(chooseOffer({ owner: "none", app, appInstaller: true })?.route, "app-catalog");
  assert.equal(chooseOffer({ owner: "none", registry: { version: "1.0.0" }, appInstaller: true })?.route, "registry");
});

test("offer: without the app's installer, or for the manager's own installs, the newer package wins", () => {
  const app = release("1.1.0");
  assert.equal(chooseOffer({ owner: "none", app, appInstaller: false })?.route, "app-catalog-direct");
  assert.equal(chooseOffer({ owner: "none", registry: { version: "1.1.0" }, app, appInstaller: false })?.route, "registry");
  assert.equal(chooseOffer({ owner: "manager", registry: { version: "1.0.0" }, app, appInstaller: true })?.route, "app-catalog-direct");
  assert.equal(chooseOffer({ owner: "manager", registry: { version: "1.1.0" }, app, appInstaller: true })?.route, "registry");
  assert.equal(chooseOffer({ owner: "manager", registry: { version: "1.2.0" }, app, appInstaller: true })?.version, "1.2.0");
});

test("merge: same plugin gets the listing, new ones are added, an id clash keeps the registry's", () => {
  type P = { id: string; name: string; source?: { repo: string }; homepage?: string; appCatalog?: { repository: string; releases: AppCatalogRelease[] } };
  const plugins: P[] = [
    { id: "same", name: "Same", source: { repo: "Someone/Same" } },
    { id: "no-repo", name: "No repo" },
    { id: "clash", name: "Clash", homepage: "https://github.com/other/clash" },
  ];
  const { listings } = parseAppCatalog({ schemaVersion: 1, plugins: [listing("same"), listing("no-repo"), listing("clash"), listing("new")] });
  const { plugins: out, clashes } = mergeAppCatalog<P>(plugins, listings, (l) => ({ id: l.id, name: l.name }));
  assert.deepEqual(out.map((p) => [p.id, !!p.appCatalog]), [
    ["same", true],
    ["no-repo", true],
    ["clash", false],
    ["new", true],
  ]);
  assert.equal(clashes.length, 1);
  assert.match(clashes[0]!, /clash/);
  assert.equal(plugins[0]!.appCatalog, undefined, "input is not changed");
});

test("repositoryOf reads the source or a GitHub homepage", () => {
  assert.equal(repositoryOf({ source: { repo: "a/b" } }), "a/b");
  assert.equal(repositoryOf({ homepage: "https://github.com/a/b/tree/main/x" }), "a/b");
  assert.equal(repositoryOf({ homepage: "https://github.com/a/b.git" }), "a/b");
  assert.equal(repositoryOf({ homepage: "https://example.com/a/b" }), undefined);
});

// ---- disk and network ----

let tmp: string;
let plugins: string;
let kept: string;
let data: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pm-app-"));
  plugins = path.join(tmp, "plugins");
  data = path.join(plugins, "plugin-manager", "data");
  kept = path.join(data, "kept");
  fs.mkdirSync(plugins, { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const installer = (fetchImpl?: (url: string) => Promise<Response>) =>
  new Installer({ pluginsDirectory: plugins, selfId: "plugin-manager", keptDirectory: kept, ...(fetchImpl ? { fetchImpl } : {}) });

const zip = (id: string, version: string) =>
  zipSync({
    [`${id}/dist/manifest.json`]: strToU8(JSON.stringify({ apiVersion: 1, id, name: id, version, minAppVersion: "0.7.0", main: "main.js" })),
    [`${id}/dist/main.js`]: strToU8("export function activate(){}"),
  });

test("installVerified: checks the sha256 when no size is known", async () => {
  const bytes = zip("x", "1.0.0");
  const fetchImpl = async () => new Response(bytes as BodyInit);
  const base = { id: "x", version: "1.0.0", url: "https://example.com/x.zip", maxBytes: 1024 * 1024, from: "the LearnHarness catalog" };
  await assert.rejects(installer(fetchImpl).installVerified({ ...base, sha256: SHA }), /checksum in the LearnHarness catalog/);
  assert.equal(fs.existsSync(path.join(plugins, "x")), false);
  const result = await installer(fetchImpl).installVerified({ ...base, sha256: sha256(bytes) });
  assert.equal(result.version, "1.0.0");
  assert.ok(fs.existsSync(path.join(plugins, "x", "dist", "manifest.json")));
  await assert.rejects(installer(fetchImpl).installVerified({ ...base, sha256: sha256(bytes), maxBytes: 10 }), /larger than expected/);
});

test("kept data: the app's data-only folders count, restoring and deleting are safe", async () => {
  // Kept by the manager, and left by the app's catalog uninstall.
  fs.mkdirSync(path.join(kept, "mine", "x"), { recursive: true });
  fs.mkdirSync(path.join(plugins, "left", "data"), { recursive: true });
  // A real plugin and a source checkout are never kept data.
  fs.mkdirSync(path.join(plugins, "real", "dist"), { recursive: true });
  fs.mkdirSync(path.join(plugins, "real", "data"), { recursive: true });
  fs.mkdirSync(path.join(plugins, "checkout", "data"), { recursive: true });
  fs.writeFileSync(path.join(plugins, "checkout", "package.json"), "{}");
  const i = installer();
  assert.deepEqual(await i.keptData(), ["left", "mine"]);

  // After the app installed "mine" into a new folder, its kept data goes back.
  assert.equal(await i.restoreKept("mine"), false, "nothing to restore into before the build exists");
  fs.mkdirSync(path.join(plugins, "mine", "dist"), { recursive: true });
  assert.equal(await i.restoreKept("mine"), true);
  assert.ok(fs.existsSync(path.join(plugins, "mine", "data", "x")));
  assert.equal(await i.restoreKept("mine"), false);

  await i.forgetData("left");
  await i.forgetData("real");
  await i.forgetData("checkout");
  assert.equal(fs.existsSync(path.join(plugins, "left")), false);
  assert.ok(fs.existsSync(path.join(plugins, "real", "data")), "an installed plugin's data stays");
  assert.ok(fs.existsSync(path.join(plugins, "checkout", "data")), "a source checkout stays");
});

test("AppCatalog: caches the feed, keeps the last good copy when a download fails", async () => {
  let now = Date.parse("2026-12-05T10:00:00Z");
  let body: string | undefined = JSON.stringify({ schemaVersion: 1, plugins: [listing("one"), listing("bad", [], { repository: "x" })] });
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return body === undefined ? new Response("down", { status: 503 }) : new Response(body);
  };
  const make = () => new AppCatalog({ dataDirectory: data, reservedIds: new Set(), fetchImpl, now: () => now });
  const catalog = make();
  await catalog.refresh();
  let { listings, status } = await catalog.listings();
  assert.deepEqual(listings.map((l) => l.id), ["one"]);
  assert.equal(status.skipped.length, 1);
  assert.equal(status.error, undefined);

  // Fresh copy: no download. A new instance reads the cache from disk.
  await make().refresh();
  assert.equal(calls, 1);
  assert.equal((await make().find("one"))?.repository, "someone/one");

  now += 7 * 60 * 60 * 1000;
  body = undefined;
  await catalog.refresh();
  ({ listings, status } = await catalog.listings());
  assert.equal(calls, 2);
  assert.deepEqual(listings.map((l) => l.id), ["one"], "the last good copy is still shown");
  assert.match(status.error ?? "", /503/);

  body = "{not json";
  await catalog.refresh({ force: true });
  assert.match((await catalog.listings()).status.error ?? "", /not valid JSON/);
});
