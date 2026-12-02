import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ShimOp } from "../src/compile/types.js";
import { fakeRunner, type RunResult } from "../src/shim/runner.js";
import { syncShim } from "../src/shim/sync.js";

const fx = (n: string): string => readFileSync(new URL(`./fixtures/agent-shim/${n}.json`, import.meta.url), "utf8");
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });
const empty = { "profile list --json": ok("[]"), "rule list --json": ok("[]"), "pool list --json": ok("[]") };
const real = {
  "profile list --json": ok(fx("profile-list")),
  "rule list --json": ok(fx("rule-list")),
  "pool list --json": ok(fx("pool-list")),
};
const rulePath = (JSON.parse(fx("rule-list")) as { path: string }[])[0]!.path;

// Matches the fixtures: p1 / history=true / two entries; rule -> p1; pool pl / i1 / compact 80.
const ops: ShimOp[] = [
  { kind: "profile", name: "p1", categories: ["history=true"], entries: ["knowledge/skills=false", "knowledge/skills/a=true"] },
  { kind: "rule", path: rulePath, profile: "p1" },
  { kind: "pool", name: "pl", identities: ["i1"], compactAt: 80 },
  { kind: "resync", identity: "i1" },
];
const mutating = (calls: string[][]) => calls.filter((c) => c[1] !== "list");

describe("syncShim", () => {
  it("empty state: runs the exact commands", async () => {
    const r = fakeRunner(empty);
    const rep = await syncShim(ops, r, { check: false });
    expect(rep.errors).toEqual([]);
    expect(rep.applied).toEqual([
      "agent-shim profile add p1",
      "agent-shim profile set p1 --category history=true --entry knowledge/skills=false --entry knowledge/skills/a=true",
      `agent-shim rule add ${rulePath} --config-profile p1`,
      "agent-shim pool add pl --identity i1 --preference listed --resume-on-limit --compact-before-limit --compact-at-utilisation 80",
      "agent-shim run @i1 --no-pause --version",
    ]);
    expect(r.calls.slice(0, 3)).toEqual([["profile", "list", "--json"], ["rule", "list", "--json"], ["pool", "list", "--json"]]);
  });

  it("state equal to desired (real fixtures): only the resync", async () => {
    const r = fakeRunner(real);
    const rep = await syncShim(ops, r, { check: false });
    expect(rep).toEqual({ applied: ["agent-shim run @i1 --no-pause --version"], drift: [], errors: [] });
  });

  it("check on empty state: drift, no mutating calls, resync not reported", async () => {
    const r = fakeRunner(empty);
    const rep = await syncShim(ops, r, { check: true });
    expect(rep.drift).toHaveLength(4);
    expect(rep.applied).toEqual([]);
    expect(mutating(r.calls)).toEqual([]);
  });

  it("check on equal state: no drift", async () => {
    const rep = await syncShim(ops, fakeRunner(real), { check: true });
    expect(rep).toEqual({ applied: [], drift: [], errors: [] });
  });

  it("changed profile (extra entry in shim) is removed with --yes and re-added", async () => {
    const r = fakeRunner(real);
    const p: ShimOp = { kind: "profile", name: "p1", categories: ["history=true"], entries: ["knowledge/skills=false"] };
    const rep = await syncShim([p], r, { check: false });
    expect(rep.applied).toEqual([
      "agent-shim profile remove p1 --yes",
      "agent-shim profile add p1",
      "agent-shim profile set p1 --category history=true --entry knowledge/skills=false",
    ]);
  });

  it("profile with no categories or entries: add only", async () => {
    const r = fakeRunner(empty);
    const rep = await syncShim([{ kind: "profile", name: "x", categories: [], entries: [] }], r, { check: false });
    expect(rep.applied).toEqual(["agent-shim profile add x"]);
  });

  it("rule with another profile uses rule set", async () => {
    const r = fakeRunner(real);
    const rep = await syncShim([{ kind: "rule", path: rulePath, profile: "p2" }], r, { check: false });
    expect(rep.applied).toEqual([`agent-shim rule set ${rulePath} --config-profile p2`]);
  });

  it("changed pool is removed with --yes and re-added; compact omitted when compactAt unset", async () => {
    const r = fakeRunner(real);
    const rep = await syncShim([{ kind: "pool", name: "pl", identities: ["i1", "i2"] }], r, { check: false });
    expect(rep.applied).toEqual([
      "agent-shim pool remove pl --yes",
      "agent-shim pool add pl --identity i1 --identity i2 --preference listed --resume-on-limit",
    ]);
  });

  it("pool with different compactAt differs", async () => {
    const rep = await syncShim([{ kind: "pool", name: "pl", identities: ["i1"], compactAt: 70 }], fakeRunner(real), { check: true });
    expect(rep.drift).toHaveLength(2);
  });

  it("pool without compact matches the state agent-shim lists for it (no compactBeforeLimit key)", async () => {
    const r = fakeRunner({ ...empty, "pool list --json": ok(fx("pool-list-no-compact")) });
    const rep = await syncShim([{ kind: "pool", name: "pl", identities: ["i1"] }], r, { check: true });
    expect(rep.drift).toEqual([]);
    expect(rep.errors).toEqual([]);
  });

  it("failed command goes to errors, skips the rest of that op, continues with the next", async () => {
    const r = fakeRunner({ ...empty, "profile add p1": { code: 1, stdout: "", stderr: "boom" } });
    const rep = await syncShim(ops, r, { check: false });
    expect(rep.errors).toEqual(["profile add p1: boom"]);
    expect(rep.applied).toHaveLength(3);
    expect(r.calls.some((c) => c[1] === "set" && c[0] === "profile")).toBe(false);
  });

  it("failed list is an error and its ops are skipped", async () => {
    const r = fakeRunner({ ...empty, "pool list --json": { code: 1, stdout: "", stderr: "nope" } });
    const rep = await syncShim(ops, r, { check: false });
    expect(rep.errors).toEqual(["pool list --json: nope"]);
    expect(r.calls.some((c) => c[0] === "pool" && c[1] === "add")).toBe(false);
  });
});

describe("syncShim symlinked rule paths", () => {
  it("a rule listed under the real path matches an op using the symlink path", async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "laneswap-shim-")));
    try {
      const realDir = path.join(root, "real");
      const link = path.join(root, "link");
      mkdirSync(realDir);
      symlinkSync(realDir, link);
      const list = JSON.stringify([{ path: realDir, configProfile: "p1" }]);
      const r = fakeRunner({ ...empty, "rule list --json": ok(list) });
      const rep = await syncShim([{ kind: "rule", path: link, profile: "p1" }], r, { check: true });
      expect(rep.drift).toEqual([]);
      expect(rep.errors).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
