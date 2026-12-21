// Atomic publication to a project-local artifact channel. Never execute source here.
import {
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  mkdirSync,
  unlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
const [mode, path, sha, digest] = process.argv.slice(2);
const root = resolve("..", "releases");
mkdirSync(root, { recursive: true });
const current = join(root, "current.json");
const previous = join(root, sha + ".previous");
const artifact = join(root, sha + ".tar");
const hash = (file: string) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
const set = (file: string, value: string | Buffer) => {
  writeFileSync(file + ".tmp", value);
  renameSync(file + ".tmp", file);
};
if (!/^[a-f0-9]{40}$/.test(sha) || hash(path) !== digest)
  throw Error("Invalid artifact");
switch (mode) {
  case "deploy":
    if (!existsSync(previous))
      set(previous, existsSync(current) ? readFileSync(current) : "");
    set(artifact, readFileSync(path));
    set(current, JSON.stringify({ sha, digest }));
    break;
  case "smoke": {
    const record = JSON.parse(readFileSync(current, "utf8"));
    if (
      record.sha !== sha ||
      record.digest !== digest ||
      hash(artifact) !== digest
    )
      throw Error("Publication mismatch");
    break;
  }
  case "rollback":
    if (
      existsSync(current) &&
      JSON.parse(readFileSync(current, "utf8")).sha === sha
    ) {
      const saved = readFileSync(previous, "utf8");
      if (saved) set(current, saved);
      else unlinkSync(current);
    }
    break;
  default:
    throw Error("Unknown operation");
}
