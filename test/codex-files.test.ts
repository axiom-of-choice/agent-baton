import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyFiles } from "../src/apply/files.js";
import type { FileOp } from "../src/compile/types.js";

const START = "# >>> laneswap (generated; edit the manifest)";
const END = "# <<< laneswap";

let tmp: string;
let file: string;
const block = (content: string): FileOp => ({ kind: "block", path: file, content });
const apply = (ops: FileOp[], check = false) => applyFiles(ops, { check, stateDir: path.join(tmp, "state") });

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-block-")));
  file = path.join(tmp, "state", "codex", "acme", "config.toml");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("block", () => {
  it("creates the file with the block and a private home", () => {
    const r = apply([block('[mcp_servers.a]\ncommand = "x"\n')]);
    expect(r.created).toEqual([file]);
    expect(fs.readFileSync(file, "utf8")).toBe(`${START}\n[mcp_servers.a]\ncommand = "x"\n${END}\n`);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it("is unchanged the second time", () => {
    apply([block("a = 1\n")]);
    expect(apply([block("a = 1\n")]).unchanged).toEqual([file]);
  });

  it("replaces the old block and keeps the text before and after, byte for byte", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const before = '[tui]\nx = "é"\n\n';
    const after = '[projects."/tmp/x"]\ntrust_level = "trusted"\n';
    fs.writeFileSync(file, `${before}${START}\nold = 1\n${END}\n${after}`);
    const r = apply([block("new = 2\n")]);
    expect(r.updated).toEqual([file]);
    expect(fs.readFileSync(file, "utf8")).toBe(`${before}${after}${START}\nnew = 2\n${END}\n`);
  });

  it("is stable after the block moved to the end", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${START}\na = 1\n${END}\n[p]\nk = 1\n`);
    apply([block("a = 1\n")]);
    expect(apply([block("a = 1\n")]).unchanged).toEqual([file]);
  });

  it("appends the block to a file that has none, adding a newline when the last line lacks one", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "[tui]\nx = 1");
    apply([block("a = 1\n")]);
    expect(fs.readFileSync(file, "utf8")).toBe(`[tui]\nx = 1\n${START}\na = 1\n${END}\n`);
  });

  it("reports a conflict on a start marker without an end marker and leaves the file", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${START}\na = 1\n`);
    const r = apply([block("b = 2\n")]);
    expect(r.conflicts).toHaveLength(1);
    expect(fs.readFileSync(file, "utf8")).toBe(`${START}\na = 1\n`);
  });

  it("writes nothing in check mode but reports the change", () => {
    const r = apply([block("a = 1\n")], true);
    expect(r.created).toEqual([file]);
    expect(fs.existsSync(path.dirname(file))).toBe(false);
  });
});
