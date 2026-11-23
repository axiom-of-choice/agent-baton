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
import { syncRoots, type Action } from "../src/sessions/engine.js";
import { memoryStore, type Store } from "../src/sessions/store.js";

let tmp: string;
let key: string;
beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "baton-engine-"));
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

function sync(m: Mac, store: Store, opts: { dryRun?: boolean } = {}): Promise<Action[]> {
  return syncRoots({
    roots: [{ profile: ".claude", dir: m.dir }],
    store,
    key,
    device: m.name,
    stateFile: m.state,
    dryRun: opts.dryRun ?? false,
    nowIso: "2026-11-23T15:41:56.123Z",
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

  it("keeps both sides when transcripts diverge", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "base\n");
    await sync(A, store);
    await sync(B, store);
    put(jsonl(A), "base\nfrom-A\n");
    put(jsonl(B), "base\nfrom-B\n");
    await sync(A, store);
    const res = await sync(B, store);
    const c = res.find((x) => x.kind === "conflict");
    expect(c).toBeDefined();
    expect(rd(jsonl(B))).toBe("base\nfrom-B\n"); // local untouched
    expect(files(B)).toEqual([`${SID}.conflict-B-2026-11-23T15-41-56-123Z.jsonl`]);
    const copy = path.join(B.dir, PROJ, files(B)[0]!);
    expect(rd(copy)).toBe("base\nfrom-A\n");
    expect((c as { savedAs: string }).savedAs).toBe(`.claude/${PROJ}/${files(B)[0]}`);
    // remote still holds A's content
    const A2 = mac("A2");
    await sync(A2, store);
    expect(rd(jsonl(A2))).toBe("base\nfrom-A\n");
  });

  it("does not upload conflict copies or pile up copies on reruns", async () => {
    const store = memoryStore();
    const A = mac("A");
    const B = mac("B");
    put(jsonl(A), "base\n");
    await sync(A, store);
    await sync(B, store);
    put(jsonl(A), "base\nA\n");
    put(jsonl(B), "base\nB\n");
    await sync(A, store);
    await sync(B, store);
    const again = await sync(B, store);
    expect(files(B)).toHaveLength(1);
    expect(again.find((x) => x.kind === "conflict")).toBeDefined();
    const mname = objectName(key, "_manifest");
    const m = JSON.parse(
      new TextDecoder().decode(await decrypt(key, (await store.get(mname))!.data)),
    );
    expect(Object.keys(m).filter((k) => k.includes(".conflict-"))).toEqual([]);
    expect(existsSync(jsonl(B))).toBe(true);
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
});
