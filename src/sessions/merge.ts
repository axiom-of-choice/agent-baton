// Pure functions over transcript bytes (JSONL, one entry per line).
// Timestamps are ISO-8601 UTC with milliseconds ("2026-11-23T19:58:25.8Z" style,
// fixed layout in claude's output), so plain string comparison orders them.

export type Branch = {
  rootUuid: string;
  lastTimestamp: string;
  firstUserText: string;
  lineCount: number;
};

type Entry = { line: string; uuid?: string; parentUuid?: string; timestamp?: string; json: Record<string, unknown> };

const enc = new TextEncoder();
const dec = new TextDecoder();

const cmp = (x: string, y: string): number => (x < y ? -1 : x > y ? 1 : 0);

function parseLines(file: Uint8Array): Entry[] {
  return dec
    .decode(file)
    .split("\n")
    .filter((l) => l !== "")
    .map((line) => {
      let json: Record<string, unknown> = {};
      try {
        const v: unknown = JSON.parse(line);
        if (v && typeof v === "object" && !Array.isArray(v)) json = v as Record<string, unknown>;
      } catch {
        // an unparseable line is kept as opaque text
      }
      const str = (k: string): string | undefined =>
        typeof json[k] === "string" && json[k] !== "" ? (json[k] as string) : undefined;
      return { line, uuid: str("uuid"), parentUuid: str("parentUuid"), timestamp: str("timestamp"), json };
    });
}

const toBytes = (lines: string[]): Uint8Array => enc.encode(lines.length ? lines.join("\n") + "\n" : "");
const idOf = (e: Entry): string => (e.uuid ? "u:" + e.uuid : "c:" + e.line);

function maxTs(tail: Entry[]): string {
  let m = "";
  for (const e of tail) if (e.timestamp && e.timestamp > m) m = e.timestamp;
  return m;
}

function firstUuid(tail: Entry[]): string {
  return tail.find((e) => e.uuid)?.uuid ?? "";
}

/** Negative when tail x is the newer one: larger max timestamp, then smaller first uuid, then smaller text. */
function newerFirst(x: Entry[], y: Entry[]): number {
  return (
    cmp(maxTs(y), maxTs(x)) ||
    cmp(firstUuid(x), firstUuid(y)) ||
    cmp(x.map((e) => e.line).join("\n"), y.map((e) => e.line).join("\n"))
  );
}

export function mergeTranscripts(
  a: Uint8Array,
  b: Uint8Array,
): { merged: Uint8Array; branches: Branch[]; continuing: Branch } {
  const la = parseLines(a);
  const lb = parseLines(b);
  let n = 0;
  while (n < la.length && n < lb.length && la[n]!.line === lb[n]!.line) n++;
  const prefix = la.slice(0, n);
  const ta = la.slice(n);
  const tb = lb.slice(n);
  const [newer, older] = newerFirst(ta, tb) <= 0 ? [ta, tb] : [tb, ta];
  const inNewer = new Set(newer.map(idOf));
  const oldOnly = older.filter((e) => !inNewer.has(idOf(e)));
  const merged = toBytes([...prefix, ...oldOnly, ...newer].map((e) => e.line));
  const { branches } = branchesOf(merged);
  return { merged, branches, continuing: branches[branches.length - 1]! };
}

type Analysis = {
  entries: Entry[];
  forkUuid: string | null;
  roots: string[]; // branch roots in order of first appearance
  owner: (string | null)[]; // per line: root of its branch, or null
};

function analyse(file: Uint8Array): Analysis {
  const entries = parseLines(file);
  const parent = new Map<string, string>();
  const children = new Map<string, Set<string>>();
  for (const e of entries) {
    if (!e.uuid) continue;
    if (e.parentUuid) {
      parent.set(e.uuid, e.parentUuid);
      (children.get(e.parentUuid) ?? children.set(e.parentUuid, new Set()).get(e.parentUuid)!).add(e.uuid);
    }
  }
  const depth = (u: string): number => {
    let d = 0;
    const seen = new Set<string>([u]);
    for (let p = parent.get(u); p !== undefined && !seen.has(p); p = parent.get(p)) {
      seen.add(p);
      d++;
    }
    return d;
  };
  let forkUuid: string | null = null;
  let best = -1;
  for (const [u, kids] of [...children].sort((x, y) => cmp(x[0], y[0]))) {
    if (kids.size < 2) continue;
    const d = depth(u);
    if (d > best) {
      best = d;
      forkUuid = u;
    }
  }
  const rootOf = (u: string): string | null => {
    const seen = new Set<string>();
    for (let cur: string | undefined = u; cur !== undefined && !seen.has(cur); cur = parent.get(cur)) {
      seen.add(cur);
      if (forkUuid !== null && parent.get(cur) === forkUuid) return cur;
    }
    return null;
  };
  const owner: (string | null)[] = [];
  const roots: string[] = [];
  let prev: string | null = null;
  for (const e of entries) {
    let o: string | null = e.uuid ? rootOf(e.uuid) : null;
    // No uuid, or a uuid outside every branch: stays with the previous line's branch.
    if (o === null) o = prev;
    owner.push(o);
    if (o !== null && !roots.includes(o)) roots.push(o);
    prev = o;
  }
  return { entries, forkUuid, roots, owner };
}

function userText(e: Entry): string | undefined {
  if (e.json.type !== "user") return undefined;
  const msg = e.json.message as { content?: unknown } | undefined;
  const c = msg?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    const t = c
      .filter((p): p is { type: string; text: string } => !!p && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("");
    return t === "" ? undefined : t;
  }
  return undefined;
}

function summarise(root: string, entries: Entry[]): Branch {
  return {
    rootUuid: root,
    lastTimestamp: maxTs(entries),
    firstUserText: entries.map(userText).find((t) => t !== undefined) ?? "",
    lineCount: entries.length,
  };
}

/**
 * Branches of the deepest fork (deepest node with 2+ children). Without a fork
 * the whole file is returned as one branch (forkUuid null, root = first uuid).
 */
export function branchesOf(file: Uint8Array): { forkUuid: string | null; branches: Branch[] } {
  const { entries, forkUuid, roots, owner } = analyse(file);
  if (forkUuid === null) {
    return { forkUuid: null, branches: [summarise(entries.find((e) => e.uuid)?.uuid ?? "", entries)] };
  }
  return {
    forkUuid,
    branches: roots.map((r) =>
      summarise(
        r,
        entries.filter((_, i) => owner[i] === r),
      ),
    ),
  };
}

/** Lines before the first branch line, then the other branches in order, then the chosen one. */
export function switchBranch(file: Uint8Array, rootUuid: string): Uint8Array {
  const { entries, forkUuid, roots, owner } = analyse(file);
  if (forkUuid === null || !roots.includes(rootUuid)) {
    throw new Error(`no branch ${rootUuid} in the last fork`);
  }
  const prefix = entries.filter((_, i) => owner[i] === null).map((e) => e.line);
  const of = (r: string): string[] => entries.filter((_, i) => owner[i] === r).map((e) => e.line);
  const lines = [...prefix];
  for (const r of roots) if (r !== rootUuid) lines.push(...of(r));
  lines.push(...of(rootUuid));
  return toBytes(lines);
}

/** Same set of lines, in any order. */
export function sameLines(a: Uint8Array, b: Uint8Array): boolean {
  const sa = new Set(parseLines(a).map((e) => e.line));
  const sb = new Set(parseLines(b).map((e) => e.line));
  if (sa.size !== sb.size) return false;
  for (const l of sa) if (!sb.has(l)) return false;
  return true;
}
