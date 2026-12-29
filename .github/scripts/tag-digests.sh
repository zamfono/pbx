#!/bin/bash
# Publishes the images ci.yaml's `push` job pushed by digest (push-digests.sh) under <tag>...:
# for each line `<name> <linux/amd64 digest> <linux/arm64 digest>` on stdin, one index naming the
# two platforms' images takes every tag at once (docs/spec/06-deployment.md §6.3 "Images"). Each
# line must name one of the stack's images, and every one of them must have its line. Run by
# main.yaml's `publish`, with the daemon logged in to the registry; DRY_RUN=1 prints each index
# instead of pushing it, which needs no login.
#
# Usage: tag-digests.sh <registry> <tag>... <digests
set -euo pipefail

[ $# -ge 2 ] || { echo "usage: $0 <registry> <tag>... <digests" >&2; exit 1; }
registry=$1
shift
lines=$(cat)
names=$(bash "$(dirname "$0")/stack-images.sh")
pushed=$(cut -d' ' -f1 <<<"$lines" | xargs)
if [ "$(tr ' ' '\n' <<<"$pushed" | sort | xargs)" != "$(tr ' ' '\n' <<<"$names" | sort | xargs)" ]; then
  echo "::error::the digests name the images '$pushed', not the stack's '$names'" >&2
  exit 1
fi

while read -r name amd64 arm64; do
  digest='^sha256:[0-9a-f]{64}$'
  if [[ ! $amd64 =~ $digest ]] || [[ ! $arm64 =~ $digest ]]; then
    echo "::error::$name has no two digests: '$amd64' '$arm64'" >&2
    exit 1
  fi
  tags=()
  [ "${DRY_RUN:-0}" != 1 ] || tags+=(--dry-run)
  for tag in "$@"; do
    tags+=(-t "$registry/$name:$tag")
  done
  docker buildx imagetools create "${tags[@]}" \
    "$registry/$name@$amd64" "$registry/$name@$arm64"
  echo "$registry/$name: $* -> $amd64 $arm64"
done <<<"$lines"
