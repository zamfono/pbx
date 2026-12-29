#!/bin/bash
# Pushes each of the stack's images (docs/spec/06-deployment.md §6.3 "Images") for both platforms
# to <registry>/<name> by digest alone, so no tag names a build the tests have not passed yet, and
# prints one line per image: `<name> <linux/amd64 digest> <linux/arm64 digest>`. Run by ci.yaml's
# `push` job while the compose jobs test the same archives, with each platform's images loaded as
# zamfono/<name>:ci-<arch> and crane on PATH, logged in; main.yaml's `publish` then names the two
# by one index under edge and sha-<short> once the tests passed.
#
# Usage: push-digests.sh <registry> <name>...
set -euo pipefail

[ $# -ge 2 ] || { echo "usage: $0 <registry> <name>..." >&2; exit 1; }
registry=$1
shift
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT

for name in "$@"; do
  line=$name
  for arch in amd64 arm64; do
    image=zamfono/$name:ci-$arch
    platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")
    if [ "$platform" != "linux/$arch" ]; then
      echo "::error::$image is a $platform image, not linux/$arch" >&2
      exit 1
    fi
    docker save -o "$dir/image.tar" "$image"
    # The digest crane pushes the archive as, so the push can name it instead of a tag.
    digest=$(crane digest --tarball "$dir/image.tar")
    # ghcr.io now and then answers a push with "unknown blob", and the same push passes moments
    # later (push-platforms.sh).
    for attempt in 1 2 3; do
      crane push "$dir/image.tar" "$registry/$name@$digest" >&2 && break
      [ "$attempt" -lt 3 ] || exit 1
      sleep 15
    done
    line+=" $digest"
  done
  echo "$line"
done
