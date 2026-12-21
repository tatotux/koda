// GitHub Issues as the ticket tracker. Workflow states are issue labels.
import { request, secret } from "./cloud.ts";

export function issuesApi(c: any) {
  return (
    c.issuesApi || (c.provider === "github" ? c.api : "https://api.github.com")
  );
}
export function issuesRepo(c: any) {
  return c.issuesRepo || c.repo;
}
export function githubIssues(c: any) {
  const repo = issuesRepo(c);
  const states = c.states;
  const all = [
    ...states.start,
    states.working,
    states.ready,
    states.testing,
    states.passed,
    states.done,
  ];
  const call = (path: string, body?: any, method?: string) =>
    request(
      issuesApi(c) + path,
      "Bearer " + secret(c.issuesSecret || c.gitSecret),
      body,
      method
    );
  const number = (key: string) => {
    const m = /^([A-Z][A-Z0-9_]*)-([1-9]\d*)$/.exec(key);
    if (!m || m[1] !== c.projectKey) throw Error("Wrong project or issue key");
    return m[2];
  };
  const keyOf = (n: number) => c.projectKey + "-" + n;
  const path = (key: string) => "/repos/" + repo + "/issues/" + number(key);
  const names = (i: any): string[] =>
    (i.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name));
  const status = (i: any) => {
    const found = names(i).filter((n) => all.includes(n));
    if (found.length > 1) throw Error("Several status labels on issue");
    // A closed issue is never picked up, even with a start label.
    if (i.state === "closed" && states.start.includes(found[0]))
      return "Closed";
    return found[0] ?? "";
  };
  const read = async (key: string) => {
    const i = await call(path(key));
    if (i.pull_request) throw Error("Not an issue");
    return i;
  };
  const issue = async (key: string) => {
    const i = await read(key);
    return {
      key,
      title: i.title,
      description: i.body ?? "",
      status: status(i),
    };
  };
  const identity = async () => {
    const me = await call("/user");
    if (
      !c.issuesLogin ||
      String(me.login).toLowerCase() !== String(c.issuesLogin).toLowerCase()
    )
      throw Error("Unexpected GitHub identity");
    return me.login as string;
  };
  const list = async (label: string, state = "open") => {
    const found: any[] = [];
    for (let page = 1; page <= 20; page++) {
      const batch = await call(
        "/repos/" +
          repo +
          "/issues?state=" +
          state +
          "&labels=" +
          encodeURIComponent(label) +
          "&sort=created&direction=asc&per_page=100&page=" +
          page
      );
      found.push(...batch.filter((i: any) => !i.pull_request));
      if (batch.length < 100) return found;
    }
    throw Error("Too many issues to list");
  };
  return {
    issue,
    url: (key: string) =>
      "https://github.com/" + repo + "/issues/" + number(key),
    async queue() {
      const numbers = new Set<number>();
      for (const label of states.start)
        for (const i of await list(label))
          if (!names(i).includes("koda-slack")) numbers.add(i.number);
      return [...numbers].sort((a, b) => a - b).map(keyOf);
    },
    async move(key: string, from: string[], to: string) {
      const login = await identity();
      const i = await read(key);
      const current = status(i);
      if (current === to) {
        if (to !== states.done || i.state === "closed") return;
      } else {
        if (!from.includes(current))
          throw Error("Unexpected GitHub issue status " + (current || "none"));
        if (to === states.working)
          await call(path(key) + "/assignees", { assignees: [login] });
        // One request swaps the status label and keeps every other label.
        const labels = names(i).filter((n) => !all.includes(n));
        await call(path(key) + "/labels", { labels: [...labels, to] }, "PUT");
      }
      if (to === states.done)
        await call(
          path(key),
          { state: "closed", state_reason: "completed" },
          "PATCH"
        );
      if ((await issue(key)).status !== to)
        throw Error("Transition unconfirmed");
    },
    async comment(key: string, body: string) {
      await identity();
      await call(path(key) + "/comments", { body });
    },
    async createTask(draft: any, label: string) {
      await identity();
      const body = [
        draft.description,
        "",
        "Acceptance criteria",
        ...draft.criteria.map((x: string) => "- " + x),
      ].join("\n");
      const i = await call("/repos/" + repo + "/issues", {
        title: draft.summary,
        body,
        labels: ["koda-slack", label, states.start[0]],
      });
      return keyOf(i.number);
    },
    async recover(label: string) {
      const found = await list(label, "all");
      if (found.length !== 1)
        throw Error("Check GitHub issues before retrying creation");
      return keyOf(found[0].number);
    },
  };
}
