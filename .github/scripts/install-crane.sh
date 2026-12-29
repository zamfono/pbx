#!/bin/bash
# Installs crane from go-containerregistry's own release, checked against the digest pinned here
# (the release's checksums.txt), puts it on the job's PATH and logs it in to ghcr.io with
# GITHUB_TOKEN as GITHUB_ACTOR. Run on an x86_64 runner by the jobs that write to ghcr.io by
# digest: ci.yaml's `push`, release.yaml's `promote` and ghcr-prune.yaml's `prune`.
set -euo pipefail

CRANE_VERSION=v0.22.1
CRANE_SHA256=0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0
archive=go-containerregistry_Linux_x86_64.tar.gz

curl -fsSL --retry 5 -o "$RUNNER_TEMP/$archive" \
  "https://github.com/google/go-containerregistry/releases/download/$CRANE_VERSION/$archive"
echo "$CRANE_SHA256  $RUNNER_TEMP/$archive" | sha256sum -c -
mkdir "$RUNNER_TEMP/crane"
tar -xzf "$RUNNER_TEMP/$archive" -C "$RUNNER_TEMP/crane" crane
echo "$RUNNER_TEMP/crane" >>"$GITHUB_PATH"
echo "$GITHUB_TOKEN" | "$RUNNER_TEMP/crane/crane" auth login ghcr.io --username "$GITHUB_ACTOR" --password-stdin
