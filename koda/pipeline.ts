import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  renameSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { check, run } from "./jobs.ts";

export async function graph(
  jobs: any[],
  results: Record<string, any>,
  execute: (job: any) => Promise<any>,
  save: () => void
) {
  const names = new Set(jobs.map((j) => j.name));
  if (
    !jobs.length ||
    names.size !== jobs.length ||
    jobs.some(
      (j) =>
        !/^\w[\w-]*$/.test(j.name) ||
        j.name in Object.prototype ||
        !Array.isArray(j.argv) ||
        !j.argv.length ||
        !Number.isInteger(j.retries ?? 0) ||
        (j.retries ?? 0) < 0 ||
        (j.retries ?? 0) > 3 ||
        (j.needs || []).some((n: string) => !names.has(n))
    )
  )
    throw Error("Invalid pipeline");
  const left = new Set(names);
  const waves: any[][] = [];
  while (left.size) {
    const ready = jobs.filter(
      (j) =>
        left.has(j.name) && (j.needs || []).every((n: string) => !left.has(n))
    );
    if (!ready.length) throw Error("Dependency cycle");
    waves.push(ready);
    ready.forEach((j) => left.delete(j.name));
  }
  for (const wave of waves) {
    const pending = wave.filter((j) => !Object.hasOwn(results, j.name));
    while (pending.length) {
      const completed = await Promise.allSettled(
        pending.splice(0, 3).map(async (job) => {
          for (let attempt = 0; ; attempt++) {
            try {
              results[job.name] = await execute(job);
              break;
            } catch (error) {
              if (attempt >= (job.retries ?? 0)) throw error;
            }
          }
          save();
        })
      );
      for (const r of completed) if (r.status === "rejected") throw r.reason;
    }
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [config, repo, ref = "HEAD"] = process.argv.slice(2);
  const raw = readFileSync(config, "utf8");
  const jobs = JSON.parse(raw);
  const sha = (
    await run(repo, [
      "git",
      "rev-parse",
      "--verify",
      "--end-of-options",
      ref + "^{commit}",
    ])
  )
    .toString()
    .trim();
  const id = createHash("sha256").update(raw).update(sha).digest("hex");
  const path = resolve(process.env.STATE_DIR || "state", "pipelines", id);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const file = join(path, "results.json");
  const results = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : {};
  await graph(
    jobs,
    results,
    async (job) => (await check({ jobs: [job] }, repo, sha, "jobs", false))[0],
    () => {
      writeFileSync(file + ".tmp", JSON.stringify(results, null, 2), {
        mode: 0o600,
      });
      renameSync(file + ".tmp", file);
    }
  );
  console.log(sha, file);
}
