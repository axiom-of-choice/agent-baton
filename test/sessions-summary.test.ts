import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { summarize } from "../src/sessions/summary.js";

const fx = (n: string) => readFileSync(new URL(`./fixtures/transcripts/${n}`, import.meta.url), "utf8");
const entry = (o: object) => JSON.stringify(o);

describe("summarize", () => {
  it("reads the creating account, first text and last timestamp from owner-switch", () => {
    const s = summarize("/r/p/bf77c56a-a44f-46c2-a23a-19c86c62ec04.jsonl", fx("owner-switch.jsonl"));
    expect(s.sessionId).toBe("bf77c56a-a44f-46c2-a23a-19c86c62ec04");
    expect(s.file).toBe("/r/p/bf77c56a-a44f-46c2-a23a-19c86c62ec04.jsonl");
    expect(s.owner).toBe("acct-A");
    expect(s.firstUserText).toBe("di HOLA");
    expect(s.cwds).toEqual(["/T/spike11"]);
    expect(s.lastCwd).toBe("/T/spike11");
    expect(s.lastTimestamp).toBe("2026-11-24T20:28:54.068Z");
  });

  it("detects a session stopped by the usage limit", () => {
    const s = summarize("/r/p/x.jsonl", fx("stopped.jsonl"));
    expect(s.stopped).not.toBeNull();
    expect(s.cwds).toEqual(["/T/a.b"]);
    expect(s.firstUserText).toBe("hi");
    expect(s.owner).toBeUndefined();
  });

  it("returns null stopped for a normal session", () => {
    expect(summarize("/r/p/x.jsonl", fx("two-turns.jsonl")).stopped).toBeNull();
  });

  it("keeps the last aiTitle", () => {
    const text = [
      entry({ type: "ai-title", aiTitle: "First" }),
      entry({ type: "ai-title", aiTitle: "Second" }),
    ].join("\n");
    expect(summarize("/r/p/x.jsonl", text).title).toBe("Second");
  });

  it("lists distinct cwds in order of appearance; lastCwd is the last line's", () => {
    const text = [
      entry({ type: "user", cwd: "/old", timestamp: "2026-01-01T00:00:00Z", message: { content: "a" } }),
      entry({ type: "user", cwd: "/new", timestamp: "2026-01-02T00:00:00Z", message: { content: "b" } }),
      entry({ type: "user", cwd: "/old", timestamp: "2026-01-01T12:00:00Z", message: { content: "c" } }),
    ].join("\n");
    const s = summarize("/r/p/x.jsonl", text);
    expect(s.cwds).toEqual(["/old", "/new"]);
    expect(s.lastCwd).toBe("/old");
    expect(s.lastTimestamp).toBe("2026-01-02T00:00:00Z");
  });

  it("skips meta and tool-result user entries and truncates to 80 chars", () => {
    const text = [
      entry({ type: "user", isMeta: true, message: { content: "meta" } }),
      entry({ type: "user", message: { content: [{ type: "tool_result", content: "x" }] } }),
      entry({ type: "user", message: { content: [{ type: "text", text: "y".repeat(100) }] } }),
    ].join("\n");
    expect(summarize("/r/p/x.jsonl", text).firstUserText).toBe("y".repeat(80));
  });

  it("ignores lines that are not JSON", () => {
    const s = summarize("/r/p/x.jsonl", `not json\n${entry({ type: "ai-title", aiTitle: "T" })}\n{broken`);
    expect(s.title).toBe("T");
  });

  it("handles an empty file", () => {
    expect(summarize("/r/p/empty.jsonl", "")).toEqual({
      sessionId: "empty",
      file: "/r/p/empty.jsonl",
      cwds: [],
      lastCwd: undefined,
      title: undefined,
      firstUserText: undefined,
      lastTimestamp: undefined,
      owner: undefined,
      stopped: null,
    });
  });

  it("skips user messages that start with markup when choosing firstUserText", () => {
    const user = (text: string) => entry({ type: "user", timestamp: "2026-11-24T10:00:00Z", message: { content: text } });
    const text = [
      user("<command-message>init</command-message>"),
      user("<task-notification>done</task-notification>"),
      user("<local-command-stdout>x</local-command-stdout>"),
      user("fix the login"),
    ].join("\n");
    expect(summarize("/r/p/x.jsonl", text).firstUserText).toBe("fix the login");
    expect(summarize("/r/p/x.jsonl", user("<command-message>init</command-message>")).firstUserText).toBeUndefined();
  });
});
