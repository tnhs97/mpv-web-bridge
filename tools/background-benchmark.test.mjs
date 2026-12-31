import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { requireBackgroundHost } from "./background-benchmark.mjs";

test("benchmark preflight rejects missing, legacy and Edge hosts without executing them", () => {
  const dir = mkdtempSync(join(tmpdir(), "background-host-"));
  const exe = join(dir, "mpv-host.exe");
  const panel = process.env.MPV_BRIDGE_PANEL;
  try {
    delete process.env.MPV_BRIDGE_PANEL;
    assert.throws(() => requireBackgroundHost(dir), /skipped/);
    writeFileSync(exe, "MPV_BACKGROUND_BENCH");
    assert.throws(() => requireBackgroundHost(dir), /skipped/);
    writeFileSync(exe, "--background-benchmark-v1");
    requireBackgroundHost(dir);
    assert.throws(() => requireBackgroundHost(dir, "MPV_RENDER_BENCH"), /skipped/);
    process.env.MPV_BRIDGE_PANEL = "edge";
    assert.throws(() => requireBackgroundHost(dir), /skipped/);
  } finally {
    if (panel === undefined) delete process.env.MPV_BRIDGE_PANEL;
    else process.env.MPV_BRIDGE_PANEL = panel;
    rmSync(dir, { recursive: true });
  }
});
