import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decrypt, encrypt, generateKey, objectName } from "../src/sessions/crypto.js";
import { backfillDevices, belongsTo, forgetSession, syncRoots, throughSymlink, type Action, type SyncProgress } from "../src/sessions/engine.js";
import { switchBranch } from "../src/sessions/merge.js";
import { memoryStore, type Store } from "../src/sessions/store.js";

let tmp: string;
let key: string;
beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "laneswap-engine-"));
  key = await generateKey();
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const PROJ = "-Users-x-proj";
const SID = "11111111-aaaa";

type Mac = { name: string; dir: string; state: string };
function mac(name: string): Mac {
  const dir = path.join(tmp, name, ".claude", "projects");
  mkdirSync(path.join(dir, PROJ, "memory"), { recursive: true });
  return { name, dir, state: path.join(tmp, name, "state", "sessions-state.json") };
}
const jsonl = (m: Mac, id = SID) => path.join(m.dir, PROJ, `${id}.jsonl`);
const memory = (m: Mac, f = "notes.md") => path.join(m.dir, PROJ, "memory", f);
const rd = (p: string) => readFileSync(p, "utf8");
const put = (p: string, s: string) => {
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, s);
};
const files = (m: Mac) =>
  readdirSync(path.join(m.dir, PROJ)).filter((f) => f.includes(".conflict-"));

function sync(m: Mac, store: Store, opts: { dryRun?: boolean; only?: (rel: string) => boolean } = {}): Promise<Action[]> {
  return syncRoots({
    roots: [{ profile: ".claude", dir: m.dir }],
    store,
    key,
    device: m.name,
    stateFile: m.state,
    dryRun: opts.dryRun ?? false,
    nowIso: "2026-11-23T15:41:56.123Z",
    ...(opts.only ? { only: opts.only } : {}),
  });
}
const kinds = (a: Action[]) => a.map((x) => `${x.kind}:${x.rel}`);

/** Store wrapper that counts puts and can intercept them. */
function spy(inner: Store, before?: (name: string, n: number) => Promise<void> | void) {
  const puts: string[] = [];
  const store: Store = {
    get: (n) => inner.get(n),
    list: (p) => inner.list(p),
    async put(name, data, cond) {
      await before?.(name, puts.length);
      puts.push(name);
      return inner.put(name, data, cond);
    },
  };
  return { store, puts };
}

const mname = () => objectName(key, "_manifest");
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Every manifest entry must describe the object it points at. */
async function consistent(store: Store): Promise<void> {
  const man = JSON.parse(
    new TextDecoder().decode(await decrypt(key, (await store.get(mname()))!.data)),
  ) as Record<string, { name: string; sha256: string; size: number }>;
  expect(Object.keys(man).length).toBeGreaterThan(0);
  for (const e of Object.values(man)) {
    const data = await decrypt(key, (await store.get(e.name))!.data);
    expect(e.sha256).toBe(sha256(data));
    expect(e.size).toBe(data.length);
  }
}


describe("syncRoots", () => {
  it("uploads from A and downloads to B", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\nl2\n");
    put(memory(A), "# mem\n");
    const up = await sync(A, store);
    expect(kinds(up)).toEqual([
      `upload:.claude/${PROJ}/${SID}.jsonl`,
      `upload:.claude/${PROJ}/memory/notes.md`,
    ]);
    const down = await sync(B, store);
    expect(down.every((a) => a.kind === "download")).toBe(true);
    expect(rd(jsonl(B))).toBe("l1\nl2\n");
    expect(rd(memory(B))).toBe("# mem\n");
  });

  it("encrypts: the store holds no plaintext", async () => {
    const store = memoryStore();
    const A = mac("A");
    put(jsonl(A), "SECRET-PELICAN\n");
    await sync(A, store);
    for (const o of await store.list("")) {
      const got = await store.get(o.name);
      expect(Buffer.from(got!.data).toString("latin1")).not.toContain("PELICAN");
      expect(o.name).not.toContain(SID);
    }
  });

  it("propagates appended lines both ways", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    await sync(A, store);
    await sync(B, store);
    put(jsonl(A), "l1\nl2\n");
    expect(kinds(await sync(A, store))).toEqual([`upload:.claude/${PROJ}/${SID}.jsonl`]);
    expect(kinds(await sync(B, store))).toEqual([`download:.claude/${PROJ}/${SID}.jsonl`]);
    expect(rd(jsonl(B))).toBe("l1\nl2\n");
    put(jsonl(B), "l1\nl2\nl3\n");
    await sync(B, store);
    await sync(A, store);
    expect(rd(jsonl(A))).toBe("l1\nl2\nl3\n");
  });

  it("merges diverged transcripts: both Macs end with the same bytes and all lines", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "base\n");
    await sync(A, inner);
    await sync(B, inner);
    put(jsonl(A), "base\nfrom-A\n");
    put(jsonl(B), "base\nfrom-B\n");
    await sync(A, inner);
    const res = await sync(B, inner);
    const m = res.find((x) => x.kind === "merged");
    expect(m).toBeDefined();
    expect(res.some((x) => x.kind === "conflict")).toBe(false);
    expect(files(B)).toEqual([]);
    await sync(A, inner);
    expect(rd(jsonl(A))).toBe(rd(jsonl(B)));
    const lines = rd(jsonl(A)).split("\n").filter(Boolean);
    expect(lines.sort()).toEqual(["base", "from-A", "from-B"]);
    expect(files(A)).toEqual([]);
    await consistent(inner);
    // a fresh Mac gets the same file
    const R = mac("R");
    await sync(R, inner);
    expect(rd(jsonl(R))).toBe(rd(jsonl(B)));
    // second sync on each Mac is idempotent
    for (const x of [A, B]) {
      const { store, puts } = spy(inner);
      const again = await sync(x, store);
      expect(again.every((r) => r.kind === "same")).toBe(true);
      expect(puts).toEqual([]);
    }
  });

  it("a merge records state so the merging Mac does no work next time", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "base\n");
    await sync(A, inner);
    await sync(B, inner);
    put(jsonl(A), "base\nfrom-A\n");
    put(jsonl(B), "base\nfrom-B\n");
    await sync(A, inner);
    await sync(B, inner); // merges and uploads
    const { store, puts } = spy(inner);
    const again = await sync(B, store);
    expect(kinds(again)).toEqual([`same:.claude/${PROJ}/${SID}.jsonl`]);
    expect(puts).toEqual([]);
  });

  it("dryRun on a diverged transcript writes nothing", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "base\n");
    await sync(A, inner);
    await sync(B, inner);
    put(jsonl(A), "base\nfrom-A\n");
    put(jsonl(B), "base\nfrom-B\n");
    await sync(A, inner);
    const stateB = rd(B.state);
    const { store, puts } = spy(inner);
    const res = await sync(B, store, { dryRun: true });
    expect(res.find((x) => x.kind === "merged")).toBeDefined();
    expect(puts).toEqual([]);
    expect(rd(jsonl(B))).toBe("base\nfrom-B\n");
    expect(rd(B.state)).toBe(stateB);
  });

  it("a branch switch on one Mac reaches the other and is not re-merged", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    const L = (o: object) => JSON.stringify(o);
    const base = [
      L({ uuid: "r", timestamp: "2026-01-01T00:00:00.000Z" }),
      L({ uuid: "x1", parentUuid: "r", timestamp: "2026-01-01T00:00:01.000Z" }),
      L({ uuid: "x2", parentUuid: "x1", timestamp: "2026-01-01T00:00:02.000Z" }),
      L({ uuid: "y1", parentUuid: "r", timestamp: "2026-01-01T00:00:03.000Z" }),
      L({ uuid: "y2", parentUuid: "y1", timestamp: "2026-01-01T00:00:04.000Z" }),
    ].join("\n") + "\n";
    put(jsonl(A), base);
    await sync(A, inner);
    await sync(B, inner);
    const switched = switchBranch(new TextEncoder().encode(base), "x1");
    expect(Buffer.from(switched).toString()).not.toBe(base);
    writeFileSync(jsonl(A), switched);
    const resA = await sync(A, inner);
    expect(kinds(resA)).toEqual([`upload:.claude/${PROJ}/${SID}.jsonl`]);
    const resB = await sync(B, inner);
    expect(kinds(resB)).toEqual([`download:.claude/${PROJ}/${SID}.jsonl`]);
    expect(readFileSync(jsonl(B))).toEqual(Buffer.from(switched));
    expect(readFileSync(jsonl(A))).toEqual(Buffer.from(switched));
    await consistent(inner);
    for (const x of [A, B]) {
      const { store, puts } = spy(inner);
      expect((await sync(x, store)).every((r) => r.kind === "same")).toBe(true);
      expect(puts).toEqual([]);
    }
  });

  it("memory changed on one side only propagates", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(memory(A), "v1\n");
    await sync(A, store);
    await sync(B, store);
    put(memory(A), "v2\n");
    await sync(A, store);
    await sync(B, store);
    expect(rd(memory(B))).toBe("v2\n");
    put(memory(B), "v3\n");
    await sync(B, store);
    await sync(A, store);
    expect(rd(memory(A))).toBe("v3\n");
  });

  it("memory changed on both sides leaves a conflict copy", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(memory(A), "v1\n");
    await sync(A, store);
    await sync(B, store);
    put(memory(A), "A-edit\n");
    put(memory(B), "B-edit\n");
    await sync(A, store);
    const res = await sync(B, store);
    expect(res.find((x) => x.kind === "conflict")).toBeDefined();
    expect(rd(memory(B))).toBe("B-edit\n");
    const dir = path.join(B.dir, PROJ, "memory");
    const copies = readdirSync(dir).filter((f) => f.includes(".conflict-"));
    expect(copies).toEqual(["notes.conflict-B-2026-11-23T15-41-56-123Z.md"]);
    expect(rd(path.join(dir, copies[0]!))).toBe("A-edit\n");
    expect(rd(memory(A))).toBe("A-edit\n");
  });

  it("retries when the manifest changes between read and write", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A, "aaaa"), "from-A\n");
    put(jsonl(B, "bbbb"), "from-B\n");
    await sync(B, inner); // manifest now exists
    const mname = objectName(key, "_manifest");
    let fired = false;
    const { store } = spy(inner, async (name) => {
      if (name === mname && !fired) {
        fired = true;
        // another Mac changes the manifest after A has read it
        const C = mac("C");
        put(jsonl(C, "cccc"), "from-C\n");
        await sync(C, inner);
      }
    });
    await sync(A, store);
    expect(fired).toBe(true);
    expect(rd(jsonl(A, "bbbb"))).toBe("from-B\n");
    expect(rd(jsonl(A, "cccc"))).toBe("from-C\n");
    const check = mac("check");
    await sync(check, inner);
    expect(rd(jsonl(check, "aaaa"))).toBe("from-A\n");
    expect(rd(jsonl(check, "bbbb"))).toBe("from-B\n");
    expect(rd(jsonl(check, "cccc"))).toBe("from-C\n");
  });

  it("retries when an object changes between read and write", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    await sync(A, inner);
    await sync(B, inner);
    put(jsonl(B), "l1\nfrom-B\n");
    put(jsonl(A), "l1\nfrom-A\n");
    const oname = objectName(key, `.claude/${PROJ}/${SID}.jsonl`);
    let fired = false;
    const { store } = spy(inner, async (name) => {
      if (name === oname && !fired) {
        fired = true;
        await sync(A, inner); // wins the race for the object
      }
    });
    await sync(B, store);
    expect(fired).toBe(true);
    await consistent(inner);
    const check = mac("check");
    await sync(check, inner);
    expect(rd(jsonl(check))).toContain("from-A");
    expect(rd(jsonl(check))).toContain("from-B");
  });

  it("dryRun writes nothing, locally or remotely", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    await sync(A, inner);
    put(jsonl(B, "other"), "x\n");
    const { store, puts } = spy(inner);
    const res = await sync(B, store, { dryRun: true });
    expect(kinds(res).sort()).toEqual([
      `download:.claude/${PROJ}/${SID}.jsonl`,
      `upload:.claude/${PROJ}/other.jsonl`,
    ]);
    expect(puts).toEqual([]);
    expect(existsSync(jsonl(B))).toBe(false);
    expect(existsSync(B.state)).toBe(false);
    expect(rd(jsonl(B, "other"))).toBe("x\n");
    expect(await inner.list("o/")).toHaveLength(2); // A's file + manifest
  });

  it("a second sync right after a clean sync does nothing", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    put(memory(A), "m\n");
    await sync(A, inner);
    await sync(B, inner);
    const stateA = rd(A.state);
    const stateB = rd(B.state);
    for (const m of [A, B]) {
      const { store, puts } = spy(inner);
      const res = await sync(m, store);
      expect(res.every((x) => x.kind === "same")).toBe(true);
      expect(puts).toEqual([]);
    }
    expect(rd(A.state)).toBe(stateA);
    expect(rd(B.state)).toBe(stateB);
    expect(rd(jsonl(B))).toBe("l1\n");
  });

  it.each([0, 1, 2])("converges after store.put throws on put #%i", async (failAt) => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A, "aaaa"), "one\n");
    put(jsonl(A, "bbbb"), "two\n"); // puts: aaaa, bbbb, manifest
    const { store } = spy(inner, (_n, count) => {
      if (count === failAt) throw new Error("network down");
    });
    await expect(sync(A, store)).rejects.toThrow("network down");
    expect(existsSync(A.state)).toBe(false); // state only after the manifest write
    // a second run with a healthy store converges, nothing lost
    await sync(A, inner);
    await sync(B, inner);
    for (const m of [A, B]) {
      expect(rd(jsonl(m, "aaaa"))).toBe("one\n");
      expect(rd(jsonl(m, "bbbb"))).toBe("two\n");
    }
    const { store: s2, puts } = spy(inner);
    expect((await sync(A, s2)).every((x) => x.kind === "same")).toBe(true);
    expect(puts).toEqual([]);
  });

  it("recovers an orphan object whose content has grown locally", async () => {
    const inner = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    const mname = objectName(key, "_manifest");
    const { store } = spy(inner, (name) => {
      if (name === mname) throw new Error("boom");
    });
    await expect(sync(A, store)).rejects.toThrow("boom");
    put(jsonl(A), "l1\nl2\n");
    await sync(A, inner);
    const B = mac("B");
    await sync(B, inner);
    expect(rd(jsonl(B))).toBe("l1\nl2\n");
  });

  it("ignores symlinks inside projects and manifest paths that escape", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const outside = path.join(tmp, "outside");
    put(path.join(outside, "secret.jsonl"), "no\n");
    symlinkSync(outside, path.join(A.dir, "linked"));
    put(jsonl(A), "ok\n");
    const res = await sync(A, inner);
    expect(kinds(res)).toEqual([`upload:.claude/${PROJ}/${SID}.jsonl`]);

    const mname = objectName(key, "_manifest");
    const cur = await inner.get(mname);
    const m = JSON.parse(new TextDecoder().decode(await decrypt(key, cur!.data)));
    m[".claude/../evil.jsonl"] = { name: "o/x", sha256: "0", size: 0 };
    m[".other/a.jsonl"] = { name: "o/y", sha256: "0", size: 0 };
    await inner.put(
      mname,
      await encrypt(key, new TextEncoder().encode(JSON.stringify(m))),
      { ifMatch: cur!.etag },
    );
    const B = mac("B");
    await sync(B, inner);
    expect(existsSync(path.join(tmp, "B", ".claude", "evil.jsonl"))).toBe(false);
    expect(rd(jsonl(B))).toBe("ok\n");
  });

  it("never deletes: a missing local file stays remote and comes back", async () => {
    const inner = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    await sync(A, inner);
    rmSync(jsonl(A));
    const res = await sync(A, inner);
    expect(kinds(res)).toEqual([`download:.claude/${PROJ}/${SID}.jsonl`]);
    expect(rd(jsonl(A))).toBe("l1\n");
    expect(await inner.list("o/")).toHaveLength(2);
  });

  it("repairs a manifest entry whose object is missing when the local file exists", async () => {
    const inner = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    await sync(A, inner);
    // a fresh store holding only the manifest: the file object is gone
    const mname = objectName(key, "_manifest");
    const lost = memoryStore();
    const man = await inner.get(mname);
    await lost.put(mname, man!.data, {});
    const res = await sync(A, lost);
    expect(kinds(res)).toEqual([`upload:.claude/${PROJ}/${SID}.jsonl`]);
    const B = mac("B");
    await sync(B, lost);
    expect(rd(jsonl(B))).toBe("l1\n");
    expect(rd(jsonl(A))).toBe("l1\n");
  });

  describe("object written, manifest not yet", () => {
    const mname = () => objectName(key, "_manifest");

    /** B's upload lands in the bucket but its manifest write fails once. */
    async function bWritesObjectOnly(
      inner: Store,
      B: Mac,
      write: () => void,
    ): Promise<void> {
      let fired = false;
      const { store } = spy(inner, (name) => {
        if (name === mname() && !fired) {
          fired = true;
          throw new Error("B died");
        }
      });
      write();
      await expect(sync(B, store)).rejects.toThrow("B died");
      expect(fired).toBe(true);
    }

    it("jsonl: a shortcut upload does not overwrite the unrecorded version", async () => {
      const inner = memoryStore();
      const A = mac("A");
      const B = mac("B");
      put(jsonl(A), "v1\n");
      await sync(A, inner);
      await sync(B, inner);
      await bWritesObjectOnly(inner, B, () => put(jsonl(B), "v1\nfrom-B\n"));
      put(jsonl(A), "v1\nfrom-A\n");
      const resA = await sync(A, inner);
      expect(resA.some((x) => x.kind === "merged")).toBe(true);
      expect(files(A)).toEqual([]);
      await sync(B, inner);
      await sync(A, inner);
      expect(rd(jsonl(A))).toBe(rd(jsonl(B)));
      expect(rd(jsonl(A)).split("\n").filter(Boolean).sort()).toEqual(["from-A", "from-B", "v1"]);
      const remote = mac("R");
      await sync(remote, inner);
      expect(rd(jsonl(remote))).toBe(rd(jsonl(A)));
      await consistent(inner);
    });

    it("md: a shortcut upload does not overwrite the unrecorded version", async () => {
      const inner = memoryStore();
      const A = mac("A");
      const B = mac("B");
      put(memory(A), "v1\n");
      await sync(A, inner);
      await sync(B, inner);
      await bWritesObjectOnly(inner, B, () => put(memory(B), "B-edit\n"));
      put(memory(A), "A-edit\n");
      const resA = await sync(A, inner);
      expect(resA.some((x) => x.kind === "conflict")).toBe(true);
      expect(rd(memory(A))).toBe("A-edit\n");
      const dir = path.join(A.dir, PROJ, "memory");
      const copies = readdirSync(dir).filter((f) => f.includes(".conflict-"));
      expect(copies.map((f) => rd(path.join(dir, f)))).toEqual(["B-edit\n"]);
      await sync(B, inner);
      expect(rd(memory(B))).toBe("B-edit\n");
      const remote = mac("R");
      await sync(remote, inner);
      expect(rd(memory(remote))).toBe("B-edit\n");
      await consistent(inner);
    });

    it("repairs a manifest entry that disagrees with its object", async () => {
      const inner = memoryStore();
      const A = mac("A");
      const B = mac("B");
      put(jsonl(A), "v1\n");
      await sync(A, inner);
      await sync(B, inner);
      // the object moves on, the manifest still says v1
      const name = objectName(key, `.claude/${PROJ}/${SID}.jsonl`);
      const cur = await inner.get(name);
      await inner.put(name, await encrypt(key, new TextEncoder().encode("v1\nv2\n")), {
        ifMatch: cur!.etag,
      });
      await expect(consistent(inner)).rejects.toThrow();
      // a Mac that already holds v1 notices and repairs it
      const res = await sync(B, inner);
      expect(kinds(res)).toEqual([`download:.claude/${PROJ}/${SID}.jsonl`]);
      expect(rd(jsonl(B))).toBe("v1\nv2\n");
      await consistent(inner);
      await sync(A, inner);
      expect(rd(jsonl(A))).toBe("v1\nv2\n");
    });

    it("repairs a mismatch when the Mac has no local copy", async () => {
      const inner = memoryStore();
      const A = mac("A");
      put(jsonl(A), "v1\n");
      await sync(A, inner);
      const name = objectName(key, `.claude/${PROJ}/${SID}.jsonl`);
      const cur = await inner.get(name);
      await inner.put(name, await encrypt(key, new TextEncoder().encode("v1\nv2\n")), {
        ifMatch: cur!.etag,
      });
      const B = mac("B");
      await sync(B, inner);
      expect(rd(jsonl(B))).toBe("v1\nv2\n");
      await consistent(inner);
    });
  });

  describe("symlinked folders", () => {
    const relMemory = `.claude/${PROJ}/memory/x.md`;
    /** Replaces <mac>/<PROJ>/memory with a symlink to `target`. */
    const linkMemory = (m: Mac, target: string) => {
      rmSync(path.join(m.dir, PROJ, "memory"), { recursive: true });
      symlinkSync(target, path.join(m.dir, PROJ, "memory"));
    };

    it("does not read, upload or overwrite through a symlinked memory folder", async () => {
      const inner = memoryStore();
      const A = mac("A");
      put(memory(A, "x.md"), "v1");
      await sync(A, inner);
      const external = path.join(tmp, "shared-memory");
      put(path.join(external, "x.md"), "v2");
      linkMemory(A, external);

      const { store, puts } = spy(inner);
      const res = await sync(A, store);
      expect(res).toEqual([{ kind: "symlink", rel: relMemory, link: `${PROJ}/memory` }]);
      expect(rd(path.join(external, "x.md"))).toBe("v2");
      expect(puts).toEqual([]);
    });

    it("does not download into a symlinked folder", async () => {
      const inner = memoryStore();
      const A = mac("A");
      put(memory(A, "x.md"), "v1");
      await sync(A, inner);
      const B = mac("B");
      const external = path.join(tmp, "other-shared");
      mkdirSync(external);
      linkMemory(B, external);

      const res = await sync(B, inner);
      expect(res.map((a) => a.kind)).toEqual(["symlink"]);
      expect(existsSync(path.join(external, "x.md"))).toBe(false);
    });

    it("still syncs ordinary files in the same root", async () => {
      const inner = memoryStore();
      const A = mac("A");
      put(memory(A, "x.md"), "v1");
      await sync(A, inner);
      linkMemory(A, path.join(tmp, "elsewhere"));
      put(jsonl(A), "l1\n");
      const res = await sync(A, inner);
      expect(kinds(res).sort()).toEqual([`symlink:${relMemory}`, `upload:.claude/${PROJ}/${SID}.jsonl`]);
    });

    describe("throughSymlink", () => {
      it("returns undefined without a symlink", () => {
        const A = mac("A");
        expect(throughSymlink(A.dir, `${PROJ}/memory/x.md`)).toBeUndefined();
      });

      it("returns the first symlinked component", () => {
        const A = mac("A");
        linkMemory(A, path.join(tmp, "elsewhere"));
        expect(throughSymlink(A.dir, `${PROJ}/memory/x.md`)).toBe(`${PROJ}/memory`);
      });

      it("returns undefined when a component does not exist", () => {
        const A = mac("A");
        expect(throughSymlink(A.dir, "nope/memory/x.md")).toBeUndefined();
      });

      it("ignores a symlink as the final component", () => {
        const A = mac("A");
        symlinkSync(path.join(tmp, "t"), memory(A, "x.md"));
        expect(throughSymlink(A.dir, `${PROJ}/memory/x.md`)).toBeUndefined();
      });
    });
  });

  describe("only filter", () => {
    const SID2 = "22222222-bbbb";
    const SID3 = "33333333-cccc";
    const rel = (id: string) => `.claude/${PROJ}/${id}.jsonl`;
    const only = (id: string) => (r: string) => r === rel(id);
    const readMan = async (store: Store) =>
      JSON.parse(new TextDecoder().decode(await decrypt(key, (await store.get(mname()))!.data))) as Record<string, unknown>;
    const readState = (m: Mac) => JSON.parse(rd(m.state)) as Record<string, unknown>;

    /** A and B share two synced sessions. */
    async function twoSessions() {
      const inner = memoryStore();
      const A = mac("A");
      const B = mac("B");
      put(jsonl(A, SID), "a1\n");
      put(jsonl(A, SID2), "b1\n");
      await sync(A, inner);
      await sync(B, inner);
      return { inner, A, B };
    }

    it("uploads only the chosen session; manifest and state keep the other entry as it was", async () => {
      const { inner, A } = await twoSessions();
      const manBefore = await readMan(inner);
      const stateBefore = readState(A);
      put(jsonl(A, SID), "a1\na2\n");
      put(jsonl(A, SID2), "b1\nb2\n");
      const { store, puts } = spy(inner);
      const res = await sync(A, store, { only: only(SID) });
      expect(kinds(res)).toEqual([`upload:${rel(SID)}`]);
      expect(puts.filter((n) => n !== mname())).toEqual([objectName(key, rel(SID))]);
      const man = await readMan(inner);
      expect(man[rel(SID2)]).toEqual(manBefore[rel(SID2)]);
      expect(man[rel(SID)]).not.toEqual(manBefore[rel(SID)]);
      const state = readState(A);
      expect(state[rel(SID2)]).toEqual(stateBefore[rel(SID2)]);
      expect(state[rel(SID)]).not.toEqual(stateBefore[rel(SID)]);
      // the left-out change goes up on the next unfiltered sync
      expect(kinds(await sync(A, inner))).toContain(`upload:${rel(SID2)}`);
    });

    it("downloads only the chosen session and leaves the other local file and state alone", async () => {
      const { inner, A, B } = await twoSessions();
      put(jsonl(A, SID), "a1\na2\n");
      put(jsonl(A, SID2), "b1\nb2\n");
      await sync(A, inner);
      const stateBefore = readState(B);
      const res = await sync(B, inner, { only: only(SID2) });
      expect(kinds(res)).toEqual([`download:${rel(SID2)}`]);
      expect(rd(jsonl(B, SID2))).toBe("b1\nb2\n");
      expect(rd(jsonl(B, SID))).toBe("a1\n");
      expect(readState(B)[rel(SID)]).toEqual(stateBefore[rel(SID)]);
    });

    it("merges only the chosen session; the diverged one outside the filter is untouched", async () => {
      const { inner, A, B } = await twoSessions();
      put(jsonl(A, SID), "a1\nfrom-A\n");
      put(jsonl(A, SID2), "b1\nfrom-A\n");
      await sync(A, inner);
      put(jsonl(B, SID), "a1\nfrom-B\n");
      put(jsonl(B, SID2), "b1\nfrom-B\n");
      const manBefore = await readMan(inner);
      const stateBefore = readState(B);
      const res = await sync(B, inner, { only: only(SID) });
      expect(kinds(res)).toEqual([`merged:${rel(SID)}`]);
      expect(rd(jsonl(B, SID2))).toBe("b1\nfrom-B\n");
      expect((await readMan(inner))[rel(SID2)]).toEqual(manBefore[rel(SID2)]);
      expect(readState(B)[rel(SID2)]).toEqual(stateBefore[rel(SID2)]);
    });

    it("a filter on the session id covers its subagent files and nothing else", async () => {
      const inner = memoryStore();
      const A = mac("A");
      const subRel = `.claude/${PROJ}/${SID}/subagents/agent-1.jsonl`;
      put(jsonl(A, SID), "a1\n");
      put(path.join(A.dir, PROJ, SID, "subagents", "agent-1.jsonl"), "s1\n");
      put(jsonl(A, SID2), "b1\n");
      const res = await sync(A, inner, { only: (r) => r === rel(SID) || r === subRel });
      expect(kinds(res).sort()).toEqual([`upload:${rel(SID)}`, `upload:${subRel}`].sort());
      expect(Object.keys(await readMan(inner)).sort()).toEqual([subRel, rel(SID)].sort());
      expect(Object.keys(readState(A))).not.toContain(rel(SID2));
    });

    it("keeps unfiltered entries when the manifest write loses a race (412) and retries", async () => {
      const { inner, A, B } = await twoSessions();
      put(jsonl(A, SID), "a1\na2\n");
      put(jsonl(A, SID2), "b1\nb2\n");
      // B adds a third session between A's manifest read and A's manifest write.
      let raced = false;
      const racing: Store = {
        get: (n) => inner.get(n),
        list: (p) => inner.list(p),
        async put(name, data, cond) {
          if (name === mname() && !raced) {
            raced = true;
            put(jsonl(B, SID3), "c1\n");
            await sync(B, inner, { only: only(SID3) });
          }
          return inner.put(name, data, cond);
        },
      };
      const manBefore = await readMan(inner);
      const stateBefore = readState(A);
      const res = await sync(A, racing, { only: only(SID) });
      expect(raced).toBe(true);
      expect(kinds(res)).toEqual([`upload:${rel(SID)}`]);
      const man = await readMan(inner);
      expect(man[rel(SID2)]).toEqual(manBefore[rel(SID2)]);
      expect(man[rel(SID3)]).toBeDefined();
      expect(man[rel(SID)]).not.toEqual(manBefore[rel(SID)]);
      expect(readState(A)[rel(SID2)]).toEqual(stateBefore[rel(SID2)]);
      expect(Object.keys(readState(A))).not.toContain(rel(SID3));
      await consistent(inner);
    });

    it("reports each non-same action once through onAction, even when the manifest write is retried", async () => {
      const { inner, A, B } = await twoSessions();
      put(jsonl(A, SID), "a1\na2\n");
      put(jsonl(A, SID2), "b1\nb2\n");
      let raced = false;
      const racing: Store = {
        get: (n) => inner.get(n),
        list: (p) => inner.list(p),
        async put(name, data, cond) {
          if (name === mname() && !raced) {
            raced = true;
            put(jsonl(B, SID3), "c1\n");
            await sync(B, inner, { only: only(SID3) });
          }
          return inner.put(name, data, cond);
        },
      };
      const seen: Action[] = [];
      const res = await syncRoots({
        roots: [{ profile: ".claude", dir: A.dir }],
        store: racing,
        key,
        device: A.name,
        stateFile: A.state,
        dryRun: false,
        nowIso: "2026-11-23T15:41:56.123Z",
        onAction: (a) => seen.push(a),
      });
      expect(raced).toBe(true);
      expect(kinds(seen).sort()).toEqual(kinds(res.filter((a) => a.kind !== "same")).sort());
      expect(new Set(seen.map((a) => a.rel)).size).toBe(seen.length);
      expect(seen.every((a) => a.kind !== "same")).toBe(true);
    });

    it("onProgress reaches done === total in the read and compare phases", async () => {
      const store = memoryStore();
      const A = mac("A");
      put(jsonl(A, SID), "a1\n");
      put(jsonl(A, SID2), "b1\n");
      const seen: SyncProgress[] = [];
      await syncRoots({
        roots: [{ profile: ".claude", dir: A.dir }],
        store,
        key,
        device: A.name,
        stateFile: A.state,
        dryRun: false,
        nowIso: "2026-11-23T15:41:56.123Z",
        onProgress: (p) => seen.push(p),
      });
      for (const phase of ["read", "compare"] as const) {
        const ps = seen.filter((p) => p.phase === phase);
        expect(ps.length).toBeGreaterThan(0);
        expect(ps.at(-1)).toEqual({ phase, done: 2, total: 2 });
        expect(ps.map((p) => p.done)).toEqual([...ps.map((p) => p.done)].sort((x, y) => x - y));
      }
    });

    it("reads only the files that pass the filter", async () => {
      const store = memoryStore();
      const A = mac("A");
      put(jsonl(A, SID), "a1\n");
      put(path.join(A.dir, PROJ, SID, "subagents", "agent-1.jsonl"), "s1\n");
      put(jsonl(A, SID2), "b1\n");
      const run = async (only?: (rel: string) => boolean) => {
        const progress: SyncProgress[] = [];
        const actions = await syncRoots({
          roots: [{ profile: ".claude", dir: A.dir }],
          store,
          key,
          device: A.name,
          stateFile: A.state,
          dryRun: true,
          nowIso: "2026-11-23T15:41:56.123Z",
          onProgress: (p) => progress.push(p),
          ...(only ? { only } : {}),
        });
        return { actions, lastRead: progress.filter((p) => p.phase === "read").at(-1) };
      };
      const filtered = await run((rel) => belongsTo(rel, SID));
      expect(filtered.lastRead).toEqual({ phase: "read", done: 2, total: 2 });
      expect(kinds(filtered.actions).sort()).toEqual([
        `upload:.claude/${PROJ}/${SID}.jsonl`,
        `upload:.claude/${PROJ}/${SID}/subagents/agent-1.jsonl`,
      ]);
      expect((await run()).lastRead).toEqual({ phase: "read", done: 3, total: 3 });
    });

    it("writes nothing when no file passes the filter", async () => {
      const { inner, A } = await twoSessions();
      put(jsonl(A, SID), "a1\na2\n");
      const { store, puts } = spy(inner);
      expect(await sync(A, store, { only: only("99999999-zzzz") })).toEqual([]);
      expect(puts).toEqual([]);
    });
  });
});

describe("forgetSession", () => {
  const SUB = path.join(PROJ, SID, "subagents", "agent-1.jsonl");
  const forget = (m: Mac, store: Store, o: { dryRun?: boolean; id?: string } = {}) =>
    forgetSession({
      roots: [{ profile: ".claude", dir: m.dir }],
      store,
      key,
      stateFile: m.state,
      device: m.name,
      id: o.id ?? SID,
      dryRun: o.dryRun ?? false,
      nowIso: "2026-11-24T10:00:00.000Z",
    });
  // sync() runs at 2026-11-23, forget() at 2026-11-24
  const backup = (m: Mac, rel: string, day = "2026-11-24") =>
    path.join(path.dirname(m.state), "forgotten", day, ".claude", rel);
  const objectCount = async (store: Store) => (await store.list("")).length;

  it("A forgets: bucket keeps the objects, A keeps a backup, B forgets on its next sync", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\nl2\n");
    put(path.join(A.dir, SUB), "sub\n");
    put(jsonl(A, "other"), "keep\n");
    await sync(A, store);
    await sync(B, store);
    const before = await objectCount(store);

    const res = await forget(A, store);
    expect(res.files.map((f) => f.rel)).toEqual([`.claude/${PROJ}/${SID}.jsonl`, `.claude/${SID.length ? PROJ : ""}/${SID}/subagents/agent-1.jsonl`]);
    expect(existsSync(jsonl(A))).toBe(false);
    expect(rd(backup(A, `${PROJ}/${SID}.jsonl`))).toBe("l1\nl2\n");
    expect(rd(jsonl(A, "other"))).toBe("keep\n");
    expect(await objectCount(store)).toBe(before);

    const a = await sync(A, store);
    expect(a.filter((x) => x.kind === "forgotten" && x.moved)).toHaveLength(0);
    expect(existsSync(jsonl(A))).toBe(false);

    const b = await sync(B, store);
    expect(b.filter((x) => x.kind === "forgotten" && x.moved)).toHaveLength(2);
    expect(existsSync(jsonl(B))).toBe(false);
    expect(rd(backup(B, `${PROJ}/${SID}.jsonl`, "2026-11-23"))).toBe("l1\nl2\n");
    expect(rd(jsonl(B, "other"))).toBe("keep\n");
    expect(await objectCount(store)).toBe(before);
  });

  it("a Mac with a shorter prefix forgets it too", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    await sync(A, store);
    await sync(B, store);
    put(jsonl(A), "l1\nl2\n");
    await sync(A, store);
    await forget(A, store);
    const b = await sync(B, store);
    expect(kinds(b)).toEqual([`forgotten:.claude/${PROJ}/${SID}.jsonl`]);
    expect(existsSync(jsonl(B))).toBe(false);
  });

  it("B that kept working on the session revives it for everyone", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    await sync(A, store);
    await sync(B, store);
    await forget(A, store);
    put(jsonl(B), "l1\nl2\nl3\n");
    const b = await sync(B, store);
    expect(b).toEqual([{ kind: "upload", rel: `.claude/${PROJ}/${SID}.jsonl`, revived: true }]);
    expect(rd(jsonl(B))).toBe("l1\nl2\nl3\n");
    const a = await sync(A, store);
    expect(kinds(a)).toEqual([`download:.claude/${PROJ}/${SID}.jsonl`]);
    expect(rd(jsonl(A))).toBe("l1\nl2\nl3\n");
    expect((await sync(B, store)).every((x) => x.kind === "same")).toBe(true);
  });

  it("a local-only session gets a manifest entry without uploading content", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "only here\n");
    await forget(A, store);
    expect(existsSync(jsonl(A))).toBe(false);
    expect((await store.list("")).map((o) => o.name)).toEqual([mname()]);
    put(jsonl(B), "only here\n");
    const b = await sync(B, store);
    expect(kinds(b)).toEqual([`forgotten:.claude/${PROJ}/${SID}.jsonl`]);
    expect(existsSync(jsonl(B))).toBe(false);
  });

  it("an old manifest without the field still syncs", async () => {
    const store = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    await sync(A, store);
    const B = mac("B");
    expect(kinds(await sync(B, store))).toEqual([`download:.claude/${PROJ}/${SID}.jsonl`]);
  });

  it("dryRun changes nothing", async () => {
    const store = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    await sync(A, store);
    const man = await store.get(mname());
    const res = await forget(A, store, { dryRun: true });
    expect(res.files).toHaveLength(1);
    expect(rd(jsonl(A))).toBe("l1\n");
    expect((await store.get(mname()))!.etag).toBe(man!.etag);
  });

  it("an unknown id finds nothing", async () => {
    const store = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    expect((await forget(A, store, { id: "nope" })).files).toEqual([]);
  });
});

describe("devices", () => {
  const REL = `.claude/${PROJ}/${SID}.jsonl`;
  const manifest = async (store: Store): Promise<Record<string, { device?: string; lastDevice?: string }>> => {
    const got = await store.get(mname());
    return JSON.parse(new TextDecoder().decode(await decrypt(key, got!.data)));
  };
  const cache = (m: Mac) => JSON.parse(rd(path.join(path.dirname(m.state), "session-devices.json")));
  const strip = (e: { device?: string; lastDevice?: string } | undefined) => ({ device: e?.device, lastDevice: e?.lastDevice });
  const forgetOn = (m: Mac, store: Store) =>
    forgetSession({ roots: [{ profile: ".claude", dir: m.dir }], store, key, device: m.name, stateFile: m.state, id: SID, dryRun: false, nowIso: "2026-11-24T10:00:00.000Z" });

  it("first upload sets device and lastDevice to the uploader", async () => {
    const store = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    await sync(A, store);
    expect(strip((await manifest(store))[REL])).toEqual({ device: "A", lastDevice: "A" });
  });

  it("an update from another Mac keeps the origin and sets lastDevice to the writer", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    await sync(A, store);
    await sync(B, store);
    put(jsonl(B), "l1\nl2\n");
    await sync(B, store);
    expect(strip((await manifest(store))[REL])).toEqual({ device: "A", lastDevice: "B" });
  });

  it("a merge keeps the origin and records the merging Mac", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "base\n");
    await sync(A, store);
    await sync(B, store);
    put(jsonl(A), "base\nfrom-A\n");
    put(jsonl(B), "base\nfrom-B\n");
    await sync(A, store);
    expect((await sync(B, store)).some((x) => x.kind === "merged")).toBe(true);
    expect(strip((await manifest(store))[REL])).toEqual({ device: "A", lastDevice: "B" });
  });

  it("reviving a forgotten session keeps the origin and records the reviver", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    await sync(A, store);
    await sync(B, store);
    await forgetOn(A, store);
    put(jsonl(B), "l1\nl2\n");
    await sync(B, store);
    const e = (await manifest(store))[REL] as { forgotten?: string };
    expect(e.forgotten).toBeUndefined();
    expect(strip(e)).toEqual({ device: "A", lastDevice: "B" });
  });

  it("forgetting keeps both fields", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    await sync(A, store);
    await sync(B, store);
    put(jsonl(B), "l1\nl2\n");
    await sync(B, store);
    await forgetOn(A, store);
    const e = (await manifest(store))[REL] as { forgotten?: string };
    expect(e.forgotten).toBeDefined();
    expect(strip(e)).toEqual({ device: "A", lastDevice: "B" });
  });

  it("a download writes the local cache with the remote devices, for the whole manifest", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    put(jsonl(A, "22222222-bbbb"), "x\n");
    await sync(A, store);
    await sync(B, store);
    expect(cache(B)).toEqual({
      [REL]: { device: "A", lastDevice: "A" },
      [`.claude/${PROJ}/22222222-bbbb.jsonl`]: { device: "A", lastDevice: "A" },
    });
    expect(strip((await manifest(store))[REL])).toEqual({ device: "A", lastDevice: "A" });
  });

  it("a dry run does not write the cache", async () => {
    const A = mac("A");
    put(jsonl(A), "l1\n");
    await sync(A, memoryStore(), { dryRun: true });
    expect(existsSync(path.join(path.dirname(A.state), "session-devices.json"))).toBe(false);
  });

  it("a legacy entry without device stays valid, and an update records only the writer", async () => {
    const store = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    await sync(A, store);
    const m = await manifest(store);
    delete m[REL]!.device;
    delete m[REL]!.lastDevice;
    const cur = await store.get(mname());
    await store.put(mname(), await encrypt(key, new TextEncoder().encode(JSON.stringify(m))), { ifMatch: cur!.etag });
    await sync(A, store);
    expect(cache(A)[REL]).toEqual({});
    put(jsonl(A), "l1\nl2\n");
    await sync(A, store);
    expect(strip((await manifest(store))[REL])).toEqual({ device: undefined, lastDevice: "A" });
  });
});

describe("backfillDevices", () => {
  const REL = `.claude/${PROJ}/${SID}.jsonl`;
  const OTHER = `.claude/${PROJ}/22222222-bbbb.jsonl`;
  const run = (m: Mac, store: Store, dryRun = false) =>
    backfillDevices({ roots: [{ profile: ".claude", dir: m.dir }], store, key, device: "A", others: "B", stateFile: m.state, dryRun });
  const manifest = async (store: Store): Promise<Record<string, { device?: string; lastDevice?: string }>> => {
    const got = await store.get(mname());
    return JSON.parse(new TextDecoder().decode(await decrypt(key, got!.data)));
  };
  const legacy = async (store: Store, rels: string[], extra: Record<string, object> = {}) => {
    const m: Record<string, object> = {};
    for (const r of rels) m[r] = { name: "n", sha256: "s", size: 1, ...extra[r] };
    await store.put(mname(), await encrypt(key, new TextEncoder().encode(JSON.stringify(m))), { ifNoneMatch: "*" });
  };

  it("stamps local files with this device and missing ones with --others; existing devices are untouched", async () => {
    const store = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    const KEPT = `.claude/${PROJ}/33333333-cccc.jsonl`;
    await legacy(store, [REL, OTHER, KEPT], { [KEPT]: { device: "C", lastDevice: "D" } });
    expect(await run(A, store)).toEqual({ A: 1, B: 1 });
    const m = await manifest(store);
    expect(m[REL]).toMatchObject({ device: "A", lastDevice: "A" });
    expect(m[OTHER]).toMatchObject({ device: "B", lastDevice: "B" });
    expect(m[KEPT]).toMatchObject({ device: "C", lastDevice: "D" });
    expect(JSON.parse(rd(path.join(path.dirname(A.state), "session-devices.json")))[OTHER]).toEqual({ device: "B", lastDevice: "B" });
    expect(await run(A, store)).toEqual({});
  });

  it("a dry run reports the counts and writes nothing", async () => {
    const store = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    await legacy(store, [REL, OTHER]);
    const before = (await store.get(mname()))!.etag;
    expect(await run(A, store, true)).toEqual({ A: 1, B: 1 });
    expect((await store.get(mname()))!.etag).toBe(before);
    expect(existsSync(path.join(path.dirname(A.state), "session-devices.json"))).toBe(false);
  });
});

describe("devices when the manifest write fails", () => {
  const REL = `.claude/${PROJ}/${SID}.jsonl`;
  const manifest = async (store: Store): Promise<Record<string, { device?: string; lastDevice?: string }>> => {
    const got = await store.get(mname());
    return JSON.parse(new TextDecoder().decode(await decrypt(key, got!.data)));
  };
  const strip = (e: { device?: string; lastDevice?: string } | undefined) => ({ device: e?.device, lastDevice: e?.lastDevice });

  /** Runs `before` once, right before the first manifest put. */
  function onFirstManifestPut(inner: Store, before: () => Promise<void> | void): Store {
    let fired = false;
    return {
      get: (n) => inner.get(n),
      list: (p) => inner.list(p),
      async put(name, data, cond) {
        if (name === mname() && !fired) {
          fired = true;
          await before();
        }
        return inner.put(name, data, cond);
      },
    };
  }

  it("a first upload whose manifest write lost the race still records its origin", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(B, "bbbb"), "b\n");
    await sync(B, inner);
    put(jsonl(A), "l1\n");
    const store = onFirstManifestPut(inner, async () => {
      put(jsonl(B, "cccc"), "c\n");
      await sync(B, inner);
    });
    await sync(A, store);
    expect(strip((await manifest(inner))[REL])).toEqual({ device: "A", lastDevice: "A" });
  });

  it("a first upload whose manifest write failed records its origin on the next run", async () => {
    const inner = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    let fired = false;
    const flaky: Store = {
      get: (n) => inner.get(n),
      list: (p) => inner.list(p),
      async put(name, data, cond) {
        if (name === mname() && !fired) {
          fired = true;
          throw new Error("network down");
        }
        return inner.put(name, data, cond);
      },
    };
    await expect(sync(A, flaky)).rejects.toThrow("network down");
    await sync(A, inner);
    expect(strip((await manifest(inner))[REL])).toEqual({ device: "A", lastDevice: "A" });
  });

  it("an update whose manifest write lost the race records this Mac as lastDevice", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    await sync(A, inner);
    await sync(B, inner);
    put(jsonl(B), "l1\nl2\n");
    await sync(B, inner);
    await sync(A, inner);
    put(jsonl(A), "l1\nl2\nl3\n");
    const store = onFirstManifestPut(inner, async () => {
      put(jsonl(B, "cccc"), "c\n");
      await sync(B, inner);
    });
    await sync(A, store);
    expect(strip((await manifest(inner))[REL])).toEqual({ device: "A", lastDevice: "A" });
  });

  it("after a lost race, later writes from other Macs keep the recovered origin", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(B, "bbbb"), "b\n");
    await sync(B, inner);
    put(jsonl(A), "l1\n");
    const store = onFirstManifestPut(inner, async () => {
      put(jsonl(B, "cccc"), "c\n");
      await sync(B, inner);
    });
    await sync(A, store);
    put(jsonl(A), "l1\nl2\n");
    await sync(A, inner);
    await sync(B, inner);
    put(jsonl(B), "l1\nl2\nl3\n");
    await sync(B, inner);
    expect(strip((await manifest(inner))[REL])).toEqual({ device: "A", lastDevice: "B" });
  });

  it("a session forgotten before its first sync and then revived gets an origin", async () => {
    const inner = memoryStore();
    const A = mac("A");
    put(jsonl(A), "l1\n");
    await forgetSession({ roots: [{ profile: ".claude", dir: A.dir }], store: inner, key, device: "A", stateFile: A.state, id: SID, dryRun: false, nowIso: "2026-11-24T10:00:00.000Z" });
    expect(strip((await manifest(inner))[REL])).toEqual({ device: "A", lastDevice: "A" });
    put(jsonl(A), "l2\n");
    await sync(A, inner);
    const e = (await manifest(inner))[REL] as { forgotten?: string };
    expect(e.forgotten).toBeUndefined();
    expect(strip(e)).toEqual({ device: "A", lastDevice: "A" });
  });

  it("backfill re-reads the manifest after a lost race and keeps the other writer's entry", async () => {
    const inner = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "l1\n");
    await sync(A, inner);
    const m = await manifest(inner);
    delete m[REL]!.device;
    delete m[REL]!.lastDevice;
    const cur = await inner.get(mname());
    await inner.put(mname(), await encrypt(key, new TextEncoder().encode(JSON.stringify(m))), { ifMatch: cur!.etag });
    const store = onFirstManifestPut(inner, async () => {
      put(jsonl(B, "cccc"), "c\n");
      await sync(B, inner);
    });
    const counts = await backfillDevices({ roots: [{ profile: ".claude", dir: A.dir }], store, key, device: "a", others: "b", stateFile: A.state, dryRun: false });
    const after = await manifest(inner);
    expect(counts).toEqual({ a: 1 });
    expect(strip(after[REL])).toEqual({ device: "a", lastDevice: "a" });
    expect(strip(after[`.claude/${PROJ}/cccc.jsonl`])).toEqual({ device: "B", lastDevice: "B" });
  });
});
