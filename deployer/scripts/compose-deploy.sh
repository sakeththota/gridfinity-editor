#!/bin/sh
# compose-deploy.sh <deploy|rollback> <image> [service]
#
# Deploys or rolls back one docker compose service. Run it from the directory
# that holds the app's docker-compose.yml. That file must take the service's
# image from APP_IMAGE, for example:
#
#   image: ${APP_IMAGE:-ghcr.io/you/app:latest}
#
# Temporal retries failed steps, so both actions are safe to repeat:
#   deploy   records the running image in .previous-image, then switches to
#            <image>. If <image> is already running, it does nothing.
#   rollback if <image> is the one running (healthy or not), or a switch to it
#            was cut off and left no container, switches back to
#            .previous-image. If <image> never went live, it does nothing.
#            Exits with 3 if there is no previous image to go back to.
#
# SIGTERM stops it while it pulls. Once it is replacing the container it
# finishes that first.
#
# deploy.yml runs this over SSH (actions mode); the worker runs it directly in
# local mode.
set -eu

action=${1:?usage: compose-deploy.sh <deploy|rollback> <image> [service]}
image=${2:?missing image}
service=${3:-app}

# The image of the service's container, running or stopped ("" if none).
running_image() {
  cid=$(docker compose ps -a -q "$service" 2>/dev/null | head -n 1)
  if [ -n "$cid" ]; then
    docker inspect --format '{{.Config.Image}}' "$cid"
  fi
}

switch_to() {
  # A shell variable beats .env in compose, so nothing is recorded until the
  # switch has worked.
  # Pull only if the image is missing: one built on the host is in no registry, so a rollback to it can't pull.
  if ! docker image inspect "$1" >/dev/null 2>&1; then
    # In the background, because sh only acts on a signal between commands or
    # during wait.
    APP_IMAGE=$1 docker compose pull "$service" &
    pull=$!
    trap 'kill "$pull" 2>/dev/null; echo "stopped while pulling, nothing was switched"; exit 143' TERM
    wait "$pull"
  fi
  trap : TERM
  APP_IMAGE=$1 docker compose up -d --no-deps "$service"
  # Then keep the choice in .env, so a later manual `docker compose up -d` agrees.
  touch .env
  grep -v '^APP_IMAGE=' .env > .env.next || true
  printf 'APP_IMAGE=%s\n' "$1" >> .env.next
  mv .env.next .env
}

current=$(running_image)

case "$action" in
  deploy)
    if [ "$current" = "$image" ]; then
      echo "already running $image"
      exit 0
    fi
    if [ -n "$current" ]; then
      printf '%s\n' "$current" > .previous-image
    else
      # Nothing was running, so there is nothing to go back to. Don't let a
      # stale file from an old deploy bring back an arbitrary version.
      rm -f .previous-image
    fi
    echo "deploying $image (was: ${current:-nothing})"
    switch_to "$image"
    ;;
  rollback)
    previous=$(cat .previous-image 2>/dev/null || true)
    if [ "$current" != "$image" ] && { [ -n "$current" ] || [ -z "$previous" ]; }; then
      echo "running ${current:-nothing}, not $image: nothing to roll back"
      exit 0
    fi
    if [ -z "$previous" ]; then
      echo "no previous image recorded, cannot roll back" >&2
      exit 3
    fi
    echo "rolling back $image -> $previous"
    switch_to "$previous"
    ;;
  *)
    echo "unknown action: $action (want deploy or rollback)" >&2
    exit 2
    ;;
esac
