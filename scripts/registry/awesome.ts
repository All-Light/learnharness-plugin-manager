/**
 * Parse the awesome-learnharness README: the Markdown tables under
 * "# Plugins" and "# Themes". Tolerant of the list's real-world formatting
 * (links or plain names, "(beta)" suffixes, quoted descriptions, <angle> links).
 */

export interface AwesomeRow {
  section: "plugins" | "themes";
  /** Display name as written (link text or plain cell). */
  name: string;
  /** Link target of the name cell, if any. */
  url?: string;
  /** GitHub owner/repo when the link points to GitHub. */
  repo?: string;
  /** Sub-folder for links like github.com/o/r/tree/main/sketch. */
  path?: string;
  /** Branch from a /tree/<branch>/ link. */
  branch?: string;
  author: string;
  description: string;
  beta: boolean;
  /** First other link in the row (showcase/original message). */
  showcase?: string;
}

const LINK = /\[([^\]]*)\]\(<?([^)>\s]+)>?\)/;

function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  // Split on pipes that are not inside a link target.
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of inner) {
    if (ch === "(" || ch === "[" || ch === "<") depth++;
    if (ch === ")" || ch === "]" || ch === ">") depth = Math.max(0, depth - 1);
    if (ch === "|" && depth === 0) {
      out.push(current.trim());
      current = "";
    } else current += ch;
  }
  out.push(current.trim());
  return out;
}

function stripMarkdown(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[„“”"]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseGitHubUrl(url: string): { repo: string; path?: string; branch?: string } | undefined {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?(?:\/tree\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._/-]+?))?\/?$/.exec(url.trim());
  if (!m) return undefined;
  return { repo: `${m[1]}/${m[2]}`, ...(m[4] ? { path: m[4], branch: m[3] } : {}) };
}

export function parseAwesome(markdown: string): AwesomeRow[] {
  const rows: AwesomeRow[] = [];
  let section: AwesomeRow["section"] | undefined;
  let header: string[] | undefined;
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim();
    const heading = /^#{1,3}\s+(.*)$/.exec(line);
    if (heading) {
      const title = heading[1]!.toLowerCase();
      section = title.startsWith("plugin") ? "plugins" : title.startsWith("theme") ? "themes" : undefined;
      header = undefined;
      continue;
    }
    if (!section || !line.startsWith("|")) {
      if (!line.startsWith("|")) header = header && line === "" ? header : header;
      continue;
    }
    const c = cells(line);
    if (!header) {
      header = c.map((h) => h.toLowerCase());
      continue;
    }
    if (c.every((x) => /^:?-{2,}:?$/.test(x))) continue;
    const col = (name: string) => {
      const i = header!.findIndex((h) => h.startsWith(name));
      return i >= 0 ? (c[i] ?? "") : "";
    };
    const nameCell = col("name");
    if (!nameCell) continue;
    const link = LINK.exec(nameCell);
    const beta = /\(beta\)/i.test(nameCell);
    const name = stripMarkdown(link ? link[1]! : nameCell.replace(/\(beta\)/i, ""));
    const url = link?.[2];
    const gh = url ? parseGitHubUrl(url) : undefined;
    const showcaseCell = col("showcase");
    const showcase = LINK.exec(showcaseCell)?.[2];
    rows.push({
      section,
      name,
      ...(url ? { url } : {}),
      ...(gh ?? {}),
      author: stripMarkdown(col("author")),
      description: stripMarkdown(col("description")).replace(/^\(…\)\s*|\s*\(…\)$/g, "").replace(/\s*\(…\)\s*/g, " … ").trim(),
      beta,
      ...(showcase ? { showcase } : {}),
    });
  }
  return rows;
}
