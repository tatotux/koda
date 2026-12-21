# Software Factory: operator guide

Three portable components for a single trusted operator. Node 24.11+ runs the TypeScript directly. No runtime npm packages are required.

| Component | Responsibilities |
| --- | --- |
| Pilot | Jira Cloud or GitHub Issues discovery, ticket readiness, model-driven edits, GitHub and Bitbucket Cloud PRs, independent review and QA decisions |
| Koda | Persistent delivery queue, isolated CI commands, preview lifecycle, release policy, dashboard, evidence, standalone job graphs |
| Delivery marketplace | Five reusable role skills and one operator skill with a small API client |

## Run the lab

From the repository root, run the following commands.

```sh
node --test tests/*.test.ts
node examples/demo.ts
PROJECTS=deploy/empty.json node koda/server.ts
```

Open http://127.0.0.1:8787 and paste the token from `state/access-token` locally. The lab creates an isolated bare Git remote per provider, edits a counter, adds a regression test, executes Node tests, publishes a tar archive and imports the released module for a smoke test. Jira, GitHub Issues, model responses and forge HTTP calls are fixtures. The lab runs three cases: GitHub and Bitbucket with Jira, and GitHub with GitHub Issues. Only the fixed lab runs code directly on the host. Do not substitute external repositories into the lab.

## Remote installation

Keep the app, runtime and state as sibling directories. The user service in `deploy/koda.service` expects them under `~/software-factory`. It binds to loopback and starts with zero live projects. Use a tunnel from your workstation. The Compose stack can instead publish the port on one LAN address with `FACTORY_BIND`, see "First live test with GitHub Issues".

```sh
ssh -N -L 8787:127.0.0.1:8787 user@host
```

In another terminal, copy the token directly to your local clipboard on macOS.

```sh
ssh user@host 'cat ~/software-factory/state/access-token' | pbcopy
```

Use `systemctl --user status koda.service` and `journalctl --user -u koda.service` on the server. To repeat the lab there, run the following.

```sh
cd ~/software-factory/app
export PATH="$HOME/software-factory/runtime/bin:$PATH"
STATE_DIR="$HOME/software-factory/state" node examples/demo.ts
```

For updates use `DESTINATION=user@host:software-factory/app/ ./deploy/sync.sh` from your workstation, then restart the user service. The sync uses a source allowlist and excludes local state, Git metadata and secrets. It never deletes remote files. Stop the service before changing policy or deploying code during an active run. Back up state privately. Rotate the operator token by replacing the access-token file with a random value and restarting.

## Docker Compose

The default stack provides the dashboard and fixture runtime. Choose either the host service or Compose on port 8787. Each has independent state.

```sh
docker compose up -d --build
docker compose exec koda node examples/demo.ts
docker compose exec -T koda cat state/access-token | pbcopy
```

Live execution requires a dedicated trusted Docker host with the CLI and daemon. The live overlay grants the controller access to the Docker socket, which conveys host administration privileges. Never expose the controller publicly. Job containers receive a Git archive on stdin, no socket, no controller credentials and no host bind mounts. Prefer a dedicated disposable runner VM and restrict outbound traffic. The example enables network for npm. Use pinned images and an internal dependency mirror before production.

```sh
cp projects.example.json projects.json
# Edit projects.json and create a private .env.live with the referenced secrets.
chmod 600 .env.live
export DOCKER_GID=$(stat -c %g /var/run/docker.sock)
docker compose -f compose.yaml -f compose.live.yaml up -d --build
```

To keep the secrets in another protected file, such as `~/software-factory/settings.env`, set `FACTORY_ENV_FILE` to its absolute path before `docker compose`. `deploy/compose-live.sh` also passes that file to Compose itself, so `FACTORY_BIND` in it sets the published address (`compose.yaml` defaults to `127.0.0.1`). The file holds one `NAME=value` line per secret, without quotes or `export`.

For a native service, set PROJECTS to an absolute JSON path and place the environment variables in `~/software-factory/settings.env` with mode 600. Replace /app in hook arguments with the absolute app path. The service user needs Docker access for live jobs. No Jenkins instance is required.

## Onboard a TypeScript repository

1. Start with a disposable Jira project and repository. Edit the example project name, Jira project key, exact status names and transitions, JQL, Git repository, branch and command arrays. Keep poll and autoRelease false while testing. A ticket needs a summary, a description of at least 30 characters and measurable acceptance cases.
2. Set JIRA_LOGIN to the Jira account email followed by a colon and its API token. Set jiraAccountId to the expected active account ID. Koda checks the authenticated identity before transitions. Check the account identity and project permissions before enabling writes. Set GITHUB_TOKEN to a scoped token with repository read/write and PR permissions. Never embed credentials in URLs or project JSON.
3. For Bitbucket Cloud set provider to bitbucket, api to https://api.bitbucket.org/2.0, repo to workspace/slug, remote to https://bitbucket.org/workspace/slug.git and gitSecret to BITBUCKET_TOKEN. Set apiUser to the account email and gitUser to the Git HTTPS username appropriate to the token. The adapter reads and creates PRs. It publishes the reviewed SHA by fast-forward Git push to the base branch. Keep branch protection enabled. A repository requiring PR-only merges will reject that push. Have an authorized maintainer merge the exact revision through the provider and retry the merge stage. Never grant an exception merely to pass a test.
4. Configure a chat completions endpoint supporting JSON object output and a model name. Set MODEL_TOKEN privately. The endpoint receives ticket content, selected tracked source files, diffs and test output. Use an approved endpoint and exclude sensitive source. The implementation skill writes complete source files under configured top-level roots only. The optional extensions list sets which file types the model may read and write (default: ts, tsx, js, jsx, mjs, mts). Symlinks, dot paths, deletes and manifests are excluded. Oversized inputs stop at maxContext characters. Review, QA and release use separate model requests. Model review is advisory and cannot replace required human reviews.
5. Adapt build and QA commands for your lockfile and scripts. Each check gets a fresh archive and must install its own dependencies. Images need sh, tar and timeout. The default limit is five minutes and archive/output capture is bounded at 64 MiB. Job output tails and diffs persist in run.json. Treat evidence as confidential and set your own retention policy.
6. Start one ticket from the dashboard. Enable poll for JQL discovery every 300 seconds (POLL_SECONDS). Prefer an explicit opt-in label. The queue is single-worker, FIFO and restarts from saved checkpoints. Run one controller per state directory. One ticket maps to one delivery run. Retry resumes a failed stage. A changed base, changed requirements or config mismatch requires a fresh reviewed plan. Archive the old state and reconcile the issue, PR and branch manually before restarting.
7. Approve the exact reviewed SHA in the dashboard or set autoRelease true before starting a new run. Optional releaseAfter accepts an ISO timestamp for the earliest release. GitHub uses the merge endpoint with a head SHA guard. The deployed tree must match the tested tree and current base tip. Inspect branch protections and require external checks where appropriate.

To use GitHub Issues instead of Jira, see the next section. Steps 2 and 6 then change, and everything else stays the same.

## GitHub Issues tracker

Set `"tracker": "github"` on a project to take tickets from GitHub Issues instead of Jira. The Jira fields (`jira`, `jql`, `jiraSecret`, `jiraAccountId`) are then not needed.

| Field | Meaning |
| --- | --- |
| `issuesLogin` | Required. The GitHub login the token must belong to. Koda checks it before every label change, like `jiraAccountId` for Jira. |
| `issuesRepo` | Optional `owner/name` that holds the issues. Defaults to `repo`. |
| `issuesSecret` | Optional environment variable with a token for issues. Defaults to `gitSecret`. |
| `issuesApi` | Optional API base URL. Defaults to `api` when `provider` is `github`, otherwise `https://api.github.com`. |
| `projectKey` | Prefix for run keys. Issue #12 runs as `<projectKey>-12`, on branch `delivery/<projectKey>-12`. |

Workflow states are labels. Use the label names in `states`, for example:

| State | Label |
| --- | --- |
| start | `factory:ready` |
| working | `factory:in-progress` |
| ready | `factory:review` |
| testing | `factory:qa` |
| passed | `factory:approved` |
| done | `factory:done` |

How it behaves:

- **Discovery:** with `poll` on, Koda lists open issues that carry a start label, oldest first. Adding the start label is the opt-in. Pull requests and issues labeled `koda-slack` are skipped, as with Jira.
- **Reading:** the issue title is the summary and the body is the description. Write measurable acceptance criteria in the body. It needs at least 30 characters.
- **Moving:** Koda replaces the status label in one request and keeps every other label. An issue with two status labels, or none, stops the run. To stop a run by hand, remove its status label.
- **Assigning:** when work starts the issue is assigned to the token's account.
- **Progress comments:** Koda posts one comment on the issue as each stage finishes, so anyone who opens the issue can follow the run. See "Progress comments on the issue" below.
- **Closing:** at the end Koda sets the done label and closes the issue as completed. A closed issue that still has a start label is never picked up.
- **Slack intake** works the same way and creates a GitHub issue with the start label.

GitHub creates a missing label the first time Koda sets it. Create the labels yourself first if you want colors and descriptions.

### Progress comments on the issue

Each stage that finishes adds one comment to the issue, headed with the stage and its number, for example `✅ Koda · QA (stage 6 of 11)`:

| Stage | What the comment shows |
| --- | --- |
| Plan | The plan the model wrote for the issue |
| Implement | Branch, commit, and a table of changed files with lines added and removed |
| Build | Each build job, how long it took, test counts when the output has them, and the last lines of output |
| Pull request | The pull request link |
| Code review | The model's review summary |
| QA | Test counts (for example "ran 4 tests, all passed"), each QA job, its last lines of output and the QA verdict |
| Release notes | The release notes |
| Approval | That the release waits for a person or a release window (posted once), and later that it was approved |
| Merge, Deploy | The merged commit, and that it was deployed and the smoke checks passed |
| Done | Pull request, merged commit and total time |

When a stage fails, a `❌` comment names the stage and the reason. For a failed build or QA job it names the job, gives the test counts and shows the last lines of its output. Retrying the run does not repeat comments for stages that already passed.

Before anything is posted, Koda removes the values of the secrets the project names (`gitSecret`, `modelSecret`, `issuesSecret`, `jiraSecret`, the Slack webhook), common token formats, `NAME=value` pairs whose name says secret, token or password, credentials in URLs, local paths (the run folder and home folders), private host names, IP addresses and email addresses. Model text is shown as a quote, with mentions and images neutralised. Still treat issue comments as public: keep secrets out of build and test output.

Comments are best effort: if one cannot be posted, the run goes on and `run.json` records `comment failed <stage>`. Set `"progressComments": false` on a project to post only the pull request link, as earlier versions did. Jira projects do not get progress comments yet.

The token needs access to the repository only. A fine-grained token needs Contents (read and write), Pull requests (read and write) and Issues (read and write). Metadata (read) is added automatically. A classic token needs the `repo` scope.

### First live test with GitHub Issues

`deploy/remote-setup.sh` does the steps below from your workstation over SSH. It checks Docker, Compose and git on the host, can create the sandbox repository, labels and a sample issue with the GitHub CLI, copies the committed checkout to `~/software-factory/app`, writes `projects.json`, asks for missing secrets with hidden input and stores them in `~/software-factory/settings.env` (mode 600), then starts the stack with `deploy/compose-live.sh`. It is safe to run again.

Pass `--lan` to publish the dashboard on the host's LAN address (for example `http://192.0.2.10:8787`) instead of using an SSH tunnel. The script binds that one address, not `0.0.0.0`, because Docker publishes ports around `ufw` rules. The dashboard is plain HTTP, so its token crosses the network unencrypted: use `--lan` only on a network you trust, or keep the default and use the tunnel. `--loopback` goes back to loopback only.

#### Settings file

Day-to-day settings live in `~/software-factory/settings.env` on the host, next to the secrets: `FACTORY_BIND` (the address the dashboard port is published on, default `127.0.0.1`), `FACTORY_MODEL` and `FACTORY_MODEL_URL`. The generated `projects.json` refers to the model with `${FACTORY_MODEL}` placeholders, which Koda fills from the environment at start. Only names that start with `FACTORY_` are expanded, so secrets cannot be copied into a project config.

A rerun of the script writes a setting only when you pass its option (`--model`, `--model-url`, `--lan`, `--loopback`) and keeps what is on the host otherwise. The model default is used on the first run only. To change a setting without the script, edit the line and let Compose recreate the container:

```sh
ssh user@host "sed -i 's/^FACTORY_MODEL=.*/FACTORY_MODEL=<model id>/' ~/software-factory/settings.env && ~/software-factory/app/deploy/compose-live.sh up -d"
```

A run that is in progress stops when its project settings, including the model, change.

If the dashboard times out from another machine even though the port is published, a host firewall is almost certainly dropping it. Run `~/software-factory/app/deploy/server-setup.sh --lan` on the host, and see `docs/troubleshooting.md`.

```sh
./deploy/remote-setup.sh user@host
```

Run it with `--help` for the options. To do it by hand:

1. Create a private sandbox repository and push the contents of `examples/counter` to its `main` branch.
2. Copy the `counter-issues` project from `projects.example.json` into `projects.json`. Set `issuesLogin`, `repo`, `remote`, `modelUrl` and `model`. Keep `poll` and `autoRelease` false. Its build and QA commands use plain Node, so they need no network.
3. Put `GITHUB_TOKEN` and `MODEL_TOKEN` in the protected environment file.
4. Open an issue in the sandbox with a clear title, a body with acceptance criteria and the `factory:ready` label. If it is issue #1, its run key is `ISSUE-1`.
5. Start Koda, queue `ISSUE-1` from the dashboard and watch the labels change on the issue. Approve the exact commit in the dashboard when the run waits for approval.

## Release and preview hooks

All hooks are trusted command arrays configured by the operator outside the repository. They run with PATH and LANG and receive three appended arguments, the archive path, full commit and SHA-256 digest. Make them idempotent per revision. Use narrowly scoped credentials mounted separately when required. Never source files from the checkout into a controller script.

Optional preview and teardown commands run around QA. Preview prints one HTTPS URL without credentials or query parameters. QA containers receive PREVIEW_URL. Teardown runs even on test failure. Use a TTL on the preview provider for interrupted jobs.

The bundled deploy/publish.ts atomically updates a versioned source archive channel, verifies its digest and restores the previous pointer after a failed smoke check. It does not start your application or revert the SCM merge. Replace deploy, smoke and rollback to publish an image, update a running service and verify the actual application. The ticket moves to done only after smoke succeeds. Check external side effects before retrying an interrupted deployment.

## Standalone CI and Claude

Run `node koda/pipeline.ts examples/pipeline.json /path/to/trusted/git/repo HEAD` with Docker available. Jobs declare needs, argv, image, network and optional retries (0–3). Each wave runs up to three jobs concurrently. Successes persist under state/pipelines by config and commit. Repeating the command reuses successful jobs. Jobs share the source revision only.

Add the absolute marketplace directory with `/plugin marketplace add /absolute/path/to/marketplace` and install `/plugin install delivery@delivery-tools`. Pilot reads the same skill files directly. To use the client set KODA_TOKEN_FILE to a local protected token file and KODA_URL to the tunnel URL. Run `node marketplace/plugins/delivery/bin/koda.mjs list`. Supported actions include start, retry and approve with project, ticket and, for approval, the full commit.

The authenticated API exposes GET /runs and POST /runs/{project}/{ticket}/{start|retry|approve}. Supply a bearer token and X-Commit for approvals. GET /health is public on the loopback listener.

## Scope

This is a single-host implementation. It has no distributed scheduler, graphical workflow editor, SSO, multi-user permissions, hosted model, built-in cloud preview provider, Jenkins installation or vendor-specific deployment scripts. The included tests exercise fixtures and real local Git operations. Validate the live services and isolated Docker execution in a sandbox before enabling unattended delivery.

## Optional Slack notifications

Slack is disabled by default. For a sandbox, create an incoming webhook for a dedicated test channel and store its URL privately as SLACK_WEBHOOK_URL in the native settings.env or Compose .env.live. Set slack.enabled to true for the chosen project before starting a new ticket. Restart Koda after configuration changes. Use different webhookEnv names for separate channels.

Koda posts project, issue key, stage or decision and abbreviated commit for builds, PR review, QA, approval requests, scheduled releases, merge, completion, failures and rollback. It omits descriptions, raw errors, code and credentials. Delivery is best effort. Check the event history for rejected or unavailable notifications. Slack cannot approve a release or trigger jobs. Approvals still require the dashboard or authenticated client. Tests inject a stub transport and never contact a workspace.

## Slack thread intake

Reaction intake and outgoing webhooks are independent switches. Both are off by default. The operator can use the dashboard and client to start jobs manually. The optional Slack intake has two separate actions.

| Reaction | Authorized role | Result |
| --- | --- | --- |
| 📝 `memo` | creators | Read human text in the parent and replies, ask the ticket skill for a title, scope and testable criteria, create one tracker issue and optionally reply with its link |
| 🛠️ `hammer_and_wrench` | implementers | Queue the issue associated with that thread, provided it is still in an allowed start status |

Use the parent or a reply. Wait for issue creation, inspect the ticket, then react to implement. The second action uses the current ticket description. Later Slack messages do not rewrite requirements. Neither emoji approves a release. With autoRelease enabled, starting work can lead to automatic release after checks pass. Keep it off for a sandbox.

### Connect a test workspace

1. Create an internal Slack app using deploy/slack-manifest.yaml. Install it in one sandbox workspace and invite the bot into a dedicated test channel. The manifest subscribes to reaction_added via [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/). The server needs outbound HTTPS and WebSocket access. No public inbound endpoint is needed.
2. Create an app-level token with connections:write. Put SLACK_APP_TOKEN and SLACK_BOT_TOKEN in the protected service environment. For private channels add groups:history and reinstall. If needed, SLACK_HISTORY_TOKEN overrides the token only for [conversations.replies](https://docs.slack.dev/reference/methods/conversations.replies/). Use an authorized identity in the same workspace. Remove chat:write if thread replies are disabled.
3. Set slack.reactions.team, channel, creators and implementers to IDs from the test workspace. One channel maps to one project. Set ticket and implement to two different Slack emoji names without colons. Custom names such as koda-ticket and koda-build work once created in Slack. Set issueType to a Jira issue type that accepts summary, description and labels without other mandatory fields. GitHub Issues ignores issueType.
4. Configure the tracker identity, a model endpoint authorized for the channel content, and live build prerequisites. Set slack.reactions.enabled to true, leave poll and autoRelease off, and restart Koda. Set reply to false to suppress new thread messages. Thread text goes to the model and generated content goes to the tracker. Use only channels whose members agree to this processing. Files and attachments are excluded.
5. Start with a non-sensitive test discussion. Confirm the ticket link, acceptance criteria and empty implementation queue before applying the second emoji. Check the dashboard for errors. Remove and re-add a reaction to issue a fresh event after fixing a problem. Removing a reaction does not cancel a queued job.

The receiver stores event metadata before acknowledgment and serializes processing. Thread mappings and receipts live under state/.slack. Back them up with the run state. The koda-slack label excludes these tickets from routine intake. Keep that label. A second label ties each ticket to a thread hash. If creation is uncertain, Koda searches for exactly one matching issue on a fresh ticket reaction. When no match exists, inspect the tracker and the corresponding mapping before clearing a pending creation manually. Failures never authorize another POST automatically. Thread reads stop on incomplete pagination or context overflow.
