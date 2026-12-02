import { describe, expect, it } from "vitest";
import type { ResolvedLane } from "../src/compile/types.js";
import { resolveLane } from "../src/launch/resolve.js";

function lane(name: string, dirs: string[]): ResolvedLane {
  return { lane: name, dirs, accounts: [], agents: ["claude"] };
}

const alpha = lane("alpha", ["/h/alpha"]);

describe("resolveLane", () => {
  it("matches the exact lane folder", () => {
    expect(resolveLane("/h/alpha", [alpha])).toBe(alpha);
  });

  it("matches a subfolder", () => {
    expect(resolveLane("/h/alpha/webapp/src", [alpha])).toBe(alpha);
  });

  it("does not match a sibling that shares the prefix", () => {
    expect(resolveLane("/h/alpha2", [alpha])).toBeUndefined();
    expect(resolveLane("/h/alpha2/x", [alpha])).toBeUndefined();
  });

  it("picks the longest dir when lanes are nested", () => {
    const outer = lane("outer", ["/h/work"]);
    const inner = lane("inner", ["/h/work/alpha"]);
    expect(resolveLane("/h/work/alpha/app", [outer, inner])).toBe(inner);
    expect(resolveLane("/h/work/other", [outer, inner])).toBe(outer);
  });

  it("returns undefined when no lane matches", () => {
    expect(resolveLane("/h/elsewhere", [alpha])).toBeUndefined();
    expect(resolveLane("/h/alpha", [])).toBeUndefined();
  });
});
