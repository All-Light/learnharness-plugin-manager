/**
 * Read a plugin package zip into memory with real (not declared) size limits.
 * Streaming decode measures each entry's actual data, so entries that lie
 * about their size cannot get past the limits. Unlike a general archive
 * reader this is strict: a package with an unsafe path, a duplicate entry or
 * a corrupt entry is refused as a whole rather than partially installed.
 */
import { Unzip, UnzipInflate } from "fflate";

export const ZIP_MAX_ENTRIES = 5000;
export const ZIP_MAX_TOTAL = 300 * 1024 * 1024;
export const ZIP_MAX_ENTRY = 100 * 1024 * 1024;

/** Normalized forward-slash relative path, or undefined if unsafe. */
export function safeEntryPath(entry: string): string | undefined {
  const unified = entry.replace(/\\/g, "/");
  if (unified.startsWith("/") || /^[A-Za-z]:/.test(unified)) return undefined;
  const parts: string[] = [];
  for (const part of unified.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." || /[\x00-\x1f\x7f:*?"<>|]/.test(part)) return undefined;
    parts.push(part);
  }
  return parts.length ? parts.join("/") : undefined;
}

export function readZip(data: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let entries = 0;
  let total = 0;
  let problem: string | undefined;
  const unzip = new Unzip((file) => {
    if (problem) return;
    if (file.name.endsWith("/")) return;
    if (/(^|\/)(__MACOSX\/|\.DS_Store$)/.test(file.name)) return;
    if (++entries > ZIP_MAX_ENTRIES) {
      problem = "too many files";
      return;
    }
    const rel = safeEntryPath(file.name);
    if (!rel) {
      problem = `unsafe path ${JSON.stringify(file.name)}`;
      return;
    }
    if (files.has(rel)) {
      problem = `duplicate entry ${rel}`;
      return;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    file.ondata = (error, chunk, final) => {
      if (problem) return;
      if (error) {
        problem = `corrupt entry ${rel}: ${error.message}`;
        return;
      }
      size += chunk.byteLength;
      total += chunk.byteLength;
      if (size > ZIP_MAX_ENTRY || total > ZIP_MAX_TOTAL) {
        problem = size > ZIP_MAX_ENTRY ? `${rel} is too large` : "the package is too large";
        file.terminate();
        return;
      }
      chunks.push(chunk);
      if (final) {
        const out = new Uint8Array(size);
        let offset = 0;
        for (const c of chunks) {
          out.set(c, offset);
          offset += c.byteLength;
        }
        files.set(rel, out);
      }
    };
    try {
      file.start();
    } catch (error) {
      problem = `unsupported entry ${rel}: ${(error as Error).message}`;
    }
  });
  unzip.register(UnzipInflate);
  try {
    unzip.push(data, true);
  } catch (error) {
    problem ??= `could not read the zip: ${(error as Error).message}`;
  }
  if (problem) throw new Error(`The package was refused: ${problem}.`);
  return files;
}

/**
 * Find the folder that holds manifest.json. Accepts the layouts plugin authors
 * actually publish: `<id>/dist/`, `dist/`, `<id>/` and the zip root.
 * Exactly one manifest.json at the shallowest depth is required.
 */
export function findPackageRoot(files: ReadonlyMap<string, Uint8Array>): string {
  const manifests = [...files.keys()].filter((f) => f === "manifest.json" || f.endsWith("/manifest.json"));
  if (!manifests.length) throw new Error("The package has no manifest.json.");
  const depth = (p: string) => p.split("/").length;
  const shallowest = Math.min(...manifests.map(depth));
  const candidates = manifests.filter((m) => depth(m) === shallowest);
  if (candidates.length > 1) throw new Error("The package contains more than one plugin.");
  return candidates[0]!.slice(0, -"manifest.json".length);
}
