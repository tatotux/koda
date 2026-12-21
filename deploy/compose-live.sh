#!/bin/sh
# Docker Compose for the live stack: base file, live overlay, the host's Docker
# group and the protected secrets file. Expects the layout that
# deploy/remote-setup.sh creates: <dir>/app (this repository) and
# <dir>/settings.env. Set FACTORY_ENV_FILE to use another settings file.
#
# settings.env holds the secrets and the settings (FACTORY_BIND, FACTORY_MODEL,
# FACTORY_MODEL_URL). It feeds both the container and the Compose file itself,
# so after editing a line, "up -d" is enough to apply it.
#
#   deploy/compose-live.sh up -d --build
#   deploy/compose-live.sh logs -f koda
set -eu
cd "$(dirname "$0")/.."
DOCKER_GID="$(stat -c %g /var/run/docker.sock)"
FACTORY_ENV_FILE="${FACTORY_ENV_FILE:-$(cd .. && pwd)/settings.env}"
export DOCKER_GID FACTORY_ENV_FILE
exec docker compose --env-file "$FACTORY_ENV_FILE" -f compose.yaml -f compose.live.yaml "$@"
