import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { lab } from "../examples/demo.ts";
import {
  scrub,
  quote,
  testCounts,
  countsLine,
  changedFiles,
  stageComment,
} from "../koda/progress.ts";

function temp(t: any) {
  const dir = mkdtempSync(join(tmpdir(), "progress-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const heading = (body: string) => body.split("\n")[0];

test("one comment per stage, in order, posted once", async (t) => {
  const f = await lab(temp(t), "github", "", "github");
  t.after(f.close);
  await f.execute();
  assert.deepEqual(f.ticket.comments.map(heading), [
    "### ✅ Koda · Plan (stage 1 of 11)",
    "### ✅ Koda · Implement (stage 2 of 11)",
    "### ✅ Koda · Build (stage 3 of 11)",
    "### ✅ Koda · Pull request (stage 4 of 11)",
    "### ✅ Koda · Code review (stage 5 of 11)",
    "### ✅ Koda · QA (stage 6 of 11)",
    "### ✅ Koda · Release notes (stage 7 of 11)",
    "### ✅ Koda · Approval (stage 8 of 11)",
    "### ✅ Koda · Merge (stage 9 of 11)",
    "### ✅ Koda · Deploy (stage 10 of 11)",
    "### ✅ Koda · Done (stage 11 of 11)",
  ]);
  const [plan, implement, , , review, qa] = f.ticket.comments;
  assert.match(plan, /> plan fixture decision/);
  assert.match(implement, /`src\/count\.ts` \| 1 \| 1 \|/);
  assert.match(review, /> review fixture decision/);
  assert.match(qa, /QA passed: ran 2 tests, all passed\./);
  for (const body of f.ticket.comments) {
    assert.doesNotMatch(body, /fixture-only/);
    assert.doesNotMatch(body, new RegExp(f.dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  await f.execute();
  assert.equal(f.ticket.comments.length, 11);
});

test("a failed QA job explains which job and which tests", async (t) => {
  const f = await lab(temp(t), "github", "test", "github");
  t.after(f.close);
  await assert.rejects(f.execute());
  const last = f.ticket.comments.at(-1)!;
  assert.equal(heading(last), "### ❌ Koda · QA (stage 6 of 11)");
  assert.match(last, /The `unit` job failed: ran 2 tests: 1 passed, 1 failed\./);
  // The output tail shows the failing test whichever reporter node --test uses
  // (TAP prints a "# fail 1" summary last, spec prints the failures last).
  assert.match(last, /duplicates/);
  const count = f.ticket.comments.length;
  await assert.rejects(f.execute());
  // Earlier stages are not repeated; the new failure gets its own comment.
  assert.equal(f.ticket.comments.length, count + 1);
  assert.match(f.ticket.comments.at(-1)!, /QA/);
});

test("a rejected stage shows the reason", async (t) => {
  const f = await lab(temp(t), "github", "review", "github");
  t.after(f.close);
  await assert.rejects(f.execute());
  const last = f.ticket.comments.at(-1)!;
  assert.equal(heading(last), "### ❌ Koda · Code review (stage 5 of 11)");
  assert.match(last, /review rejected: review fixture decision/);
});

test("waiting for approval is announced once", async (t) => {
  const f = await lab(temp(t), "github", "approval", "github");
  t.after(f.close);
  const state = await f.execute();
  await f.execute();
  const waits = f.ticket.comments.filter((b: string) => b.startsWith("### ⏸️"));
  assert.equal(waits.length, 1);
  assert.match(waits[0], /approve commit `[0-9a-f]{7}` in the Koda dashboard/);
  const saved = JSON.parse(
    (await import("node:fs")).readFileSync(join(f.dir, "run.json"), "utf8")
  );
  saved.approved = state.sha;
  writeFileSync(join(f.dir, "run.json"), JSON.stringify(saved));
  assert.equal((await f.execute()).stage, "done");
  assert.match(
    f.ticket.comments.find((b: string) => b.startsWith("### ✅ Koda · Approval"))!,
    /A person approved commit/
  );
});

test("comments can be turned off and never stop a delivery", async (t) => {
  const off = await lab(temp(t), "github", "", "github");
  t.after(off.close);
  off.c.progressComments = false;
  await off.execute();
  assert.deepEqual(off.ticket.comments, ["Pull request opened: fixture"]);

  const broken = await lab(temp(t), "github", "", "github");
  t.after(broken.close);
  Object.freeze(broken.ticket.comments);
  const s = await broken.execute();
  assert.equal(s.stage, "done");
  assert.ok(s.events.some((e: any) => e.event === "comment failed plan"));
});

test("scrub removes secrets, private addresses and local paths", () => {
  process.env.PROGRESS_TEST_SECRET = "s3cr3t-value-123";
  const text = [
    "token s3cr3t-value-123 in output",
    "Authorization: Bearer abcdefghijklmnop",
    "ghp_abcdefghijklmnopqrstuvwxyz0123 and github_pat_11AAAAAAA0123456789_abcdef",
    "sk-abcdefghijklmnop1234",
    "GITHUB_TOKEN=abc123 MODEL_TOKEN: 'xyz'",
    "https://user:pass@example.org/repo.git",
    "https://hooks.slack.com/services/T1/B2/C3",
    "a".repeat(64),
    "ssh server@192.168.68.64:8787 and fe80:0:0:0:1:2:3:4",
    "mail euribe@example.com",
    "cat /home/eduardo/software-factory/settings.env",
    "open /var/home/eduardo/workspace and myserver.local",
    "/srv/runs/LAB-1/checkout-1/src/a.ts",
    "keep https://github.com/demo/counter/pull/2 and commit 0123456789abcdef0123456789abcdef01234567",
  ].join("\n");
  const out = scrub(text, {
    secrets: [process.env.PROGRESS_TEST_SECRET],
    paths: ["/srv/runs/LAB-1/checkout-1"],
  });
  for (const leak of [
    "s3cr3t",
    "abcdefghijklmnop",
    "ghp_",
    "github_pat_",
    "sk-",
    "abc123",
    "xyz",
    "user:pass",
    "hooks.slack.com",
    "a".repeat(64),
    "192.168",
    "fe80",
    "euribe@",
    "/home/",
    "eduardo",
    "myserver",
  ])
    assert.ok(!out.includes(leak), "leaked " + leak + "\n" + out);
  assert.match(out, /\[workdir\]\/src\/a\.ts/);
  assert.match(out, /https:\/\/github\.com\/demo\/counter\/pull\/2/);
  assert.match(out, /0123456789abcdef0123456789abcdef01234567/);
});

test("model text cannot mention people or load images", () => {
  const q = quote("Ping @octocat ![x](https://evil.example/p.png) <img src=x>");
  assert.doesNotMatch(q, /@octocat/);
  assert.match(q, /\[image removed\]/);
  assert.doesNotMatch(q, /<img/);
  assert.ok(q.split("\n").every((l) => l.startsWith("> ")));
});

test("test counts from common runners", () => {
  assert.deepEqual(testCounts("# tests 4\n# pass 4\n# fail 0\n# skipped 0\n# todo 0\n"), {
    total: 4,
    passed: 4,
    failed: 0,
    skipped: 0,
  });
  assert.deepEqual(testCounts("ℹ tests 3\nℹ pass 2\nℹ fail 1\n"), {
    total: 3,
    passed: 2,
    failed: 1,
    skipped: 0,
  });
  assert.deepEqual(testCounts("Tests:       1 failed, 2 skipped, 7 passed, 10 total"), {
    total: 10,
    passed: 7,
    failed: 1,
    skipped: 2,
  });
  assert.deepEqual(testCounts("      Tests  5 passed (5)"), {
    total: 5,
    passed: 5,
    failed: 0,
    skipped: 0,
  });
  assert.deepEqual(testCounts("===== 1 failed, 3 passed in 0.12s ====="), {
    total: 4,
    passed: 3,
    failed: 1,
    skipped: 0,
  });
  assert.equal(testCounts("built ok"), undefined);
  assert.equal(countsLine({ total: 4, passed: 4, failed: 0, skipped: 0 }), "ran 4 tests, all passed");
  assert.equal(countsLine({ total: 1, passed: 0, failed: 1, skipped: 0 }), "ran 1 test: 0 passed, 1 failed");
});

test("changed files and scheduled release wording", () => {
  assert.deepEqual(changedFiles("3\t1\tsrc/a.ts\n-\t-\tlogo.png\n"), [
    { path: "src/a.ts", added: 3, removed: 1 },
    { path: "logo.png", added: 0, removed: 0 },
  ]);
  const body = stageComment({ sha: "0123456789" }, {}, {
    stage: "approval",
    outcome: "waiting",
    extra: { until: "2027-01-05T15:00:00Z" },
  });
  assert.match(body, /release window, which opens 2027-01-05T15:00:00Z/);
  assert.doesNotMatch(body, /stage took/);
});
