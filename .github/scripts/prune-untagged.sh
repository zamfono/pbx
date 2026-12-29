#!/bin/bash
# Deletes the untagged versions of the stack's images (docs/spec/06-deployment.md §6.3 "Images")
# that nothing tagged needs, run by ghcr-prune.yaml.
#
# Usage: prune-untagged.sh <package>...
# Needs GH_TOKEN and ORG (the package owner), and crane on PATH, in the environment. KEEP_DAYS
# spares every version younger than that many days; DRY_RUN=1 only lists what it would delete.
#
# In ghcr.io, untagged is not unused: a tagged index's per-platform images are untagged versions
# of their own, and so is anything that refers to a tagged image (an attestation, a signature).
# Deleting one breaks the tag, and with a release's tag every operator's update, which checks the
# release's DIGESTS. So every tagged version is walked, its manifest and those it names, and what
# that reaches is kept; so is every version whose manifest's `subject` is kept. Only what is left,
# untagged, unreached and older than KEEP_DAYS, goes: what ci.yaml's `push` pushed for a run that
# never published, and what a pruned tag (prune-sha-images.sh) left behind.
set -euo pipefail
# shellcheck source=.github/scripts/ghcr-versions.sh
. "$(dirname "$0")/ghcr-versions.sh"

: "${KEEP_DAYS:?}"
cutoff=$(date -u -d "-$KEEP_DAYS days" +%Y-%m-%dT%H:%M:%SZ)

# Marks digest `$2` of package `$1` reached, and every manifest its own manifest names.
reach() {
  local child manifest
  [ -z "${reached[$2]:-}" ] || return 0
  reached[$2]=1
  manifest=$(crane manifest "ghcr.io/$ORG/$1@$2")
  for child in $(jq -r '.manifests[]?.digest' <<<"$manifest"); do
    reach "$1" "$child"
  done
}

total=0
for name in "$@"; do
  echo "== $ORG/$name"
  declare -A reached=()
  listing=$(all_versions "$name")
  [ -n "$listing" ] || continue
  while read -r _ digest _ tags; do
    [ "$tags" = - ] || reach "$name" "$digest"
  done <<<"$listing"
  # An untagged version that refers to a kept one, and whatever it names in turn, until nothing
  # more is reached; then what is left, each with its id, creation time and digest.
  rest=$(awk '$4 == "-"' <<<"$listing")
  while :; do
    left='' more=false
    while read -r id digest created _; do
      if [ -z "$id" ] || [ -n "${reached[$digest]:-}" ]; then
        continue
      fi
      subject=$(crane manifest "ghcr.io/$ORG/$name@$digest" | jq -r '.subject.digest // empty')
      if [ -n "$subject" ] && [ -n "${reached[$subject]:-}" ]; then
        reach "$name" "$digest"
        more=true
      else
        left+="$id $digest $created"$'\n'
      fi
    done <<<"$rest"
    rest=$left
    [ "$more" = true ] || break
  done
  young=0 gone=0
  while read -r id digest created; do
    [ -n "$id" ] || continue
    if [[ $created > $cutoff ]]; then
      young=$((young + 1))
    elif [ "${DRY_RUN:-0}" = 1 ]; then
      echo "would delete $id $digest (created $created)"
      gone=$((gone + 1))
    else
      delete_version "$name" "$id" "$digest, created $created"
      gone=$((gone + 1))
    fi
  done <<<"$rest"
  echo "$(wc -l <<<"$listing") versions: ${#reached[@]} reached from a tag, kept;" \
    "$young unreached but younger than $KEEP_DAYS days, kept; $gone unreached and older," \
    "$([ "${DRY_RUN:-0}" = 1 ] && echo 'to delete' || echo deleted)"
  total=$((total + gone))
  unset reached
done
echo "$total versions $([ "${DRY_RUN:-0}" = 1 ] && echo 'would be deleted' || echo 'deleted')"
