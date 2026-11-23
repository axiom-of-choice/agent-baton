import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  noteFromStopFailure,
  pickNote,
  renderNote,
  stateDir,
} from "../plugin/baton/scripts/lib.mjs";

const payload = JSON.parse(
  readFileSync(new URL("./fixtures/hooks/stopfailure.json", import.meta.url), "utf8"),
);

describe("noteFromStopFailure", () => {
  it("maps the payload and env", () => {
    const note = noteFromStopFailure(
      payload,
      { CLAUDE_CONFIG_DIR: "/tmp/cfg" },
      "2026-11-23T10:00:00.000Z",
    );
    expect(note).toEqual({
      sessionId: "008d412d-b155-41f4-980e-3f70d0136618",
      cwd: "/tmp/exp",
      transcriptPath: "/tmp/cfg/projects/-tmp-exp/008d412d-b155-41f4-980e-3f70d0136618.jsonl",
      error: "rate_limit",
      lastMessage:
        "API Error: Request rejected (429) · This request would exceed your account's rate limit.",
      configDir: "/tmp/cfg",
      identity: null,
      at: "2026-11-23T10:00:00.000Z",
    });
  });
});

describe("pickNote", () => {
  const now = Date.parse("2026-11-23T12:00:00.000Z");
  const base = { cwd: "/tmp/exp", error: "rate_limit" };
  const notes = [
    { ...base, id: "other", cwd: "/tmp/other", at: "2026-11-23T11:59:00.000Z" },
    { ...base, id: "consumed", consumed: true, at: "2026-11-23T11:58:00.000Z" },
    { ...base, id: "old", at: "2026-11-21T12:00:00.000Z" },
    { ...base, id: "good", at: "2026-11-23T11:00:00.000Z" },
  ];

  it("picks the recent, unconsumed note for the folder", () => {
    expect(pickNote(notes, "/tmp/exp", now)?.id).toBe("good");
  });

  it("returns null when nothing matches", () => {
    expect(pickNote(notes, "/tmp/none", now)).toBeNull();
  });

  it("prefers the most recent of several", () => {
    const more = [...notes, { ...base, id: "newer", at: "2026-11-23T11:30:00.000Z" }];
    expect(pickNote(more, "/tmp/exp", now)?.id).toBe("newer");
  });
});

describe("renderNote", () => {
  const note = {
    transcriptPath: "/tmp/t.jsonl",
    error: "rate_limit",
    lastMessage: "boom",
    at: "2026-11-23T10:00:00.000Z",
  };

  it("renders exactly, with identity", () => {
    expect(renderNote({ ...note, identity: "work", configDir: "/tmp/cfg" })).toBe(
      "baton handoff: the previous session in this folder stopped at 2026-11-23T10:00:00.000Z (rate_limit) on work.\n" +
        "Its transcript is /tmp/t.jsonl. Last message: boom\n" +
        "Read that transcript if you need the earlier context before continuing.",
    );
  });

  it("falls back to configDir, then unknown account", () => {
    expect(renderNote({ ...note, identity: null, configDir: "/tmp/cfg" })).toContain("on /tmp/cfg.");
    expect(renderNote({ ...note, identity: null, configDir: null })).toContain("on unknown account.");
  });
});

describe("stateDir", () => {
  it("uses BATON_STATE_DIR when set", () => {
    expect(stateDir({ BATON_STATE_DIR: "/x" }, "/home/u")).toBe("/x");
  });
  it("defaults under home", () => {
    expect(stateDir({}, "/home/u")).toBe("/home/u/.local/state/baton");
  });
});
