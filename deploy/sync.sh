#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
: "${DESTINATION:?Specify user@host:directory/app/}"
rsync -az --exclude=.git --exclude=node_modules --exclude=state --exclude='.env*' --exclude=projects.json --exclude=runtime --exclude=.DS_Store \
  pilot koda marketplace deploy examples tests package.json projects.example.json compose.yaml compose.live.yaml README.md docs .gitignore .dockerignore "$DESTINATION"
