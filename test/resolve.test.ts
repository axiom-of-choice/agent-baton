import { describe, expect, it } from "vitest";
import type { ResolvedClient } from "../src/compile/types.js";
import { resolveClient } from "../src/launch/resolve.js";

function client(name: string, dirs: string[]): ResolvedClient {
  return { client: name, dirs, accounts: [], agents: ["claude"] };
}

const alpha = client("alpha", ["/h/alpha"]);

describe("resolveClient", () => {
  it("matches the exact client folder", () => {
    expect(resolveClient("/h/alpha", [alpha])).toBe(alpha);
  });

  it("matches a subfolder", () => {
    expect(resolveClient("/h/alpha/webapp/src", [alpha])).toBe(alpha);
  });

  it("does not match a sibling that shares the prefix", () => {
    expect(resolveClient("/h/alpha2", [alpha])).toBeUndefined();
    expect(resolveClient("/h/alpha2/x", [alpha])).toBeUndefined();
  });

  it("picks the longest dir when clients are nested", () => {
    const outer = client("outer", ["/h/work"]);
    const inner = client("inner", ["/h/work/alpha"]);
    expect(resolveClient("/h/work/alpha/app", [outer, inner])).toBe(inner);
    expect(resolveClient("/h/work/other", [outer, inner])).toBe(outer);
  });

  it("returns undefined when no client matches", () => {
    expect(resolveClient("/h/elsewhere", [alpha])).toBeUndefined();
    expect(resolveClient("/h/alpha", [])).toBeUndefined();
  });
});
