import { readFileSync } from "node:fs";
const [verb = "list", project, key, sha] = process.argv.slice(2);
const url = new URL(process.env.KODA_URL || "http://127.0.0.1:8787");
if (url.hostname !== "127.0.0.1" && url.protocol !== "https:")
  throw Error("Use SSH forwarding or HTTPS");
const headers = {
  Authorization:
    "Bearer " + readFileSync(process.env.KODA_TOKEN_FILE, "utf8").trim(),
};
if (verb !== "list") {
  if (
    !["start", "approve", "retry"].includes(verb) ||
    !/^[a-z][a-z0-9-]*$/.test(project) ||
    !/^\w+-\d+$/.test(key)
  )
    throw Error("Expected start|retry|approve project KEY-123 [SHA]");
  if (verb === "approve") {
    if (!/^[a-f0-9]{40}$/.test(sha))
      throw Error("Full reviewed commit required");
    headers["X-Commit"] = sha;
  }
}
url.pathname =
  verb === "list" ? "/runs" : "/runs/" + project + "/" + key + "/" + verb;
const response = await fetch(url, {
  headers,
  method: verb === "list" ? "GET" : "POST",
  redirect: "error",
  signal: AbortSignal.timeout(10000),
});
if (!response.ok) throw Error("Koda HTTP " + response.status);
console.log(JSON.stringify(await response.json(), null, 2));
