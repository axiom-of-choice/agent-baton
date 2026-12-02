import { describe, expect, it } from "vitest";
import { CompileError, validate, type ValidateInput } from "../src/compile/validate.js";
import { LaneSchema, ConfigSchema } from "../src/manifest/schema.js";

const config = ConfigSchema.parse({ source: "/h/src", lanesDir: "lanes", stateDir: "/h/state" });

function mk(lanes: unknown[], extra: Partial<ValidateInput> = {}): ValidateInput {
  return {
    config,
    lanes: lanes.map((c) => LaneSchema.parse(c)),
    home: "/h",
    device: "laptop",
    skillsAvailable: ["a"],
    mcpFiles: {},
    ...extra,
  };
}

const base = (name: string, extra: object = {}) => ({
  lane: name,
  dirs: [`/w/${name}`],
  accounts: [{ subscription: name }],
  ...extra,
});

function problems(input: ValidateInput): string[] {
  try {
    validate(input);
  } catch (e) {
    expect(e).toBeInstanceOf(CompileError);
    return (e as CompileError).problems;
  }
  return [];
}

describe("validate", () => {
  it("passes a valid input", () => {
    expect(problems(mk([base("a"), base("b")]))).toEqual([]);
  });

  it("missing skill", () => {
    expect(problems(mk([base("x", { skills: ["zzz"] })]))).toEqual([
      'lane "x": skill "zzz" not found in skillsDir',
    ]);
  });

  it("dir claimed twice, including by prefix", () => {
    expect(problems(mk([base("a", { dirs: ["/w/p"] }), base("b", { dirs: ["/w/p/sub"] })]))).toEqual([
      'dir "/w/p" is claimed by "a" and "b"',
    ]);
    expect(problems(mk([base("a", { dirs: ["/w/p"] }), base("b", { dirs: ["/w/pq"] })]))).toEqual([]);
  });

  it("identity shared", () => {
    expect(problems(mk([base("a", { accounts: [{ subscription: "s" }] }), base("b", { accounts: [{ subscription: "s" }] })]))).toEqual([
      'identity "s" is used by "a" and "b"; v1 allows one lane per account',
    ]);
  });

  it("mcp approve not in file", () => {
    const input = mk([base("a", { mcp: { file: "/m.json", approve: ["nope"] } })], {
      mcpFiles: { "/m.json": { mcpServers: { s: { command: "x" } } } },
    });
    expect(problems(input)).toEqual(['lane "a": mcp approve "nope" not in /m.json']);
  });

  it("mcp file not loaded", () => {
    expect(problems(mk([base("a", { mcp: { file: "/m.json" } })]))).toEqual([
      'lane "a": mcp file /m.json not loaded',
    ]);
  });

  it("file name mismatch", () => {
    expect(problems(mk([base("a")], { laneFiles: { a: "other.yaml" } }))).toEqual([
      'lane "a": file name must be a.yaml',
    ]);
  });

  it("reports several problems at once", () => {
    const p = problems(mk([base("a", { skills: ["zzz"], mcp: { file: "/m.json" } })]));
    expect(p).toContain('lane "a": skill "zzz" not found in skillsDir');
    expect(p).toContain('lane "a": mcp file /m.json not loaded');
  });

  it("dir conflicts use the dirs resolved for the device", () => {
    const a = base("a", { devices: { laptop: { dirs: ["/l/shared"] } } });
    const b = base("b", { dirs: ["/l/shared/x"] });
    expect(problems(mk([a, b]))).toEqual(['dir "/l/shared" is claimed by "a" and "b"']);
    expect(problems(mk([a, b], { device: "desktop" }))).toEqual([]);
    const c = base("c", { dirs: ["/w/a"] });
    expect(problems(mk([base("a"), c]))).toHaveLength(1);
    expect(problems(mk([a, c]))).toEqual([]);
  });
});
