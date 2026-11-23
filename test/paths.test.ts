import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePath } from "../src/paths.js";

const ctx = { home: "/h", source: "/h/src" };

describe("resolvePath", () => {
  it("maps bare ~ to home", () => {
    expect(resolvePath("~", ctx)).toBe("/h");
  });

  it("maps ~/x under home", () => {
    expect(resolvePath("~/x", ctx)).toBe(path.join("/h", "x"));
  });

  it("keeps absolute paths", () => {
    expect(resolvePath("/abs/p", ctx)).toBe("/abs/p");
  });

  it("resolves relative paths against source", () => {
    expect(resolvePath("rel/p", ctx)).toBe(path.join("/h/src", "rel/p"));
  });

  it("normalizes .. segments after ~/", () => {
    expect(resolvePath("~/a/../b", ctx)).toBe(path.join("/h", "b"));
  });
});
