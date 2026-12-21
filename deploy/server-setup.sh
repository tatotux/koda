#!/usr/bin/env bash
# Prepare a Linux host (run ON the host, as a normal user with sudo) to run the
# software factory stack, including the firewall exception needed to reach the
# dashboard from the local network. Safe to run again. Nothing here contains an
# address or a secret: everything is detected or passed as an option.
#
#   deploy/server-setup.sh                 check the host, change nothing
#   deploy/server-setup.sh --lan           also open the dashboard port to the LAN
#   deploy/server-setup.sh --lan --dry-run print what would be done
#   deploy/server-setup.sh --remove-lan    remove what --lan installed
#
# What --lan does, and why (see docs/troubleshooting.md):
#   Docker publishes ports through its own iptables chains, so ufw rules alone do
#   not open them, and many hardened hosts add a DROP for new connections in the
#   DOCKER-USER chain. This installs a small systemd unit that, every time
#   Docker starts, puts an ACCEPT rule for the dashboard port in front of any
#   such DROP. It matches the original destination (address and port), so it
#   keeps working when the container is recreated with a new internal address.
#   If ufw is active it also allows the port from the LAN network.
set -euo pipefail

PORT=8787
LAN_IP=""
CIDR=""
NIC=""
DIR="software-factory"
MODE=check
DRY=0
UNIT=software-factory-dashboard-port.service
UNIT_PATH=/etc/systemd/system/$UNIT

usage() {
  cat <<USAGE
Usage: $0 [options]
  --lan            Open the dashboard port to the local network
  --remove-lan     Remove the firewall exception installed by --lan
  --lan-ip IP      Address the dashboard is published on (default: FACTORY_BIND
                   in ~/$DIR/settings.env, else the address of the default route)
  --cidr NET       Allowed network (default: the network of that interface)
  --nic NAME       Network interface (default: the default route's interface)
  --port N         Dashboard port (default: $PORT)
  --dir NAME       Folder under the home directory (default: $DIR)
  --dry-run        Print the changes instead of making them
  -h, --help       Show this help
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --lan) MODE=lan; shift ;;
    --remove-lan) MODE=remove; shift ;;
    --lan-ip) LAN_IP="${2:?}"; shift 2 ;;
    --cidr) CIDR="${2:?}"; shift 2 ;;
    --nic) NIC="${2:?}"; shift 2 ;;
    --port) PORT="${2:?}"; shift 2 ;;
    --dir) DIR="${2:?}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

step() { printf '\n==> %s\n' "$*"; }
ok() { printf '    ok: %s\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '    WARNING: %s\n' "$*"; }
die() { printf '\nError: %s\n' "$*" >&2; exit 1; }
# Run a privileged command, or only print it with --dry-run.
priv() {
  if [ "$DRY" = 1 ]; then printf '    would run: sudo %s\n' "$*"; else sudo "$@"; fi
}

[[ "$PORT" =~ ^[0-9]{1,5}$ ]] && [ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "--port must be 1-65535"
[[ "$DIR" =~ ^[A-Za-z0-9._-]+$ ]] || die "--dir must be a single folder name"
[ -z "$LAN_IP" ] || [[ "$LAN_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--lan-ip must be an IPv4 address"
[ -z "$CIDR" ] || [[ "$CIDR" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]{1,2}$ ]] || die "--cidr must look like 10.0.0.0/24"
[ -z "$NIC" ] || [[ "$NIC" =~ ^[A-Za-z0-9._-]+$ ]] || die "--nic must be an interface name"

# 1. Host checks --------------------------------------------------------------
step "Checking this host"
problems=0
if command -v docker >/dev/null; then ok "docker $(docker --version | cut -d' ' -f3 | tr -d ,)"
else warn "Docker is missing (https://docs.docker.com/engine/install/)"; problems=1; fi
if docker compose version >/dev/null 2>&1; then ok "docker compose $(docker compose version --short)"
else warn "the Docker Compose plugin is missing (package docker-compose-plugin)"; problems=1; fi
if docker info >/dev/null 2>&1; then ok "this user can use the Docker daemon"
else warn "no access to the Docker daemon. Run: sudo usermod -aG docker \$USER, then log out and in"; problems=1; fi
for tool in git tar curl ip; do
  if command -v "$tool" >/dev/null; then ok "$tool"; else warn "$tool is missing"; problems=1; fi
done
if command -v ufw >/dev/null; then
  ok "ufw found (its state needs sudo to read)"
fi
if [ "$problems" = 1 ] && [ "$DRY" = 0 ] && [ "$MODE" = lan ]; then
  die "Fix the items above first, then run this again."
fi

if [ "$MODE" = check ]; then
  step "Network (read only)"
  [ -n "$NIC" ] || NIC="$(ip -4 route show default | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -1)"
  note "interface: ${NIC:-not found}"
  note "Docker bridge ports reachable from other machines also depend on the DOCKER-USER chain."
  note "If the dashboard times out from another machine, run this script with --lan"
  note "and read docs/troubleshooting.md."
  exit "$problems"
fi

# 2. Work out the addresses ---------------------------------------------------
step "Detecting the network"
[ -n "$NIC" ] || NIC="$(ip -4 route show default | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -1)"
[ -n "$NIC" ] || die "Could not find the network interface. Pass --nic."
if [ -z "$LAN_IP" ]; then
  f="$HOME/$DIR/settings.env"
  [ -f "$f" ] && LAN_IP="$(sed -n 's/^FACTORY_BIND=//p' "$f" | tail -1)"
  if [ -z "$LAN_IP" ] || [ "$LAN_IP" = 127.0.0.1 ]; then
    LAN_IP="$(ip -4 -o addr show dev "$NIC" scope global | sed -n 's/.* inet \([0-9.]*\)\/.*/\1/p' | head -1)"
  fi
fi
[[ "$LAN_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Could not find the LAN address. Pass --lan-ip."
if [ -z "$CIDR" ]; then
  CIDR="$(ip -4 route show dev "$NIC" scope link proto kernel | awk '{print $1}' | grep '/' | head -1)"
fi
[[ "$CIDR" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]{1,2}$ ]] || die "Could not find the LAN network. Pass --cidr."
ok "interface $NIC, address $LAN_IP, allowed network $CIDR, port $PORT"

IPT=/usr/sbin/iptables
[ -x "$IPT" ] || IPT="$(command -v iptables || true)"
[ -n "$IPT" ] || [ "$DRY" = 1 ] && IPT="${IPT:-/usr/sbin/iptables}"
[ -n "$IPT" ] || die "iptables was not found. Docker needs it here, so install the iptables package."

# 3. Remove ---------------------------------------------------------------
if [ "$MODE" = remove ]; then
  step "Removing the firewall exception"
  if [ -f "$UNIT_PATH" ]; then
    priv systemctl disable --now "$UNIT" || true
    priv rm -f "$UNIT_PATH"
    priv systemctl daemon-reload
  fi
  while [ "$DRY" = 0 ] && sudo "$IPT" -w -C DOCKER-USER -i "$NIC" -s "$CIDR" -p tcp -m conntrack \
      --ctorigdst "$LAN_IP" --ctorigdstport "$PORT" -j ACCEPT 2>/dev/null; do
    sudo "$IPT" -w -D DOCKER-USER -i "$NIC" -s "$CIDR" -p tcp -m conntrack \
      --ctorigdst "$LAN_IP" --ctorigdstport "$PORT" -j ACCEPT
  done
  ok "removed. ufw rules, if any, stay: list them with 'sudo ufw status numbered'."
  exit 0
fi

# 4. Install the exception -----------------------------------------------------
step "Installing the DOCKER-USER exception for $LAN_IP:$PORT from $CIDR"
RULE="-i $NIC -s $CIDR -p tcp -m conntrack --ctorigdst $LAN_IP --ctorigdstport $PORT -j ACCEPT"
UNIT_TEXT="[Unit]
Description=Allow the software factory dashboard through Docker's DOCKER-USER chain
After=docker.service
Requires=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
# Idempotent: add the rule at the top only if it is not there yet.
ExecStart=/bin/sh -c '$IPT -w -C DOCKER-USER $RULE 2>/dev/null || $IPT -w -I DOCKER-USER 1 $RULE'
ExecStop=/bin/sh -c '$IPT -w -D DOCKER-USER $RULE 2>/dev/null || true'

[Install]
WantedBy=docker.service
"
if [ "$DRY" = 1 ]; then
  printf '    would write %s:\n' "$UNIT_PATH"
  printf '%s\n' "$UNIT_TEXT" | sed 's/^/        /'
else
  printf '%s' "$UNIT_TEXT" | sudo tee "$UNIT_PATH" >/dev/null
  sudo chmod 644 "$UNIT_PATH"
fi
priv systemctl daemon-reload
priv systemctl enable "$UNIT"
priv systemctl restart "$UNIT"
ok "unit $UNIT installed; it reapplies the rule whenever Docker starts"

if [ "$DRY" = 0 ] && ! sudo "$IPT" -w -C DOCKER-USER $RULE 2>/dev/null; then
  die "The rule is not in DOCKER-USER. Check: systemctl status $UNIT"
fi
[ "$DRY" = 1 ] || ok "rule is active (first rule of DOCKER-USER)"

# 5. ufw ------------------------------------------------------------------------
if command -v ufw >/dev/null; then
  step "ufw"
  if [ "$DRY" = 1 ] || sudo ufw status 2>/dev/null | grep -q '^Status: active'; then
    note "ufw is active: allowing the port for input and for forwarded (container) traffic."
    priv ufw allow from "$CIDR" to any port "$PORT" proto tcp
    priv ufw route allow proto tcp from "$CIDR" to any port "$PORT"
  else
    ok "ufw is not active; nothing to add"
  fi
fi

step "Next"
cat <<NEXT
    1. Make sure the stack publishes on $LAN_IP: FACTORY_BIND=$LAN_IP in ~/$DIR/settings.env,
       then ~/$DIR/app/deploy/compose-live.sh up -d
    2. From ANOTHER machine on the network (testing from this host proves nothing,
       because local traffic skips these chains):
         curl -s -o /dev/null -w '%{http_code}\n' http://$LAN_IP:$PORT/health
       It should print 200. A timeout means a firewall is still dropping the packets:
       see docs/troubleshooting.md.
NEXT
