#!/usr/bin/env bash
# Update and run the GemRouter container, with automatic rollback.
#
#   bash ops/docker/deploy.sh                  pull the latest commits, build and switch to them
#   bash ops/docker/deploy.sh rollback         return to the image used before the last deploy
#   bash ops/docker/deploy.sh rollback <tag>   return to a specific build (git short hash)
#   bash ops/docker/deploy.sh restart          recreate the container to reload .env, no build
#   bash ops/docker/deploy.sh status           container state and available builds
#   bash ops/docker/deploy.sh logs             follow the container log
#   bash ops/docker/deploy.sh config           show how Compose reads the configuration
#
# deploy fast-forwards the checkout to its remote branch (never overwriting work
# done by hand on the server) and builds a candidate image while the running
# container keeps serving. The container is replaced only if the image changed,
# and the previous image comes back automatically when the new one does not
# answer /health.
#
# Tags: gemrouter:current runs, gemrouter:previous is the rollback target and
# gemrouter:<git hash> keeps every build. Images are always addressed by tag,
# never by ID: with Docker's containerd image store an image that has lost its
# last tag can no longer be referenced.
set -euo pipefail

# Work from the repository root, where .env lives, whatever the caller's directory.
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

IMAGE=gemrouter
CONTAINER=gemrouter
SERVICE=gemrouter
HEALTH_TIMEOUT_S=${GEMROUTER_DEPLOY_HEALTH_TIMEOUT_S:-120}

log() { printf '[gemrouter] %s\n' "$*"; }

compose() { docker compose -f ops/docker/docker-compose.yml --env-file .env "$@"; }

require_env() {
  if [[ ! -f .env ]]; then
    log ".env not found in $(pwd): copy .env.example to .env and fill it in (docs/docker.md)"
    exit 1
  fi
}

image_exists() { docker image inspect "$1" >/dev/null 2>&1; }
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || true; }
untag() { docker image rm "$1" >/dev/null 2>&1 || true; }

# Ask the app itself rather than Docker's health status, whose 30 s interval
# would slow every deploy down.
wait_healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT_S))
  while (( SECONDS < deadline )); do
    if docker exec "$CONTAINER" node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4024) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" >/dev/null 2>&1; then
      return 0
    fi
    sleep 3
  done
  return 1
}

switch_to() {
  docker tag "$1" "$IMAGE:current"
  compose up -d --no-build --force-recreate "$SERVICE"
}

build_candidate() {
  local flags=()
  # Without the default provenance attestation an unchanged build keeps the
  # same image ID, so it is recognised as already in service.
  if docker buildx version >/dev/null 2>&1; then flags+=(--provenance=false); fi
  docker build "${flags[@]}" -f ops/docker/Dockerfile -t "$IMAGE:candidate" .
}

# Bring the checkout to the latest commit of the branch it follows.
update_code() {
  if ! git rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
    log "the current branch follows no remote branch: deploying the checked-out code as is"
    return
  fi
  if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
    log "files changed by hand in $(pwd):"
    git status --short --untracked-files=no
    log "not deploying: discard them (git checkout -- .) or commit them first"
    exit 1
  fi
  git fetch --quiet
  if git merge-base --is-ancestor '@{u}' HEAD; then
    log "code already up to date: $(git rev-parse --short HEAD) $(git log -1 --format=%s)"
    return
  fi
  if ! git merge-base --is-ancestor HEAD '@{u}'; then
    log "not deploying: the server checkout has commits that are not on the remote branch"
    exit 1
  fi
  git merge --ff-only --quiet '@{u}'
  log "code updated to $(git rev-parse --short HEAD): $(git log -1 --format=%s)"
}

deploy() {
  if [[ "${GEMROUTER_DEPLOY_SKIP_PULL:-}" != 1 ]]; then
    local before
    before=$(git rev-parse HEAD 2>/dev/null || true)
    update_code
    # A pulled commit may have changed this very script: continue with the new version.
    if [[ -n "$before" ]] && ! git diff --quiet "$before" HEAD -- ops/docker/deploy.sh; then
      log "deploy script updated: continuing with the new version"
      GEMROUTER_DEPLOY_SKIP_PULL=1 exec bash ops/docker/deploy.sh deploy
    fi
  fi

  local rev
  rev=$(git rev-parse --short HEAD 2>/dev/null || echo manual)
  if [[ -n "$(git status --porcelain --untracked-files=no 2>/dev/null || true)" ]]; then
    rev="$rev-dirty"
  fi

  log "building $rev (the running container keeps serving)"
  build_candidate
  docker tag "$IMAGE:candidate" "$IMAGE:$rev"

  if image_exists "$IMAGE:current" && [[ "$(image_id "$IMAGE:candidate")" == "$(image_id "$IMAGE:current")" ]]; then
    untag "$IMAGE:candidate"
    log "image unchanged: making sure $rev is running"
    compose up -d --no-build "$SERVICE"
    if wait_healthy; then
      log "deploy ok: $rev (already in service)"
      return 0
    fi
    log "no healthy answer within ${HEALTH_TIMEOUT_S}s: check 'bash ops/docker/deploy.sh logs'"
    exit 1
  fi

  # Rollback target: the image in service now. The old target is kept aside in
  # case this attempt fails.
  local had_current=0 had_previous=0
  if image_exists "$IMAGE:previous"; then
    docker tag "$IMAGE:previous" "$IMAGE:previous-before"
    had_previous=1
  fi
  if image_exists "$IMAGE:current"; then
    docker tag "$IMAGE:current" "$IMAGE:previous"
    had_current=1
  fi
  docker tag "$IMAGE:candidate" "$IMAGE:current"
  untag "$IMAGE:candidate"

  log "starting the new container"
  compose up -d --no-build --force-recreate "$SERVICE"
  if wait_healthy; then
    untag "$IMAGE:previous-before"
    log "deploy ok: $rev"
    return 0
  fi

  log "no healthy answer within ${HEALTH_TIMEOUT_S}s; last log lines:"
  docker logs --tail 40 "$CONTAINER" 2>&1 || true
  if (( had_current )); then
    log "rolling back to the previous image"
    switch_to "$IMAGE:previous"
    if (( had_previous )); then
      docker tag "$IMAGE:previous-before" "$IMAGE:previous"
    else
      untag "$IMAGE:previous"
    fi
    untag "$IMAGE:previous-before"
    if wait_healthy; then
      log "rollback ok: the previous version is serving again"
    else
      log "rollback started but the previous version is not healthy either: check 'bash ops/docker/deploy.sh logs'"
    fi
  else
    log "no previous version to return to: fix the problem and deploy again"
  fi
  exit 1
}

rollback() {
  local target="$IMAGE:${1:-previous}"
  if ! image_exists "$target"; then
    log "image $target not found; available builds:"
    docker images "$IMAGE" --format '  {{.Tag}}\t{{.CreatedSince}}'
    exit 1
  fi
  local had_current=0
  if image_exists "$IMAGE:current"; then
    docker tag "$IMAGE:current" "$IMAGE:rollback-from"
    had_current=1
  fi
  log "switching to $target"
  switch_to "$target"
  # The version just replaced becomes the rollback target, so a second
  # rollback undoes the first.
  if (( had_current )); then
    docker tag "$IMAGE:rollback-from" "$IMAGE:previous"
    untag "$IMAGE:rollback-from"
  fi
  if wait_healthy; then
    log "rollback ok"
  else
    log "no healthy answer within ${HEALTH_TIMEOUT_S}s: check 'bash ops/docker/deploy.sh logs'"
    exit 1
  fi
}

restart() {
  log "recreating the container with the current .env"
  compose up -d --no-build --force-recreate "$SERVICE"
  if wait_healthy; then
    log "restart ok"
  else
    log "no healthy answer within ${HEALTH_TIMEOUT_S}s: check 'bash ops/docker/deploy.sh logs'"
    exit 1
  fi
}

status() {
  compose ps "$SERVICE"
  echo
  echo "Builds (current = running image, previous = rollback target):"
  docker images "$IMAGE" --format '  {{.Tag}}\t{{.ID}}\t{{.CreatedSince}}'
}

command=${1:-deploy}
case "$command" in
  deploy|rollback|restart|status|config) require_env ;;
esac
case "$command" in
  deploy) deploy ;;
  rollback) rollback "${2:-}" ;;
  restart) restart ;;
  status) status ;;
  logs) docker logs -f --tail 100 "$CONTAINER" ;;
  config) compose config ;;
  *)
    echo "usage: $0 [deploy | rollback [tag] | restart | status | logs | config]" >&2
    exit 2
    ;;
esac
