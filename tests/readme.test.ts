import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  README_MAX_IMAGES,
  imageParagraph,
  readmePage,
  resolveImage,
  resolveLink,
  splitReadme,
  type ReadmeSource,
} from "../src/shared/readme.ts";
import { Readmes, readLocal } from "../src/readme.ts";
import { parseAppCatalog } from "../src/shared/app-catalog.ts";
import type { FetchLike } from "../src/net.ts";

const source: ReadmeSource = { repository: "o/r", ref: "v1.0.0", path: "README.md" };

test("links resolve against the README on GitHub", () => {
  assert.equal(resolveLink("docs/guide.md", source), "https://github.com/o/r/blob/v1.0.0/docs/guide.md");
  assert.equal(resolveLink("/CONTRIBUTING.md", source), "https://github.com/o/r/blob/v1.0.0/CONTRIBUTING.md");
  assert.equal(resolveLink("#install", source), "https://github.com/o/r/blob/v1.0.0/README.md#install");
  assert.equal(resolveLink("https://example.com/x", source), "https://example.com/x");
  assert.equal(resolveLink("mailto:a@example.com", source), "mailto:a@example.com");
  assert.equal(resolveLink("javascript:alert(1)", source), undefined);
  assert.equal(resolveLink("https://user:pw@example.com", source), undefined);
  // Without a GitHub source (a README from disk) a relative link has nowhere to go.
  assert.equal(resolveLink("docs/guide.md"), undefined);
  assert.equal(
    resolveLink("guide.md", { repository: "o/r", ref: "abc", path: "plugins/x/README.md" }),
    "https://github.com/o/r/blob/abc/plugins/x/guide.md",
  );
});

test("only images hosted on GitHub are loaded", () => {
  assert.equal(resolveImage("docs/shot.png", source), "https://raw.githubusercontent.com/o/r/v1.0.0/docs/shot.png");
  assert.equal(
    resolveImage("https://github.com/o/r/blob/main/a.png?raw=true", source),
    "https://raw.githubusercontent.com/o/r/main/a.png",
  );
  assert.equal(
    resolveImage("https://github.com/user-attachments/assets/1234", source),
    "https://github.com/user-attachments/assets/1234",
  );
  assert.equal(resolveImage("https://img.shields.io/badge/x-y-blue", source), undefined);
  assert.equal(resolveImage("http://raw.githubusercontent.com/o/r/main/a.png", source), undefined);
  assert.equal(resolveImage("data:image/png;base64,AAAA", source), undefined);
  assert.equal(resolveImage("shot.png"), undefined);
});

test("a paragraph of only images becomes an image row", () => {
  const row = imageParagraph(
    `<p align="center">\n  <a href="docs/demo.md"><img src="demo.png" alt="Demo" width="600"></a>\n</p>`,
    source,
  );
  assert.deepEqual(row, {
    center: true,
    images: [
      {
        src: "https://raw.githubusercontent.com/o/r/v1.0.0/demo.png",
        alt: "Demo",
        href: "https://github.com/o/r/blob/v1.0.0/docs/demo.md",
        width: 600,
      },
    ],
  });
  const badges = imageParagraph(
    "[![CI](https://github.com/o/r/actions/workflows/ci.yml/badge.svg)](https://github.com/o/r/actions)\n[![License](https://img.shields.io/x.svg)](LICENSE)",
    source,
  );
  assert.deepEqual(badges?.images, [
    { src: "https://github.com/o/r/actions/workflows/ci.yml/badge.svg", alt: "CI", href: "https://github.com/o/r/actions" },
    { alt: "License", href: "https://github.com/o/r/blob/v1.0.0/LICENSE" },
  ]);
  assert.equal(imageParagraph("Some text ![x](x.png)", source), undefined);
  assert.equal(imageParagraph("# Title", source), undefined);
  assert.equal(imageParagraph("<img alt=x>", source), undefined);
});

test("splitReadme keeps text, code and <details> intact and pulls out image rows", () => {
  const md = [
    "# Plugin",
    "",
    "![Screenshot](shot.png)",
    "",
    "See [the guide](docs/guide.md) and [ref][r]. Inline ![icon](icon.png) stays as text. `![code](x.png)`",
    "",
    "```md",
    "![not an image](a.png)",
    "",
    "[keep](me)",
    "```",
    "",
    "<details><summary>More</summary>",
    "",
    "![inside](inside.png)",
    "",
    "</details>",
    "",
    "[r]: docs/ref.md",
    "[^1]: A footnote, not a link.",
  ].join("\r\n");
  const parts = splitReadme(md, source);
  assert.deepEqual(
    parts.map((p) => p.kind),
    ["markdown", "images", "markdown"],
  );
  assert.equal(parts[0]!.kind === "markdown" && parts[0]!.text, "# Plugin\n\n[r]: <https://github.com/o/r/blob/v1.0.0/docs/ref.md>");
  assert.deepEqual(parts[1], {
    kind: "images",
    center: false,
    images: [{ src: "https://raw.githubusercontent.com/o/r/v1.0.0/shot.png", alt: "Screenshot" }],
  });
  const rest = parts[2]!.kind === "markdown" ? parts[2]!.text : "";
  assert.match(rest, /See \[the guide\]\(<https:\/\/github\.com\/o\/r\/blob\/v1\.0\.0\/docs\/guide\.md>\) and \[ref\]\[r\]/);
  assert.match(rest, /Inline icon stays as text\. `!\[code\]\(x\.png\)`/);
  assert.match(rest, /```md\n!\[not an image\]\(a\.png\)\n\n\[keep\]\(me\)\n```/);
  // Inside <details> the image is not taken out (that would split the section); it becomes its alt text.
  assert.match(rest, /<details><summary>More<\/summary>\n\ninside\n\n<\/details>/);
  assert.match(rest, /\[\^1\]: A footnote, not a link\./);
});

test("splitReadme without a GitHub source turns relative links into text", () => {
  const [part] = splitReadme('Read [the docs](docs/x.md), <a href="y.md">y</a> or [the web](https://example.com).');
  assert.equal(
    part?.kind === "markdown" && part.text,
    "Read the docs, <a>y</a> or [the web](<https://example.com/>).",
  );
});

test("splitReadme shows at most README_MAX_IMAGES images", () => {
  const md = Array.from({ length: README_MAX_IMAGES + 3 }, (_, i) => `![${i}](i${i}.png)`).join("\n\n");
  const rows = splitReadme(md, source).flatMap((p) => (p.kind === "images" ? p.images : []));
  assert.equal(rows.filter((i) => i.src).length, README_MAX_IMAGES);
});

test("readmePage", () => {
  assert.equal(
    readmePage({ repository: "o/r", ref: "v1.0.0", path: "docs/READ ME.md" }),
    "https://github.com/o/r/blob/v1.0.0/docs/READ%20ME.md",
  );
});

test("the catalog's pinned README location is kept; a bad one only drops the README", () => {
  const release = (readme: unknown) => ({
    version: "1.0.0",
    apiVersion: 1,
    minAppVersion: "0.8.0",
    publishedAt: "2026-12-01T10:00:00Z",
    tag: "v1.0.0",
    asset: "p.zip",
    sha256: "a".repeat(64),
    readme,
  });
  const feed = {
    schemaVersion: 1,
    plugins: [
      { id: "good", name: "Good", author: "a", description: "d", repository: "a/good", releases: [release({ commit: "b".repeat(40), path: "README.md" })] },
      { id: "bad", name: "Bad", author: "a", description: "d", repository: "a/bad", releases: [release({ commit: "b".repeat(40), path: "../x" })] },
    ],
  };
  const { listings, skipped } = parseAppCatalog(feed);
  assert.deepEqual(skipped, []);
  assert.deepEqual(listings[0]!.releases[0]!.readme, { commit: "b".repeat(40), path: "README.md" });
  assert.equal(listings[1]!.releases[0]!.readme, undefined);
});

// ---- Backend lookup ----------------------------------------------------------

function fakeGitHub(files: Record<string, string | number>) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    const body = files[url];
    if (typeof body === "number") return new Response("", { status: body });
    if (body === undefined) return new Response("", { status: 404 });
    return new Response(body, { status: 200 });
  };
  return { calls, fetchImpl };
}

test("Readmes reads a pinned README straight from its commit", async () => {
  const commit = "c".repeat(40);
  const gh = fakeGitHub({ [`https://raw.githubusercontent.com/o/r/${commit}/README.md`]: "﻿# Hi" });
  const readmes = new Readmes({ fetchImpl: gh.fetchImpl });
  const readme = await readmes.find([{ from: "app-catalog", repository: "o/r", ref: commit, path: "README.md" }], []);
  assert.deepEqual(readme, { markdown: "# Hi", source: { repository: "o/r", ref: commit, path: "README.md" }, from: "app-catalog" });
  // A second look comes from the cache.
  await readmes.find([{ from: "app-catalog", repository: "o/r", ref: commit, path: "README.md" }], []);
  assert.equal(gh.calls.length, 1);
});

test("Readmes asks GitHub for a folder's README when it is not README.md", async () => {
  const gh = fakeGitHub({
    "https://api.github.com/repos/o/mono/readme/plugins/x?ref=v2": JSON.stringify({
      path: "plugins/x/readme.markdown",
      encoding: "base64",
      content: Buffer.from("Hello").toString("base64"),
    }),
  });
  const readme = await new Readmes({ fetchImpl: gh.fetchImpl }).find(
    [{ from: "registry", repository: "o/mono", ref: "v2", folder: "plugins/x" }],
    [],
  );
  assert.deepEqual(readme, { markdown: "Hello", source: { repository: "o/mono", ref: "v2", path: "plugins/x/readme.markdown" }, from: "registry" });
  assert.deepEqual(gh.calls, [
    "https://raw.githubusercontent.com/o/mono/v2/plugins/x/README.md",
    "https://api.github.com/repos/o/mono/readme/plugins/x?ref=v2",
  ]);
});

test("Readmes tries the next candidate, then the plugin's folder", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pm-readme-"));
  try {
    fs.writeFileSync(path.join(tmp, "README.md"), "# Local");
    const gh = fakeGitHub({
      "https://raw.githubusercontent.com/o/a/v1/README.md": 500,
      "https://raw.githubusercontent.com/o/b/v1/README.md": "# B",
    });
    const readmes = new Readmes({ fetchImpl: gh.fetchImpl });
    const b = await readmes.find(
      [
        { from: "registry", repository: "o/a", ref: "v1", folder: "" },
        { from: "github", repository: "o/b", ref: "v1", folder: "" },
      ],
      [tmp],
    );
    assert.equal(b?.markdown, "# B");
    // GitHub failing and nothing else: the copy on disk.
    const local = await readmes.find([{ from: "registry", repository: "o/a", ref: "v1", folder: "" }], [path.join(tmp, "missing"), tmp]);
    assert.deepEqual(local, { markdown: "# Local", from: "local" });
    // GitHub failing and no copy on disk: the error.
    await assert.rejects(readmes.find([{ from: "registry", repository: "o/a", ref: "v1", folder: "" }], [path.join(tmp, "missing")]), /500/);
    // No README anywhere.
    assert.equal(await readmes.find([{ from: "homepage", repository: "o/none", ref: "HEAD", folder: "" }], []), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Readmes explains GitHub's rate limit and skips unsafe candidates", async () => {
  const gh = fakeGitHub({ "https://api.github.com/repos/o/r/readme?ref=v1": 403 });
  const readmes = new Readmes({ fetchImpl: gh.fetchImpl });
  await assert.rejects(readmes.find([{ from: "registry", repository: "o/r", ref: "v1", folder: "" }], []), /limiting requests/);
  assert.equal(await readmes.find([{ from: "registry", repository: "o/r", ref: "../x", folder: "" }], []), null);
  assert.equal(await readmes.find([{ from: "registry", repository: "not a repo", ref: "v1", folder: "" }], []), null);
  assert.equal(gh.calls.length, 2);
});

test("readLocal ignores folders without a README", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pm-readme-"));
  try {
    assert.equal(await readLocal(tmp), null);
    fs.writeFileSync(path.join(tmp, "readme.txt"), "plain");
    assert.deepEqual(await readLocal(tmp), { markdown: "plain", from: "local" });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
