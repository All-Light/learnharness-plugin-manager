/**
 * The small slice of semver that plugin manifests use: plain x.y.z versions
 * (the host rejects anything else) and simple ranges for dependencies.
 *
 * Range grammar (space-separated comparators are ANDed, `||` ORs groups):
 *   *  |  1.2.3  |  =1.2.3  |  >1.2.3  |  >=1.2.3  |  <2.0.0  |  <=2.0.0
 *   ^1.2.3 (same major; for 0.x same minor)  |  ~1.2.3 (same minor)
 */

export type Version = [number, number, number];

export function parseVersion(value: unknown): Version | undefined {
  if (typeof value !== "string") return undefined;
  const m = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(value.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error(`Invalid version: ${!x ? a : b}`);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return 0;
}

export function isNewer(candidate: string, current: string): boolean {
  if (!parseVersion(candidate) || !parseVersion(current)) return false;
  return compareVersions(candidate, current) > 0;
}

type Comparator = { op: "=" | ">" | ">=" | "<" | "<="; version: string };

function bump(v: Version, part: 0 | 1 | 2): string {
  const next: Version = [...v];
  next[part]++;
  for (let i = part + 1; i < 3; i++) next[i] = 0;
  return next.join(".");
}

function parseComparator(token: string): Comparator[] {
  const m = /^(\^|~|>=|<=|>|<|=)?(.+)$/.exec(token);
  if (!m) throw new Error(`Invalid version range: ${token}`);
  const op = m[1] ?? "=";
  const version = m[2]!;
  const v = parseVersion(version);
  if (!v) throw new Error(`Invalid version in range: ${token}`);
  if (op === "^") {
    const upper = v[0] > 0 ? bump(v, 0) : v[1] > 0 ? bump(v, 1) : bump(v, 2);
    return [
      { op: ">=", version },
      { op: "<", version: upper },
    ];
  }
  if (op === "~")
    return [
      { op: ">=", version },
      { op: "<", version: bump(v, 1) },
    ];
  return [{ op: op as Comparator["op"], version }];
}

/** Throws on a malformed range so bad registry data is caught at build time. */
export function parseRange(range: string): Comparator[][] {
  const text = range.trim();
  if (!text || text === "*") return [[]];
  return text.split("||").map((group) => {
    const tokens = group.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) throw new Error(`Invalid version range: ${range}`);
    return tokens.flatMap(parseComparator);
  });
}

export function isValidRange(range: unknown): boolean {
  if (typeof range !== "string") return false;
  try {
    parseRange(range);
    return true;
  } catch {
    return false;
  }
}

export function satisfies(version: string, range: string | undefined): boolean {
  if (!parseVersion(version)) return false;
  if (range === undefined) return true;
  return parseRange(range).some((group) =>
    group.every(({ op, version: bound }) => {
      const c = compareVersions(version, bound);
      switch (op) {
        case "=":
          return c === 0;
        case ">":
          return c > 0;
        case ">=":
          return c >= 0;
        case "<":
          return c < 0;
        case "<=":
          return c <= 0;
      }
    }),
  );
}
