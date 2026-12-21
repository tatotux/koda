import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  existsSync,
  writeFileSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { lab } from "../examples/demo.ts";
import { edit } from "../pilot/agent.ts";
import { jira } from "../pilot/cloud.ts";
import { expand } from "../koda/flow.ts";
function temp(t: any) {
  const dir = mkdtempSync(join(tmpdir(), "delivery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
for (const provider of ["github", "bitbucket"]) {
  test(provider + " from backlog through verified release", async (t) => {
    const f = await lab(temp(t), provider);
    t.after(f.close);
    assert.deepEqual(await jira(f.c).queue(), ["LAB-1"]);
    const result = await f.execute();
    assert.equal(result.stage, "done");
    assert.equal(readFileSync(join(f.dir, "current"), "utf8"), result.sha);
    assert.deepEqual(f.history, [
      "Backlog",
      "In Progress",
      "Ready for QA",
      "In QA",
      "Ready for Prod",
      "Done",
    ]);
    await f.execute();
    assert.equal(f.models(), 5);
  });
}
for (const [fault, expected] of Object.entries({
  plan: "Backlog",
  review: "In Progress",
  stale: "In Progress",
  test: "In QA",
  qa: "In QA",
  smoke: "Ready for Prod",
})) {
  test("stop on " + fault, async (t) => {
    const f = await lab(temp(t), "github", fault);
    t.after(f.close);
    await assert.rejects(f.execute());
    assert.equal(f.history.at(-1), expected);
    assert.ok(!existsSync(join(f.dir, "current")));
    if (fault === "smoke")
      assert.match(
        readFileSync(join(f.dir, "run.json"), "utf8"),
        /rolled back/
      );
  });
}
test("approval tied to exact commit", async (t) => {
  const f = await lab(temp(t), "github", "approval");
  t.after(f.close);
  const state = await f.execute();
  assert.equal(state.stage, "approval");
  const save = () =>
    writeFileSync(join(f.dir, "run.json"), JSON.stringify(state));
  state.approved = "wrong";
  save();
  assert.equal((await f.execute()).stage, "approval");
  state.approved = state.sha;
  save();
  assert.equal((await f.execute()).stage, "done");
});
test("prevent writes outside project sources", (t) => {
  const root = temp(t);
  symlinkSync(tmpdir(), join(root, "src"));
  for (const path of ["../a.ts", ".git/hook.ts", "src/../x.ts", "src/a.ts"])
    assert.throws(() => edit(root, [{ path, content: "" }], ["src"]));
});
import { graph } from "../koda/pipeline.ts";
import { run } from "../koda/jobs.ts";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
test("parallel checks, retry, join and replay", async () => {
  const jobs = [
    { name: "a", argv: ["a"] },
    { name: "b", argv: ["b"], retries: 1 },
    { name: "c", argv: ["c"], needs: ["a", "b"] },
  ];
  const done: any = {};
  let calls = 0;
  const execute = async (j: any) => {
    calls++;
    if (j.name === "b" && calls === 2) throw Error("retry");
    if (j.name === "c") assert.ok(done.a && done.b);
    return true;
  };
  for (let i = 0; i < 2; i++) await graph(jobs, done, execute, () => {});
  assert.equal(calls, 4);
  await assert.rejects(
    graph([{ name: "a", argv: ["a"], needs: ["a"] }], {}, execute, () => {}),
    /cycle/
  );
});
test("publish two versions and restore the first", async (t) => {
  const root = temp(t);
  const dir = join(root, "ticket");
  mkdirSync(dir);
  async function hook(mode: string, value: string) {
    writeFileSync(join(dir, "archive"), value);
    await run(dir, [
      process.execPath,
      resolve("deploy/publish.ts"),
      mode,
      "archive",
      value.repeat(40),
      createHash("sha256").update(value).digest("hex"),
    ]);
  }
  await hook("deploy", "a");
  await hook("deploy", "b");
  await hook("smoke", "b");
  await hook("rollback", "b");
  await hook("smoke", "a");
});
test("wrong Jira account stops before any transition", async (t) => {
  const f = await lab(temp(t));
  t.after(f.close);
  f.c.jiraAccountId = "wrong";
  await assert.rejects(f.execute(), /identity/);
  assert.deepEqual(f.history, ["Backlog"]);
});
test("preview teardown on QA failure", async (t) => {
  const f = await lab(temp(t), "github", "test");
  t.after(f.close);
  f.c.preview = [
    process.execPath,
    "-e",
    "console.log('https://preview.example.org')",
  ];
  f.c.teardown = [
    process.execPath,
    "-e",
    "require('fs').writeFileSync('removed','ok')",
  ];
  await assert.rejects(f.execute());
  assert.equal(readFileSync(join(f.dir, "removed"), "utf8"), "ok");
});
test("scheduled automatic release waits for its window", async (t) => {
  const f = await lab(temp(t));
  t.after(f.close);
  f.c.releaseAfter = new Date(Date.now() + 3600000).toISOString();
  const result = await f.execute();
  assert.equal(result.events.at(-1).event, "scheduled");
  assert.equal(f.history.at(-1), "Ready for Prod");
});

import { inbox, routes } from "../koda/reactions.ts";
test("Slack thread to Jira, implementation reaction to Git and release", async (t) => {
  const root = temp(t);
  const f = await lab(root);
  t.after(f.close);
  f.c.slack = {
    reactions: {
      enabled: true,
      team: "T1",
      channel: "C1",
      creators: ["U1"],
      implementers: ["U2"],
      ticket: "memo",
      implement: "hammer_and_wrench",
      issueType: "Task",
      reply: false,
    },
  };
  const queue: string[] = [];
  const receiver = inbox(
    root,
    routes([f.c]),
    (_, key, verb) => {
      assert.equal(verb, "start");
      queue.push(key);
      return true;
    },
    async (method, args) => {
      if (method === "reactions.get")
        return { message: { ts: args.timestamp, thread_ts: "1.00" } };
      return {
        messages: [
          { ts: "1.00", user: "U1", text: "Count distinct strings only." },
          {
            ts: "2.00",
            thread_ts: "1.00",
            user: "U2",
            text: "Count duplicates only once.",
          },
        ],
      };
    }
  );
  async function react(reaction: string, user: string, n: number) {
    receiver.accept(
      {
        type: "events_api",
        envelope_id: "env" + n,
        payload: {
          event_id: "Ev" + n,
          type: "event_callback",
          team_id: "T1",
          event: {
            type: "reaction_added",
            reaction,
            user,
            event_ts: n + ".00",
            item: { channel: "C1", type: "message", ts: "2.00" },
          },
        },
      },
      () => {}
    );
    await receiver.drain(assert.fail);
  }
  await react("memo", "U1", 3);
  assert.deepEqual(queue, []);
  assert.deepEqual(await jira(f.c).queue(), []);
  await react("hammer_and_wrench", "U2", 4);
  assert.deepEqual(queue, ["LAB-1"]);
  const s = await f.execute();
  assert.match(s.ticket.description, /Count duplicates only once/);
  assert.equal(s.stage, "done");
  assert.equal(f.models(), 6);
});

test("configurable source extensions", (t) => {
  const root = temp(t);
  edit(root, [{ path: "src/app.py", content: "print(1)\n" }], ["src"], ["py"]);
  assert.equal(readFileSync(join(root, "src/app.py"), "utf8"), "print(1)\n");
  assert.throws(() => edit(root, [{ path: "src/app.py", content: "" }], ["src"]));
});

test("project config placeholders come from FACTORY_ variables only", () => {
  process.env.FACTORY_MODEL = "m-1";
  process.env.SECRET_X = "hidden";
  assert.deepEqual(expand({ model: "${FACTORY_MODEL}", argv: ["a-${FACTORY_MODEL}"], n: 3 }), {
    model: "m-1",
    argv: ["a-m-1"],
    n: 3,
  });
  assert.equal(expand("${SECRET_X}"), "${SECRET_X}");
  assert.throws(() => expand("${FACTORY_MISSING_ONE}"), /FACTORY_MISSING_ONE/);
});
