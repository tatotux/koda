#!/usr/bin/env bash
# Set up the software factory on a remote Linux host over SSH for a first live
# test with GitHub Issues. Run it on your workstation from a checkout of this
# repository. It is safe to run again: every step checks what is already there.
#
#   ./deploy/remote-setup.sh user@host [options]
#
# What it does:
#   1. Checks local tools (ssh, git, tar) and remote ones (Docker, Compose, git).
#   2. Optionally creates a private sandbox repository on GitHub with the
#      examples/counter project, the workflow labels and a sample issue (uses
#      the GitHub CLI on this workstation, and asks before creating anything).
#   3. Copies this checkout (the committed HEAD) to ~/<dir>/app on the host.
#   4. Writes ~/<dir>/app/projects.json for the sandbox (backs up a changed one).
#   5. Makes sure ~/<dir>/settings.env has MODEL_TOKEN and GITHUB_TOKEN. Missing
#      values are asked for here with hidden input and sent over SSH stdin.
#      Existing values are kept. The file is mode 600. The same file holds the
#      settings FACTORY_MODEL, FACTORY_MODEL_URL and FACTORY_BIND: an option
#      you pass (--model, --model-url, --lan) is written there, and a setting
#      you do not pass keeps its current value, so a rerun resets nothing. To
#      change one later, edit that line on the host and run
#      ~/<dir>/app/deploy/compose-live.sh up -d. No script run is needed.
#   6. Starts the stack with deploy/compose-live.sh (Docker Compose with the live
#      overlay) and waits for the health check.
#
# Secrets never appear in command lines, in projects.json or in this script.
set -euo pipefail

MODEL_DEFAULT="deepseek-v4.1-flash-free" # only for the first run
MODEL_URL_DEFAULT="https://opencode.ai/inference/openai/v1/chat/completions" # only for the first run
LABELS=(factory:ready factory:in-progress factory:review factory:qa factory:approved factory:done)

usage() {
  cat <<EOF
Usage: $0 user@host [options]

Options:
  --login NAME          GitHub login that owns the token (default: from 'gh api user')
  --sandbox OWNER/NAME  Sandbox repository (default: <login>/factory-sandbox)
  --model ID            Model ID (default: the one on the host, else $MODEL_DEFAULT)
  --model-url URL       Chat completions endpoint (default: the one on the host,
                        else $MODEL_URL_DEFAULT)
  --lan                 Publish the dashboard on the host's LAN address, so no SSH
                        tunnel is needed. Plain HTTP: use a network you trust
  --loopback            Publish the dashboard on 127.0.0.1 only (the default)
  --dir NAME            Folder under the remote home (default: software-factory)
  --project NAME        Project name in projects.json (default: sandbox)
  --replace-github-token  Ask for a new GITHUB_TOKEN even if one is set
  --no-sandbox          Skip creating the sandbox repository, labels and issue
  --no-start            Prepare everything but do not start Docker Compose
  --yes                 Answer yes to the confirmation questions
  -h, --help            Show this help
EOF
}

HOST=""
LOGIN=""
SANDBOX=""
MODEL=""
MODEL_URL=""
BIND_MODE=""
DIR="software-factory"
PROJECT="sandbox"
REPLACE_GITHUB_TOKEN=0
DO_SANDBOX=1
DO_START=1
ASSUME_YES=0

while [ $# -gt 0 ]; do
  case "$1" in
    --login) LOGIN="${2:?}"; shift 2 ;;
    --sandbox) SANDBOX="${2:?}"; shift 2 ;;
    --model) MODEL="${2:?}"; shift 2 ;;
    --model-url) MODEL_URL="${2:?}"; shift 2 ;;
    --lan) BIND_MODE=lan; shift ;;
    --loopback) BIND_MODE=loopback; shift ;;
    --dir) DIR="${2:?}"; shift 2 ;;
    --project) PROJECT="${2:?}"; shift 2 ;;
    --replace-github-token) REPLACE_GITHUB_TOKEN=1; shift ;;
    --no-sandbox) DO_SANDBOX=0; shift ;;
    --no-start) DO_START=0; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    -h | --help) usage; exit 0 ;;
    -*) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
    *)
      if [ -n "$HOST" ]; then echo "Only one host, please." >&2; exit 2; fi
      HOST="$1"; shift ;;
  esac
done

step() { printf '\n==> %s\n' "$*"; }
ok() { printf '    ok: %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
die() { printf '\nError: %s\n' "$*" >&2; exit 1; }
confirm() {
  [ "$ASSUME_YES" = 1 ] && return 0
  local answer
  read -r -p "    $1 [y/N] " answer </dev/tty || return 1
  [[ "$answer" =~ ^[Yy] ]]
}

[ -n "$HOST" ] || { usage >&2; exit 2; }
[[ "$HOST" =~ ^[A-Za-z0-9._@:-]+$ ]] || die "Host must look like user@host"
[[ "$DIR" =~ ^[A-Za-z0-9._-]+$ ]] || die "--dir must be a single folder name"
[[ "$PROJECT" =~ ^[a-z][a-z0-9-]*$ ]] || die "--project must be lowercase letters, digits and dashes"
[ -z "$MODEL" ] || [[ "$MODEL" =~ ^[A-Za-z0-9._:/-]+$ ]] || die "Invalid --model"
[ -z "$MODEL_URL" ] || [[ "$MODEL_URL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$ ]] || die "--model-url must be a plain HTTPS URL"

cd "$(dirname "$0")/.."

# 1. Local checks -------------------------------------------------------------
step "Checking this workstation"
for tool in ssh git tar; do
  command -v "$tool" >/dev/null || die "$tool is not installed here"
done
git rev-parse --verify -q HEAD >/dev/null || die "Run this from a git checkout of the software factory"
if [ ! -f koda/server.ts ] || [ ! -f compose.live.yaml ]; then
  die "This does not look like the software factory repository"
fi
ok "ssh, git and tar found; copying commit $(git rev-parse --short HEAD) ($(git rev-parse --abbrev-ref HEAD))"
if [ -n "$(git status --porcelain)" ]; then
  note "You have uncommitted changes. Only the committed HEAD is copied to the host."
fi

HAVE_GH=0
if command -v gh >/dev/null && gh auth status >/dev/null 2>&1; then HAVE_GH=1; fi
if [ -z "$LOGIN" ]; then
  [ "$HAVE_GH" = 1 ] || die "Pass --login, or install and sign in to the GitHub CLI (gh auth login)"
  LOGIN="$(gh api user --jq .login)"
fi
[[ "$LOGIN" =~ ^[A-Za-z0-9-]+$ ]] || die "Invalid GitHub login: $LOGIN"
SANDBOX="${SANDBOX:-$LOGIN/factory-sandbox}"
[[ "$SANDBOX" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || die "--sandbox must be OWNER/NAME"
ok "GitHub login $LOGIN, sandbox repository $SANDBOX"

# One SSH connection for every step, so you type the password at most once.
CONTROL_DIR="$(mktemp -d)"
SSH=(ssh -o ControlMaster=auto -o "ControlPath=$CONTROL_DIR/c" -o ControlPersist=600)
cleanup() {
  "${SSH[@]}" -O exit "$HOST" >/dev/null 2>&1 || true
  rm -rf "$CONTROL_DIR"
}
trap cleanup EXIT
remote() { "${SSH[@]}" "$HOST" "$@"; }

# 2. Remote checks ------------------------------------------------------------
step "Checking $HOST"
remote bash -s <<'EOF' || die "The host is missing something. Fix the items above and run the script again."
missing=0
if command -v docker >/dev/null; then echo "    ok: docker $(docker --version | cut -d' ' -f3 | tr -d ,)"
else echo "    missing: Docker (https://docs.docker.com/engine/install/ubuntu/)"; missing=1; fi
if docker compose version >/dev/null 2>&1; then echo "    ok: docker compose $(docker compose version --short)"
else echo "    missing: the Docker Compose plugin (package docker-compose-plugin)"; missing=1; fi
if docker info >/dev/null 2>&1; then echo "    ok: this user can use the Docker daemon"
else echo "    missing: access to the Docker daemon. Run: sudo usermod -aG docker \$USER, then log out and in"; missing=1; fi
if command -v git >/dev/null; then echo "    ok: git $(git --version | cut -d' ' -f3)"
else echo "    missing: git (sudo apt install git)"; missing=1; fi
if command -v tar >/dev/null; then echo "    ok: tar"; else echo "    missing: tar"; missing=1; fi
if command -v node >/dev/null; then echo "    ok: node $(node --version) (optional: the stack runs Node inside its container)"
else echo "    note: node is not installed; that is fine, the stack runs Node inside its container"; fi
exit $missing
EOF

# 3. Sandbox repository -------------------------------------------------------
if [ "$DO_SANDBOX" = 1 ]; then
  step "Sandbox repository $SANDBOX on GitHub"
  if [ "$HAVE_GH" != 1 ]; then
    note "The GitHub CLI is not signed in here, so this step is skipped."
    note "Create a private repository $SANDBOX with the files of examples/counter,"
    note "the labels ${LABELS[*]} and an issue labeled factory:ready."
  else
    if gh repo view "$SANDBOX" >/dev/null 2>&1; then
      if [ "$(gh repo view "$SANDBOX" --json isEmpty --jq .isEmpty)" = true ]; then
        note "The repository exists but is empty, so there is no main branch to work on."
        if confirm "Push examples/counter to $SANDBOX as its first commit?"; then
          seed="$(mktemp -d)"
          gh repo clone "$SANDBOX" "$seed" >/dev/null 2>&1 || die "Could not clone $SANDBOX"
          cp -R examples/counter/. "$seed/"
          git -C "$seed" checkout -q -B main
          git -C "$seed" add .
          git -C "$seed" commit -q -m "Initial counter"
          git -C "$seed" push -q -u origin main
          rm -rf "$seed"
          ok "pushed main"
        else
          die "The sandbox needs a main branch. Push examples/counter to it, or pass --no-sandbox."
        fi
      else
        ok "repository exists"
      fi
    elif confirm "Create the private repository $SANDBOX with examples/counter?"; then
      seed="$(mktemp -d)"
      cp -R examples/counter/. "$seed/"
      git -C "$seed" init -q -b main
      git -C "$seed" add .
      git -C "$seed" commit -q -m "Initial counter"
      (cd "$seed" && gh repo create "$SANDBOX" --private --source . --push >/dev/null)
      rm -rf "$seed"
      ok "created and pushed main"
    else
      die "The sandbox repository is needed. Create it, or pass --no-sandbox."
    fi
    for label in "${LABELS[@]}"; do
      gh label create "$label" --repo "$SANDBOX" --color 5319e7 \
        --description "Software factory workflow state" --force >/dev/null
    done
    ok "labels ${LABELS[*]}"
    ready="$(gh issue list --repo "$SANDBOX" --label factory:ready --state open --json number --jq '.[].number' | head -1)"
    if [ -n "$ready" ]; then
      ok "issue #$ready already has factory:ready"
      ISSUE="$ready"
    elif confirm "Open a sample issue 'Count unique strings' labeled factory:ready?"; then
      url="$(gh issue create --repo "$SANDBOX" --title "Count unique strings" --label factory:ready --body "$(cat <<'BODY'
`count()` in `src/count.ts` must count distinct strings only.

Current behavior: `count(items: string[])` returns `items.length`, so duplicates are counted more than once. Its signature and return type (a number) must not change, and the function stays synchronous and pure.

Acceptance criteria
- Repeated strings count once: `count(['a','a','b'])` returns 2
- An empty list returns 0
- Comparison is exact and case-sensitive: `count(['a','A'])` returns 2
- The input array is not modified
- Inputs are always `string[]`; other types are out of scope and need no special handling
- Add unit tests for duplicates, the empty list and case sensitivity in `src/count.test.ts`

Scope: only `src/count.ts` and `src/count.test.ts` change. No rollback plan is needed because this is a small, self-contained fix that can be reverted by reverting the commit.
BODY
)")"
      ISSUE="${url##*/}"
      ok "opened issue #$ISSUE"
    fi
  fi
fi

# 4. Copy the code ------------------------------------------------------------
step "Copying the factory to ~/$DIR/app on $HOST"
git archive --format=tar HEAD | remote "mkdir -p ~/'$DIR'/app && tar -xf - -C ~/'$DIR'/app"
ok "copied commit $(git rev-parse --short HEAD)"

# 5. projects.json ------------------------------------------------------------
step "Writing projects.json"
PROJECTS_JSON="$(cat <<EOF
[
  {
    "name": "$PROJECT",
    "tracker": "github",
    "projectKey": "ISSUE",
    "poll": false,
    "issuesLogin": "$LOGIN",
    "provider": "github",
    "api": "https://api.github.com",
    "repo": "$SANDBOX",
    "remote": "https://github.com/$SANDBOX.git",
    "gitSecret": "GITHUB_TOKEN",
    "base": "main",
    "roots": ["src"],
    "extensions": ["ts"],
    "modelUrl": "\${FACTORY_MODEL_URL}",
    "model": "\${FACTORY_MODEL}",
    "modelSecret": "MODEL_TOKEN",
    "maxContext": 100000,
    "states": {
      "start": ["factory:ready"],
      "working": "factory:in-progress",
      "ready": "factory:review",
      "testing": "factory:qa",
      "passed": "factory:approved",
      "done": "factory:done"
    },
    "build": [
      { "name": "syntax", "image": "node:24-bookworm", "network": false, "argv": ["node", "-e", "import('./src/count.ts')"] }
    ],
    "qa": [
      { "name": "unit", "image": "node:24-bookworm", "network": false, "argv": ["node", "--test", "src/count.test.ts"] }
    ],
    "autoRelease": false,
    "deploy": ["node", "/app/deploy/publish.ts", "deploy"],
    "smoke": ["node", "/app/deploy/publish.ts", "smoke"],
    "rollback": ["node", "/app/deploy/publish.ts", "rollback"]
  }
]
EOF
)"
PROJECTS_RESULT="$(printf '%s\n' "$PROJECTS_JSON" | remote "set -e
f=~/'$DIR'/app/projects.json
new=\$(mktemp)
cat > \"\$new\"
if [ -f \"\$f\" ] && cmp -s \"\$new\" \"\$f\"; then
  rm -f \"\$new\"; echo '    ok: unchanged'
else
  if [ -f \"\$f\" ]; then
    b=\"\$f.bak-\$(date +%Y%m%d%H%M%S)\"; cp -p \"\$f\" \"\$b\"
    echo \"    ok: updated (previous copy saved as \$(basename \"\$b\"))\"
    echo '    Note: a run that is already in progress stops when its settings change.'
  else
    echo '    ok: created'
  fi
  chmod 644 \"\$new\"; mv \"\$new\" \"\$f\"
fi")"
printf '%s\n' "$PROJECTS_RESULT"
note "the model and its URL come from FACTORY_MODEL and FACTORY_MODEL_URL in settings.env"

# 6. Settings and secrets -----------------------------------------------------
step "Checking ~/$DIR/settings.env"
has_secret() {
  remote "grep -q '^$1=.' ~/'$DIR'/settings.env 2>/dev/null"
}
get_setting() { # name; prints the value on the host, or nothing
  remote "sed -n 's/^$1=//p' ~/'$DIR'/settings.env 2>/dev/null | tail -1"
}
set_setting() { # name value; plain values only (checked above), so safe in a command line
  remote "set -e; umask 077
f=~/'$DIR'/settings.env
touch \"\$f\"
tmp=\$(mktemp \"\$f.XXXXXX\")
grep -v '^$1=' \"\$f\" > \"\$tmp\" || true
printf '%s=%s\n' '$1' '$2' >> \"\$tmp\"
mv \"\$tmp\" \"\$f\"
chmod 600 \"\$f\""
}
# Keep what is on the host unless an option says otherwise; first run uses defaults.
keep_setting() { # name value default label
  local current
  current="$(get_setting "$1")"
  if [ -n "$2" ]; then
    set_setting "$1" "$2"
    if [ "$current" = "$2" ]; then ok "$4 $2 (unchanged)"; else ok "$4 set to $2"; fi
  elif [ -n "$current" ]; then
    ok "$4 $current (kept as it is)"
  else
    set_setting "$1" "$3"
    ok "$4 set to $3 (default)"
  fi
}
put_secret() { # name; the value is read from stdin on the host
  remote "set -e; umask 077
f=~/'$DIR'/settings.env
touch \"\$f\"
IFS= read -r value
tmp=\$(mktemp \"\$f.XXXXXX\")
grep -v '^$1=' \"\$f\" > \"\$tmp\" || true
printf '%s=%s\n' '$1' \"\$value\" >> \"\$tmp\"
mv \"\$tmp\" \"\$f\"
chmod 600 \"\$f\""
}
ask_secret() { # name prompt
  local value
  read -r -s -p "    $2: " value </dev/tty
  echo
  [ -n "$value" ] || die "$1 cannot be empty"
  [[ "$value" =~ ^[^[:space:]]+$ ]] || die "$1 must not contain spaces"
  printf '%s\n' "$value" | put_secret "$1"
  ok "$1 saved (hidden)"
}
remote "mkdir -p ~/'$DIR' && touch ~/'$DIR'/settings.env && chmod 600 ~/'$DIR'/settings.env"
keep_setting FACTORY_MODEL "$MODEL" "$MODEL_DEFAULT" "model"
keep_setting FACTORY_MODEL_URL "$MODEL_URL" "$MODEL_URL_DEFAULT" "model URL"
case "$BIND_MODE" in
  lan)
    LAN_IP="$(remote "ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p' | head -1")"
    [[ "$LAN_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Could not find the host's LAN address. Set FACTORY_BIND in settings.env by hand."
    note "Docker publishes ports past ufw, so the dashboard is bound to this one address, not 0.0.0.0."
    keep_setting FACTORY_BIND "$LAN_IP" 127.0.0.1 "dashboard address" ;;
  loopback) keep_setting FACTORY_BIND 127.0.0.1 127.0.0.1 "dashboard address" ;;
  *) keep_setting FACTORY_BIND "" 127.0.0.1 "dashboard address" ;;
esac
BIND="$(get_setting FACTORY_BIND)"
MODEL="$(get_setting FACTORY_MODEL)"
if has_secret MODEL_TOKEN; then
  ok "MODEL_TOKEN is set (kept as it is)"
else
  ask_secret MODEL_TOKEN "MODEL_TOKEN (API key for the model endpoint, input hidden)"
fi
if has_secret GITHUB_TOKEN && [ "$REPLACE_GITHUB_TOKEN" = 0 ]; then
  ok "GITHUB_TOKEN is set (kept as it is; use --replace-github-token to change it)"
else
  note "Create a fine-grained token at https://github.com/settings/personal-access-tokens/new"
  note "Repository access: only $SANDBOX. Permissions: Contents, Issues and Pull requests: Read and write."
  ask_secret GITHUB_TOKEN "GITHUB_TOKEN (input hidden)"
fi
ok "settings.env is mode 600"
# A fine-grained token is tied to chosen repositories, and a public repository
# can be read with any token, so a wrong token would only fail later, at the
# first write. Rewriting the label's own color changes nothing and needs the
# same Issues permission as the factory's label changes. The token stays on
# the host and is never printed.
step "Checking that GITHUB_TOKEN can write to $SANDBOX"
TOKEN_CHECK="$(remote bash -s -- "$SANDBOX" "$DIR" <<'CHECK' || true
repo="$1"; dir="$2"
token="$(sed -n 's/^GITHUB_TOKEN=//p' ~/"$dir"/settings.env | tail -1)"
command -v curl >/dev/null || { echo "skip"; exit 0; }
curl -s -m 20 -o /dev/null -w '%{http_code}' -X PATCH \
  -H "Authorization: Bearer $token" -H "Accept: application/vnd.github+json" \
  -d '{"color":"5319e7"}' "https://api.github.com/repos/$repo/labels/factory:ready"
CHECK
)"
case "$TOKEN_CHECK" in
  200) ok "the token can change labels (Issues: write)" ;;
  401 | 403 | 404)
    note "WARNING: GitHub answered $TOKEN_CHECK. The token cannot write to $SANDBOX, so the first run"
    note "would fail with HTTP 403. Edit the token at https://github.com/settings/personal-access-tokens,"
    note "add the repository $SANDBOX and give it Contents, Issues and Pull requests: Read and write." ;;
  *) note "Could not check the token (${TOKEN_CHECK:-no answer}); skipped." ;;
esac

# 7. Start --------------------------------------------------------------------
# The tilde is expanded on the host, not here.
# shellcheck disable=SC2088
COMPOSE="~/$DIR/app/deploy/compose-live.sh"
if [ "$DO_START" = 1 ]; then
  step "Starting the stack with Docker Compose (the first build takes a few minutes)"
  remote "$COMPOSE up -d --build" || die "docker compose failed. See the output above."
  if [[ "$PROJECTS_RESULT" != *unchanged* ]]; then
    remote "$COMPOSE restart koda" >/dev/null
    ok "restarted koda to load the new projects.json"
  fi
  printf '    waiting for the health check'
  status=""
  for _ in $(seq 1 30); do
    status="$(remote "$COMPOSE ps -q koda | xargs -r docker inspect --format '{{.State.Health.Status}}'" 2>/dev/null || true)"
    [ "$status" = healthy ] && break
    printf '.'
    sleep 5
  done
  echo
  if [ "$status" = healthy ]; then ok "koda is healthy"
  else note "koda is not healthy yet ($status). Check the logs with the command below."; fi
else
  step "Not starting the stack (--no-start)"
fi

# Summary ---------------------------------------------------------------------
step "Next steps"
SETTINGS_FILE="~/$DIR/settings.env"
if [ "$BIND" = 127.0.0.1 ]; then
  DASHBOARD_TEXT="    Dashboard: open a tunnel from this workstation, then http://127.0.0.1:8787
      ssh -N -L 8787:127.0.0.1:8787 $HOST
    (or rerun this script with --lan to reach it directly on the local network)
"
else
  DASHBOARD_TEXT="    Dashboard: http://$BIND:8787 (plain HTTP on the local network; the token is still required)
    If it times out from this workstation, a firewall on the host is dropping it. Run on the host:
      ~/$DIR/app/deploy/server-setup.sh --lan
    and see docs/troubleshooting.md.
"
fi
cat <<EOF
$DASHBOARD_TEXT    Dashboard token (copy it straight to your clipboard; do not paste it in chats):
      ssh $HOST '$COMPOSE exec -T koda cat state/access-token'
    Logs:
      ssh $HOST '$COMPOSE logs -f koda'
    Start a run: in the dashboard pick project "$PROJECT" and queue ISSUE-${ISSUE:-<issue number>}.
    Approve the exact commit in the dashboard when the run waits for approval.

    Change a setting later without this script: edit FACTORY_MODEL, FACTORY_MODEL_URL
    or FACTORY_BIND in $SETTINGS_FILE, then run "up -d". For example:
      ssh $HOST "sed -i 's/^FACTORY_MODEL=.*/FACTORY_MODEL=<model id>/' $SETTINGS_FILE && $COMPOSE up -d"
    Current model: $MODEL. A run that is in progress stops when the model changes.

    Model note: the OpenCode Zen docs say free models only work from the OpenCode
    app, and other clients must use paid models or OpenCode Go. If the plan stage
    fails with an HTTP error from the model endpoint, switch to another model ID as
    shown above. A changed model stops the old run, so clear it and queue the
    issue again:
      ssh $HOST '$COMPOSE exec -T koda rm -rf state/$PROJECT/ISSUE-${ISSUE:-<n>}'
EOF
