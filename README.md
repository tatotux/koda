# Koda

Koda is a small software factory, an AI-assisted delivery pipeline that takes a ticket from the backlog to a verified release, with a human approval gate before anything ships.

> **Status: early base.** The test suite and the local lab run end to end with fixtures, and a first live run with GitHub Issues, Docker and an OpenAI-compatible model endpoint has passed. Jira, Bitbucket and Slack have not been tried live yet. Run it in a sandbox first.

## How it works

For each ticket the factory runs a fixed, resumable sequence of stages:

`plan → implement → build → publish → review → qa → release → approval → merge → deploy → close`

1. **Plan:** reads the ticket from Jira or GitHub Issues, checks it is ready and asks a model for a plan.
2. **Implement:** clones the repository, asks a model for a patch limited to configured source folders and file types, and commits it on a `delivery/<KEY>` branch.
3. **Build and QA:** runs your commands in isolated, throwaway Docker containers against a Git archive of the exact commit.
4. **Review, QA verdict and release notes:** separate model calls, advisory only.
5. **Approval:** waits for an operator to approve the exact commit (or `autoRelease`).
6. **Merge, deploy, smoke, rollback:** merges the reviewed SHA, then runs your release hooks and rolls back if smoke checks fail.

Every step is checkpointed in `state/`, so a failed stage can be retried without starting over.

## Components

| Folder | What it is |
| --- | --- |
| `koda/` | Controller: queue, dashboard and API on `127.0.0.1:8787`, job runner, standalone CI graphs, optional Slack notifications and Slack reaction intake |
| `pilot/` | Integrations: Jira Cloud or GitHub Issues as the tracker, GitHub and Bitbucket Cloud pull requests, OpenAI-compatible chat completions, safe file edits |
| `marketplace/` | Role prompts (plan, implement, review, qa, release, ticket) packaged as a Claude Code plugin, plus a small CLI client |
| `deploy/` | Container image, Compose files, systemd unit, rsync helper and a reference artifact publisher |
| `examples/` | Self-contained lab with fixtures and a sample CI pipeline |
| `tests/` | Node test runner suite |

## Controller image

The production controller uses Node 24 on Alpine 3.25, Git, and Docker CLI 29.
It runs as UID 1000 and has no npm, npx or Bash. Use a job image with the
tools your pipeline needs. Controller-side hooks must use the installed
tools or a custom image. To test the runtime without exposing your host
Docker socket or credentials, run:

```sh
docker build -f deploy/Containerfile -t koda-check .
docker run --rm --network none --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges koda-check node --test 'tests/*.test.ts'
```

## Quick start

Requires Node.js 22.18+ (24 recommended) and Git. No npm packages are needed.

```sh
npm test                                   # run the test suite
npm run demo                               # run the local lab end to end
PROJECTS=deploy/empty.json npm start       # dashboard on http://127.0.0.1:8787
```

The dashboard token is written to `state/access-token` on first start.

## Configure a project

Copy `projects.example.json` to `projects.json` (ignored by Git) and set your tracker, repository, model endpoint, workflow status names, build and QA commands, and release hooks. Secrets are read from environment variables named in the config, never from the file itself.

The example has one project per tracker:

- **Jira** (`"tracker": "jira"`, the default): tickets come from a JQL query and move through Jira transitions.
- **GitHub Issues** (`"tracker": "github"`): issues with a ready label (for example `factory:ready`) are picked up, and each workflow state is a label the factory swaps as the run advances. The factory assigns the issue to the token's account, posts a comment as each stage finishes (the plan, files changed, build and test results, review, QA, release, or why a stage failed) and closes the issue when the release is done. Comments are scrubbed of secrets, local paths and IP addresses before posting. It reuses the GitHub token from `gitSecret`.

To set up a Linux host with Docker for a first GitHub Issues test over SSH, run `./deploy/remote-setup.sh user@host` from your workstation (add `--lan` to reach the dashboard on the local network without a tunnel, and `--sandbox owner/name` to use a repository of yours; the default is `<your login>/factory-sandbox`). It needs the GitHub CLI signed in on your workstation (`gh auth login`). If something fails, see `docs/troubleshooting.md`; `deploy/server-setup.sh` prepares the host side, including the firewall.

See [docs/guide.md](docs/guide.md) for the full operator guide: remote install, Docker Compose, onboarding a repository, GitHub Issues, release hooks, standalone CI and Slack.

## Roadmap

- More trackers (GitLab, Linear)
- GitLab support
- Per-language starter templates for build and QA commands
- Live validation in a sandbox environment

## License

MIT. See [LICENSE](LICENSE).

### Keep deployment settings outside the clone

Use a clean checkout and an external configuration directory readable only by
the operator. Start from projects.example.json. Set FACTORY_PROJECTS_FILE to
the absolute path of your private projects.json and FACTORY_ENV_FILE to the
absolute path of your settings.env before running deploy/compose-live.sh.
Keep the same Compose project name when upgrading to retain the state volume.
The default projects file stays compatible with existing installations.
Review changes before deploying. The live service has access to the Docker
socket and should only run on a trusted host.

### Pull-based updates on a private network

A host timer can check the protected release branch and the successful push
workflow for its exact commit without opening an inbound port. Build from a
clean Git archive and pin the image to that SHA. Keep configuration outside
the checkout. Set KODA_REVISION to the full commit ID to display it in the
authenticated runs response.

Immediately before replacing the container, send an authenticated POST to
`/maintenance/drain` from loopback inside the container. A 409 response
means work is still active or waiting. Retry on the next timer tick. A 200
response pauses consumption for up to two minutes. New queue markers and
Slack envelopes stay on the persistent volume. Keep that volume attached to
the replacement. If the rollout stops before replacement, POST to
`/maintenance/resume`. Verify the new revision and health, and keep the
previous image for rollback. Never run an untrusted pull request on a host
with Docker access.
