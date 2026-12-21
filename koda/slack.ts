type Run = { project: string; key: string; sha?: string; stage: string };
const labels: Record<string, string> = {
  build: "Implementation ready for build",
  review: "Pull request ready for AI review",
  qa: "Review passed · Ready for QA",
  release: "QA passed · Ready for production",
  waiting: "Approval required in Koda",
  scheduled: "Waiting for release window",
  merge: "Release authorized",
  done: "Released · Smoke checks passed",
  failed: "Delivery stopped",
  rollback: "Deployment rolled back",
};

export async function notifySlack(
  config: { enabled?: boolean; webhookEnv?: string } | undefined,
  run: Run,
  event: string,
  send: typeof fetch = fetch
) {
  if (config?.enabled !== true || !Object.hasOwn(labels, event)) return;
  try {
    const url = new URL(
      process.env[config.webhookEnv || "SLACK_WEBHOOK_URL"] || ""
    );
    if (
      url.origin !== "https://hooks.slack.com" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/services\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/.test(
        url.pathname
      )
    )
      return "configuration error";
    const text = [
      "Koda",
      run.project,
      run.key,
      labels[event],
      event === "failed" ? run.stage : "",
      run.sha?.slice(0, 12),
    ]
      .filter(Boolean)
      .join(" · ");
    const response = await send(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(4000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        mrkdwn: false,
        unfurl_links: false,
        unfurl_media: false,
      }),
    });
    return response.ok && (await response.text()).trim() === "ok"
      ? "sent"
      : "rejected";
  } catch {
    return "unavailable";
  }
}
