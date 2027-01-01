import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
test(
  "dashboard authentication and project isolation",
  { timeout: 15000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), "koda-"));
    const port = String(20000 + Math.floor(Math.random() * 20000));
    const proc = spawn(process.execPath, ["koda/server.ts"], {
      env: { KODA_REVISION: "a".repeat(40), STATE_DIR: root, PORT: port, PROJECTS: "deploy/empty.json" },
    });
    t.after(() => {
      proc.kill();
      rmSync(root, { recursive: true, force: true });
    });
    await once(proc.stdout, "data");
    const url = "http://127.0.0.1:" + port;
    const headers = {
      Authorization:
        "Bearer " + readFileSync(join(root, "access-token"), "utf8"),
    };
    assert.equal((await fetch(url + "/runs")).status, 401);
    assert.equal((await fetch(url + "/runs", { headers })).status, 200);
    assert.equal(
      (await fetch(url + "/runs/foo/ABC-1/start", { headers, method: "POST" }))
        .status,
      404
    );
    const drain = url + "/maintenance/drain";
    assert.equal((await fetch(drain, { method: "POST" })).status, 401);
    assert.equal((await fetch(drain, { headers })).status, 404);
    const pause = await (await fetch(drain, { headers, method: "POST" })).json();
    assert.equal(pause.draining, true);
    assert.ok(pause.pausedUntil > Date.now() && pause.pausedUntil <= Date.now() + 120_000);
    const status = await (await fetch(url + "/runs", { headers })).json();
    assert.equal(status.revision, "a".repeat(40));
    assert.equal(status.draining, true);
    const resume = await fetch(url + "/maintenance/resume", { headers, method: "POST" });
    assert.equal((await resume.json()).draining, false);
    assert.match(await (await fetch(url)).text(), /Delivery runs/);
  }
);
