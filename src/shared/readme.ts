/**
 * Plugin READMEs, shown when a plugin is opened, as Settings → Community
 * plugins → Browse does.
 *
 * The text is rendered by LearnHarness's own Markdown widget
 * (ctx.ui.mountMarkdown), which never loads images. So the README is split
 * into Markdown parts and image rows. A paragraph that holds only images
 * (screenshots, a logo, a line of badges) becomes an image row, which the
 * Plugin Manager shows itself when the images are hosted on GitHub. Any other
 * image is replaced by its alt text. Relative links point to the README on
 * GitHub; a link that cannot be resolved becomes plain text, so no link can
 * lead into the app.
 *
 * Pure (no Node or DOM APIs): shared by the backend, the frontend and tests.
 */

/** Largest README read, from GitHub or from disk. */
export const README_MAX_BYTES = 256 * 1024;
/** Images shown per README; later ones are replaced by their alt text. */
export const README_MAX_IMAGES = 24;

export interface ReadmeSource {
  /** GitHub owner/name. */
  repository: string;
  /** Commit, tag or HEAD. */
  ref: string;
  /** The README's path in the repository. */
  path: string;
}

export interface Readme {
  markdown: string;
  /** Where the README is on GitHub. Missing for a copy read from the plugin's folder. */
  source?: ReadmeSource;
  /**
   * app-catalog: pinned by the LearnHarness catalog (what Browse shows);
   * registry: at the version the registry installs; github: at the release installed from GitHub;
   * homepage: the repository's current README; local: the installed plugin's folder.
   */
  from: "app-catalog" | "registry" | "github" | "homepage" | "local";
}

export interface ReadmeImage {
  /** Address to load; missing when the image is not shown (its alt text is). */
  src?: string;
  alt: string;
  /** Where clicking the image leads. */
  href?: string;
  width?: number;
}
export type ReadmePart =
  | { kind: "markdown"; text: string }
  | { kind: "images"; images: ReadmeImage[]; center: boolean };

export const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
/** Hosts images are loaded from: GitHub's own (repository files, attachments, badges). */
const IMAGE_HOSTS = new Set([
  "github.com",
  "raw.githubusercontent.com",
  "user-images.githubusercontent.com",
  "avatars.githubusercontent.com",
]);

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** The README's page on GitHub. */
export function readmePage(source: ReadmeSource): string {
  return `https://github.com/${source.repository}/blob/${encodePath(source.ref)}/${encodePath(source.path)}`;
}

/** A file of the repository, as raw bytes. */
export function rawFile(repository: string, ref: string, path: string): string {
  return `https://raw.githubusercontent.com/${repository}/${encodePath(ref)}/${encodePath(path)}`;
}

function absolute(value: string, source?: ReadmeSource): URL | undefined {
  const v = value.trim().replace(/^<(.*)>$/, "$1");
  if (!v || /[\u0000-\u001f\u007f\\]/.test(v)) return undefined;
  try {
    if (!source) return new URL(v);
    // On GitHub a path starting with / starts at the repository's root.
    if (v.startsWith("/") && !v.startsWith("//"))
      return new URL(v.slice(1), `https://github.com/${source.repository}/blob/${encodePath(source.ref)}/`);
    return new URL(v, readmePage(source));
  } catch {
    return undefined;
  }
}

/** Where a link in the README leads: an absolute web or mail address, or undefined (shown as text). */
export function resolveLink(value: string, source?: ReadmeSource): string | undefined {
  const url = absolute(value, source);
  if (!url || url.username || url.password) return undefined;
  if (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:") return url.href;
  return undefined;
}

/** The address to load an image from, when it is hosted on GitHub; undefined otherwise. */
export function resolveImage(value: string, source?: ReadmeSource): string | undefined {
  const url = absolute(value, source);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return undefined;
  if (!IMAGE_HOSTS.has(url.hostname)) return undefined;
  // A file's page on GitHub (…/blob/<ref>/<path>) is loaded from raw.githubusercontent.com.
  const blob = /^\/([^/]+\/[^/]+)\/blob\/(.+)$/.exec(url.pathname);
  if (url.hostname === "github.com" && blob) return `https://raw.githubusercontent.com/${blob[1]}/${blob[2]}`;
  return url.href;
}

// ---- Splitting -------------------------------------------------------------

const TITLE = String.raw`(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?`;
const DESTINATION = String.raw`(<[^<>\n]*>|[^\s()<>]*(?:\([^\s()]*\)[^\s()<>]*)*)`;
const LINKED_IMAGE = new RegExp(String.raw`\[!\[([^\]]*)\]\(\s*${DESTINATION}${TITLE}\s*\)\]\(\s*${DESTINATION}${TITLE}\s*\)`, "y");
const IMAGE = new RegExp(String.raw`!\[([^\]]*)\]\(\s*${DESTINATION}${TITLE}\s*\)`, "y");
const SKIP = /(?:\s+|&nbsp;|<br\s*\/?>|<\/(?:p|div|center|picture|span)\s*>|<source\b[^>]*>)/iy;
const WRAPPER = /<(p|div|center|picture|span)\b([^>]*)>/iy;
const ANCHOR = /<a\b([^>]*)>/iy;
const ANCHOR_END = /<\/a\s*>/iy;
/** A link reference definition ("[label]: destination"), not a footnote ("[^1]: text"). */
const DEFINITION = /^( {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*)(<[^>\n]*>|\S+)(.*)$/gm;
const IMG = /<img\b([^>]*)>/iy;

function attribute(attrs: string, name: string): string | undefined {
  const m = new RegExp(String.raw`(?:^|\s)${name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))`, "i").exec(attrs);
  const value = m ? (m[1] ?? m[2] ?? m[3]) : undefined;
  return value === undefined ? undefined : decodeEntities(value);
}

function decodeEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39|apos);/g, (_, e: string) =>
    e === "amp" ? "&" : e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? '"' : "'",
  );
}

function width(raw: string | undefined): number | undefined {
  const n = raw && /^\d{1,4}(?:px)?$/.test(raw.trim()) ? Number.parseInt(raw, 10) : NaN;
  return n > 0 && n <= 4096 ? n : undefined;
}

/**
 * The images of a paragraph that holds nothing else (images, links around
 * them, line breaks and layout wrappers such as <p align="center">), or
 * undefined for any other paragraph.
 */
export function imageParagraph(
  text: string,
  source?: ReadmeSource,
): { images: ReadmeImage[]; center: boolean } | undefined {
  const images: ReadmeImage[] = [];
  let center = false;
  let href: string | undefined;
  let at = 0;
  const take = (re: RegExp) => {
    re.lastIndex = at;
    const m = re.exec(text);
    if (m) at = re.lastIndex;
    return m;
  };
  const image = (src: string, alt: string, link: string | undefined, w?: number) => {
    const shown = resolveImage(src, source);
    const target = link === undefined ? undefined : resolveLink(link, source);
    images.push({ ...(shown ? { src: shown } : {}), alt: alt.trim(), ...(target ? { href: target } : {}), ...(w ? { width: w } : {}) });
  };
  while (at < text.length) {
    let m: RegExpExecArray | null;
    if (take(SKIP)) continue;
    if (take(ANCHOR_END)) href = undefined;
    else if ((m = take(WRAPPER))) {
      if (m[1]!.toLowerCase() === "center" || attribute(m[2]!, "align")?.toLowerCase() === "center") center = true;
    } else if ((m = take(ANCHOR))) href = attribute(m[1]!, "href") ?? "";
    else if ((m = take(IMG))) {
      const src = attribute(m[1]!, "src");
      if (src === undefined) return undefined;
      image(src, attribute(m[1]!, "alt") ?? "", href, width(attribute(m[1]!, "width")));
    } else if ((m = take(LINKED_IMAGE))) image(m[2]!, m[1]!, m[3]!);
    else if ((m = take(IMAGE))) image(m[2]!, m[1]!, href);
    else return undefined;
  }
  return images.length ? { images, center } : undefined;
}

/** Rewrite one paragraph of Markdown: images become alt text, links absolute (or text). */
function rewrite(text: string, source?: ReadmeSource): string {
  // Code spans are left alone.
  const spans: string[] = [];
  let out = text.replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, (span) => `\u0000${spans.push(span) - 1}\u0000`);
  const link = (label: string, destination: string) => {
    const target = resolveLink(destination, source);
    return target ? `[${label}](<${target}>)` : label;
  };
  const LINKED = new RegExp(LINKED_IMAGE.source, "g");
  const IMAGES = new RegExp(IMAGE.source, "g");
  const LINKS = new RegExp(String.raw`(?<!!)\[((?:[^\[\]\n]|\[[^\]\n]*\])*)\]\(\s*${DESTINATION}${TITLE}\s*\)`, "g");
  out = out
    .replace(LINKED, (_, alt: string, _src: string, href: string) => link(alt.trim() || "image", href))
    .replace(IMAGES, (_, alt: string) => alt)
    .replace(/!\[([^\]\n]*)\]\[[^\]\n]*\]/g, "$1")
    .replace(/<img\b([^>]*)>/gi, (_, attrs: string) => escapeHtml(attribute(attrs, "alt") ?? ""))
    .replace(/<source\b[^>]*>/gi, "")
    .replace(LINKS, (_, label: string, destination: string) => link(label, destination))
    .replace(/(\shref\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, (_, lead: string, a?: string, b?: string) => {
      const target = resolveLink(decodeEntities(a ?? b ?? ""), source);
      return target ? `${lead}"${escapeHtml(target)}"` : "";
    })
    .replace(DEFINITION, (_, lead: string, destination: string, rest: string) => {
      const target = resolveLink(destination, source);
      return target ? `${lead}<${target}>${rest}` : "";
    });
  return out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => spans[Number(i)]!);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => (c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : "&quot;"));
}

interface Block {
  text: string;
  code: boolean;
  /** First and last line, 0-based. */
  start: number;
  end: number;
}

function blocks(markdown: string): Block[] {
  const lines = markdown.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let start = -1;
  let fence: { char: string; length: number } | undefined;
  const close = (end: number, code: boolean) => {
    if (start >= 0) out.push({ text: lines.slice(start, end + 1).join("\n"), code, start, end });
    start = -1;
  };
  lines.forEach((line, i) => {
    if (fence) {
      const m = /^\s*(`+|~+)\s*$/.exec(line);
      if (m && m[1]![0] === fence.char && m[1]!.length >= fence.length) {
        fence = undefined;
        close(i, true);
      }
      return;
    }
    const open = /^\s*(`{3,}|~{3,})/.exec(line);
    if (open) {
      close(i - 1, false);
      start = i;
      fence = { char: open[1]![0]!, length: open[1]!.length };
      return;
    }
    if (!line.trim()) close(i - 1, false);
    else if (start < 0) start = i;
  });
  close(lines.length - 1, !!fence);
  return out;
}

/** Split a README into Markdown parts and image rows, in order. */
export function splitReadme(markdown: string, source?: ReadmeSource): ReadmePart[] {
  const all = blocks(markdown);
  const parts: ReadmePart[] = [];
  const definitions: string[] = [];
  let run: Block[] = [];
  let details = 0;
  let shown = 0;
  const flush = () => {
    if (!run.length) return;
    let text = "";
    run.forEach((b, i) => {
      if (i) text += "\n".repeat(b.start - run[i - 1]!.end);
      text += b.code ? b.text : rewrite(b.text, source);
    });
    parts.push({ kind: "markdown", text });
    run = [];
  };
  for (const block of all) {
    if (!block.code) {
      // Image rows are only taken out at the top level, so a <details> section stays whole.
      const row = details === 0 && shown < README_MAX_IMAGES ? imageParagraph(block.text, source) : undefined;
      if (row) {
        flush();
        row.images = row.images.map((image) => {
          if (!image.src) return image;
          if (shown >= README_MAX_IMAGES) return { alt: image.alt, ...(image.href ? { href: image.href } : {}) };
          shown++;
          return image;
        });
        parts.push({ kind: "images", ...row });
        continue;
      }
      details += (block.text.match(/<details\b/gi)?.length ?? 0) - (block.text.match(/<\/details\s*>/gi)?.length ?? 0);
      details = Math.max(0, details);
      for (const line of block.text.split("\n")) if (new RegExp(DEFINITION.source).test(line)) definitions.push(line);
    }
    run.push(block);
  }
  flush();
  // Link definitions apply to the whole README; each part is rendered on its own.
  const markdownParts = parts.filter((p) => p.kind === "markdown");
  if (definitions.length && markdownParts.length > 1) {
    const shared = definitions.map((d) => rewrite(d, source)).filter(Boolean).join("\n");
    for (const part of markdownParts) part.text += `\n\n${shared}`;
  }
  return parts;
}
