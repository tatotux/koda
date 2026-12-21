import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { lab } from "../examples/demo.ts";
import { tracker } from "../pilot/tracker.ts";
import { validate } from "../koda/flow.ts";
import { inbox, routes } from "../koda/reactions.ts";

function temp(t: any) {
  const dir = mkdtempSync(join(tmpdir(), "issues-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const flow = [
  "factory:ready",
  "factory:in-progress",
  "factory:review",
  "factory:qa",
  "factory:approved",
  "factory:done",
];

test("GitHub Issues from ready label through verified release", async (t) => {
  const f = await lab(temp(t), "github", "", "github");
  t.after(f.close);
  assert.deepEqual(await tracker(f.c).queue(), ["LAB-1"]);
  const result = await f.execute();
  assert.equal(result.stage, "done");
  assert.deepEqual(f.history, flow);
  assert.equal(f.ticket.state, "closed");
  assert.deepEqual(f.ticket.assignees, ["Lab-Bot"]);
  assert.deepEqual(
    f.ticket.labels.map((l: any) => l.name),
    ["enhancement", "factory:done"]
  );
  assert.equal(f.ticket.comments.length, 11);
  assert.match(f.ticket.comments[3], /opened a pull request into `main`: fixture/);
  assert.deepEqual(await tracker(f.c).queue(), []);
  await f.execute();
  assert.equal(f.ticket.comments.length, 11);
});

test("GitHub Issues stops on a failed check", async (t) => {
  const f = await lab(temp(t), "github", "test", "github");
  t.after(f.close);
  await assert.rejects(f.execute());
  assert.equal(f.history.at(-1), "factory:qa");
  assert.equal(f.ticket.state, "open");
});

test("wrong GitHub account stops before any label change", async (t) => {
  const f = await lab(temp(t), "github", "", "github");
  t.after(f.close);
  f.c.issuesLogin = "someone-else";
  await assert.rejects(f.execute(), /identity/);
  assert.deepEqual(f.history, ["factory:ready"]);
});

test("status label removed by hand stops the run", async (t) => {
  const f = await lab(temp(t), "github", "approval", "github");
  t.after(f.close);
  const state = await f.execute();
  assert.equal(state.stage, "approval");
  state.approved = state.sha;
  writeFileSync(join(f.dir, "run.json"), JSON.stringify(state));
  f.ticket.labels = [{ name: "enhancement" }];
  await assert.rejects(f.execute(), /status changed/);
  assert.equal(f.ticket.state, "open");
});

test("closed issues and two status labels are refused", async (t) => {
  const f = await lab(temp(t), "github", "", "github");
  t.after(f.close);
  f.ticket.state = "closed";
  assert.deepEqual(await tracker(f.c).queue(), []);
  assert.equal((await tracker(f.c).issue("LAB-1")).status, "Closed");
  f.ticket.state = "open";
  f.ticket.labels.push({ name: "factory:qa" });
  await assert.rejects(tracker(f.c).issue("LAB-1"), /Several status labels/);
  await assert.rejects(tracker(f.c).issue("OTHER-1"), /Wrong project/);
});

test("GitHub Issues config validation", async (t) => {
  const f = await lab(temp(t), "github", "", "github");
  t.after(f.close);
  const live = {
    ...f.c,
    api: "https://api.github.com",
    modelUrl: "https://models.example.org/v1/chat/completions",
    remote: "https://github.com/demo/counter.git",
  };
  validate(live);
  assert.throws(() => validate({ ...live, issuesLogin: "" }), /identity/);
  assert.throws(() => validate({ ...live, tracker: "trello" }), /tracker|config/);
  assert.throws(
    () => validate({ ...live, issuesApi: "http://api.github.com" }),
    /HTTPS/
  );
  assert.throws(() => validate({ ...live, issuesRepo: "a/b/c" }), /repository/);
});

test("Slack thread to a GitHub issue", async (t) => {
  const root = temp(t);
  const f = await lab(root, "github", "", "github");
  t.after(f.close);
  f.ticket.labels = [];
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
      reply: true,
    },
  };
  const queue: string[] = [];
  const posted: string[] = [];
  const receiver = inbox(
    root,
    routes([f.c]),
    (_, key) => {
      queue.push(key);
      return true;
    },
    async (method, args) => {
      if (method === "chat.postMessage") {
        posted.push(args.text);
        return {};
      }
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
  assert.match(posted[0], /github\.com\/demo\/counter\/issues\/1/);
  assert.ok(f.ticket.labels.some((l: any) => l.name === "koda-slack"));
  assert.deepEqual(await tracker(f.c).queue(), []);
  await react("hammer_and_wrench", "U2", 4);
  assert.deepEqual(queue, ["LAB-1"]);
  const s = await f.execute();
  assert.match(s.ticket.description, /Count duplicates only once/);
  assert.equal(s.stage, "done");
});
