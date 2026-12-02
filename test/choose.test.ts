import { describe, expect, it } from "vitest";
import { decideAccount } from "../src/launch/choose.js";
import { fakeRunner } from "../src/shim/runner.js";
import type { ResolvedAccount, ResolvedLane } from "../src/compile/types.js";

const sub: ResolvedAccount = { kind: "subscription", identity: "i1" };
const prof: ResolvedAccount = { kind: "profile", configDir: "/p/acme" };
const mk = (accounts: ResolvedAccount[]): ResolvedLane => ({
  lane: "acme",
  dirs: ["/h/acme"],
  accounts,
  pool: "laneswap-acme",
  agents: ["claude"],
});
const probe = "run @pool:laneswap-acme --no-pause --no-wait --version";
const exhausted = {
  code: 1,
  stdout: "",
  stderr:
    'agent-shim: every member of pool "pl" is refused right now; the earliest, lim, returns at 2026-11-23T16:05:43.000Z (in 59m). Pass --wait to sleep until then.\n',
};

describe("decideAccount", () => {
  const zero = () => ({ todayUsd: 0, monthUsd: 0 });
  const withBudget = (b: { dailyUsd: number; monthlyUsd?: number }): ResolvedAccount => ({
    kind: "profile",
    configDir: "/p/acme",
    budget: b,
  });
  const spendOf = (todayUsd: number, monthUsd: number) => () => ({ todayUsd, monthUsd });
  const exhaustedReason =
    'agent-shim: every member of pool "pl" is refused right now; the earliest, lim, returns at 2026-11-23T16:05:43.000Z (in 59m). Pass --wait to sleep until then.';

  it("index out of range throws the same error", async () => {
    await expect(decideAccount(mk([sub]), fakeRunner({}), zero, { accountIndex: 2 })).rejects.toThrow(
      "account 2 does not exist for acme; it has 1",
    );
  });

  it("index on a profile under budget goes", async () => {
    const p = withBudget({ dailyUsd: 20 });
    const r = fakeRunner({});
    expect(await decideAccount(mk([sub, p]), r, spendOf(5, 5), { accountIndex: 2 })).toEqual({ kind: "go", account: p });
    expect(r.calls).toEqual([]);
  });

  it("index on a profile over budget throws unless ignoreBudget", async () => {
    const p = withBudget({ dailyUsd: 20 });
    const c = mk([sub, p]);
    await expect(decideAccount(c, fakeRunner({}), spendOf(20, 20), { accountIndex: 2 })).rejects.toThrow(
      "account 2 (/p/acme) is over its budget: over daily budget; pass --ignore-budget to use it anyway",
    );
    expect(await decideAccount(c, fakeRunner({}), spendOf(20, 20), { accountIndex: 2, ignoreBudget: true })).toEqual({
      kind: "go",
      account: p,
    });
  });

  it("pool with quota goes with the first account", async () => {
    const r = fakeRunner({ [probe]: { code: 0, stdout: "", stderr: "" } });
    expect(await decideAccount(mk([sub, prof]), r, zero, {})).toEqual({ kind: "go", account: sub });
  });

  it("exhausted pool asks with the real stderr line, profile and wait options", async () => {
    const p = withBudget({ dailyUsd: 20, monthlyUsd: 200 });
    const r = fakeRunner({ [probe]: exhausted });
    expect(await decideAccount(mk([sub, p]), r, spendOf(1.5, 30), {})).toEqual({
      kind: "ask",
      reason: exhaustedReason,
      options: [
        { index: 2, account: p, label: "/p/acme  pay per token  today $1.50 of $20.00, month $30.00 of $200.00" },
        { index: 0, account: sub, label: "wait for pool laneswap-acme" },
      ],
    });
  });

  it("empty stderr gives the default reason", async () => {
    const r = fakeRunner({ [probe]: { code: 1, stdout: "", stderr: "" } });
    const d = await decideAccount(mk([sub]), r, zero, {});
    expect(d).toMatchObject({ kind: "ask", reason: "pool laneswap-acme has no member with quota" });
  });

  it("profile over daily budget is blocked", async () => {
    const r = fakeRunner({ [probe]: exhausted });
    const d = await decideAccount(mk([sub, withBudget({ dailyUsd: 20 })]), r, spendOf(20, 20), {});
    expect(d.kind === "ask" && d.options[0]?.blocked).toBe("over daily budget");
  });

  it("profile over monthly budget is blocked", async () => {
    const r = fakeRunner({ [probe]: exhausted });
    const d = await decideAccount(mk([sub, withBudget({ dailyUsd: 20, monthlyUsd: 100 })]), r, spendOf(1, 100), {});
    expect(d.kind === "ask" && d.options[0]?.blocked).toBe("over monthly budget");
  });

  it("first account profile under budget goes without calling the runner", async () => {
    const p = withBudget({ dailyUsd: 20 });
    const r = fakeRunner({});
    expect(await decideAccount(mk([p, sub]), r, spendOf(1, 1), {})).toEqual({ kind: "go", account: p });
    expect(r.calls).toEqual([]);
  });

  it("first account profile over budget asks", async () => {
    const p = withBudget({ dailyUsd: 20 });
    const r = fakeRunner({});
    const d = await decideAccount(mk([p, sub]), r, spendOf(25, 25), {});
    expect(d).toMatchObject({ kind: "ask", reason: "/p/acme is over its budget: over daily budget" });
    expect(d.kind === "ask" && d.options.map((o) => [o.index, o.blocked])).toEqual([
      [1, "over daily budget"],
      [0, undefined],
    ]);
    expect(r.calls).toEqual([]);
  });

  it("labels: daily only, and no budget", async () => {
    const r = fakeRunner({ [probe]: exhausted });
    const a = await decideAccount(mk([sub, withBudget({ dailyUsd: 20 })]), r, spendOf(3, 9), {});
    expect(a.kind === "ask" && a.options[0]?.label).toBe("/p/acme  pay per token  today $3.00 of $20.00");
    const b = await decideAccount(mk([sub, prof]), r, spendOf(3, 9), {});
    expect(b.kind === "ask" && b.options[0]?.label).toBe("/p/acme  pay per token  no budget set  today $3.00");
  });
});
