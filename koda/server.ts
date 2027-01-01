import { createServer } from "node:http";
import {
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { listen } from "./reactions.ts";
import { deliver, expand, location, validate } from "./flow.ts";
import { tracker } from "../pilot/tracker.ts";

process.umask(0o077);
const root = resolve(process.env.STATE_DIR || "state");
mkdirSync(root, { recursive: true });
const tokenPath = join(root, "access-token");
if (!existsSync(tokenPath))
  writeFileSync(tokenPath, randomBytes(32).toString("hex"), { flag: "wx" });
const expected = Buffer.from(
  "Bearer " + readFileSync(tokenPath, "utf8").trim()
);
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const projects: any[] = expand(json(process.env.PROJECTS || "projects.json"));
for (const p of projects) validate(p);
if (new Set(projects.map((p) => p.name)).size !== projects.length)
  throw Error("Duplicate project name");
const panel = readFileSync(new URL("./index.html", import.meta.url));
function list() {
  const output: any[] = [];
  function scan(path: string, depth: number) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (
        entry.isDirectory() &&
        depth < 3 &&
        !entry.name.startsWith("checkout-") &&
        !entry.name.startsWith("lab-")
      )
        scan(file, depth + 1);
      if (entry.isFile() && entry.name === "run.json") {
        const {
          project,
          key,
          stage,
          sha,
          events,
          pr,
          error,
          review,
          verdict,
          notes,
          artifact,
          build,
          qa,
        } = json(file);
        output.push({
          project,
          key,
          stage,
          sha,
          events,
          pr: pr?.url,
          error,
          review,
          verdict,
          notes,
          digest: artifact?.digest,
          jobs: [...(build || []), ...(qa || [])].map(({ name, ms }) => ({
            name,
            ms,
          })),
        });
      }
    }
  }
  scan(root, 0);
  return output.sort((a, b) =>
    b.events.at(-1).time.localeCompare(a.events.at(-1).time)
  );
}
let active = "",
  scanning = false;
// Durable queue markers survive a restart. Stop consuming them during handoff.
// An abandoned handoff must not leave a healthy instance paused indefinitely.
let pausedUntil = 0;
const draining = () => Date.now() < pausedUntil;
let processingReactions = () => false;
const errors = new Map();
function enqueue(p: any, key: string, action: string, sha?: string) {
  const dir = location(root, p, key);
  const file = join(dir, "run.json");
  const marker = join(dir, "queued");
  if (active === p.name + "/" + key || existsSync(marker)) return false;
  mkdirSync(dir, { recursive: true });
  if (existsSync(file)) {
    const s = json(file);
    if (action === "start" || s.stage === "done") return false;
    if (
      action === "approve" &&
      p.releaseAfter &&
      Date.parse(p.releaseAfter) > Date.now()
    )
      return false;
    if (action === "approve") {
      if (s.stage !== "approval" || !sha || s.sha !== sha) return false;
      s.approved = sha;
      writeFileSync(file + ".tmp", JSON.stringify(s, null, 2));
      renameSync(file + ".tmp", file);
    } else if (action !== "retry") return false;
  } else if (action !== "start") return false;
  writeFileSync(marker, new Date().toISOString(), { flag: "wx" });
  return true;
}
function pending() {
  const tasks = [];
  for (const p of projects) {
    const dir = join(root, p.name);
    if (!existsSync(dir)) continue;
    for (const key of readdirSync(dir)) {
      const marker = join(dir, key, "queued");
      if (existsSync(marker))
        tasks.push({ p, key, marker, time: readFileSync(marker, "utf8") });
    }
  }
  return tasks.sort((a, b) => a.time.localeCompare(b.time));
}
async function work() {
  if (active || draining()) return;
  const task = pending()[0];
  if (!task) return;
  const { p, key, marker } = task;
  active = p.name + "/" + key;
  try {
    await deliver(root, p, key);
    errors.delete(active);
  } catch (e: any) {
    errors.set(active, e.message);
  } finally {
    unlinkSync(marker);
    active = "";
  }
}
async function poll() {
  if (scanning || draining()) return;
  scanning = true;
  try {
    for (const p of projects) {
      if (
        p.releaseAfter &&
        Date.parse(p.releaseAfter) <= Date.now() &&
        existsSync(join(root, p.name))
      ) {
        for (const key of readdirSync(join(root, p.name))) {
          const path = join(root, p.name, key, "run.json");
          if (
            existsSync(path) &&
            json(path).events.at(-1).event === "scheduled"
          )
            enqueue(p, key, "retry");
        }
      }
      if (!p.poll) continue;
      try {
        for (const key of await tracker(p).queue()) enqueue(p, key, "start");
        errors.delete(p.name);
      } catch (e: any) {
        errors.set(p.name, e.message);
      }
    }
  } finally {
    scanning = false;
  }
}
const server = createServer((req, res) => {
  const end = (status: number, value: any) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(value));
  };
  if (req.url === "/health") return end(200, { ok: true });
  if (req.url === "/") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    });
    return res.end(panel);
  }
  const got = Buffer.from(req.headers.authorization || "");
  if (got.length !== expected.length || !timingSafeEqual(got, expected))
    return end(401, { error: "Unauthorized" });
  try {
    if (req.method === "POST" && ["/maintenance/drain", "/maintenance/resume"].includes(req.url || "")) {
      // Require both dashboard authentication and a local connection.
      if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress || ""))
        return end(403, { error: "Local requests only" });
      if (req.url === "/maintenance/drain") {
        if (active || scanning || processingReactions() || pending().length)
          return end(409, { error: "Busy" });
        pausedUntil = Date.now() + 120_000;
      } else {
        pausedUntil = 0;
      }
      return end(200, { draining: draining(), pausedUntil });
    }
    if (req.method === "GET" && req.url === "/runs")
      return end(200, {
        active,
        draining: draining(),
        revision: /^[a-f0-9]{40}$/.test(process.env.KODA_REVISION || "")
          ? process.env.KODA_REVISION : null,
        projects: projects.map((p) => p.name),
        queue: pending().map((t) => t.p.name + "/" + t.key),
        errors: Object.fromEntries(errors),
        runs: list(),
      });
    const match = req.url?.match(
      /^\/runs\/([a-z0-9-]+)\/([A-Z0-9_-]+)\/(start|approve|retry)$/
    );
    if (req.method === "POST" && match) {
      const p = projects.find((p) => p.name === match[1]);
      if (!p) return end(404, { error: "Unknown project" });
      const accepted = enqueue(
        p,
        match[2],
        match[3],
        String(req.headers["x-commit"] || "")
      );
      return end(accepted ? 202 : 409, { accepted });
    }
    end(404, { error: "Unknown route" });
  } catch {
    end(400, { error: "Invalid request" });
  }
});
server.listen(
  Number(process.env.PORT || 8787),
  process.env.BIND || "127.0.0.1",
  () => {
    console.log("Delivery dashboard listening");
    processingReactions = listen(root, projects, enqueue, errors, draining);
    setInterval(work, 1000);
    setInterval(
      poll,
      Math.max(30, Number(process.env.POLL_SECONDS || 300)) * 1000
    );
    poll();
  }
);
