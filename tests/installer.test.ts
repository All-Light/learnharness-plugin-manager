import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zipSync, strToU8 } from "fflate";
import { Installer, sha256 } from "../src/installer.ts";
import { findPackageRoot, readZip, safeEntryPath } from "../src/zip.ts";
import { Registries, verifySignature } from "../src/registries.ts";
import { parseRegistry } from "../src/shared/registry.ts";
import { parseRepo, pickAsset } from "../src/github.ts";

let tmp: string;
let plugins: string;
let kept: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pm-test-"));
  plugins = path.join(tmp, "plugins");
  kept = path.join(tmp, "plugins", "plugin-manager", "data", "kept");
  fs.mkdirSync(plugins, { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const manifest = (id: string, version: string, extra: object = {}) =>
  JSON.stringify({ apiVersion: 1, id, name: `${id} plugin`, version, minAppVersion: "0.6.0", main: "main.js", ...extra });

function pkg(id: string, version: string, prefix = `${id}/dist/`, extra: Record<string, string> = {}) {
  return zipSync({
    [`${prefix}manifest.json`]: strToU8(manifest(id, version)),
    [`${prefix}main.js`]: strToU8(`export function activate(){} // ${version}`),
    ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, strToU8(v)])),
  });
}

function fakeFetch(files: Record<string, Uint8Array>) {
  return async (url: string) => {
    const body = files[url];
    return body ? new Response(body as BodyInit) : new Response("missing", { status: 404 });
  };
}

const installer = (fetchImpl?: ReturnType<typeof fakeFetch>) =>
  new Installer({ pluginsDirectory: plugins, selfId: "plugin-manager", keptDirectory: kept, ...(fetchImpl ? { fetchImpl } : {}) });

const read = (...p: string[]) => fs.readFileSync(path.join(plugins, ...p), "utf8");

test("zip paths: traversal and absolute paths are refused", () => {
  assert.equal(safeEntryPath("a/../../etc/passwd"), undefined);
  assert.equal(safeEntryPath("/etc/passwd"), undefined);
  assert.equal(safeEntryPath("C:/x"), undefined);
  assert.equal(safeEntryPath("a/./b\\c.js"), "a/b/c.js");
  const evil = zipSync({ "../escape.js": strToU8("x"), "manifest.json": strToU8("{}") });
  assert.throws(() => readZip(evil), /unsafe path/);
});

test("package root detection handles every published layout", () => {
  for (const prefix of ["x/dist/", "dist/", "x/", ""]) assert.equal(findPackageRoot(readZip(pkg("x", "1.0.0", prefix))), prefix);
  const two = zipSync({ "a/manifest.json": strToU8("{}"), "b/manifest.json": strToU8("{}") });
  assert.throws(() => findPackageRoot(readZip(two)), /more than one plugin/);
});

test("installs from the registry after checking size and sha256", async () => {
  const zip = pkg("chess", "0.2.0");
  const url = "https://example.test/chess.zip";
  const i = installer(fakeFetch({ [url]: zip }));
  const result = await i.installFromRegistry({
    id: "chess",
    version: "0.2.0",
    package: { url, sha256: sha256(zip), size: zip.byteLength, root: "chess/dist/" },
  });
  assert.equal(result.replaced, false);
  assert.match(read("chess", "dist", "manifest.json"), /"0\.2\.0"/);

  await assert.rejects(
    i.installFromRegistry({
      id: "chess",
      version: "0.2.0",
      package: { url, sha256: "0".repeat(64), size: zip.byteLength, root: "chess/dist/" },
    }),
    /checksum/,
  );
});

test("refuses packages for another id, version or layout", async () => {
  const i = installer();
  await assert.rejects(i.installZip(pkg("a", "1.0.0"), { id: "b" }), /not “b”/);
  await assert.rejects(i.installZip(pkg("a", "1.0.0"), { version: "2.0.0" }), /promised 2\.0\.0/);
  await assert.rejects(i.installZip(pkg("a", "1.0.0"), { root: "dist/" }), /layout changed/);
  await assert.rejects(i.installZip(pkg("a", "1.0.0", "a/dist/", { "a/dist/data/x.json": "{}" })), /data\//);
  const noMain = zipSync({ "manifest.json": strToU8(manifest("a", "1.0.0")) });
  await assert.rejects(i.installZip(noMain), /missing its main/);
  await assert.rejects(i.installZip(pkg("flashcards", "1.0.0")), /reserved/);
  assert.ok(!fs.existsSync(path.join(plugins, "a")));
});

test("update keeps the previous version and the data folder; rollback restores", async () => {
  const i = installer();
  await i.installZip(pkg("roadmap", "0.3.0", "roadmap/dist/"));
  fs.mkdirSync(path.join(plugins, "roadmap", "data"));
  fs.writeFileSync(path.join(plugins, "roadmap", "data", "paths.json"), "mine");
  const update = await i.installZip(pkg("roadmap", "0.4.0", ""));
  assert.equal(update.replaced, true);
  assert.equal(update.previousVersion, "0.3.0");
  assert.match(read("roadmap", "dist", "manifest.json"), /0\.4\.0/);
  assert.match(read("roadmap", "dist.previous", "manifest.json"), /0\.3\.0/);
  assert.equal(read("roadmap", "data", "paths.json"), "mine");
  const scan = (await i.scan()).find((d) => d.id === "roadmap")!;
  assert.equal(scan.previousVersion, "0.3.0");
  assert.equal(scan.mode, "managed");
  const back = await i.rollBack("roadmap");
  assert.equal(back.version, "0.3.0");
  assert.match(read("roadmap", "dist", "manifest.json"), /0\.3\.0/);
  assert.equal(read("roadmap", "data", "paths.json"), "mine");
});

test("uninstall keeps data aside and reinstall brings it back", async () => {
  const i = installer();
  await i.installZip(pkg("stats", "1.0.0"));
  fs.mkdirSync(path.join(plugins, "stats", "data"));
  fs.writeFileSync(path.join(plugins, "stats", "data", "topics.json"), "t");
  const r = await i.uninstall("stats");
  assert.equal(r.keptData, true);
  assert.ok(!fs.existsSync(path.join(plugins, "stats")), "no data-only folder left behind");
  assert.deepEqual(await i.keptData(), ["stats"]);
  await i.installZip(pkg("stats", "1.1.0"));
  assert.equal(read("stats", "data", "topics.json"), "t");
  assert.deepEqual(await i.keptData(), []);
  await i.uninstall("stats", { deleteData: true });
  assert.ok(!fs.existsSync(path.join(plugins, "stats")));
  assert.deepEqual(await i.keptData(), []);
});

test("source checkouts and the manager itself are left alone", async () => {
  const i = installer();
  fs.mkdirSync(path.join(plugins, "mine", "src"), { recursive: true });
  fs.mkdirSync(path.join(plugins, "mine", "dist"), { recursive: true });
  fs.writeFileSync(path.join(plugins, "mine", "dist", "manifest.json"), manifest("mine", "0.1.0"));
  await assert.rejects(i.installZip(pkg("mine", "0.2.0")), /source checkout/);
  await assert.rejects(i.uninstall("mine"), /source checkout/);
  assert.equal((await i.scan()).find((d) => d.id === "mine")!.mode, "developer");
  await assert.rejects(i.uninstall("plugin-manager"), /cannot uninstall itself/);
});

test("scan reads a pluginManager relations block from the manifest", async () => {
  const i = installer();
  const zip = zipSync({
    "dist/manifest.json": strToU8(
      manifest("dep", "1.0.0", { pluginManager: { requires: [{ id: "lib", version: "^1.0.0" }], provides: ["x"] } }),
    ),
    "dist/main.js": strToU8(""),
  });
  await i.installZip(zip);
  const d = (await i.scan()).find((x) => x.id === "dep")!;
  assert.deepEqual(d.relations, { requires: [{ id: "lib", version: "^1.0.0" }], provides: ["x"] });
});

// ---- registry signatures ----

function signedRegistry(doc: object) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const bytes = Buffer.from(JSON.stringify(doc));
  const sig = crypto.sign(null, bytes, privateKey).toString("base64");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return { bytes, sig, key };
}

const doc = {
  schema: 1,
  name: "Test registry",
  generatedAt: "2026-11-30T00:00:00Z",
  plugins: [
    {
      id: "chess",
      name: "Chess",
      description: "d",
      version: "0.2.0",
      package: { url: "https://example.test/c.zip", sha256: "a".repeat(64), size: 10, root: "chess/dist/" },
      conflicts: [{ id: "other", reason: "r" }],
    },
    { id: "loom", name: "loom", description: "", unavailable: "No public repository." },
  ],
  themes: [],
};

test("registry: signature must verify; a bad download keeps the cached copy", async () => {
  const { bytes, sig, key } = signedRegistry(doc);
  assert.ok(verifySignature(bytes, sig, key));
  assert.ok(!verifySignature(Buffer.from(JSON.stringify({ ...doc, name: "x" })), sig, key));

  const url = "https://example.test/registry.json";
  let served: Record<string, Uint8Array> = { [url]: bytes, [`${url}.sig`]: Buffer.from(sig) };
  const regs = new Registries({
    dataDirectory: path.join(tmp, "data"),
    officialUrl: url,
    officialKey: key,
    fetchImpl: async (u) => (served[u] ? new Response(served[u] as BodyInit) : new Response("", { status: 404 })),
  });
  const sources = [regs.official()];
  await regs.refresh(sources, { force: true });
  let cat = await regs.catalog(sources);
  assert.equal(cat.plugins.length, 2);
  assert.equal(cat.statuses[0]!.signed, true);

  served = { [url]: Buffer.from(JSON.stringify({ ...doc, plugins: [] })), [`${url}.sig`]: Buffer.from(sig) };
  await regs.refresh(sources, { force: true });
  cat = await regs.catalog(sources);
  assert.equal(cat.plugins.length, 2, "tampered registry ignored, cached one kept");
  assert.match(cat.statuses[0]!.error!, /signature/);
});

test("registry validation rejects malformed entries", () => {
  assert.equal(parseRegistry(doc).plugins.length, 2);
  const bad = (patch: object) => ({ ...doc, plugins: [{ ...doc.plugins[0], ...patch }] });
  assert.throws(() => parseRegistry(bad({ id: "Bad Id" })), /id/);
  assert.throws(() => parseRegistry(bad({ package: { ...doc.plugins[0]!.package, url: "http://x/y.zip" } })), /https/);
  assert.throws(() => parseRegistry(bad({ requires: [{ id: "x", version: "soon" }] })), /range/);
  assert.throws(() => parseRegistry(bad({ package: undefined })), /package or unavailable/);
  assert.throws(() => parseRegistry({ ...doc, plugins: [doc.plugins[0], doc.plugins[0]] }), /duplicate/);
});

test("GitHub helpers", () => {
  assert.equal(parseRepo("https://github.com/Doshhhh/chess-learnharness/tree/main"), "Doshhhh/chess-learnharness");
  assert.equal(parseRepo(" owner/repo.git "), "owner/repo");
  assert.throws(() => parseRepo("not a repo"));
  const asset = (name: string) => ({ name, browser_download_url: `https://x/${name}`, size: 1 });
  assert.equal(pickAsset([asset("release.zip")]).name, "release.zip");
  assert.equal(pickAsset([asset("chess-0.2.0.zip"), asset("chess-0.2.0.zip.sha256")]).name, "chess-0.2.0.zip");
  assert.throws(() => pickAsset([asset("a.zip"), asset("b.zip")]), /several zips/);
  assert.throws(() => pickAsset([asset("notes.txt")]), /no plugin \.zip/);
});

test("registry: download counts and release-file identity round-trip; bad values rejected", () => {
  const entry = {
    ...doc.plugins[0],
    downloads: 1234,
    source: { kind: "release", repo: "a/b", ref: "v1", asset: { id: 42, updatedAt: "2026-11-30T00:00:00Z" } },
  };
  const parsed = parseRegistry({ ...doc, plugins: [entry] }).plugins[0]!;
  assert.equal(parsed.downloads, 1234);
  assert.deepEqual(parsed.source?.asset, { id: 42, updatedAt: "2026-11-30T00:00:00Z" });
  assert.throws(() => parseRegistry({ ...doc, plugins: [{ ...entry, downloads: -1 }] }), /downloads/);
  assert.throws(() => parseRegistry({ ...doc, plugins: [{ ...entry, source: { ...entry.source, asset: { id: "x" } } }] }), /source\.asset/);
});

test("registry cache saved by another Plugin Manager version is downloaded again, even when fresh", async () => {
  const { bytes, sig, key } = signedRegistry(doc);
  const url = "https://example.test/registry.json";
  let fetches = 0;
  const make = (version: string) =>
    new Registries({
      dataDirectory: path.join(tmp, "data"),
      officialUrl: url,
      officialKey: key,
      version,
      fetchImpl: async (u) => {
        if (u === url) fetches++;
        return new Response((u === url ? bytes : Buffer.from(sig)) as BodyInit);
      },
    });
  const v1 = make("0.1.0");
  await v1.refresh([v1.official()]);
  await v1.refresh([v1.official()]);
  assert.equal(fetches, 1, "same version: the fresh copy is reused");
  const v2 = make("0.2.0");
  await v2.refresh([v2.official()]);
  assert.equal(fetches, 2, "new version: downloaded again");
  await v2.refresh([v2.official()]);
  assert.equal(fetches, 2);
});
