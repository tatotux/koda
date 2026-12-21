import { notifySlack } from "./slack.ts";
import {
  readFileSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  existsSync,
  mkdtempSync,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { forge } from "../pilot/cloud.ts";
import { tracker, trackerName } from "../pilot/tracker.ts";
import { issuesApi } from "../pilot/issues.ts";
import { decide, sourcePath, edit, editable } from "../pilot/agent.ts";
import { repository, check, archive, run } from "./jobs.ts";
import { stageComment, scrub, changedFiles, type Note } from "./progress.ts";

// Strings in the projects file may hold ${FACTORY_NAME} placeholders, filled
// from the environment, so settings such as the model live in settings.env.
// Only FACTORY_ names are allowed, so a secret cannot be copied into a config.
export function expand(value: any): any {
  if (typeof value === "string")
    return value.replace(/\$\{(FACTORY_[A-Z0-9_]+)\}/g, (_, name) => {
      const v = process.env[name];
      if (!v) throw Error("Project config needs " + name + " to be set");
      return v;
    });
  if (Array.isArray(value)) return value.map(expand);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, expand(v)])
    );
  return value;
}
export function validate(c: any, demo = false) {
  if (
    !/^[a-z][a-z0-9-]*$/.test(c.name) ||
    !["github", "bitbucket"].includes(c.provider) ||
    !/^[\w.-]+\/[\w.-]+$/.test(c.repo) ||
    !/^\w[\w./-]*$/.test(c.base) ||
    !c.roots?.length ||
    !c.build?.length ||
    !c.qa?.length ||
    !Number.isInteger(c.maxContext) ||
    (c.extensions !== undefined &&
      (!Array.isArray(c.extensions) ||
        !c.extensions.length ||
        !c.extensions.every(
          (e: any) => typeof e === "string" && /^[a-z0-9]+$/.test(e)
        ))) ||
    !c.states?.start?.length ||
    !["working", "ready", "testing", "passed", "done"].every(
      (k) => typeof c.states[k] === "string" && c.states[k]
    )
  )
    throw Error("Invalid project config");
  if ((c.preview || c.teardown) && (!c.preview?.length || !c.teardown?.length))
    throw Error("Preview needs setup and teardown");
  if (c.releaseAfter && !Number.isFinite(Date.parse(c.releaseAfter)))
    throw Error("Invalid release date");
  const github = trackerName(c) === "github";
  if (!["jira", "github"].includes(trackerName(c)))
    throw Error("Unknown tracker");
  if (github) {
    if (!/^[A-Za-z0-9-]+$/.test(c.issuesLogin ?? ""))
      throw Error("Expected GitHub identity required");
    if (c.issuesRepo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(c.issuesRepo))
      throw Error("Invalid issues repository");
  } else if (!c.jiraAccountId) throw Error("Expected Jira identity required");
  if (!demo) {
    const board = github ? issuesApi(c) : c.jira;
    for (const url of [board, c.api, c.modelUrl, c.remote]) {
      const u = new URL(url);
      if (u.protocol !== "https:" || u.username || u.password)
        throw Error("HTTPS endpoints without credentials required");
    }
    if (
      c.remote !==
      "https://" +
        (c.provider === "github" ? "github.com" : "bitbucket.org") +
        "/" +
        c.repo +
        ".git"
    )
      throw Error("Remote mismatch");
    if (!c.deploy?.length || !c.smoke?.length || !c.rollback?.length)
      throw Error("Release hooks required");
  }
}
export function location(root: string, c: any, key: string) {
  if (
    !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(key) ||
    key.split("-")[0] !== c.projectKey
  )
    throw Error("Wrong project or issue key");
  return join(root, c.name, key);
}
export async function deliver(root: string, c: any, key: string, demo = false) {
  validate(c, demo);
  const dir = location(root, c, key);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "run.json");
  const policy = createHash("sha256").update(JSON.stringify(c)).digest("hex");
  const s = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : {
        key,
        project: c.name,
        policy,
        stage: "plan",
        events: [],
        branch: "delivery/" + key,
      };
  if (s.policy !== policy) throw Error("Project settings changed during run");
  const board = tracker(c),
    pr = forge(c),
    states = c.states;
  const save = (event: string) => {
    s.events.push({
      time: new Date().toISOString(),
      event,
      stage: s.stage,
      sha: s.sha,
    });
    writeFileSync(file + ".tmp", JSON.stringify(s, null, 2), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  };
  const notify = async (event: string) => {
    const result = await notifySlack(c.slack, s, event);
    if (result) save("Slack " + event + " " + result);
  };
  const next = async (stage: string) => {
    s.stage = stage;
    save("checkpoint");
    await notify(stage);
  };
  // Progress comments on the ticket (GitHub Issues). They are best effort:
  // a comment that cannot be posted never stops a delivery.
  const progress =
    c.progressComments !== false && typeof board.comment === "function";
  s.told ??= {};
  let began = Date.now();
  const hidden = () => ({
    secrets: [
      c.gitSecret,
      c.modelSecret,
      c.issuesSecret,
      c.jiraSecret,
      c.slack?.webhookEnv || "SLACK_WEBHOOK_URL",
    ]
      .filter(Boolean)
      .map((name: string) => process.env[name] ?? ""),
    paths: [s.cwd, dir, root],
  });
  const tell = async (id: string, note: Note) => {
    if (!progress || s.told[id]) return;
    try {
      const body = scrub(
        stageComment(s, c, { took: Date.now() - began, ...note }),
        hidden()
      );
      await board.comment(key, body.slice(0, 60000));
      s.told[id] = new Date().toISOString();
      save("comment " + id);
    } catch {
      save("comment failed " + id);
    }
  };
  const verify = async () => {
    const p = await pr.read(s.pr.id);
    if (
      p.sha !== s.sha ||
      p.branch !== s.branch ||
      p.repo !== c.repo ||
      p.base !== c.base
    )
      throw Error("PR identity or revision changed");
    return p;
  };
  const live = async () => {
    if (!(await verify()).open) throw Error("PR no longer open");
    await git("fetch", "origin", c.base);
    if ((await git("rev-parse", "FETCH_HEAD")) !== s.base)
      throw Error("Base changed, replan required");
    if ((await git("rev-parse", "HEAD")) !== s.sha)
      throw Error("Checkout changed");
  };
  const git = (...args: string[]) => repository(c, s.cwd)(...args);
  const decideStage = (stage: string, extra: any) =>
    decide(c, stage, { ticket: s.ticket, plan: s.plan, ...extra });
  try {
    delete s.error;
    while (s.stage !== "done") {
      began = Date.now();
      save("start");
      const ticket = await board.issue(key);
      if (
        s.stage !== "plan" &&
        s.ticket &&
        (ticket.description !== s.ticket.description ||
          ticket.title !== s.ticket.title)
      )
        throw Error("Ticket requirements changed");
      switch (s.stage) {
        case "plan": {
          if (
            !states.start.includes(ticket.status) ||
            !ticket.title ||
            ticket.description.trim().length < 30
          )
            throw Error("Ticket is not ready");
          s.ticket = ticket;
          s.plan = (await decideStage("plan", {})).summary;
          await tell("plan", { stage: "plan" });
          await next("implement");
          break;
        }
        case "implement": {
          await board.move(key, states.start, states.working);
          s.cwd = mkdtempSync(join(dir, "checkout-"));
          await git(
            "clone",
            "--single-branch",
            "--branch",
            c.base,
            "--",
            c.remote,
            "."
          );
          s.base = await git("rev-parse", "HEAD");
          await git("switch", "-c", s.branch);
          const files = [];
          for (const path of (await git("ls-files", "-z", "--", ...c.roots))
            .split("\0")
            .filter(Boolean)) {
            if (!editable(path, c.extensions)) continue;
            files.push({
              path,
              content: readFileSync(
                sourcePath(s.cwd, path, c.roots, c.extensions),
                "utf8"
              ),
            });
          }
          const patch = await decideStage("implement", { files });
          edit(s.cwd, patch.files, c.roots, c.extensions);
          await git("add", "--", ...patch.files.map((f: any) => f.path));
          await git("diff", "--cached", "--check");
          await git("commit", "-m", key + " " + ticket.title);
          s.sha = await git("rev-parse", "HEAD");
          s.diff = await git("diff", s.base, s.sha);
          s.files = changedFiles(await git("diff", "--numstat", s.base, s.sha));
          await tell("implement:" + s.sha, { stage: "implement" });
          await next("build");
          break;
        }
        case "build":
          s.build = await check(c, s.cwd, s.sha, "build", demo);
          await tell("build:" + s.sha, { stage: "build" });
          await next("publish");
          break;
        case "publish":
          await git("push", "origin", s.sha + ":refs/heads/" + s.branch);
          s.pr = await pr.open(s.branch, key + " " + ticket.title, s.plan);
          if (progress) {
            await tell("publish:" + s.pr.url, { stage: "publish" });
            s.announced = s.pr.url;
          } else if (board.comment && s.announced !== s.pr.url) {
            await board.comment(key, "Pull request opened: " + s.pr.url);
            s.announced = s.pr.url;
          }
          await next("review");
          break;
        case "review":
          await live();
          s.review = (
            await decideStage("review", { diff: s.diff, build: s.build })
          ).summary;
          await board.move(key, [states.working], states.ready);
          await tell("review:" + s.sha, { stage: "review" });
          await next("qa");
          break;
        case "qa":
          await live();
          await board.move(key, [states.ready], states.testing);
          if (c.preview) {
            const a = await archive(s.cwd, dir, s.sha);
            const preview = (cmd: string[]) =>
              run(
                dir,
                [...cmd, a.path, s.sha, a.digest],
                {},
                undefined,
                600000
              );
            try {
              const url = new URL((await preview(c.preview)).toString().trim());
              if (
                url.protocol !== "https:" ||
                url.username ||
                url.password ||
                url.search
              )
                throw Error("Invalid preview URL");
              s.preview = url.href;
              save("preview ready");
              s.qa = await check(c, s.cwd, s.sha, "qa", demo, url.href);
            } finally {
              await preview(c.teardown);
              save("preview removed");
            }
          } else s.qa = await check(c, s.cwd, s.sha, "qa", demo);
          s.verdict = (
            await decideStage("qa", { diff: s.diff, results: s.qa })
          ).summary;
          await live();
          await board.move(key, [states.testing], states.passed);
          await tell("qa:" + s.sha, { stage: "qa" });
          await next("release");
          break;
        case "release":
          await live();
          if (ticket.status !== states.passed)
            throw Error("Release status changed");
          s.notes = (
            await decideStage("release", {
              sha: s.sha,
              review: s.review,
              qa: s.verdict,
              diff: s.diff,
            })
          ).summary;
          await tell("release:" + s.sha, { stage: "release" });
          await next("approval");
          break;
        case "approval":
          if (c.releaseAfter && !(Date.parse(c.releaseAfter) <= Date.now())) {
            await notify("scheduled");
            await tell("scheduled:" + s.sha + ":" + c.releaseAfter, {
              stage: "approval",
              outcome: "waiting",
              extra: { until: c.releaseAfter },
            });
            save("scheduled");
            return s;
          }
          if (c.autoRelease !== true && s.approved !== s.sha) {
            await notify("waiting");
            await tell("waiting:" + s.sha, {
              stage: "approval",
              outcome: "waiting",
            });
            save("waiting");
            return s;
          }
          await tell("approval:" + s.sha, { stage: "approval" });
          await next("merge");
          break;
        case "merge": {
          if (ticket.status !== states.passed)
            throw Error("Release status changed");
          const p = await verify();
          if (p.merged) s.merged = p.mergeSha;
          else {
            await live();
            if (c.provider === "github") s.merged = await pr.merge(p.id, s.sha);
            else {
              await git("push", "origin", s.sha + ":refs/heads/" + c.base);
              s.merged = s.sha;
            }
          }
          await tell("merge:" + s.merged, { stage: "merge" });
          await next("deploy");
          break;
        }
        case "deploy": {
          if (ticket.status !== states.passed)
            throw Error("Deployment status changed");
          await git("fetch", "origin", c.base);
          if (
            !s.merged ||
            (await git("rev-parse", "FETCH_HEAD")) !== s.merged ||
            (await git("rev-parse", s.merged + "^{tree}")) !==
              (await git("rev-parse", s.sha + "^{tree}"))
          )
            throw Error("Untested release tree or moved branch");
          s.artifact = await archive(s.cwd, dir, s.merged);
          save("artifact");
          const hook = (name: string) =>
            run(
              dir,
              [...c[name], s.artifact.path, s.merged, s.artifact.digest],
              {},
              undefined,
              600000
            );
          try {
            await hook("deploy");
            await hook("smoke");
          } catch (e) {
            save("deployment failed");
            await hook("rollback");
            await notify("rollback");
            save("rolled back");
            throw e;
          }
          await tell("deploy:" + s.merged, { stage: "deploy" });
          await next("close");
          break;
        }
        case "close":
          await board.move(key, [states.passed], states.done);
          await tell("close:" + s.merged, { stage: "close" });
          await next("done");
          break;
        default:
          throw Error("Unknown stage");
      }
    }
    return s;
  } catch (e: any) {
    s.error = e.message;
    const rolledBack = s.events.at(-1)?.event === "rolled back";
    await notify("failed");
    const failures = s.events.filter((x: any) => x.event === "failed").length;
    await tell("failed:" + s.stage + ":" + failures, {
      stage: s.stage,
      outcome: "failed",
      extra: {
        reason: e.message,
        job: e.job,
        output: e.output,
        rolledBack,
      },
    });
    save("failed");
    throw e;
  }
}
