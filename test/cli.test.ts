import { describe, expect, it } from "vitest";
import { buildProgram } from "../src/cli.js";
import { VERSION } from "../src/version.js";

describe("cli", () => {
  it("names the program laneswap and reports the version", () => {
    const p = buildProgram();
    expect(p.name()).toBe("laneswap");
    expect(p.version()).toBe(VERSION);
  });
});
