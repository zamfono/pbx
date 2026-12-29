#!/usr/bin/env bash
# §8 "Integration": brings the stack up on whichever runtime `$COMPOSE` names, drives the REST
# surface to configure a tenant, and runs the sipp scenarios against it.
#
# The four features §6.3 "Runtimes" says differ between Docker and Podman are what this guards, so
# it asserts each of them explicitly rather than inferring them from a call that happened to work.
# Local run: build the images first (`docker buildx bake --load`, docker-bake.hcl).
#
# Usage:
#   bash test/integration/run.sh
#     A full run: every prerequisite (bring-up, tenant configuration), every named step
#     (steps.sh, trunk-status.sh, propagation-owed.sh, asterisk-started.sh, host-update.sh,
#     sip-ban.sh, cert-sync.sh) and every scenario under scenarios/, in this file's order. cert-sync always
#     runs last.
#
#   ONLY=<glob>[,<glob>...] bash test/integration/run.sh
#     Only the scenarios and named steps whose name matches one of the (comma-separated) globs —
#     see only.sh. The stack's own prerequisites still run first (REUSE aside): a scenario needs
#     a configured tenant to run against regardless of which one was asked for.
#
#   KEEP=1 bash test/integration/run.sh
#     Leaves the stack and its directory up after the run (full or ONLY), so a failure can be
#     reproduced by hand, or a later REUSE=<dir> run can reuse it; the run prints the directory.
#
#   REUSE=<dir> bash test/integration/run.sh
#     Skips bring-up and tenant configuration against the stack a previous KEEP=1 run left up in
#     <dir>, recovering the tenant state that run's configure.sh produced (reuse.sh), then runs
#     straight into the selected steps and scenarios. Falls back to a fresh bring-up, with a
#     message, when no such stack is up.
#     API_PORT and the other env vars compose.test.yaml reads must be the same as the run that
#     left the stack up, since REUSE never re-runs `compose up`. A run that actually reused a
#     stack leaves it up on exit too (as if KEEP=1), so further REUSE runs can chase it; tear it
#     down by hand (the message on exit gives the exact command) once done.
#
#   SHARD=<k>/<n> bash test/integration/run.sh
#     Plays the k-th of n shares of the scenarios on a stack of its own; the named steps after the
#     scenarios run on the last shard only, which plays fewer scenarios to make up for them
#     (only.sh). CI plays the scenarios as two shards.
#
#   UPGRADE_FROM=latest|<X.Y.Z> bash test/integration/run.sh
#     Starts the stack as that release, from its published bundle and images, and upgrades it to
#     the build under test the way deploy/README.md step 8 does before anything else runs; what
#     that release seeded must survive (upgrade.sh). The release is 0.2.0 or later.
#
# Examples:
#   ONLY=inbound-hold bash test/integration/run.sh
#   KEEP=1 bash test/integration/run.sh
#   REUSE=/tmp/zamfono-it.Ab12Cd ONLY=inbound-hold bash test/integration/run.sh
#   REUSE=/tmp/zamfono-it.Ab12Cd ONLY='inbound-ring-group-voicemail,outbound-fallthrough' \
#     bash test/integration/run.sh
set -euo pipefail

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=$(CDPATH= cd -- "$here/../.." && pwd)
COMPOSE=${COMPOSE:-docker compose}
FQDN=pbx.ci.test
API_PORT=${API_PORT:-8130}
SCENARIOS_DIR="$here/scenarios"
# The images compose.test.yaml requires (the *_IMAGE variables), as docker-bake.hcl tags them:
# zamfono/<name>:ci unless the environment names others.
# shellcheck disable=SC2046 # NAME=value words, no spaces
export $("$repo/scripts/image-env.sh")
# cert-sync.sh's own Caddyfile (§6.4): an absolute path, for the same reason SCENARIOS_DIR is one.
CERT_SYNC_CADDYFILE="$here/Caddyfile.local-ca"
# The run's own overlay of compose.ports.yaml (steps.sh's `write_ports_overlay`), in the stack
# directory.
PORTS_OVERLAY=compose.ports-ci.yaml
# The group of the stack directory's .update, which api reads in (compose.test.yaml): whoever
# runs the suite owns the directory.
STACK_GID=$(id -g)
export API_PORT SCENARIOS_DIR CERT_SYNC_CADDYFILE FQDN STACK_GID
api_base=http://127.0.0.1:$API_PORT
MAIN_DID=+15551000
# The stack's /metrics token (steps.sh writes it into .env), a constant so REUSE reads it too.
METRICS_TOKEN=ci-metrics-token
# shellcheck source=../api.sh
. "$here/../api.sh"
# shellcheck source=../stack.sh
. "$here/../stack.sh"
# shellcheck source=scenarios/_lib.sh
. "$here/scenarios/_lib.sh"

# The stack runs from directory `$1` (test/stack.sh), as the Compose project of its name, which
# `compose` drives as one string (test/api.sh's `dc`). Its files are an operator's, compose.yaml
# and the compose.override.yaml link setup.sh makes for the mode, plus the run's own 443 overlay
# (steps.sh's `write_ports_overlay`) and compose.test.yaml; Compose reads the first two by itself
# only when no `-f` is given, so the test overlays' `-f` names them too. The run's state lives there too: REUSE's (reuse.sh's `save_state`) and the scenarios' (`STATE_DIR`,
# scenarios/_lib.sh's `state_file`).
use_run_dir() {
  run_dir=$1
  compose_args=(-p "$(stack_project "$run_dir")" -f "$run_dir/compose.yaml"
    -f "$run_dir/compose.override.yaml" -f "$run_dir/$PORTS_OVERLAY" -f "$here/compose.test.yaml")
  compose="$COMPOSE ${compose_args[*]}"
  STATE_FILE=$run_dir/integration-state
  STATE_DIR=$run_dir/state
  export STATE_DIR
}

# shellcheck source=diagnostics.sh
. "$here/diagnostics.sh"
# The failure path runs without errexit: a write that fails, the log's own on a full disk among
# them, must neither end the run before the diagnostics nor turn it into a silent exit.
fail() {
  set +e
  echo "FAIL: $*" >&2
  dump_diagnostics
  exit 1
}

# `KEEP=1` leaves the stack and its directory in place, so a CI failure can be reproduced by hand
# against the same containers that produced it, or a later `REUSE=<dir>` run can reuse it. A
# `REUSE` run that actually reused a stack (`$reused`, set below) leaves it up the same way,
# whether or not `KEEP=1` was also given: it is reusing a stack some other run owns tearing down,
# same as the run that left it up in the first place did under `KEEP=1`. Otherwise the run removes
# what it made: its project's containers and volumes, and its directory. Through `compose_args`,
# not `dc`: a `fail` in a function that holds a `compose` of its own, such as `stack_recreate`'s
# array (test/stack.sh), runs this trap in that function's scope.
cleanup() {
  [ -n "${run_dir:-}" ] || return 0
  if [ "${KEEP:-0}" = "1" ] || [ "${reused:-false}" = true ]; then
    echo "leaving the stack up: REUSE=$run_dir; when done," \
      "\`$COMPOSE -p $(stack_project "$run_dir") down -v && rm -rf $run_dir\`" >&2
    return
  fi
  # shellcheck disable=SC2086 # `COMPOSE` is split into its words by design
  $COMPOSE "${compose_args[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$run_dir"
}
trap cleanup EXIT

# It runs on the runtime `$COMPOSE` names, whose store holds the image: a Podman host need not
# have Docker at all, and Docker's client from v29 refuses the Docker-compatible API that Podman
# before 6 serves.
RUNTIME=${COMPOSE%% *}

# shellcheck source=only.sh
. "$here/only.sh"
# shellcheck source=reuse.sh
. "$here/reuse.sh"
# shellcheck source=runtime-asserts.sh
. "$here/runtime-asserts.sh"
# shellcheck source=steps.sh
. "$here/steps.sh"
# shellcheck source=trunk-status.sh
. "$here/trunk-status.sh"
# shellcheck source=propagation-owed.sh
. "$here/propagation-owed.sh"
# shellcheck source=asterisk-started.sh
. "$here/asterisk-started.sh"
# shellcheck source=host-update.sh
. "$here/host-update.sh"
# shellcheck source=sip-ban.sh
. "$here/sip-ban.sh"
# shellcheck source=cert-sync.sh
. "$here/cert-sync.sh"
# shellcheck source=upgrade.sh
. "$here/upgrade.sh"

reused=false
if [ -n "${REUSE:-}" ]; then
  use_run_dir "$REUSE"
  if stack_is_up; then
    echo "== REUSE: reusing the stack a previous KEEP=1 run left up in $run_dir =="
    reused=true
  else
    echo "REUSE: no stack is fully up in $REUSE; falling back to a fresh bring-up" >&2
  fi
fi
if [ "$reused" = false ]; then
  use_run_dir "$(mktemp -d "${TMPDIR:-/tmp}/zamfono-it.XXXXXX")"
  stack_dir_files "$run_dir"
fi
# Relative paths name the stack directory's own files, as they do for an operator.
cd "$run_dir"

[ "$reused" = true ] || bring_up_stack

name_selected runtime-asserts && step_runtime_asserts
name_selected prompts && step_prompts

echo '== obtaining a bootstrap token =='
stack_token

if [ -n "${UPGRADE_FROM:-}" ] && [ "$reused" = false ]; then
  upgrade_after=$run_dir/upgrade-after.tsv
  upgrade_snapshot "$upgrade_after"
  upgrade_verify "$UPGRADE_BEFORE" "$upgrade_after"
fi

name_selected caddy && step_caddy
name_selected stun && step_stun

if [ "$reused" = true ]; then
  load_state
else
  configure_tenant
  save_state
fi

# shellcheck source=run-scenarios.sh
. "$here/run-scenarios.sh"

# The steps below take about 3.5 min together (only.sh), on a token of their own: a full run's
# scenarios outlast most of the one they started with.
stack_token

name_selected backups && step_backups
name_selected updater && step_updater

if shard_owns_steps && name_selected trunk-status; then
  run_trunk_status_step
fi

if shard_owns_steps && name_selected propagation-owed; then
  run_propagation_owed_step
fi

if shard_owns_steps && name_selected asterisk-started; then
  run_asterisk_started_step
fi

if shard_owns_steps && name_selected host-update; then
  run_host_update_step
fi

if shard_owns_steps && name_selected sip-ban; then
  run_sip_ban_step
fi

# Last (see cert-sync.sh's own comment for why): every sipp scenario, including device-tls-srtp,
# has already run its teardown, and nothing after this reads through Asterisk's TLS transport or
# depends on api staying up.
if shard_owns_steps && name_selected cert-sync; then
  [ "$reused" = true ] \
    && echo 'REUSE: cert-sync restarts api again; safe, but repeats the brief TLS-registration outage §6.4 describes' >&2
  run_cert_sync_step
fi

echo PASS
