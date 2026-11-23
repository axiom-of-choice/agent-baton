import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { branchesOf, mergeTranscripts, sameLines, switchBranch } from "../src/sessions/merge.js";

const fx = (n: string): Uint8Array => new Uint8Array(readFileSync(new URL(`./fixtures/transcripts/${n}`, import.meta.url)));
const A = fx("diverged-a.jsonl");
const B = fx("diverged-b.jsonl");
const text = (u: Uint8Array): string => Buffer.from(u).toString("utf8");
const lines = (u: Uint8Array): string[] => text(u).split("\n").filter(Boolean);
const bytes = (ls: string[]): Uint8Array => new TextEncoder().encode(ls.join("\n") + "\n");
const types = (u: Uint8Array): string[] => lines(u).map((l) => (JSON.parse(l) as { type: string }).type);

describe("mergeTranscripts", () => {
  const ab = mergeTranscripts(A, B);
  const ba = mergeTranscripts(B, A);

  it("gives the same bytes in both orders", () => {
    expect(Buffer.from(ab.merged).equals(Buffer.from(ba.merged))).toBe(true);
    expect(ab.continuing).toEqual(ba.continuing);
  });
  it("keeps every line of both inputs", () => {
    const m = new Set(lines(ab.merged));
    for (const l of [...lines(A), ...lines(B)]) expect(m.has(l)).toBe(true);
    expect(lines(ab.merged).length).toBeLessThan(lines(A).length + lines(B).length);
  });
  it("puts the newest branch and its last-prompt last", () => {
    expect(ab.continuing.firstUserText).toBe("say BRAVO");
    const ls = lines(ab.merged);
    const lp = [...ls].reverse().find((l) => JSON.parse(l).type === "last-prompt")!;
    expect(JSON.parse(lp).lastPrompt).toBe("say BRAVO");
    const lastTypes = types(ab.merged);
    expect(lastTypes.slice(-3)).toEqual(["last-prompt", "mode", "cost-state"]);
    expect(ab.branches.map((b) => b.firstUserText)).toEqual(["say ALPHA", "say BRAVO"]);
  });
  it("is unchanged when merging a file with itself", () => {
    expect(Buffer.from(mergeTranscripts(A, A).merged).equals(Buffer.from(A))).toBe(true);
  });
  it("is stable when merging the result with an input", () => {
    for (const x of [A, B]) {
      expect(Buffer.from(mergeTranscripts(ab.merged, x).merged).equals(Buffer.from(ab.merged))).toBe(true);
      expect(Buffer.from(mergeTranscripts(x, ab.merged).merged).equals(Buffer.from(ab.merged))).toBe(true);
    }
  });
  it("returns the longer file when one is a prefix of the other, with one branch", () => {
    const base = bytes(lines(A).slice(0, 22));
    const r = mergeTranscripts(base, A);
    expect(Buffer.from(r.merged).equals(Buffer.from(A))).toBe(true);
    expect(r.branches).toHaveLength(1);
    expect(r.continuing).toBe(r.branches[0]);
  });
  it("handles empty input", () => {
    const r = mergeTranscripts(new Uint8Array(), new Uint8Array());
    expect(r.merged.length).toBe(0);
    expect(r.continuing.lineCount).toBe(0);
  });
});

describe("branchesOf", () => {
  it("finds the two branches of the merged file", () => {
    const { forkUuid, branches } = branchesOf(mergeTranscripts(A, B).merged);
    expect(forkUuid).toBeTruthy();
    expect(branches).toHaveLength(2);
    expect(branches.map((b) => b.firstUserText)).toEqual(["say ALPHA", "say BRAVO"]);
    expect(branches[0]!.lastTimestamp < branches[1]!.lastTimestamp).toBe(true);
    expect(branches[0]!.lineCount + branches[1]!.lineCount).toBeLessThan(lines(A).length + lines(B).length);
  });
  it("reports no fork for a single copy", () => {
    const r = branchesOf(A);
    expect(r.forkUuid).toBeNull();
    expect(r.branches).toHaveLength(1);
    expect(r.branches[0]!.lineCount).toBe(lines(A).length);
  });
});

describe("switchBranch", () => {
  const merged = mergeTranscripts(A, B).merged;
  const [alpha, bravo] = branchesOf(merged).branches;
  it("moves the other branch to the end without losing lines", () => {
    const s = switchBranch(merged, alpha!.rootUuid);
    expect(sameLines(s, merged)).toBe(true);
    expect(lines(s)).toHaveLength(lines(merged).length);
    const after = branchesOf(s);
    expect(after.branches.at(-1)!.firstUserText).toBe("say ALPHA");
    const lp = lines(s).filter((l) => JSON.parse(l).type === "last-prompt").at(-1)!;
    expect(JSON.parse(lp).lastPrompt).toBe("say ALPHA");
  });
  it("switching to the branch already last changes nothing; switching back restores the branches", () => {
    expect(Buffer.from(switchBranch(merged, bravo!.rootUuid)).equals(Buffer.from(merged))).toBe(true);
    const back = switchBranch(switchBranch(merged, alpha!.rootUuid), bravo!.rootUuid);
    expect(branchesOf(back).branches.at(-1)!.firstUserText).toBe("say BRAVO");
    expect(sameLines(back, merged)).toBe(true);
  });
  it("throws for an unknown root and for a file without a fork", () => {
    expect(() => switchBranch(merged, "nope")).toThrow();
    expect(() => switchBranch(A, alpha!.rootUuid)).toThrow();
  });
});

describe("sameLines", () => {
  it("ignores order, notices a different line", () => {
    const merged = mergeTranscripts(A, B).merged;
    const other = branchesOf(merged).branches[0]!;
    expect(sameLines(merged, switchBranch(merged, other.rootUuid))).toBe(true);
    expect(sameLines(A, B)).toBe(false);
    expect(sameLines(A, A)).toBe(true);
  });
});
