import {
  readFileSync,
  writeFileSync,
  existsSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
const [mode, tar, sha, digest] = process.argv.slice(2);
if (mode === "deploy") {
  if (createHash("sha256").update(readFileSync(tar)).digest("hex") !== digest)
    throw Error("Digest mismatch");
  writeFileSync("current.tmp", sha);
  renameSync("current.tmp", "current");
} else if (mode === "smoke") {
  if (readFileSync("current", "utf8") !== sha) throw Error("Wrong release");
  execFileSync("tar", ["-xf", tar, "src/count.ts"]);
  const { count } = await import(process.cwd() + "/src/count.ts");
  if (count(["a", "a"]) !== 1) throw Error("Smoke failed");
} else if (mode === "rollback") {
  if (existsSync("current")) unlinkSync("current");
} else throw Error("Simulated smoke failure");
