import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { secret } from "../pilot/cloud.ts";
export function run(
  cwd: string,
  args: string[],
  env: any = {},
  input?: Buffer,
  timeout = 300000
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), {
      cwd,
      env: { PATH: process.env.PATH, LANG: "C", ...env },
      detached: true,
    });
    const out: Buffer[] = [];
    let size = 0,
      err = "",
      reason = "";
    function stop(message: string) {
      reason = message;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
    }
    const timer = setTimeout(() => stop("timeout"), timeout);
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) stop("output limit");
      else out.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      err = (err + chunk).slice(-1500);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 || reason)
        reject(
          Object.assign(
            Error(args[0] + " failed " + (reason || code) + " " + err),
            { output: Buffer.concat(out).toString().slice(-4000) }
          )
        );
      else resolve(Buffer.concat(out));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
export function repository(c: any, cwd: string) {
  const env = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: fileURLToPath(new URL("../pilot/askpass.sh", import.meta.url)),
    FACTORY_USER: c.provider === "github" ? "x-access-token" : c.gitUser,
    FACTORY_PASSWORD: secret(c.gitSecret),
  };
  return async (...args: string[]) =>
    (
      await run(
        cwd,
        [
          "git",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "user.name=Delivery Bot",
          "-c",
          "user.email=delivery@example.invalid",
          ...args,
        ],
        env
      )
    )
      .toString()
      .trimEnd();
}
export async function check(
  c: any,
  cwd: string,
  sha: string,
  group: string,
  demo: boolean,
  preview?: string
) {
  const archive = await run(cwd, ["git", "archive", sha]);
  const results: any[] = [];
  for (const job of c[group]) {
    const started = Date.now();
    const output = await (demo
      ? run(cwd, job.argv)
      : run(
          cwd,
          [
            "docker",
            "run",
            "--rm",
            "-i",
            "--init",
            "--network",
            job.network ? "bridge" : "none",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--user",
            "1000:1000",
            "--memory=2g",
            "--cpus=2",
            "--pids-limit=256",
            "--read-only",
            "--tmpfs",
            "/tmp:rw,exec,size=1g",
            "-e",
            "HOME=/tmp",
            ...(preview ? ["-e", "PREVIEW_URL=" + preview] : []),
            "-w",
            "/tmp",
            job.image,
            "sh",
            "-ec",
            'mkdir work && cd work && tar -xf - && exec "$@"',
            "job",
            "timeout",
            String(
              Math.max(1, Math.floor((job.timeoutMs ?? 300000) / 1000) - 5)
            ),
            ...job.argv,
          ],
          {},
          archive,
          job.timeoutMs
        )
    ).catch((e: any) => {
      // Name the failed job so the ticket comment can say which one.
      e.job = job.name;
      throw e;
    });
    results.push({
      name: job.name,
      ms: Date.now() - started,
      output: output.toString().slice(-4000),
    });
  }
  return results;
}
export async function archive(cwd: string, dir: string, sha: string) {
  const data = await run(cwd, ["git", "archive", "--format=tar", sha]);
  const path = join(dir, sha + ".tar");
  writeFileSync(path, data);
  return { path, digest: createHash("sha256").update(data).digest("hex") };
}
