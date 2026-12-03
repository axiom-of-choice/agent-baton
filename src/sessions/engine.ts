import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { decrypt, encrypt, objectName } from "./crypto.js";
import { branchesOf, mergeTranscripts, sameLines, type Branch } from "./merge.js";
import { PreconditionFailed, type Store } from "./store.js";

export type Root = { profile: string; dir: string };
export type Action =
  | { kind: "upload"; rel: string; revived?: true }
  | { kind: "download" | "same"; rel: string }
  | { kind: "forgotten"; rel: string; moved: boolean }
  | { kind: "conflict"; rel: string; savedAs: string }
  | { kind: "merged"; rel: string; branches: number; continuing: Branch }
  | { kind: "symlink"; rel: string; link: string };

// `device` is the Mac that first uploaded the file; `lastDevice` the one that last wrote its content.
// Both are missing on entries made before they existed.
// `merged` is the last time a sync merged diverged copies: when, into how many branches, and on which Mac.
export type Merged = { at: string; branches: number; device: string };
type Entry = { name: string; sha256: string; size: number; forgotten?: string; device?: string; lastDevice?: string; merged?: Merged };
type Manifest = Record<string, Entry>;
export type DeviceInfo = { device?: string; lastDevice?: string; merged?: Merged };
type State = Record<string, { etag: string; sha256: string; size: number }>;

const MAX_ATTEMPTS = 3;
const MANIFEST_NAME = "_manifest";
// Conflict copies are never synced: they would travel as new "sessions".
const CONFLICT_RE = /\.conflict-[^/]*\.(jsonl|md)$/;

const bare = (etag: string): string => etag.replace(/^W\//, "").replace(/^"|"$/g, "");
const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => Buffer.compare(a, b) === 0;
const isPrefix = (prefix: Uint8Array, whole: Uint8Array): boolean =>
  prefix.length <= whole.length && bytesEqual(prefix, whole.subarray(0, prefix.length));

/** Only `.jsonl`, and `.md` under a `memory` directory; never conflict copies. */
export function eligible(within: string): boolean {
  if (CONFLICT_RE.test(within)) return false;
  if (within.endsWith(".jsonl")) return true;
  if (!within.endsWith(".md")) return false;
  return within.split("/").slice(0, -1).includes("memory");
}

/** Relative paths of the eligible files under `dir`; internal symlinks are not followed. */
export function scan(dir: string, base = ""): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(path.join(dir, base), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const within = base ? `${base}/${e.name}` : e.name;
    // Dirent says false for symlinks, so internal symlinks are not followed.
    if (e.isDirectory()) out.push(...scan(dir, within));
    else if (e.isFile() && eligible(within)) out.push(within);
  }
  return out;
}

/** First directory component of `rel` under `dir` that is a symlink, relative to `dir`. */
export function throughSymlink(dir: string, rel: string): string | undefined {
  const parts = rel.split("/").slice(0, -1);
  let cur = "";
  for (const p of parts) {
    cur = cur ? `${cur}/${p}` : p;
    try {
      if (lstatSync(path.join(dir, cur)).isSymbolicLink()) return cur;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function writeAtomic(abs: string, data: Uint8Array, mode = 0o600): void {
  mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.laneswap-tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, abs);
}

const CACHE_NAME = "session-devices.json";

/** Origin and last writer of every manifest entry, for commands that must work offline. */
function writeDeviceCache(stateFile: string, m: Manifest): void {
  const out: Record<string, DeviceInfo> = {};
  for (const rel of Object.keys(m).sort()) {
    const e = m[rel]!;
    out[rel] = {
      ...(e.device === undefined ? {} : { device: e.device }),
      ...(e.lastDevice === undefined ? {} : { lastDevice: e.lastDevice }),
      ...(e.merged === undefined ? {} : { merged: e.merged }),
    };
  }
  const file = path.join(path.dirname(stateFile), CACHE_NAME);
  const text = JSON.stringify(out, null, 2);
  try {
    if (readFileSync(file, "utf8") === text) return;
  } catch {
    /* missing: write it */
  }
  writeAtomic(file, new TextEncoder().encode(text));
}

/** Missing or unreadable file means every session is unknown. */
export function readDeviceCache(stateDir: string): Map<string, DeviceInfo> {
  try {
    const v: unknown = JSON.parse(readFileSync(path.join(stateDir, CACHE_NAME), "utf8"));
    if (v && typeof v === "object") return new Map(Object.entries(v as Record<string, DeviceInfo>));
  } catch {
    /* no cache yet */
  }
  return new Map();
}

/** The device and merge fields of an entry that is rebuilt without new content from this Mac. */
const carry = (old: Entry | undefined): DeviceInfo => ({
  ...(old?.device === undefined ? {} : { device: old.device }),
  ...(old?.lastDevice === undefined ? {} : { lastDevice: old.lastDevice }),
  ...(old?.merged === undefined ? {} : { merged: old.merged }),
});

async function readManifest(store: Store, key: string): Promise<{ m: Manifest; etag: string | null }> {
  const got = await store.get(objectName(key, MANIFEST_NAME));
  if (!got) return { m: {}, etag: null };
  const parsed: unknown = JSON.parse(new TextDecoder().decode(await decrypt(key, got.data)));
  return { m: (parsed && typeof parsed === "object" ? parsed : {}) as Manifest, etag: got.etag };
}

async function writeManifest(store: Store, key: string, next: Manifest, etag: string | null): Promise<void> {
  const body = Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1)));
  const blob = await encrypt(key, new TextEncoder().encode(JSON.stringify(body)));
  await store.put(
    objectName(key, MANIFEST_NAME),
    blob,
    etag === null ? { ifNoneMatch: "*" } : { ifMatch: etag },
  );
}

/** Runs `fn` again when a conditional write lost a race, up to MAX_ATTEMPTS. */
async function withRetries<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof PreconditionFailed) || i >= MAX_ATTEMPTS) throw e;
    }
  }
}

/** Where forgotten local files are kept; they are moved here, never deleted. */
export const forgottenDir = (stateFile: string, nowIso: string): string =>
  path.join(path.dirname(stateFile), "forgotten", nowIso.slice(0, 10));

function moveAside(abs: string, rel: string, base: string): void {
  let dest = path.join(base, ...rel.split("/"));
  for (let n = 2; existsSync(dest); n++) dest = `${path.join(base, ...rel.split("/"))}.${n}`;
  mkdirSync(path.dirname(dest), { recursive: true });
  try {
    renameSync(abs, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    copyFileSync(abs, dest);
    rmSync(abs);
  }
}

/** Resolves a rel to an absolute path, or null if it is not one of ours. */
function absFor(rootOf: Map<string, string>, rel: string): string | null {
  const i = rel.indexOf("/");
  if (i <= 0) return null;
  const dir = rootOf.get(rel.slice(0, i));
  const within = rel.slice(i + 1);
  if (!dir || !within) return null;
  const parts = within.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  if (!eligible(within)) return null;
  return path.join(dir, ...parts);
}

function loadState(file: string): State {
  try {
    const v: unknown = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" ? (v as State) : {};
  } catch {
    return {};
  }
}

const safeDevice = (d: string): string => d.replace(/[^A-Za-z0-9_-]/g, "_") || "device";
const safeDate = (iso: string): string => iso.replace(/[^A-Za-z0-9_-]/g, "-");

type Local = { abs: string; data: Uint8Array; sha: string };

export type SyncProgress = { phase: "read" | "compare"; done: number; total: number };

export async function syncRoots(o: {
  roots: Root[];
  store: Store;
  key: string;
  device: string;
  stateFile: string;
  dryRun: boolean;
  nowIso: string;
  /** Only rels (profile-prefixed) that pass are synced; every other manifest and state entry is left as it was. */
  only?: (rel: string) => boolean;
  /** Called while reading local files and while comparing; `done === total` at the end of each phase. */
  onProgress?: (p: SyncProgress) => void;
  /** Called once per rel with the first action that is not `same`, as it is decided. */
  onAction?: (a: Action) => void;
}): Promise<Action[]> {
  const { roots, store, key, dryRun, only } = o;
  const seenProfiles = new Set<string>();
  for (const r of roots) {
    if (seenProfiles.has(r.profile)) throw new Error(`duplicate profile name: ${r.profile}`);
    seenProfiles.add(r.profile);
  }
  const rootOf = new Map(roots.map((r) => [r.profile, r.dir]));
  const state = loadState(o.stateFile);
  // What this run wrote, so a retry after a failed manifest write still knows who wrote the object.
  const putSeen = new Map<string, { sha: string; device?: string }>();
  const results = new Map<string, Action>();
  const announced = new Set<string>();
  const record = (a: Action): void => {
    if (o.onAction && a.kind !== "same" && !announced.has(a.rel)) {
      announced.add(a.rel);
      o.onAction(a);
    }
    const prev = results.get(a.rel);
    if (!prev || prev.kind === "same" || a.kind !== "same") results.set(a.rel, a);
  };

  const absOf = (rel: string): string | null => absFor(rootOf, rel);

  const conflictCopy = (abs: string, rel: string, remote: Uint8Array): string => {
    const ext = abs.endsWith(".md") ? ".md" : ".jsonl";
    const stem = abs.slice(0, -ext.length);
    const relStem = rel.slice(0, -ext.length);
    const dir = path.dirname(abs);
    const prefix = `${path.basename(stem)}.conflict-`;
    // Reuse an existing copy with the same content, so reruns do not pile up copies.
    if (existsSync(dir)) {
      for (const f of readdirSync(dir).sort()) {
        if (!f.startsWith(prefix) || !f.endsWith(ext)) continue;
        try {
          if (bytesEqual(readFileSync(path.join(dir, f)), remote)) {
            return path.posix.join(path.posix.dirname(rel), f);
          }
        } catch {
          /* unreadable: ignore */
        }
      }
    }
    const tag = `${safeDevice(o.device)}-${safeDate(o.nowIso)}`;
    let n = 1;
    let dest = `${stem}.conflict-${tag}${ext}`;
    let savedAs = `${relStem}.conflict-${tag}${ext}`;
    while (existsSync(dest)) {
      n += 1;
      dest = `${stem}.conflict-${tag}-${n}${ext}`;
      savedAs = `${relStem}.conflict-${tag}-${n}${ext}`;
    }
    if (!dryRun) writeAtomic(dest, remote);
    return savedAs;
  };

  const attempt = async (): Promise<void> => {
    const { m: manifest, etag: manifestEtag } = await readManifest(store, key);
    const next: Manifest = { ...manifest };
    const etags = new Map((await store.list("o/")).map((x) => [x.name, x.etag]));
    const newState: State = { ...state };
    let manifestChanged = false;

    const local = new Map<string, Local>();
    const files = roots
      .flatMap((r) => scan(r.dir).map((within) => ({ r, within })))
      .filter(({ r, within }) => !only || only(`${r.profile}/${within}`));
    let read = 0;
    for (const { r, within } of files) {
      const abs = path.join(r.dir, ...within.split("/"));
      try {
        const data = readFileSync(abs);
        local.set(`${r.profile}/${within}`, { abs, data, sha: sha(data) });
      } catch {
        /* unreadable: skipped */
      }
      o.onProgress?.({ phase: "read", done: ++read, total: files.length });
    }

    const rels = [...new Set([...local.keys(), ...Object.keys(manifest)])].sort().filter((rel) => !only || only(rel));
    for (const [i, rel] of rels.entries()) {
      // Reports the rels finished so far; the loop body has many early exits.
      if (i > 0) o.onProgress?.({ phase: "compare", done: i, total: rels.length });
      // A symlinked folder (e.g. memory -> shared dir) would make writes land outside the profile.
      const slash = rel.indexOf("/");
      const rootDir = slash > 0 ? rootOf.get(rel.slice(0, slash)) : undefined;
      const link = rootDir ? throughSymlink(rootDir, rel.slice(slash + 1)) : undefined;
      if (link !== undefined) {
        record({ kind: "symlink", rel, link });
        continue;
      }
      const L = local.get(rel);
      const abs = L?.abs ?? absOf(rel);
      if (!abs) continue; // remote path that is not ours or not safe
      const name = objectName(key, rel);
      const listed = etags.get(name);
      const inManifest = manifest[rel];
      // An object with no manifest entry is left over from an interrupted run.
      const hasRemote = listed !== undefined;
      const S = state[rel];

      let R: { entry: Entry; etag: string; data?: Uint8Array } | null = null;
      if (hasRemote) {
        if (inManifest) R = { entry: inManifest, etag: listed };
        else R = null; // resolved below, needs a download
      }

      const fetchRemote = async (): Promise<{ data: Uint8Array; etag: string } | null> => {
        const got = await store.get(name);
        if (!got) return null;
        return { data: await decrypt(key, got.data), etag: got.etag };
      };

      const adopt = (entry: Entry): void => {
        if (
          !inManifest ||
          inManifest.sha256 !== entry.sha256 ||
          inManifest.size !== entry.size ||
          inManifest.device !== entry.device ||
          inManifest.lastDevice !== entry.lastDevice ||
          JSON.stringify(inManifest.merged) !== JSON.stringify(entry.merged)
        ) {
          next[rel] = entry;
          manifestChanged = true;
        }
      };

      const putObject = async (
        data: Uint8Array,
        cond: { ifMatch?: string; ifNoneMatch?: "*" },
        merged: Merged | undefined = inManifest?.merged,
      ): Promise<void> => {
        const h = sha(data);
        const etag = await store.put(name, await encrypt(key, data), cond);
        newState[rel] = { etag, sha256: h, size: data.length };
        // Origin is kept, or set on the first upload; a legacy entry with content stays without one.
        const device = inManifest?.device ?? (inManifest && hasRemote ? undefined : o.device);
        putSeen.set(rel, { sha: h, ...(device === undefined ? {} : { device }) });
        next[rel] = { name, sha256: h, size: data.length, ...(device === undefined ? {} : { device }), lastDevice: o.device, ...(merged === undefined ? {} : { merged }) };
        manifestChanged = true;
      };

      const upload = async (
        cond: { ifMatch?: string; ifNoneMatch?: "*" },
      ): Promise<void> => {
        if (!L) return;
        if (!dryRun) await putObject(L.data, cond);
        record({ kind: "upload", rel });
      };

      /** True when the local file is still exactly what this run read. */
      const localUnchanged = (): boolean => {
        try {
          return sha(readFileSync(abs)) === L?.sha;
        } catch {
          return false;
        }
      };

      /** Both sides diverged: both hold the merge afterwards. */
      const reconcile = async (rd: Uint8Array, rEtag: string): Promise<void> => {
        if (!L) return;
        const { merged, branches, continuing } = mergeTranscripts(L.data, rd);
        if (!dryRun) {
          // Local file may have grown since it was read; leave everything for the next run.
          if (!localUnchanged()) return;
          const mode = statSync(abs).mode & 0o777;
          writeAtomic(abs, merged, mode);
          // Merging again into what the bucket already holds adds nothing: the earlier record stays.
          const record = bytesEqual(merged, rd) ? undefined : { at: o.nowIso, branches: branches.length, device: o.device };
          await putObject(merged, { ifMatch: rEtag }, record);
        }
        record({ kind: "merged", rel, branches: branches.length, continuing });
      };

      const download = (data: Uint8Array, etag: string, entry: Entry): void => {
        if (!dryRun) {
          if (L) {
            // The local file may have grown since it was read; do not replace it then.
            let now: Uint8Array;
            try {
              now = readFileSync(abs);
            } catch {
              return;
            }
            if (sha(now) !== L.sha) return;
          }
          const mode = L ? statSync(abs).mode & 0o777 : 0o600;
          writeAtomic(abs, data, mode);
          newState[rel] = { etag, sha256: entry.sha256, size: entry.size };
          adopt(entry);
        }
        record({ kind: "download", rel });
      };

      const same = (etag: string, entry: Entry): void => {
        if (!dryRun) {
          newState[rel] = { etag, sha256: entry.sha256, size: entry.size };
          adopt(entry);
        }
        record({ kind: "same", rel });
      };

      const conflict = (remote: Uint8Array): void => {
        record({ kind: "conflict", rel, savedAs: conflictCopy(abs, rel, remote) });
        // Keep the manifest in step with the object, which is a complete version.
        if (!dryRun && remoteEntry) adopt(remoteEntry);
      };

      // Forgotten on some Mac: never downloaded; local copies are moved aside unless they moved on.
      if (inManifest?.forgotten !== undefined) {
        if (!L) {
          record({ kind: "forgotten", rel, moved: false });
          continue;
        }
        let covered = L.sha === inManifest.sha256;
        if (!covered && hasRemote) {
          const got = await fetchRemote();
          if (got) covered = sha(got.data) === L.sha || (abs.endsWith(".jsonl") && isPrefix(L.data, got.data));
        }
        if (covered) {
          if (!dryRun) {
            if (!localUnchanged()) continue;
            moveAside(abs, rel, forgottenDir(o.stateFile, o.nowIso));
            delete newState[rel];
          }
          record({ kind: "forgotten", rel, moved: true });
        } else {
          // Someone kept working on it: bring it back for everyone.
          if (!dryRun) await putObject(L.data, hasRemote ? { ifMatch: listed } : { ifNoneMatch: "*" });
          record({ kind: "upload", rel, revived: true });
        }
        continue;
      }

      // Only remote.
      if (!L) {
        if (!hasRemote || !inManifest) continue;
        const got = await fetchRemote();
        if (!got) continue; // listed object vanished; leave it for the next run
        // The object is always a complete version; its real sha wins over the manifest.
        const entry: Entry = { name, sha256: sha(got.data), size: got.data.length, ...carry(inManifest) };
        download(got.data, got.etag, entry);
        continue;
      }

      // Only local, or the object is missing although the manifest lists it.
      if (!hasRemote) {
        await upload({ ifNoneMatch: "*" });
        continue;
      }

      // Both sides. Settle the remote content when we can without a download.
      let remoteData: Uint8Array | undefined;
      let remoteEtag = listed;
      let remoteEntry: Entry | null = R?.entry ?? null;

      const ensureData = async (): Promise<boolean> => {
        if (remoteData) return true;
        const got = await fetchRemote();
        if (!got) return false;
        remoteData = got.data;
        remoteEtag = got.etag;
        const h = sha(got.data);
        const entry: Entry = { name, sha256: h, size: got.data.length, ...carry(inManifest) };
        // The object is ours when this run wrote it, or when it equals our file and nothing else knows it.
        const mine = putSeen.get(rel);
        if (mine?.sha === h) {
          entry.lastDevice = o.device;
          if (mine.device !== undefined) entry.device = mine.device;
        } else if (!inManifest && L?.sha === h) {
          entry.device = o.device;
          entry.lastDevice = o.device;
        }
        remoteEntry = entry;
        return true;
      };

      // If the object changed since our last sync, the manifest may lag behind it
      // (another Mac wrote the object but not yet the manifest): read the real one.
      const stale = !S || bare(S.etag) !== bare(listed);
      if (!remoteEntry || stale) {
        if (!(await ensureData())) continue;
      }
      const re = remoteEntry as Entry;
      if (re.sha256 === L.sha) {
        same(remoteEtag, re);
        continue;
      }

      if (abs.endsWith(".jsonl")) {
        // R is a prefix of L, provable from the saved state without a download.
        const provable =
          S !== undefined &&
          !stale &&
          S.sha256 === re.sha256 &&
          S.size === re.size &&
          inManifest !== undefined &&
          S.size <= L.data.length &&
          sha(L.data.subarray(0, S.size)) === S.sha256;
        if (provable) {
          // The ETag of the exact content we last synced, not whatever is listed now.
          await upload({ ifMatch: S.etag });
          continue;
        }
        if (!(await ensureData())) continue;
        const rd = remoteData as Uint8Array;
        const entry = remoteEntry as Entry;
        if (rd.length < L.data.length && isPrefix(rd, L.data)) {
          await upload({ ifMatch: remoteEtag });
        } else if (L.data.length < rd.length && isPrefix(L.data, rd)) {
          download(rd, remoteEtag, entry);
        } else if (sameLines(L.data, rd)) {
          // Same lines, other order: a branch switch. Whoever changed since the last
          // sync wins; if both did, the bucket's order does.
          if (S !== undefined && !stale && S.sha256 === entry.sha256) {
            await upload({ ifMatch: remoteEtag });
          } else {
            download(rd, remoteEtag, entry);
          }
        } else {
          await reconcile(rd, remoteEtag);
        }
        continue;
      }

      // .md: decide by what changed since the last sync.
      const lChanged = !S || S.sha256 !== L.sha;
      const rChanged = !S || S.sha256 !== re.sha256;
      if (lChanged && !rChanged) {
        await upload({ ifMatch: remoteData ? remoteEtag : (S as { etag: string }).etag });
      } else if (rChanged && !lChanged) {
        if (!(await ensureData())) continue;
        download(remoteData as Uint8Array, remoteEtag, remoteEntry as Entry);
      } else {
        if (!(await ensureData())) continue;
        conflict(remoteData as Uint8Array);
      }
    }

    o.onProgress?.({ phase: "compare", done: rels.length, total: rels.length });
    if (dryRun) return;
    if (manifestChanged) {
      await writeManifest(store, key, next, manifestEtag);
    }
    writeDeviceCache(o.stateFile, next);
    // State is saved only once the remote manifest agrees with it.
    if (JSON.stringify(newState) !== JSON.stringify(state)) {
      writeAtomic(o.stateFile, new TextEncoder().encode(JSON.stringify(newState, null, 2)));
    }
  };

  await withRetries(attempt);
  return [...results.values()].sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

/** Local `.jsonl` plus everything under `<slug>/<id>/`, as profile-prefixed rels. */
export const belongsTo = (rel: string, id: string): boolean => {
  const parts = rel.split("/").slice(1); // drop the profile
  return (parts.length === 2 && parts[1] === `${id}.jsonl`) || (parts.length > 2 && parts[1] === id);
};

export type ForgetResult = { files: { rel: string; local: boolean }[]; movedTo: string };

/**
 * Marks a session `forgotten` in the manifest, then moves its local files aside.
 * Bucket objects are kept; with `dryRun` nothing is written.
 */
export async function forgetSession(o: {
  roots: Root[];
  store: Store;
  key: string;
  device: string;
  stateFile: string;
  id: string;
  dryRun: boolean;
  nowIso: string;
}): Promise<ForgetResult> {
  const { roots, store, key, id } = o;
  const local = new Map<string, string>();
  for (const r of roots) {
    for (const within of scan(r.dir)) {
      const rel = `${r.profile}/${within}`;
      if (belongsTo(rel, id)) local.set(rel, path.join(r.dir, ...within.split("/")));
    }
  }
  const movedTo = forgottenDir(o.stateFile, o.nowIso);
  const result = (m: Manifest): ForgetResult => ({
    files: [...new Set([...local.keys(), ...Object.keys(m).filter((r) => belongsTo(r, id))])]
      .sort()
      .map((rel) => ({ rel, local: local.has(rel) })),
    movedTo,
  });
  if (o.dryRun) return result((await readManifest(store, key)).m);

  const res = await withRetries(async () => {
    const { m, etag } = await readManifest(store, key);
    const next: Manifest = { ...m };
    const res = result(m);
    let changed = false;
    for (const { rel } of res.files) {
      const have = m[rel];
      if (have?.forgotten !== undefined) continue;
      let entry: Entry;
      if (have) entry = { ...have, forgotten: o.nowIso };
      else {
        const data = readFileSync(local.get(rel) as string);
        entry = { name: objectName(key, rel), sha256: sha(data), size: data.length, forgotten: o.nowIso, device: o.device, lastDevice: o.device };
      }
      next[rel] = entry;
      changed = true;
    }
    if (changed) await writeManifest(store, key, next, etag);
    return res;
  });

  const state = loadState(o.stateFile);
  for (const { rel } of res.files) {
    const abs = local.get(rel);
    if (abs) moveAside(abs, rel, movedTo);
    delete state[rel];
  }
  writeAtomic(o.stateFile, new TextEncoder().encode(JSON.stringify(state, null, 2)));
  return res;
}

/**
 * Stamps entries that have no `device`: files present under a local root get this Mac,
 * the rest get `others`. Entries that already have a `device` are untouched.
 * Returns how many entries each device got; with `dryRun` nothing is written.
 */
export async function backfillDevices(o: {
  roots: Root[];
  store: Store;
  key: string;
  device: string;
  others: string;
  stateFile: string;
  dryRun: boolean;
}): Promise<Record<string, number>> {
  const rootOf = new Map(o.roots.map((r) => [r.profile, r.dir]));
  return withRetries(async () => {
    const { m, etag } = await readManifest(o.store, o.key);
    const next: Manifest = { ...m };
    const counts: Record<string, number> = {};
    for (const [rel, e] of Object.entries(m)) {
      if (e.device !== undefined) continue;
      const abs = absFor(rootOf, rel);
      const device = abs !== null && existsSync(abs) ? o.device : o.others;
      next[rel] = { ...e, device, lastDevice: e.lastDevice ?? device };
      counts[device] = (counts[device] ?? 0) + 1;
    }
    if (o.dryRun || Object.keys(counts).length === 0) return counts;
    await writeManifest(o.store, o.key, next, etag);
    writeDeviceCache(o.stateFile, next);
    return counts;
  });
}
