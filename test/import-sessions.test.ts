import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { importSessions } from "../src/commands/import-sessions.js";
import { projectDirName } from "../src/handoff/transcripts.js";
import { fakeRunner } from "../src/shim/runner.js";

let root: string, proj: string, oldCfg: string, newCfg: string, state: string;

const entry = (cwd?: string) => JSON.stringify(cwd ? { type: "user", cwd } : { type: "queue-operation" });
const session = (cwd: string, extra = "") => `${entry()}\n${entry(cwd)}\n${extra}`;

function put(cfg: string, folder: string, name: string, body: string): void {
  mkdirSync(join(cfg, "projects", folder), { recursive: true });
  writeFileSync(join(cfg, "projects", folder, name), body);
}

function req(extra: Partial<Parameters<typeof importSessions>[0]> = {}) {
  return importSessions({
    cwd: proj,
    home: root,
    configPath: join(root, "config.yaml"),
    from: oldCfg,
    dryRun: false,
    makeRunner: () => fakeRunner({}),
    ...extra,
  });
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "laneswap-import-")));
  proj = join(root, "alpha");
  oldCfg = join(root, "old");
  newCfg = join(root, "new");
  state = join(root, "state");
  mkdirSync(proj);
  mkdirSync(state);
  writeFileSync(join(root, "config.yaml"), `source: ${root}\nlanesDir: lanes\nstateDir: ${state}\n`);
  writeFileSync(
    join(state, "lanes.json"),
    JSON.stringify([{ lane: "alpha", dirs: [proj], accounts: [{ kind: "profile", configDir: newCfg }], agents: ["claude"] }]),
  );
});

describe("import-sessions", () => {
  it("copies a transcript, tolerating a first line without cwd", async () => {
    const f = projectDirName(proj);
    put(oldCfg, f, "a.jsonl", session(proj));
    const out = await req();
    expect(out.exitCode).toBe(0);
    expect(out.lines[0]).toBe(`[copied] ${f}/a.jsonl`);
    expect(readFileSync(join(newCfg, "projects", f, "a.jsonl"), "utf8")).toBe(session(proj));
    expect(existsSync(join(oldCfg, "projects", f, "a.jsonl"))).toBe(true);
  });

  it("reports [same] and [conflict] and never overwrites", async () => {
    const f = projectDirName(proj);
    put(oldCfg, f, "a.jsonl", session(proj));
    put(oldCfg, f, "b.jsonl", session(proj, "old"));
    put(newCfg, f, "a.jsonl", session(proj));
    put(newCfg, f, "b.jsonl", session(proj, "new"));
    const out = await req();
    expect(out.lines).toContain(`[same] ${f}/a.jsonl`);
    expect(out.lines).toContain(`[conflict] ${f}/b.jsonl`);
    expect(readFileSync(join(newCfg, "projects", f, "b.jsonl"), "utf8")).toBe(session(proj, "new"));
  });

  it("--dry-run writes nothing", async () => {
    const f = projectDirName(proj);
    put(oldCfg, f, "a.jsonl", session(proj));
    const out = await req({ dryRun: true });
    expect(out.lines[0]).toBe(`[would copy] ${f}/a.jsonl`);
    expect(existsSync(newCfg)).toBe(false);
  });

  it("ignores a sibling folder with the same prefix", async () => {
    const sibling = `${proj}2`;
    put(oldCfg, projectDirName(sibling), "a.jsonl", session(sibling));
    const out = await req();
    expect(out.lines).toEqual(["copied 0, updated 0, same 0, conflict 0, skipped 0 (lane alpha, to " + join(newCfg, "projects") + ")"]);
    expect(existsSync(newCfg)).toBe(false);
  });

  it("skips a transcript whose cwd is outside the lane", async () => {
    const f = projectDirName(proj);
    put(oldCfg, f, "a.jsonl", session(`${proj}2`));
    const out = await req();
    expect(out.lines[0]).toMatch(/^copied 0, .* skipped 1/);
  });

  it("copies subfolder sessions and prints the memory line", async () => {
    const sub = join(proj, "api");
    mkdirSync(sub);
    const f = projectDirName(sub);
    put(oldCfg, f, "a.jsonl", session(sub));
    mkdirSync(join(oldCfg, "projects", f, "memory"));
    writeFileSync(join(oldCfg, "projects", f, "memory", "MEMORY.md"), "x");
    const out = await req();
    expect(out.lines.at(-1)).toBe(`[memory] run: claude-share-memory ${sub}`);
    expect(readdirSync(join(newCfg, "projects", f))).toEqual(["a.jsonl"]);
  });

  it("uses the first identity directory for a subscription lane", async () => {
    const idDir = join(root, "ident");
    writeFileSync(
      join(state, "lanes.json"),
      JSON.stringify([{ lane: "alpha", dirs: [proj], accounts: [{ kind: "subscription", identity: "i1" }], agents: ["claude"] }]),
    );
    const f = projectDirName(proj);
    put(oldCfg, f, "a.jsonl", session(proj));
    const runner = fakeRunner({
      "identity list --json": { code: 0, stdout: JSON.stringify([{ name: "i1", directory: idDir }]), stderr: "" },
    });
    const out = await req({ lane: "alpha", makeRunner: () => runner });
    expect(out.exitCode).toBe(0);
    expect(existsSync(join(idDir, "projects", f, "a.jsonl"))).toBe(true);
  });

  it("fails for an unknown lane", async () => {
    const out = await req({ lane: "nope" });
    expect(out.exitCode).toBe(1);
  });

  it("names a memory folder named exactly after the lane dir even without sessions", async () => {
    const f = projectDirName(proj);
    mkdirSync(join(oldCfg, "projects", f, "memory"), { recursive: true });
    writeFileSync(join(oldCfg, "projects", f, "memory", "x.md"), "x");
    const out = await req();
    expect(out.lines.at(-1)).toBe(`[memory] run: claude-share-memory ${proj}`);
  });

  it("updates a destination that is a byte prefix of the source", async () => {
    const f = projectDirName(proj);
    put(oldCfg, f, "a.jsonl", session(proj, "more\n"));
    put(newCfg, f, "a.jsonl", session(proj));
    const out = await req();
    expect(out.lines[0]).toBe(`[updated] ${f}/a.jsonl`);
    expect(out.lines.at(-1)).toMatch(/^copied 0, updated 1, same 0, conflict 0/);
    expect(readFileSync(join(newCfg, "projects", f, "a.jsonl"), "utf8")).toBe(session(proj, "more\n"));
  });

  it("leaves a destination that is longer than the source and reports [newer here]", async () => {
    const f = projectDirName(proj);
    put(oldCfg, f, "a.jsonl", session(proj));
    put(newCfg, f, "a.jsonl", session(proj, "more\n"));
    const out = await req();
    expect(out.lines[0]).toBe(`[newer here] ${f}/a.jsonl`);
    expect(out.lines.at(-1)).toMatch(/^copied 0, updated 0, same 1, conflict 0/);
    expect(readFileSync(join(newCfg, "projects", f, "a.jsonl"), "utf8")).toBe(session(proj, "more\n"));
  });

  it("reports [conflict] when neither file is a prefix of the other", async () => {
    const f = projectDirName(proj);
    put(oldCfg, f, "a.jsonl", session(proj, "old\n"));
    put(newCfg, f, "a.jsonl", session(proj, "new\n"));
    const out = await req();
    expect(out.lines[0]).toBe(`[conflict] ${f}/a.jsonl`);
    expect(readFileSync(join(newCfg, "projects", f, "a.jsonl"), "utf8")).toBe(session(proj, "new\n"));
  });

  it("copies the <id>/ folder of a copied and of an updated session without overwriting", async () => {
    const f = projectDirName(proj);
    put(oldCfg, f, "a.jsonl", session(proj));
    put(oldCfg, f, "b.jsonl", session(proj, "more\n"));
    put(newCfg, f, "b.jsonl", session(proj));
    for (const id of ["a", "b"]) {
      mkdirSync(join(oldCfg, "projects", f, id, "subagents"), { recursive: true });
      writeFileSync(join(oldCfg, "projects", f, id, "subagents", "x.jsonl"), "old");
    }
    mkdirSync(join(newCfg, "projects", f, "b", "subagents"), { recursive: true });
    writeFileSync(join(newCfg, "projects", f, "b", "subagents", "x.jsonl"), "kept");
    await req();
    expect(readFileSync(join(newCfg, "projects", f, "a", "subagents", "x.jsonl"), "utf8")).toBe("old");
    expect(readFileSync(join(newCfg, "projects", f, "b", "subagents", "x.jsonl"), "utf8")).toBe("kept");
  });

  it("--dry-run reports [would update] and writes nothing", async () => {
    const f = projectDirName(proj);
    put(oldCfg, f, "a.jsonl", session(proj, "more\n"));
    put(newCfg, f, "a.jsonl", session(proj));
    mkdirSync(join(oldCfg, "projects", f, "a"));
    writeFileSync(join(oldCfg, "projects", f, "a", "x.jsonl"), "x");
    const out = await req({ dryRun: true });
    expect(out.lines[0]).toBe(`[would update] ${f}/a.jsonl`);
    expect(readFileSync(join(newCfg, "projects", f, "a.jsonl"), "utf8")).toBe(session(proj));
    expect(existsSync(join(newCfg, "projects", f, "a"))).toBe(false);
  });
});
