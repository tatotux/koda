import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { inbox, processReaction, route, routes } from "../koda/reactions.ts";
import { jira } from "../pilot/cloud.ts";

function setup(t: any) {
  const root = mkdtempSync(join(tmpdir(), "reaction-"));
  const enabled = {
    enabled: true,
    team: "T1",
    channel: "C1",
    creators: ["U1"],
    implementers: ["U2"],
    ticket: "memo",
    implement: "custom-build",
    issueType: "Task",
    reply: true,
  };
  const project = {
    name: "app",
    projectKey: "LAB",
    slack: { reactions: enabled },
    jira: "https://jira.example.org",
    jiraSecret: "REACTION_FIXTURE",
    jiraAccountId: "actor",
    modelSecret: "REACTION_FIXTURE",
    modelUrl: "https://model.example.org",
    maxContext: 4000,
    states: { start: ["Backlog"] },
  };
  const projects = routes([project]);
  const previous = globalThis.fetch;
  process.env.REACTION_FIXTURE = "fake";
  t.after(() => {
    globalThis.fetch = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const calls: any[] = [];
  const jobs: string[] = [];
  const replies: any[] = [];
  let ambiguous = false;
  globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ path, body });
    if (path === "/")
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                pass: true,
                summary: "Add export",
                description: "Support exporting reports as CSV",
                criteria: ["Export includes headers"],
              }),
            },
          },
        ],
      });
    if (path.endsWith("/myself"))
      return Response.json({ accountId: "actor", active: true });
    if (path.endsWith("/issue")) {
      if (ambiguous) throw Error("connection lost");
      return Response.json({ key: "LAB-1" });
    }
    if (path.endsWith("/search/jql"))
      return Response.json({
        issues: [{ key: "LAB-1", fields: { labels: ["koda-slack"] } }],
      });
    if (path.endsWith("/LAB-1"))
      return Response.json({ fields: { status: { name: "Backlog" } } });
    throw Error("unexpected endpoint");
  };
  const api = async (method: string, args: any): Promise<any> => {
    if (method === "reactions.get")
      return { message: { ts: args.timestamp, thread_ts: "1.00" } };
    if (method === "chat.postMessage") {
      replies.push(args);
      return { ok: true };
    }
    assert.equal(args.ts, "1.00");
    return args.cursor
      ? {
          messages: [
            {
              ts: "2.00",
              thread_ts: "1.00",
              user: "U3",
              text: "include headers",
            },
          ],
        }
      : {
          messages: [
            { ts: "1.00", user: "U1", text: "export CSV" },
            { ts: "1.01", thread_ts: "1.00", bot_id: "B", text: "ignore me" },
          ],
          response_metadata: { next_cursor: "next" },
        };
  };
  const enqueue = (_: any, key: string) => {
    jobs.push(key);
    return true;
  };
  const event = (ticket: boolean, n: number) => ({
    event_id: "E" + n,
    type: "event_callback",
    team_id: "T1",
    event: {
      type: "reaction_added",
      reaction: ticket ? "memo" : "custom-build",
      event_ts: n + ".00",
      user: ticket ? "U1" : "U2",
      item: { channel: "C1", type: "message", ts: ticket ? "2.00" : "1.00" },
    },
  });
  return {
    projects,
    root,
    api,
    enqueue,
    calls,
    jobs,
    replies,
    event,
    lose: () => (ambiguous = true),
    run: (ticket: boolean, n: number) =>
      processReaction(root, projects, event(ticket, n), enqueue, api),
  };
}
test("reply reaction reads paginated thread, creates once, custom emoji starts once", async (t) => {
  const f = setup(t);
  assert.equal(await f.run(false, 3), "missing");
  assert.equal(await f.run(true, 4), "created");
  assert.equal(await f.run(true, 5), "duplicate");
  assert.deepEqual(f.jobs, []);
  assert.deepEqual(JSON.parse(f.calls[0].body.messages[1].content).messages, [
    "export CSV",
    "include headers",
  ]);
  const creates = f.calls.filter((c) => c.path.endsWith("/issue"));
  assert.equal(creates.length, 1);
  assert.match(JSON.stringify(creates[0]), /Export includes headers/);
  assert.deepEqual(await jira(f.projects[0]).queue(), []);
  assert.equal(await f.run(false, 6), "queued");
  assert.equal(await f.run(false, 7), "duplicate");
  assert.deepEqual(f.jobs, ["LAB-1"]);
  assert.ok(f.replies.every((r) => r.thread_ts === "1.00"));
});
test("wrong user, team, channel or event cannot start delivery", (t) => {
  const f = setup(t);
  for (const patch of [
    { user: "U1" },
    { item: { channel: "C2" } },
    { type: "reaction_removed" },
    { reaction: "random" },
  ]) {
    const e = f.event(false, 3);
    Object.assign(e.event, patch);
    assert.equal(route(f.projects, e), undefined);
  }
  assert.equal(
    route(f.projects, { ...f.event(true, 4), team_id: "T2" }),
    undefined
  );
  assert.throws(() => routes([...f.projects, ...f.projects]));
});
test("ack persists before processing, restart and redelivery do not duplicate", async (t) => {
  const f = setup(t);
  const make = () => inbox(f.root, f.projects, f.enqueue, f.api);
  const envelope = {
    type: "events_api",
    payload: f.event(true, 4),
    envelope_id: "abc",
  };
  const ack = (x: string) => assert.equal(JSON.parse(x).envelope_id, "abc");
  make().accept(envelope, ack);
  assert.equal(f.calls.length, 0);
  await make().drain(assert.fail);
  make().accept(envelope, ack);
  await make().drain(assert.fail);
  assert.equal(f.calls.filter((c) => c.path.endsWith("/issue")).length, 1);
});
test("uncertain Jira creation is reconciled by label without another POST", async (t) => {
  const f = setup(t);
  f.lose();
  await assert.rejects(f.run(true, 4));
  assert.equal(await f.run(true, 5), "created");
  assert.equal(f.calls.filter((c) => c.path.endsWith("/issue")).length, 1);
});
