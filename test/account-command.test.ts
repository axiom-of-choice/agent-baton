import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { addAccount } from "../src/commands/account.js";
import { fakeRunner, type RunResult } from "../src/shim/runner.js";
import type { Spawner } from "../src/commands/login.js";

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const identities = (names: string[]) => ok(JSON.stringify(names.map((name) => ({ name, account: { email: "a@b.c" } }))));

const noopSpawner: Spawner = {
  async capture() {
    return { code: 0, stdout: "", stderr: "" };
  },
  async interactive() {
    return 0;
  },
};

const homes: string[] = [];

function makeHome(accounts: string[], extraConfig = ""): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-account-"));
  homes.push(home);
  fs.mkdirSync(path.join(home, "src", "clients"), { recursive: true });
  fs.mkdirSync(path.join(home, "src", "skills"), { recursive: true });
  fs.mkdirSync(path.join(home, "proj"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "config.yaml"),
    `source: ~/src\nclientsDir: clients\nskillsDir: skills\nstateDir: ~/state\n${extraConfig}`,
  );
  fs.writeFileSync(
    path.join(home, "src", "clients", "alpha.yaml"),
    `client: alpha\ndirs:\n  - ~/proj\naccounts:\n${accounts.map((a) => `  - ${a}`).join("\n")}\n`,
  );
  return home;
}

afterEach(() => {
  for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true });
});

const cfg = (home: string) => path.join(home, "config.yaml");
const manifest = (home: string) => path.join(home, "src", "clients", "alpha.yaml");
const cwd = (home: string) => path.join(home, "proj");

describe("account add", () => {
  it("appends the subscription and logs it in", async () => {
    const home = makeHome(["subscription: one"]);
    const runner = fakeRunner({ "identity list --json": identities(["one"]) });
    const out = await addAccount({
      configPath: cfg(home),
      home,
      cwd: cwd(home),
      name: "two",
      makeRunner: () => runner,
      spawner: noopSpawner,
    });

    expect(fs.readFileSync(manifest(home), "utf8")).toContain("  - subscription: one\n  - subscription: two\n");
    expect(out.lines).toContain("[added] subscription two to client alpha");
    expect(out.lines).toContain("[logged in] two");
    expect(out.lines).toContain('run "baton sync" to apply');
    expect(out.exitCode).toBe(0);
  });

  it("keeps comments and other fields intact", async () => {
    const home = makeHome(["subscription: one"]);
    fs.writeFileSync(
      manifest(home),
      "client: alpha\n# a comment\ndirs:\n  - ~/proj\naccounts:\n  - subscription: one\ncompact: 80\n",
    );
    await addAccount({ configPath: cfg(home), home, cwd: cwd(home), name: "two", makeRunner: () => fakeRunner({}), spawner: noopSpawner });

    const text = fs.readFileSync(manifest(home), "utf8");
    expect(text).toContain("# a comment");
    expect(text).toContain("compact: 80");
    expect(text.indexOf("subscription: two")).toBeLessThan(text.indexOf("compact: 80"));
  });

  it("appends to an unindented accounts list and keeps the file parseable", async () => {
    const home = makeHome(["subscription: one"]);
    fs.writeFileSync(manifest(home), "client: alpha\ndirs:\n  - ~/proj\naccounts:\n- subscription: alpha-main\n");
    const out = await addAccount({ configPath: cfg(home), home, cwd: cwd(home), name: "two", makeRunner: () => fakeRunner({}), spawner: noopSpawner });

    expect(out.lines).toContain("[added] subscription two to client alpha");
    expect(YAML.parse(fs.readFileSync(manifest(home), "utf8")).accounts).toEqual([
      { subscription: "alpha-main" },
      { subscription: "two" },
    ]);
  });

  it("leaves an empty accounts list untouched because the schema rejects it", async () => {
    const home = makeHome(["subscription: one"]);
    const original = "client: alpha\ndirs:\n  - ~/proj\naccounts: []\n";
    fs.writeFileSync(manifest(home), original);
    const out = await addAccount({ configPath: cfg(home), home, cwd: cwd(home), name: "two", makeRunner: () => fakeRunner({}), spawner: noopSpawner });

    expect(out.exitCode).toBe(2);
    expect(fs.readFileSync(manifest(home), "utf8")).toBe(original);
  });

  it("keeps comments and a profile budget, adding the entry last", async () => {
    const home = makeHome(["subscription: one"]);
    fs.writeFileSync(
      manifest(home),
      "# top comment\nclient: alpha\ndirs:\n  - ~/proj\naccounts:\n  # main plan\n  - subscription: one\n  - profile: api\n    budget:\n      dailyUsd: 5\n",
    );
    await addAccount({ configPath: cfg(home), home, cwd: cwd(home), name: "two", makeRunner: () => fakeRunner({}), spawner: noopSpawner });

    const text = fs.readFileSync(manifest(home), "utf8");
    expect(text).toContain("# top comment");
    expect(text).toContain("# main plan");
    expect(YAML.parse(text).accounts).toEqual([
      { subscription: "one" },
      { profile: "api", budget: { dailyUsd: 5 } },
      { subscription: "two" },
    ]);
  });

  it("dry-run prints the change and does not write or log in", async () => {
    const home = makeHome(["subscription: one"]);
    const runner = fakeRunner({ "identity list --json": identities(["one"]) });
    const out = await addAccount({
      configPath: cfg(home),
      home,
      cwd: cwd(home),
      name: "two",
      dryRun: true,
      makeRunner: () => runner,
      spawner: noopSpawner,
    });

    expect(fs.readFileSync(manifest(home), "utf8")).not.toContain("subscription: two");
    expect(out.lines).toEqual(["[would add] subscription two to client alpha"]);
    expect(out.exitCode).toBe(0);
  });

  it("picks the client from --client instead of cwd", async () => {
    const home = makeHome(["subscription: one"]);
    fs.writeFileSync(
      path.join(home, "src", "clients", "bravo.yaml"),
      "client: bravo\ndirs:\n  - ~/other\naccounts:\n  - subscription: bravo-main\n",
    );
    await addAccount({ configPath: cfg(home), home, cwd: cwd(home), name: "two", client: "bravo", makeRunner: () => fakeRunner({}), spawner: noopSpawner });

    expect(fs.readFileSync(manifest(home), "utf8")).not.toContain("subscription: two");
    expect(fs.readFileSync(path.join(home, "src", "clients", "bravo.yaml"), "utf8")).toContain("  - subscription: two");
  });

  it("refuses a name already used by any client", async () => {
    const home = makeHome(["subscription: one"]);
    const out = await addAccount({ configPath: cfg(home), home, cwd: cwd(home), name: "one", makeRunner: () => fakeRunner({}), spawner: noopSpawner });

    expect(out.exitCode).toBe(1);
    expect(out.lines[0]).toContain('identity "one" is already used');
  });

  it("rejects an invalid name", async () => {
    const home = makeHome(["subscription: one"]);
    const out = await addAccount({ configPath: cfg(home), home, cwd: cwd(home), name: "Bad Name", makeRunner: () => fakeRunner({}), spawner: noopSpawner });

    expect(out.exitCode).toBe(1);
    expect(out.lines[0]).toContain("must match");
  });

  it("errors when the cwd is not owned by a client and no --client is given", async () => {
    const home = makeHome(["subscription: one"]);
    const out = await addAccount({
      configPath: cfg(home),
      home,
      cwd: path.join(home, "elsewhere"),
      name: "two",
      makeRunner: () => fakeRunner({}),
      spawner: noopSpawner,
    });

    expect(out.exitCode).toBe(1);
    expect(out.lines[0]).toContain("not owned by a client");
  });

  it("returns exit 2 with [invalid] lines on a compile error", async () => {
    const home = makeHome(["subscription: one"]);
    fs.writeFileSync(path.join(home, "src", "clients", "beta.yaml"), "client: alpha\ndirs:\n  - ~/proj\naccounts:\n  - subscription: x\n");
    const out = await addAccount({ configPath: cfg(home), home, cwd: cwd(home), name: "two", makeRunner: () => fakeRunner({}), spawner: noopSpawner });

    expect(out.exitCode).toBe(2);
    expect(out.lines.every((l) => l.startsWith("[invalid]"))).toBe(true);
  });
});
