import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { secret } from "../pilot/cloud.ts";
import { tracker } from "../pilot/tracker.ts";
import { decide } from "../pilot/agent.ts";
import { location } from "./flow.ts";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const validTs = (s: any) => typeof s === "string" && /^\d+\.\d+$/.test(s);
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
function save(path: string, state: any) {
  writeFileSync(path + ".tmp", JSON.stringify(state), { mode: 0o600 });
  renameSync(path + ".tmp", path);
}
export function routes(projects: any[]) {
  const enabled = projects.filter((p) => p.slack?.reactions?.enabled === true);
  const seen = new Set();
  for (const p of enabled) {
    const r = p.slack.reactions;
    const id = r.team + "/" + r.channel;
    if (
      !/^T[A-Z0-9]+$/.test(r.team) ||
      !/^C[A-Z0-9]+$/.test(r.channel) ||
      seen.has(id) ||
      ![r.creators, r.implementers].every(
        (a) =>
          Array.isArray(a) &&
          a.length &&
          a.every((v) => /^[UW][A-Z0-9]+$/.test(v))
      ) ||
      ![r.ticket, r.implement].every(
        (v) => typeof v === "string" && /^[a-z0-9_+-]+$/.test(v)
      ) ||
      r.ticket === r.implement ||
      !r.issueType
    )
      throw Error("Invalid or ambiguous Slack reaction configuration");
    seen.add(id);
  }
  if (new Set(enabled.map((p) => p.slack.reactions.team)).size > 1)
    throw Error("Use one Slack workspace per controller");
  return enabled;
}
export function route(projects: any[], payload: any) {
  const e = payload?.event;
  if (
    payload?.type !== "event_callback" ||
    !payload.event_id ||
    e?.type !== "reaction_added" ||
    e.item?.type !== "message" ||
    !validTs(e.item.ts) ||
    !validTs(e.event_ts)
  )
    return;
  for (const p of projects) {
    const r = p.slack.reactions;
    if (payload.team_id !== r.team || e.item.channel !== r.channel) continue;
    if (e.reaction === r.ticket && r.creators.includes(e.user))
      return { p, action: "ticket" };
    if (e.reaction === r.implement && r.implementers.includes(e.user))
      return { p, action: "implement" };
  }
}
export async function slack(method: string, params: Record<string, string>) {
  const token =
    method === "apps.connections.open"
      ? "SLACK_APP_TOKEN"
      : method === "conversations.replies" && process.env.SLACK_HISTORY_TOKEN
      ? "SLACK_HISTORY_TOKEN"
      : "SLACK_BOT_TOKEN";
  const response = await fetch("https://slack.com/api/" + method, {
    method: "POST",
    headers: { Authorization: "Bearer " + secret(token) },
    body: new URLSearchParams(params),
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Error("Slack API unavailable");
  const data = await response.json();
  if (!data.ok) throw Error("Slack request rejected");
  return data;
}
export async function processReaction(
  root: string,
  projects: any[],
  payload: any,
  enqueue: (p: any, key: string, action: string) => boolean,
  api = slack
) {
  const match = route(projects, payload);
  if (!match) return "ignored";
  const { p, action } = match;
  const e = payload.event,
    r = p.slack.reactions;
  const channel = r.channel;
  const item = (await api("reactions.get", { channel, timestamp: e.item.ts }))
    .message;
  if (item?.ts !== e.item.ts) throw Error("Message mismatch");
  const ts = item.thread_ts || item.ts;
  if (!validTs(ts)) throw Error("Invalid parent");
  const id = hash([p.name, r.team, channel, ts].join("/"));
  const dir = join(root, ".slack", "threads");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, id + ".json");
  const label = "koda-" + id.slice(0, 32);
  const board = tracker(p);
  const state = existsSync(path) ? read(path) : {};
  async function reply(text: string) {
    if (r.reply === true)
      await api("chat.postMessage", {
        channel,
        thread_ts: ts,
        text,
        unfurl_links: "false",
        unfurl_media: "false",
      });
  }
  if (action === "implement") {
    if (!state.key || Number(e.event_ts) <= Number(state.created)) {
      await reply(
        "Create a ticket first, then add the implementation reaction."
      );
      return "missing";
    }
    if (state.started) return "duplicate";
    location(root, p, state.key);
    const ticket = await board.issue(state.key);
    if (!p.states.start.includes(ticket.status))
      throw Error("Ticket is not ready");
    if (!enqueue(p, state.key, "start")) return "duplicate";
    save(path, { ...state, started: e.event_ts, implementer: e.user });
    await reply("Implementation queued for " + state.key + ".");
    return "queued";
  }
  if (state.key) return "duplicate";
  if (state.creating) {
    state.key = await board.recover(label);
  } else {
    const messages = new Map<string, string>();
    let cursor = "";
    for (let page = 0; page < 50; page++) {
      const batch = await api("conversations.replies", {
        channel,
        ts,
        limit: "100",
        ...(cursor ? { cursor } : {}),
      });
      for (const m of batch.messages) {
        if (m.ts !== ts && m.thread_ts !== ts) throw Error("Wrong thread");
        if (!m.bot_id && !m.app_id && m.user && m.text?.trim())
          messages.set(m.ts, m.text);
      }
      cursor = batch.response_metadata?.next_cursor || "";
      if (!cursor && !batch.has_more) break;
      if (!cursor || page === 49) throw Error("Incomplete thread");
    }
    if (!messages.size) throw Error("Empty discussion");
    const draft = await decide(p, "ticket", {
      messages: [...messages.values()],
    });
    if (
      draft.summary.length > 240 ||
      typeof draft.description !== "string" ||
      !draft.description.trim() ||
      !Array.isArray(draft.criteria) ||
      !draft.criteria.length ||
      !draft.criteria.every((x: any) => typeof x === "string" && x.trim()) ||
      JSON.stringify(draft).length > 22000
    )
      throw Error("Invalid task draft");
    Object.assign(state, {
      creating: true,
      created: e.event_ts,
      creator: e.user,
      label,
    });
    save(path, state);
    state.key = await board.createTask(draft, label);
  }
  location(root, p, state.key);
  state.creating = false;
  save(path, state);
  await reply(
    "Created " +
      board.url(state.key) +
      ". Review the ticket, then add :" +
      r.implement +
      ": to this thread to start implementation."
  );
  return "created";
}

export function inbox(
  root: string,
  projects: any[],
  enqueue: (p: any, key: string, action: string) => boolean,
  api = slack
) {
  const dir = join(root, ".slack", "events");
  const pending = new Set<string>();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const path = join(dir, name);
    if (read(path).status === "pending") pending.add(path);
  }
  let busy = false;
  function accept(envelope: any, ack: (s: string) => void) {
    const x = envelope.payload;
    if (envelope.type === "events_api" && route(projects, x)) {
      const path = join(dir, hash(x.event_id) + ".json");
      if (!existsSync(path)) {
        const {
          type,
          event_id,
          team_id,
          event: { type: kind, reaction, user, item, event_ts },
        } = x;
        save(path, {
          status: "pending",
          payload: {
            type,
            event_id,
            team_id,
            event: { type: kind, reaction, user, item, event_ts },
          },
        });
        pending.add(path);
      }
    }
    if (envelope.envelope_id)
      ack(JSON.stringify({ envelope_id: envelope.envelope_id }));
  }
  async function drain(report: (message: string) => void) {
    if (busy) return;
    busy = true;
    try {
      const jobs = [...pending]
        .map((path) => ({ path, ...read(path) }))
        .filter((j) => j.status === "pending")
        .sort(
          (a, b) =>
            Number(a.payload.event.event_ts) - Number(b.payload.event.event_ts)
        );
      for (const j of jobs) {
        try {
          const status = await processReaction(
            root,
            projects,
            j.payload,
            enqueue,
            api
          );
          save(j.path, { status });
        } catch {
          save(j.path, { status: "failed", payload: j.payload });
          report(
            "Reaction failed. Inspect the thread and the tracker before reapplying. Event " +
              j.payload.event_id
          );
        }
        pending.delete(j.path);
      }
    } finally {
      busy = false;
    }
  }
  return { accept, drain, isBusy: () => busy || pending.size > 0 };
}
export function listen(
  root: string,
  projects: any[],
  enqueue: (p: any, key: string, action: string) => boolean,
  errors: Map<any, any>,
  paused = () => false
) {
  const enabled = routes(projects);
  if (!enabled.length) return () => false;
  const events = inbox(root, enabled, enqueue);
  const warn = (message: string) => errors.set("Slack reactions", message);
  setInterval(
    () => !paused() && events.drain(warn).catch(() => warn("Cannot process Slack inbox")),
    2000
  );
  async function connect() {
    try {
      const url = new URL((await slack("apps.connections.open", {})).url);
      if (url.protocol !== "wss:" || !url.hostname.endsWith(".slack.com"))
        throw Error();
      const ws = new WebSocket(url);
      const timer = setTimeout(() => ws.close(), 30000);
      ws.onopen = () => {
        clearTimeout(timer);
        errors.delete("Slack connection");
      };
      ws.onmessage = ({ data }) => {
        try {
          const envelope = JSON.parse(String(data));
          if (envelope.type === "disconnect") ws.close();
          else events.accept(envelope, (s) => ws.send(s));
        } catch {
          warn("Cannot persist Slack envelope");
          ws.close();
        }
      };
      ws.onerror = () => ws.close();
      ws.onclose = () => {
        clearTimeout(timer);
        retry();
      };
    } catch {
      retry();
    }
  }
  function retry() {
    errors.set("Slack connection", "Disconnected. Retrying in 15 seconds.");
    setTimeout(connect, 15000);
  }
  connect();
  return events.isBusy;
}
