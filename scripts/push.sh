#!/usr/bin/env bash
#
# Push commits from this repository to a remote that uses a different git object
# format (this folder is SHA-1, GitHub's repo is SHA-256; git refuses to push
# between the two).
#
# Each local commit that is not yet mirrored is replayed into a small SHA-256
# mirror repository and pushed from there. Replays are recorded in
# .git-push-map, so the work is resumable and replayed commits keep their
# author, date and message.
#
# Usage: scripts/push.sh [remote-url] [--force]
#   remote-url  defaults to $PUSH_REMOTE_URL, else the repo below
#   --force     allow a non-fast-forward push to the remote
set -euo pipefail

SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
REMOTE_URL=${PUSH_REMOTE_URL:-}
FORCE=0

for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    http*|https*|git@*|ssh://*) REMOTE_URL=$arg ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done
REMOTE_URL=${REMOTE_URL:-git@github.com:n-grounds/gemini-bridge.git}

MIRROR=${MIRROR_DIR:-${TMPDIR:-/tmp}/gemini-bridge-push256}
MAP=${PUSH_MAP:-$SRC/.git-push-map}

# Use the deploy key if one is provisioned here.
if [ -z "${GIT_SSH_COMMAND:-}" ] && [ -f "$HOME/.ssh/github_deploy" ]; then
  export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/github_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
fi

if [ ! -f "$MAP" ]; then
  cat >&2 <<EOF
error: $MAP is missing.

That file maps local commits to their mirrored counterparts. Seed it with the
last local commit that is already on the remote, as "<local-sha> <remote-sha>":

  git -C "$SRC" rev-parse <local-sha> >/dev/null
  echo "<local-sha> <remote-sha>" > "$MAP"
EOF
  exit 1
fi

if git -C "$SRC" status --porcelain | grep -q .; then
  echo "note: uncommitted changes are not pushed (only commits are)." >&2
fi

if [ ! -d "$MIRROR/.git" ]; then
  rm -rf "$MIRROR"
  mkdir -p "$MIRROR"
  git -C "$MIRROR" init -q --object-format=sha256 -b main
fi

LAST_LOCAL=$(awk 'END { print $1 }' "$MAP")
LAST_MIRROR=$(awk 'END { print $2 }' "$MAP")

if [ -z "${LAST_LOCAL:-}" ] || [ -z "${LAST_MIRROR:-}" ]; then
  echo "error: $MAP has no mapping yet; see the instructions for seeding it." >&2
  exit 1
fi
if ! git -C "$SRC" cat-file -e "${LAST_LOCAL}^{commit}" 2>/dev/null; then
  echo "error: local base $LAST_LOCAL from $MAP no longer exists (history rewritten?)." >&2
  exit 1
fi
if ! git -C "$MIRROR" cat-file -e "${LAST_MIRROR}^{commit}" 2>/dev/null; then
  echo "error: mirror $MIRROR is missing $LAST_MIRROR; remove it and reseed $MAP." >&2
  exit 1
fi
git -C "$MIRROR" reset -q --hard "$LAST_MIRROR"

REPLAYED=0
while read -r sha; do
  [ -n "$sha" ] || continue

  git -C "$MIRROR" rm -rq --cached . >/dev/null 2>&1 || true
  find "$MIRROR" -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +
  git -C "$SRC" archive "$sha" | tar -x -C "$MIRROR"
  git -C "$MIRROR" add -A

  name=$(git -C "$SRC" log -1 --format=%an "$sha")
  email=$(git -C "$SRC" log -1 --format=%ae "$sha")
  adate=$(git -C "$SRC" log -1 --format=%aI "$sha")
  cdate=$(git -C "$SRC" log -1 --format=%cI "$sha")
  message=$(git -C "$SRC" log -1 --format=%B "$sha")

  GIT_AUTHOR_NAME="$name" GIT_AUTHOR_EMAIL="$email" \
    GIT_COMMITTER_NAME="$name" GIT_COMMITTER_EMAIL="$email" \
    GIT_AUTHOR_DATE="$adate" GIT_COMMITTER_DATE="$cdate" \
    git -C "$MIRROR" commit -q -m "$message"

  mirrored=$(git -C "$MIRROR" rev-parse HEAD)
  cp "$MAP" "$MAP.tmp"
  grep -v "^${sha} " "$MAP.tmp" > "$MAP" || true
  rm -f "$MAP.tmp"
  echo "${sha} ${mirrored}" >> "$MAP"
  echo "replayed ${sha:0:7} -> ${mirrored:0:7} $(git -C "$SRC" log -1 --format=%s "$sha")"
  REPLAYED=$((REPLAYED + 1))
done < <(git -C "$SRC" rev-list --reverse "${LAST_LOCAL}..HEAD")

if [ "$REPLAYED" -eq 0 ]; then
  echo "nothing new to replay; pushing mirror ${LAST_MIRROR:0:7} as it stands"
fi

REMOTE_HEAD=$(git -C "$MIRROR" ls-remote --heads "$REMOTE_URL" main | cut -f1)
if [ -n "$REMOTE_HEAD" ] && ! git -C "$MIRROR" merge-base --is-ancestor "$REMOTE_HEAD" HEAD 2>/dev/null; then
  if [ "$FORCE" -ne 1 ]; then
    echo "error: remote main ($REMOTE_HEAD) is not an ancestor of the mirrored history." >&2
    echo "       Re-run with --force only if rewriting the remote branch is intended." >&2
    exit 1
  fi
  echo "force pushing: remote main $REMOTE_HEAD is not an ancestor"
  git -C "$MIRROR" push --force "$REMOTE_URL" HEAD:main
  exit $?
fi

git -C "$MIRROR" push "$REMOTE_URL" HEAD:main
