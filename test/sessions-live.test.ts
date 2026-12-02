import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { liveSessions, pidAlive } from "../src/sessions/live.js";

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-live-")));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const put = (dir: string, name: string, body: string) => {
  fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(dir, "sessions", name), body);
};

describe("liveSessions", () => {
  it("keeps live pids, ignores dead pids and broken files", () => {
    const d = path.join(root, "a");
    put(d, "1.json", JSON.stringify({ pid: 1, sessionId: "s-live", cwd: "/x" }));
    put(d, "2.json", JSON.stringify({ pid: 2, sessionId: "s-dead", cwd: "/y" }));
    put(d, "3.json", "{not json");
    put(d, "4.json", JSON.stringify({ pid: 1 }));
    put(d, "notes.txt", "x");
    const live = liveSessions([d, path.join(root, "missing")], (pid) => pid === 1);
    expect([...live.keys()]).toEqual(["s-live"]);
    expect(live.get("s-live")).toEqual({ pid: 1, cwd: "/x" });
  });

  it("records the job id of a background session only", () => {
    const d = path.join(root, "a");
    put(d, "1.json", JSON.stringify({ pid: 1, sessionId: "s-bg", kind: "bg", jobId: "abcd1234" }));
    put(d, "2.json", JSON.stringify({ pid: 2, sessionId: "s-tty", kind: "interactive", jobId: "ffff0000" }));
    const live = liveSessions([d], () => true);
    expect(live.get("s-bg")).toEqual({ pid: 1, job: "abcd1234" });
    expect(live.get("s-tty")).toEqual({ pid: 2 });
  });

  it("reads a symlinked sessions folder once", () => {
    const a = path.join(root, "a");
    put(a, "1.json", JSON.stringify({ pid: 1, sessionId: "s1" }));
    const b = path.join(root, "b");
    fs.mkdirSync(b);
    fs.symlinkSync(path.join(a, "sessions"), path.join(b, "sessions"));
    let calls = 0;
    const live = liveSessions([a, b], () => (calls++, true));
    expect(live.size).toBe(1);
    expect(calls).toBe(1);
  });

  it("pidAlive: this process yes, an unused pid no", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(2 ** 22 + 12345)).toBe(false);
  });
});
