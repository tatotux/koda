// Selects the ticket tracker for a project: "jira" (default) or "github".
import { jira } from "./cloud.ts";
import { githubIssues } from "./issues.ts";

export function trackerName(c: any) {
  return c.tracker ?? "jira";
}
export function tracker(c: any) {
  const name = trackerName(c);
  if (name === "github") return githubIssues(c);
  if (name === "jira") {
    const board: any = jira(c);
    board.url = (key: string) => c.jira + "/browse/" + key;
    return board;
  }
  throw Error("Unknown tracker " + name);
}
