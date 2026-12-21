export async function request(
  url: string,
  auth: string,
  body?: any,
  method = body === undefined ? "GET" : "POST"
) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "https:" && endpoint.hostname !== "127.0.0.1")
    throw Error("HTTPS required");
  const r = await fetch(endpoint, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(120000),
    headers: {
      Authorization: auth,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok)
    throw Error(
      method +
        " " +
        endpoint.pathname +
        " HTTP " +
        r.status +
        reason(r, text)
    );
  return text ? JSON.parse(text) : {};
}
// The short reason a provider gives for a refusal, so an operator can act on
// it. Only the JSON "message" field (cut to 200 characters) and GitHub's
// permission hint are used; the rest of the body is never copied.
function reason(r: Response, text: string) {
  let message = "";
  try {
    const m = JSON.parse(text)?.message;
    if (typeof m === "string") message = m.replace(/\s+/g, " ").slice(0, 200);
  } catch {}
  const needs = (r.headers.get("x-accepted-github-permissions") || "")
    .replace(/[^\w=,; -]/g, "")
    .slice(0, 100);
  const parts = [];
  if (message) parts.push(message);
  if (needs && (r.status === 403 || r.status === 404))
    parts.push("the token needs " + needs);
  return parts.length ? " (" + parts.join("; ") + ")" : "";
}
export function secret(name: string) {
  const value = process.env[name];
  if (!value) throw Error("Missing " + name);
  return value;
}
function flatten(node: any): string {
  if (typeof node === "string") return node;
  return (
    node?.text ??
    (node?.content ?? [])
      .map(flatten)
      .join(node?.type === "paragraph" ? "" : "\n")
  );
}
export function jira(c: any) {
  const call = (path: string, body?: any) =>
    request(
      c.jira + "/rest/api/3/" + path,
      "Basic " + Buffer.from(secret(c.jiraSecret)).toString("base64"),
      body
    );
  const issue = async (key: string) => {
    const { fields: f } = await call(
      "issue/" + key + "?fields=summary,description,status"
    );
    return {
      key,
      title: f.summary,
      description: flatten(f.description),
      status: f.status.name,
    };
  };
  const identity = async () => {
    const me = await call("myself");
    if (
      !c.jiraAccountId ||
      me.accountId !== c.jiraAccountId ||
      me.active !== true
    )
      throw Error("Unexpected Jira identity");
  };
  return {
    issue,
    async createTask(draft: any, label: string) {
      await identity();
      const lines = [
        draft.description,
        "Acceptance criteria",
        ...draft.criteria.map((x: string) => "- " + x),
      ];
      const data = await call("issue", {
        fields: {
          project: { key: c.projectKey },
          issuetype: { name: c.slack.reactions.issueType },
          summary: draft.summary,
          labels: ["koda-slack", label],
          description: {
            type: "doc",
            version: 1,
            content: lines.map((text) => ({
              type: "paragraph",
              content: [{ type: "text", text }],
            })),
          },
        },
      });
      return data.key;
    },
    async recover(label: string) {
      const data = await call("search/jql", {
        jql: 'labels = "' + label + '"',
        fields: ["labels"],
        maxResults: 2,
      });
      if (data.issues.length !== 1)
        throw Error("Check Jira before retrying creation");
      return data.issues[0].key;
    },
    async queue() {
      const keys: string[] = [];
      let nextPageToken;
      do {
        const data = await call("search/jql", {
          jql: c.jql,
          fields: ["status", "labels"],
          maxResults: 50,
          nextPageToken,
        });
        keys.push(
          ...data.issues
            .filter((i: any) => !i.fields?.labels?.includes("koda-slack"))
            .map((i: any) => i.key)
        );
        nextPageToken = data.nextPageToken;
      } while (nextPageToken);
      return keys;
    },
    async move(key: string, from: string[], to: string) {
      await identity();
      const current = (await issue(key)).status;
      if (current === to) return;
      if (!from.includes(current))
        throw Error("Unexpected Jira status " + current);
      const path = "issue/" + key + "/transitions";
      const choices = (await call(path)).transitions.filter(
        (t: any) => t.to.name === to
      );
      if (choices.length !== 1)
        throw Error("Expected one Jira transition to " + to);
      await call(path, { transition: { id: choices[0].id } });
      if ((await issue(key)).status !== to)
        throw Error("Transition unconfirmed");
    },
  };
}
export function forge(c: any) {
  const gh = c.provider === "github";
  const token = secret(c.gitSecret);
  const auth = gh
    ? "Bearer " + token
    : "Basic " + Buffer.from(c.apiUser + ":" + token).toString("base64");
  const root =
    c.api +
    (gh ? "/repos/" : "/repositories/") +
    c.repo +
    (gh ? "/pulls" : "/pullrequests");
  const call = (path: string, body?: any, method?: string) =>
    request(root + path, auth, body, method);
  const normalize = (p: any) =>
    gh
      ? {
          id: p.number,
          sha: p.head.sha,
          branch: p.head.ref,
          base: p.base.ref,
          repo: p.head.repo?.full_name,
          url: p.html_url,
          merged: p.merged,
          open: p.state === "open",
          mergeSha: p.merge_commit_sha,
        }
      : {
          id: p.id,
          sha: p.source.commit.hash,
          branch: p.source.branch.name,
          base: p.destination.branch.name,
          repo: p.source.repository.full_name,
          url: p.links.html.href,
          merged: p.state === "MERGED",
          open: p.state === "OPEN",
          mergeSha: p.merge_commit?.hash,
        };
  return {
    async open(branch: string, title: string, description: string) {
      const list = await call(
        gh
          ? "?state=open&head=" +
              encodeURIComponent(c.repo.split("/")[0] + ":" + branch)
          : "?q=" +
              encodeURIComponent(
                'source.branch.name="' + branch + '" AND state="OPEN"'
              )
      );
      const found = (gh ? list : list.values)
        .map(normalize)
        .find(
          (p: any) =>
            p.branch === branch && p.base === c.base && p.repo === c.repo
        );
      if (found) return found;
      return normalize(
        await call(
          "",
          gh
            ? { title, body: description, head: branch, base: c.base }
            : {
                title,
                description,
                source: { branch: { name: branch } },
                destination: { branch: { name: c.base } },
              }
        )
      );
    },
    async read(id: number) {
      return normalize(await call("/" + id));
    },
    async merge(id: number, sha: string) {
      if (!gh) throw Error("Use guarded fast-forward for Bitbucket");
      const result = await call(
        "/" + id + "/merge",
        { sha, merge_method: "merge" },
        "PUT"
      );
      if (!result.merged) throw Error("Merge rejected");
      return result.sha;
    },
  };
}
