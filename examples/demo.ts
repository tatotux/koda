import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  mkdirSync,
  mkdtempSync,
  cpSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { repository } from "../koda/jobs.ts";
import { deliver } from "../koda/flow.ts";

export async function lab(
  root: string,
  provider = "github",
  fault = "",
  tracker = "jira"
) {
  const gh = provider === "github";
  const issues = tracker === "github";
  const name = "demo-" + provider + (issues ? "-issues" : "");
  mkdirSync(root, { recursive: true });
  const temp = mkdtempSync(join(root, "lab-"));
  const origin = join(temp, "remote.git");
  const seed = join(temp, "seed");
  process.env.DEMO_SECRET = "fixture-only";
  const states = issues
    ? {
        start: ["factory:ready"],
        working: "factory:in-progress",
        ready: "factory:review",
        testing: "factory:qa",
        passed: "factory:approved",
        done: "factory:done",
      }
    : {
        start: ["Backlog", "To Do"],
        working: "In Progress",
        ready: "Ready for QA",
        testing: "In QA",
        passed: "Ready for Prod",
        done: "Done",
      };
  const hook = fileURLToPath(new URL("./release.ts", import.meta.url));
  const c: any = {
    name,
    provider,
    projectKey: "LAB",
    repo: "demo/counter",
    base: "main",
    remote: origin,
    states,
    roots: ["src"],
    maxContext: 50000,
    ...(issues
      ? { tracker: "github", issuesLogin: "lab-bot" }
      : { jiraAccountId: "lab", jiraSecret: "DEMO_SECRET" }),
    gitSecret: "DEMO_SECRET",
    modelSecret: "DEMO_SECRET",
    model: "fixture",
    autoRelease: fault !== "approval",
    build: [
      {
        name: "syntax",
        argv: [
          process.execPath,
          "--experimental-vm-modules",
          "-e",
          "const code = require('node:fs').readFileSync('src/count.ts','utf8'); new (require('node:vm').SourceTextModule)(require('node:module').stripTypeScriptTypes(code));",
        ],
      },
    ],
    qa: [
      { name: "unit", argv: [process.execPath, "--test", "--test-reporter=tap", "src/count.test.ts"] },
    ],
    deploy: [process.execPath, hook, "deploy"],
    smoke: [process.execPath, hook, fault === "smoke" ? "fail" : "smoke"],
    rollback: [process.execPath, hook, "rollback"],
  };
  cpSync(fileURLToPath(new URL("./counter", import.meta.url)), seed, {
    recursive: true,
  });
  const git = repository(c, seed);
  await git("init", "-b", "main");
  await git("add", ".");
  await git("commit", "-m", "Initial counter");
  await git("clone", "--bare", ".", origin);
  const remote = repository(c, origin);
  const history = [states.start[0]];
  let created: any;
  // GitHub Issues fixture: issue #1 starts with the ready label.
  const ticket: any = {
    number: 1,
    title: "Count unique strings",
    body: "Count distinct strings only. Repeated strings count once. Empty input returns zero.",
    state: "open",
    labels: [{ name: "enhancement" }, { name: states.start[0] }],
    assignees: [] as string[],
    comments: [] as string[],
  };
  const issue = () => ({
    ...ticket,
    labels: ticket.labels.map((l: any) => ({ name: l.name })),
  });
  let pull: any,
    models = 0;
  const server = createServer(async (req, res) => {
    const send = (x: any) => res.end(JSON.stringify(x));
    const url = new URL(req.url!, "http://localhost");
    const path = url.pathname;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const data = raw ? JSON.parse(raw) : {};
    try {
      if (issues && path === "/user") return send({ login: "Lab-Bot" });
      if (issues && path === "/repos/demo/counter/issues") {
        if (req.method === "POST") {
          Object.assign(ticket, {
            title: data.title,
            body: data.body,
            labels: data.labels.map((name: string) => ({ name })),
          });
          return send(issue());
        }
        const label = url.searchParams.get("labels");
        const wanted = url.searchParams.get("state");
        const match =
          (wanted === "all" || wanted === ticket.state) &&
          ticket.labels.some((l: any) => l.name === label);
        return send(match ? [issue()] : []);
      }
      if (issues && path.startsWith("/repos/demo/counter/issues/1")) {
        const rest = path.slice("/repos/demo/counter/issues/1".length);
        if (rest === "/labels") {
          ticket.labels = data.labels.map((name: string) => ({ name }));
          const status = data.labels.find((n: string) =>
            Object.values(states).flat().includes(n)
          );
          if (status) history.push(status);
          return send(ticket.labels);
        }
        if (rest === "/assignees") {
          ticket.assignees.push(...data.assignees);
          return send(issue());
        }
        if (rest === "/comments") {
          ticket.comments.push(data.body);
          return send({ id: ticket.comments.length });
        }
        if (rest === "" && req.method === "PATCH") {
          ticket.state = data.state;
          return send(issue());
        }
        if (rest === "") return send(issue());
        throw Error("Unknown issue route");
      }
      if (path.endsWith("/myself"))
        return send({ accountId: "lab", active: true });
      if (path.endsWith("/issue") && req.method === "POST") {
        created = data.fields;
        return send({ key: "LAB-1" });
      }
      if (path.endsWith("/search/jql"))
        return send({ issues: [{ key: "LAB-1", fields: created }] });
      if (path.endsWith("/transitions")) {
        if (data.transition) {
          history.push(data.transition.id);
          return send({});
        }
        return send({
          transitions: Object.values(states)
            .slice(1)
            .map((name) => ({ id: name, to: { name } })),
        });
      }
      if (path.endsWith("/issue/LAB-1"))
        return send({
          fields: {
            summary: "Count unique strings",
            description: {
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [
                    {
                      text: "Count distinct strings only. Repeated strings count once. Empty input returns zero.",
                    },
                  ],
                },
              ],
            },
            ...created,
            status: { name: history.at(-1) },
          },
        });
      if (path === "/model") {
        models++;
        const stage = data.messages[0].content
          .split("name: ")[1]
          .split("\n")[0];
        const answer: any = {
          pass: stage !== fault,
          summary: stage + " fixture decision",
        };
        if (stage === "ticket") {
          const messages = JSON.parse(data.messages[1].content).messages;
          Object.assign(answer, {
            summary: "Count unique strings",
            description: messages[0],
            criteria: messages.slice(1),
          });
        }
        if (stage === "implement")
          answer.files = [
            {
              path: "src/count.ts",
              content:
                "export function count(items:string[]) { return new Set(items).size }\n",
            },
            {
              path: "src/count.test.ts",
              content:
                readFileSync(join(seed, "src/count.test.ts"), "utf8") +
                "test('duplicates',()=>assert.equal(count(['a','a','b'])," +
                (fault === "test" ? 3 : 2) +
                "))\n",
            },
          ];
        return send({
          choices: [{ message: { content: JSON.stringify(answer) } }],
        });
      }
      if (path.endsWith("/merge")) {
        if (data.sha !== pull.head.sha) throw Error("Wrong SHA");
        await remote("update-ref", "refs/heads/main", data.sha);
        pull.merged = true;
        return send({ merged: true, sha: data.sha });
      }
      if (path.endsWith("/1")) return send(pull);
      if (req.method === "GET") return send(gh ? [] : { values: [] });
      const branch = gh ? data.head : data.source.branch.name;
      const sha =
        fault === "stale" ? "stale" : await remote("rev-parse", branch);
      const repo = { full_name: c.repo };
      pull = gh
        ? {
            number: 1,
            head: { sha, ref: branch, repo },
            base: { ref: data.base },
            state: "open",
            html_url: "fixture",
          }
        : {
            id: 1,
            source: {
              commit: { hash: sha },
              branch: { name: branch },
              repository: repo,
            },
            destination: data.destination,
            state: "OPEN",
            links: { html: { href: "fixture" } },
          };
      send(pull);
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address() as any;
  c.api = c.jira = "http://127.0.0.1:" + address.port;
  c.modelUrl = c.api + "/model";
  const dir = join(root, name, "LAB-1");
  return {
    c,
    dir,
    history,
    ticket,
    models: () => models,
    execute: () => deliver(root, c, "LAB-1", true),
    close: () => server.close(),
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(process.env.STATE_DIR || "state", "demo-" + Date.now());
  for (const [provider, tracker] of [
    ["github", "jira"],
    ["bitbucket", "jira"],
    ["github", "github"],
  ]) {
    const fixture = await lab(root, provider, "", tracker);
    try {
      const s = await fixture.execute();
      console.log(
        provider + " (" + tracker + " tracker)",
        fixture.history.join(" -> "),
        s.sha,
        s.artifact.digest,
        fixture.dir
      );
    } finally {
      fixture.close();
    }
  }
}
