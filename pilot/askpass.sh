#!/bin/sh
case "$1" in
  *Username*) printf '%s\n' "$FACTORY_USER" ;;
  *) printf '%s\n' "$FACTORY_PASSWORD" ;;
esac
