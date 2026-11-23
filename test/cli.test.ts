import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { VERSION } from "../src/version.js";

describe("cli", () => {
  it("names the program baton and reports the version", () => {
    const p = buildProgram();
    expect(p.name()).toBe("baton");
    expect(p.version()).toBe(VERSION);
  });
});
