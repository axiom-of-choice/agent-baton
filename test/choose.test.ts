import { describe, expect, it } from "vitest";
import { chooseAccount } from "../src/launch/choose.js";
import { fakeRunner } from "../src/shim/runner.js";
import type { ResolvedAccount, ResolvedClient } from "../src/compile/types.js";

const sub: ResolvedAccount = { kind: "subscription", identity: "i1" };
const prof: ResolvedAccount = { kind: "profile", configDir: "/p/acme" };
const mk = (accounts: ResolvedAccount[]): ResolvedClient => ({
  client: "acme",
  dirs: ["/h/acme"],
  accounts,
  pool: "baton-acme",
  agents: ["claude"],
});
const probe = "run @pool:baton-acme --no-pause --no-wait --version";
const exhausted = {
  code: 1,
  stdout: "",
  stderr:
    'agent-shim: every member of pool "pl" is refused right now; the earliest, lim, returns at 2026-11-23T16:05:43.000Z (in 59m). Pass --wait to sleep until then.\n',
};

describe("chooseAccount", () => {
  it("valid index returns that account without running anything", async () => {
    const r = fakeRunner({});
    expect(await chooseAccount(mk([sub, prof]), r, { accountIndex: 2 })).toEqual({ account: prof });
    expect(r.calls).toEqual([]);
  });

  it("index out of range throws", async () => {
    const r = fakeRunner({});
    await expect(chooseAccount(mk([sub, prof]), r, { accountIndex: 3 })).rejects.toThrow(
      "account 3 does not exist for acme; it has 2",
    );
    await expect(chooseAccount(mk([sub]), r, { accountIndex: 0 })).rejects.toThrow(
      "account 0 does not exist for acme; it has 1",
    );
  });

  it("first subscription with exit 0 uses the pool", async () => {
    const r = fakeRunner({ [probe]: { code: 0, stdout: "", stderr: "" } });
    expect(await chooseAccount(mk([sub, prof]), r, {})).toEqual({ account: sub });
    expect(r.calls).toEqual([["run", "@pool:baton-acme", "--no-pause", "--no-wait", "--version"]]);
  });

  it("exhausted pool falls back to the first profile", async () => {
    const r = fakeRunner({ [probe]: exhausted });
    expect(await chooseAccount(mk([sub, prof]), r, {})).toEqual({
      account: prof,
      note: "pool baton-acme has no member with quota; using /p/acme",
    });
  });

  it("exhausted pool with no profile keeps the pool and notes it", async () => {
    const r = fakeRunner({ [probe]: exhausted });
    expect(await chooseAccount(mk([sub]), r, {})).toEqual({
      account: sub,
      note: "pool baton-acme has no member with quota and no fallback; agent-shim will wait",
    });
  });

  it("first account profile is used without probing", async () => {
    const r = fakeRunner({});
    expect(await chooseAccount(mk([prof, sub]), r, {})).toEqual({ account: prof });
    expect(r.calls).toEqual([]);
  });

  it("client with no accounts throws", async () => {
    await expect(chooseAccount(mk([]), fakeRunner({}), {})).rejects.toThrow(
      "client acme has no accounts",
    );
  });
});
