// Progress comments: one readable comment on the ticket for each stage, so
// anyone who opens the issue can follow what the factory did and why.
// Everything here is plain text building. Every comment is scrubbed before it
// leaves the server, because job output and model text are untrusted.

export const stages = [
  "plan",
  "implement",
  "build",
  "publish",
  "review",
  "qa",
  "release",
  "approval",
  "merge",
  "deploy",
  "close",
];
const titles: Record<string, string> = {
  plan: "Plan",
  implement: "Implement",
  build: "Build",
  publish: "Pull request",
  review: "Code review",
  qa: "QA",
  release: "Release notes",
  approval: "Approval",
  merge: "Merge",
  deploy: "Deploy",
  close: "Done",
};
export const homepage = "https://github.com/tatotux/koda";

export type Scrub = { secrets?: string[]; paths?: string[] };

// Removes secrets, credentials, local paths, private hosts, IP addresses and
// email addresses from text that is about to be posted in public.
export function scrub(text: string, hide: Scrub = {}) {
  let out = String(text ?? "");
  for (const value of hide.secrets ?? [])
    if (value && value.length >= 6) out = out.split(value).join("[redacted]");
  const paths = (hide.paths ?? [])
    .filter((p) => p && p.length > 1)
    .sort((a, b) => b.length - a.length);
  for (const p of paths) out = out.split(p).join("[workdir]");
  return (
    out
      // Credentials inside URLs: https://user:pass@host
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(:[^\s/@]*)?@/gi, "$1[redacted]@")
      // Authorization headers.
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/gi, "$1 [redacted]")
      // Well-known token formats.
      .replace(
        /\b(gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{12,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+)/g,
        "[redacted]"
      )
      // NAME=value where the name says it is secret.
      .replace(
        /\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|WEBHOOK)[A-Za-z0-9_]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
        "$1$2[redacted]"
      )
      // Slack webhooks and long hex strings such as dashboard tokens.
      .replace(/https:\/\/hooks\.slack\.com\/\S+/g, "[redacted]")
      .replace(/\b[a-f0-9]{48,}\b/gi, "[redacted]")
      // Home folders and other server paths.
      .replace(/(?<![\w.\/:-])\/(?:home|Users|root|srv|opt|var|mnt|data)\b(?:\/[^\s'"`)\]]*)?/g, "[path]")
      .replace(/\b[A-Za-z]:\\Users\\[^\s'"`]*/g, "[path]")
      // Private host names and IP addresses.
      .replace(/\b[\w-]+(?:\.[\w-]+)*\.(?:local|lan|internal|intranet|corp|home\.arpa)\b/gi, "[host]")
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[ip]")
      .replace(/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/gi, "[ip]")
      // Email addresses.
      .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
  );
}

// Model text is shown as a quote. Mentions and images are neutralised so a
// comment can never ping people or load remote content.
export function quote(text: string, limit = 1500) {
  let t = String(text ?? "").trim();
  if (t.length > limit) t = t.slice(0, limit).trimEnd() + " …";
  t = t
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "[image removed]")
    .replace(/</g, "&lt;")
    .replace(/(^|[^\w`])@(?=[\w-])/g, "$1@\u200b");
  return t
    .split("\n")
    .map((line) => "> " + line)
    .join("\n");
}

function fence(text: string) {
  const body = String(text ?? "").replace(/```/g, "ʼʼʼ");
  return "```text\n" + body + "\n```";
}

export function lastLines(text: string, n = 15) {
  const lines = String(text ?? "").replace(/\s+$/, "").split("\n");
  return lines.slice(-n).join("\n");
}

export type Counts = {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
};

// Best effort test counts from common runners: node --test (TAP and spec),
// Jest, Vitest and pytest.
export function testCounts(output: string): Counts | undefined {
  const text = String(output ?? "");
  const num = (re: RegExp) => {
    const m = re.exec(text);
    return m ? Number(m[1]) : undefined;
  };
  const nodeTotal = num(/^\s*(?:#|ℹ)\s*tests\s+(\d+)\s*$/m);
  if (nodeTotal !== undefined) {
    const skipped =
      (num(/^\s*(?:#|ℹ)\s*skipped\s+(\d+)\s*$/m) ?? 0) +
      (num(/^\s*(?:#|ℹ)\s*todo\s+(\d+)\s*$/m) ?? 0);
    return {
      total: nodeTotal,
      passed: num(/^\s*(?:#|ℹ)\s*pass\s+(\d+)\s*$/m) ?? 0,
      failed: num(/^\s*(?:#|ℹ)\s*fail\s+(\d+)\s*$/m) ?? 0,
      skipped,
    };
  }
  const jest = /^Tests:\s+(.*?)(\d+) total/m.exec(text);
  if (jest) {
    const part = (w: string) =>
      Number(new RegExp("(\\d+) " + w).exec(jest[1])?.[1] ?? 0);
    return {
      total: Number(jest[2]),
      passed: part("passed"),
      failed: part("failed"),
      skipped: part("skipped") + part("todo"),
    };
  }
  const vitest = /^\s*Tests\s+(.*?)\((\d+)\)\s*$/m.exec(text);
  if (vitest) {
    const part = (w: string) =>
      Number(new RegExp("(\\d+) " + w).exec(vitest[1])?.[1] ?? 0);
    return {
      total: Number(vitest[2]),
      passed: part("passed"),
      failed: part("failed"),
      skipped: part("skipped") + part("todo"),
    };
  }
  const pytest = /^=+ (.*\b(?:passed|failed)\b.*) in [\d.]+s/m.exec(text);
  if (pytest) {
    const part = (w: string) =>
      Number(new RegExp("(\\d+) " + w).exec(pytest[1])?.[1] ?? 0);
    const passed = part("passed"),
      failed = part("failed"),
      skipped = part("skipped");
    return { total: passed + failed + skipped, passed, failed, skipped };
  }
  return undefined;
}

export function countsLine(c: Counts) {
  const tests = c.total === 1 ? "1 test" : c.total + " tests";
  if (!c.failed && !c.skipped && c.passed === c.total)
    return "ran " + tests + ", all passed";
  const parts = [c.passed + " passed"];
  if (c.failed) parts.push(c.failed + " failed");
  if (c.skipped) parts.push(c.skipped + " skipped");
  return "ran " + tests + ": " + parts.join(", ");
}

export function seconds(ms: number) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return "under 1 s";
  if (ms < 60000) return Math.round(ms / 1000) + " s";
  const m = Math.floor(ms / 60000),
    s = Math.round((ms % 60000) / 1000);
  return m + " min" + (s ? " " + s + " s" : "");
}

// Parses `git diff --numstat` into a list of changed files.
export function changedFiles(numstat: string) {
  return String(numstat ?? "")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [added, removed, ...rest] = line.split("\t");
      return {
        path: rest.join("\t"),
        added: added === "-" ? 0 : Number(added),
        removed: removed === "-" ? 0 : Number(removed),
      };
    });
}

function jobs(results: any[] = []) {
  const each = results.length > 1;
  const lines: string[] = [];
  const outputs: string[] = [];
  for (const r of results) {
    const counts = testCounts(r.output);
    lines.push(
      "- `" +
        r.name +
        "` passed in " +
        seconds(r.ms) +
        (counts && each ? ", " + countsLine(counts) : "")
    );
    const tail = lastLines(r.output);
    if (tail.trim())
      outputs.push("**" + r.name + "** (last lines)\n\n" + fence(tail));
  }
  if (outputs.length)
    lines.push(
      "",
      "<details><summary>Job output</summary>",
      "",
      outputs.join("\n\n"),
      "",
      "</details>"
    );
  return lines;
}

export function totalCounts(results: any[] = []): Counts | undefined {
  let found = false;
  const sum = { total: 0, passed: 0, failed: 0, skipped: 0 };
  for (const r of results) {
    const c = testCounts(r.output);
    if (!c) continue;
    found = true;
    sum.total += c.total;
    sum.passed += c.passed;
    sum.failed += c.failed;
    sum.skipped += c.skipped;
  }
  return found ? sum : undefined;
}

function short(sha?: string) {
  return sha ? "`" + sha.slice(0, 7) + "`" : "";
}

export type Note = {
  stage: string;
  outcome?: "done" | "waiting" | "failed";
  took?: number;
  extra?: any;
};

// Builds the Markdown comment for one stage of a run.
export function stageComment(s: any, c: any, note: Note) {
  const index = stages.indexOf(note.stage);
  const title = titles[note.stage] ?? note.stage;
  const icon =
    note.outcome === "failed" ? "❌" : note.outcome === "waiting" ? "⏸️" : "✅";
  const where =
    index >= 0 ? " (stage " + (index + 1) + " of " + stages.length + ")" : "";
  const head = "### " + icon + " Koda · " + title + where;
  const body: string[] = [];
  const x = note.extra ?? {};
  switch (note.outcome === "failed" ? "failed" : note.stage) {
    case "plan":
      body.push(
        "Koda picked up this issue, checked that it is ready to build, and wrote this plan:",
        "",
        quote(s.plan)
      );
      break;
    case "implement": {
      const files = s.files ?? [];
      const added = files.reduce((n: number, f: any) => n + f.added, 0);
      const removed = files.reduce((n: number, f: any) => n + f.removed, 0);
      body.push(
        "Koda wrote the change on branch `" +
          s.branch +
          "` and committed it as " +
          short(s.sha) +
          ". " +
          (files.length === 1 ? "1 file" : files.length + " files") +
          " changed, +" +
          added +
          " −" +
          removed +
          ".",
        "",
        "| File | Added | Removed |",
        "| --- | ---: | ---: |",
        ...files.map(
          (f: any) =>
            "| `" + f.path.replace(/[|`]/g, "") + "` | " + f.added + " | " + f.removed + " |"
        )
      );
      break;
    }
    case "build": {
      const counts = totalCounts(s.build);
      body.push(
        "The build checks passed" +
          (counts ? " (" + countsLine(counts) + ")" : "") +
          ".",
        "",
        ...jobs(s.build)
      );
      break;
    }
    case "publish":
      body.push(
        "Koda pushed `" +
          s.branch +
          "` and opened a pull request into `" +
          c.base +
          "`: " +
          s.pr.url
      );
      break;
    case "review":
      body.push(
        "The AI code review read the diff and the build results and approved the change:",
        "",
        quote(s.review)
      );
      break;
    case "qa": {
      const counts = totalCounts(s.qa);
      body.push(
        "QA passed" +
          (counts ? ": " + countsLine(counts) : "") +
          "." +
          (s.preview
            ? " The tests ran against a temporary preview environment, which has been removed."
            : ""),
        "",
        ...jobs(s.qa),
        "",
        "QA verdict:",
        "",
        quote(s.verdict)
      );
      break;
    }
    case "release":
      body.push("Release notes for this change:", "", quote(s.notes));
      break;
    case "approval":
      if (note.outcome === "waiting" && x.until)
        body.push(
          "The release is ready and waits for its release window, which opens " +
            new Date(x.until).toISOString().replace(".000Z", "Z") +
            "."
        );
      else if (note.outcome === "waiting")
        body.push(
          "The release is ready. A person has to approve commit " +
            short(s.sha) +
            " in the Koda dashboard before it is merged."
        );
      else
        body.push(
          c.autoRelease === true
            ? "Automatic release is on for this project, so no manual approval was needed."
            : "A person approved commit " + short(s.sha) + " for release."
        );
      break;
    case "merge":
      body.push(
        "The pull request was merged into `" +
          c.base +
          "` as " +
          short(s.merged) +
          ", the exact commit that passed QA."
      );
      break;
    case "deploy":
      body.push(
        "Commit " +
          short(s.merged) +
          " was deployed and the smoke checks passed."
      );
      break;
    case "close": {
      const first = Date.parse(s.events?.[0]?.time);
      body.push(
        "Delivered. All stages passed and this issue is closed as done.",
        "",
        "- Pull request: " + (s.pr?.url ?? ""),
        "- Merged commit: " + short(s.merged),
        ...(Number.isFinite(first)
          ? ["- Total time: " + seconds(Date.now() - first)]
          : [])
      );
      break;
    }
    case "failed": {
      const counts = x.job ? testCounts(x.output) : undefined;
      const output = lastLines(x.output ?? "", 25);
      body.push(
        "Delivery stopped at the **" + title + "** stage. Nothing after this stage ran.",
        "",
        ...(x.job
          ? [
              "The `" +
                x.job +
                "` job failed" +
                (counts ? ": " + countsLine(counts) : "") +
                ".",
              "",
            ]
          : []),
        ...(x.job && output.trim()
          ? ["Last lines of its output:", "", fence(output), ""]
          : []),
        ...(x.job && output.trim()
          ? []
          : ["Reason:", "", fence(lastLines(x.reason ?? "unknown error", 25))]),
        ...(x.rolledBack
          ? ["", "The deployment failed, so Koda rolled back to the previous release."]
          : []),
        "",
        "A person can fix the cause and run this issue again from the Koda dashboard."
      );
      break;
    }
    default:
      body.push("Stage finished.");
  }
  const footer =
    "<sub>Posted by [Koda](" +
    homepage +
    "), a software factory" +
    (note.took !== undefined && note.outcome !== "waiting"
      ? " · stage took " + seconds(note.took)
      : "") +
    (s.sha ? " · commit " + s.sha.slice(0, 7) : "") +
    "</sub>";
  return [head, "", ...body, "", footer].join("\n");
}
