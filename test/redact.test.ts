import { describe, expect, it } from "vitest";
import { redactSecrets } from "../src/handoff/redact.js";

const R = "[redacted]";

describe("redactSecrets", () => {
  it("redacts a whole private key block, multiline", () => {
    const text = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAfakefakefakefake",
      "abcdefghijklmnopqrstuvwxyz012345",
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");
    expect(redactSecrets(text)).toEqual({ text: `before\n${R}\nafter`, count: 1 });
  });

  it("redacts an Anthropic key", () => {
    const out = redactSecrets("key sk-ant-api03-ABCDEFGHIJKLMNOPQRSTuvwx_-yz end");
    expect(out).toEqual({ text: `key ${R} end`, count: 1 });
  });

  it("redacts OpenAI keys, with and without proj-", () => {
    const plain = `sk-${"a1B2c3D4".repeat(4)}`;
    const proj = `sk-proj-${"a1B2c3D4".repeat(4)}`;
    expect(redactSecrets(`${plain} ${proj}`)).toEqual({ text: `${R} ${R}`, count: 2 });
  });

  it("redacts an AWS access key id", () => {
    expect(redactSecrets("id AKIAABCDEFGHIJKLMNOP.")).toEqual({ text: `id ${R}.`, count: 1 });
  });

  it("redacts GitHub tokens, classic and fine-grained", () => {
    const classic = `ghp_${"aB3dE6gH9".repeat(4)}`;
    const fine = `github_pat_${"aB3dE6gH9_".repeat(6)}`;
    expect(redactSecrets(`${classic} ${fine}`)).toEqual({ text: `${R} ${R}`, count: 2 });
  });

  it("redacts a Slack token", () => {
    expect(redactSecrets("t xoxb-1234567890-abcdefghij")).toEqual({ text: `t ${R}`, count: 1 });
  });

  it("redacts credentials in a URL and keeps the rest", () => {
    expect(redactSecrets("git clone https://bob:hunter2@example.com/repo.git")).toEqual({
      text: "git clone https://[redacted]@example.com/repo.git",
      count: 1,
    });
  });

  it("redacts the value of NAME=value and NAME: value, keeping the name", () => {
    const text = "R2_SECRET_ACCESS_KEY=abc123def\nAPI_TOKEN: xyz789\nPASSWORD=hunter2";
    expect(redactSecrets(text)).toEqual({
      text: `R2_SECRET_ACCESS_KEY=${R}\nAPI_TOKEN: ${R}\nPASSWORD=${R}`,
      count: 3,
    });
  });

  it("does not count an empty or already redacted assignment value", () => {
    expect(redactSecrets(`API_KEY=\nAPI_TOKEN=${R}`)).toEqual({
      text: `API_KEY=\nAPI_TOKEN=${R}`,
      count: 0,
    });
  });

  it("counts a key once when a pattern and an assignment both match", () => {
    const key = `sk-ant-${"x".repeat(30)}`;
    expect(redactSecrets(`ANTHROPIC_API_KEY=${key}`)).toEqual({
      text: `ANTHROPIC_API_KEY=${R}`,
      count: 1,
    });
  });

  it.each([
    ["a git sha", "commit 3b18e512dba79e4c8300dd08aeb37f8e728b8dad"],
    ["a short sk- string", "use sk-123 here"],
    ["a camelCase variable", "const tokenCount = 5"],
    ["MAX_TOKENS", "MAX_TOKENS=8000"],
    ["a URL without credentials", "see https://example.com:8080/path"],
    ["lowercase prose", "password: see docs"],
  ])("leaves %s alone", (_name, text) => {
    expect(redactSecrets(text)).toEqual({ text, count: 0 });
  });
});
