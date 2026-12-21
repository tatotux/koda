import { test } from "node:test";
import assert from "node:assert/strict";
import { notifySlack } from "../koda/slack.ts";
const config = { enabled: true, webhookEnv: "KODA_TEST_HOOK" };
const run = {
  project: "sandbox",
  key: "LAB-3",
  stage: "qa",
  sha: "a".repeat(40),
  error: "private logs",
  description: "sensitive content",
};
test("Slack is opt-in and only accepts Slack webhook destinations", async () => {
  let calls = 0;
  const send = async () => {
    calls++;
    return new Response("ok");
  };
  process.env.KODA_TEST_HOOK = "https://example.org/services/A/B/C";
  assert.equal(await notifySlack(undefined, run, "failed", send), undefined);
  assert.equal(
    await notifySlack(config, run, "failed", send),
    "configuration error"
  );
  assert.equal(calls, 0);
});
test("Slack sends minimal metadata and isolates errors", async () => {
  process.env.KODA_TEST_HOOK =
    "https://hooks.slack.com/services/FAKE/FAKE/FAKE";
  let body = "";
  const result = await notifySlack(config, run, "waiting", async (_, init) => {
    body = String(init?.body);
    return new Response("ok");
  });
  assert.equal(result, "sent");
  assert.match(body, /Approval required/);
  assert.doesNotMatch(body, /private|sensitive|FAKE/);
  assert.equal(
    await notifySlack(config, run, "failed", async () => {
      throw Error("secret");
    }),
    "unavailable"
  );
  assert.equal(
    await notifySlack(
      config,
      run,
      "rollback",
      async () => new Response("error", { status: 429 })
    ),
    "rejected"
  );
});
