import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadLanes } from "../src/commands/lanes.js";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("loadLanes", () => {
  it('reports "clientsDir" in the config as a rename to "lanesDir"', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "laneswap-lanes-"));
    tmpDirs.push(home);
    const config = path.join(home, "config.yaml");
    fs.writeFileSync(config, "source: .\nclientsDir: clients\n");
    const loaded = loadLanes(config, home);
    expect(loaded).toMatchObject({ ok: false, kind: "config-invalid", path: config });
    expect(loaded.ok ? "" : loaded.detail).toContain('rename "clientsDir" to "lanesDir"');
  });
});
