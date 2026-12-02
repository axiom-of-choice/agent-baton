import { describe, expect, it } from "vitest";
import { fakeRunner, realRunner } from "../src/shim/runner.js";

describe("fakeRunner", () => {
  it("returns the scripted result for the joined args", async () => {
    const r = fakeRunner({ "profile list --json": { code: 0, stdout: "[]", stderr: "" } });
    const res = await r.run(["profile", "list", "--json"]);
    expect(res).toEqual({ code: 0, stdout: "[]", stderr: "" });
  });

  it("returns an empty success for unscripted args", async () => {
    const r = fakeRunner({});
    expect(await r.run(["x"])).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  it("records every call in order", async () => {
    const r = fakeRunner({});
    await r.run(["a", "b"]);
    await r.run(["c"]);
    expect(r.calls).toEqual([["a", "b"], ["c"]]);
  });
});

describe("realRunner", () => {
  it("runs the binary and captures stdout and code", async () => {
    const res = await realRunner("echo").run(["hi"]);
    expect(res.stdout).toBe("hi\n");
    expect(res.code).toBe(0);
  });

  it("reports a missing binary as a failed run instead of throwing", async () => {
    const res = await realRunner("/nonexistent/laneswap-bin").run([]);
    expect(res.code).toBe(127);
  });
});
