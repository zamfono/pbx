# Sourced by `run.sh`: the stack's own prerequisites (bring-up and tenant configuration — REUSE
# skips both, run.sh's own usage block) as functions, plus the selectable named steps that sit
# either side of the scenario loop in a full run (`runtime-asserts`, `prompts`, `caddy`, `stun`,
# `backups` and `updater`; `trunk-status` and `cert-sync` wrap their own files' bodies as
# `run_trunk_status_step`/`run_cert_sync_step`, called directly by run.sh).
#
# Reads and sets `run.sh`'s own compose, run_dir, here, api_base, API_PORT, FWD, RUNTIME,
# MAIN_DID, FQDN and fail, and test/stack.sh's helpers; sets SIP_USERNAME and SIP_PASSWORD for
# `run-scenarios.sh` to read.

# The stack's `.env`, then the stack itself, started fresh or, with UPGRADE_FROM, upgraded from
# a release (upgrade.sh), migrate's exit checked, and the TLS transport on its certificate
# (cert-sync.sh's `await_certificate_synced`). Skipped entirely under REUSE.
bring_up_stack() {
  # Checked before anything binds.
  stack_port_free "$API_PORT"

  # Stands alone, before the stack this run drives comes up: its own bring-up and tear-down of a
  # single service on a second, bridge-backed network (runtime-asserts.sh).
  assert_public_network_address

  # A throwaway tenant, its .env written by setup.sh from the answers an operator gives it; the
  # owner's password is hashed by the api image under test, and the host agent drives the runtime
  # this run brings the stack up on (§6.3 "Updates"). The defaults compose.yaml gives everything
  # else hold for the scenarios: HEP_ENABLED is on (§7), as the `*-sip-log-*` scenarios need.
  # EXTERNAL_IPV4 is `netns`'s fixed address on `internal` (compose.test.yaml), Asterisk's, where the
  # sipp peers send their media.
  echo '== writing .env with setup.sh =='
  stack_write_env "$run_dir" CI 10.213.47.10
  # /metrics behind the harness's own token, set the way deploy/README.md tells an operator to,
  # so `sip-ban.sh` can read it (§7).
  # shellcheck source=../../deploy/setup/envfile.sh
  (. "$repo/deploy/setup/envfile.sh" && set_env_line "$run_dir/.env" METRICS_TOKEN "$METRICS_TOKEN") \
    || fail 'could not set METRICS_TOKEN in .env'
  write_ports_overlay

  if [ -n "${UPGRADE_FROM:-}" ]; then
    upgrade_from_release
  else
    echo '== bringing the stack up =='
    stack_recreate
  fi
  # api's and core's healthchecks, the other prerequisite of a tenant driven over REST, are what
  # `stack_recreate` waited for.
  echo '== §6.3 Runtimes: migrate ran to completion before api started =='
  stack_assert_migrated
  await_certificate_synced
}

# On some GitHub runners the runner agent listens on 127.0.0.2:443 (/opt/hca/outbound-proxy,
# actions/runner-images#15496), and a listener on one address keeps Docker and rootful Podman alike
# from binding the wildcard 443 compose.ports.yaml publishes, so the stack never came up. The run
# therefore publishes 443 on 127.0.0.1 alone, the one address the harness reaches it on (`resolve`
# in `caddy_client`), and every other port as the ports file has it: the overlay is that file's own
# list, read through Compose, with `host_ip` set on 443, so it cannot drift from what operators run.
write_ports_overlay() {
  local ports=''
  # shellcheck disable=SC2086 # `COMPOSE` is split into its words by design
  ports=$($COMPOSE -f "$run_dir/compose.yaml" -f "$run_dir/compose.override.yaml" config \
    --format json | jq -c '.services.netns.ports
      | map(if .published == "443" then . + {host_ip: "127.0.0.1"} else . end)') || true
  if [[ $ports != '['*'"host_ip":"127.0.0.1"'* ]]; then
    fail "could not read netns's ports, 443 among them, from compose.ports.yaml: ${ports:-nothing}"
  fi
  printf 'services:\n  netns:\n    ports: !override %s\n' "$ports" >"$run_dir/$PORTS_OVERLAY"
}

# §6.3 Runtimes' own two ordering assertions (runtime-asserts.sh); selectable as `runtime-asserts`.
step_runtime_asserts() {
  assert_runtime_ordering
  assert_shared_namespace
  assert_asterisk_open_files
}

# §9.1: every prompt the core plays ships in the asterisk image; selectable as `prompts`.
step_prompts() {
  bash "$here/prompts.sh" "$compose" \
    || fail "a prompt the core plays is missing from the asterisk image"
}

# §6.1: the stack as every real client reaches it, Caddy on 443 in front of api, at
# `https://$FQDN` with the certificate it serves trusted (issued by Caddy's local CA here,
# Caddyfile.local-ca): `/healthz`, a login through the page's forms from the stack's own origin
# (bootstrap-token.sh), and a REST call with the token that got.
# Selectable as `caddy`; cheap enough to run on every shard.
step_caddy() {
  echo "== §6.1 through Caddy: https://$FQDN, a login through the page's forms =="
  # `api` (test/api.sh) reads this step's api_base and token.
  local -x CURL_HOME
  local api_base=https://$FQDN token
  caddy_client
  caddy_healthz || fail "GET /healthz did not answer through Caddy"
  [ "$(curl -sS -o /dev/null -w '%{http_code}' "$api_base/readyz")" = 404 ] \
    || fail 'GET /readyz answered through Caddy, not 404'
  token=$(bash "$here/bootstrap-token.sh" "$api_base" "$OWNER_EMAIL" "$OWNER_PASSWORD" \
    "$api_base") || fail "the login's forms gave no access token through Caddy"
  api GET /users >/dev/null || fail "GET /users did not answer through Caddy"
  echo '   /healthz, the login and GET /users answered through Caddy, /readyz 404'
}

# §6.1 STUN: a Binding request from `sipp`, a peer on `internal`, to the stack's 3478/udp names that
# peer's own address and port (stun-binding.py). Selectable as `stun`; cheap enough to run on
# every shard.
step_stun() {
  echo '== §6.1 STUN: a Binding request to 3478/udp names the asking address =='
  dc exec -T sipp python3 - zamfono <"$here/stun-binding.py" \
    || fail "the stack's STUN server did not name the asking address"
}

# curl's own configuration, for every curl its caller runs, which declares CURL_HOME `local -x`:
# the FQDN at the stack's published 443, and Caddy's CA trusted.
caddy_client() {
  CURL_HOME=$run_dir/caddy-client
  mkdir -p "$CURL_HOME"
  dc exec -T proxy cat /data/caddy/pki/authorities/local/root.crt \
    >"$CURL_HOME/root.crt" || fail "Caddy's local CA has no root certificate"
  printf 'resolve = %s:443:127.0.0.1\ncacert = %s\n' "$FQDN" "$CURL_HOME/root.crt" \
    >"$CURL_HOME/.curlrc"
}

# Whether Caddy answers `GET /healthz` with the health document, through `caddy_client`'s curl.
caddy_healthz() {
  [[ $(curl -sS -o /dev/null -w '%{http_code} %{content_type}' "https://$FQDN/healthz") \
    == @(200|503)' application/health+json' ]]
}

# The tenant §8's scenarios are played against, built over the REST API the way an operator
# builds one (`configure.sh`). Sets SIP_USERNAME and SIP_PASSWORD for the scenario loop and for
# `save_state` (reuse.sh). Skipped entirely under REUSE, whose `load_state` sets the same two
# variables from what this left behind on an earlier run.
configure_tenant() {
  echo '== configuring the tenant over REST =='
  api GET /users >/dev/null || fail "GET /users did not answer for the bootstrap token"
  # Asterisk identifies a trunk by source address (§5.6), so the calling container's address
  # becomes the trunk's host and the answering container's subnet the device's allowlist.
  local trunk_ip phone_ip phone_cidr
  trunk_ip=$(container_ip sipp)
  phone_ip=$(container_ip sipp-phone)
  phone_cidr="${phone_ip%.*}.0/24"
  read -r SIP_USERNAME SIP_PASSWORD < <(
    bash "$here/configure.sh" "$api_base" "$token" "$trunk_ip" "$phone_cidr"
  ) || fail "the tenant could not be configured over REST"
  [ -n "${SIP_USERNAME:-}" ] || fail "no device credentials came back from the configuration step"
  echo "   device $SIP_USERNAME"
}

# §6.5 "Default target": the stack's start created a `local` target from BACKUP_PASSWORD, and a
# manual run against it creates the repository and backs up for real, through the image's own
# restic. Selectable as `backups`; cheap enough to run on every shard. Leaves
# `backed_up` set for `step_updater`.
step_backups() {
  echo '== backing up to the default local target =='
  local target_id run_id status='running' started=$SECONDS
  target_id=$(api GET /backups/targets | python3 -c '
import json, sys
local = [t for t in json.load(sys.stdin)["items"]
         if t["kind"] == "local" and t["params"].get("path") == "/backups/restic" and t["enabled"]]
print(local[0]["id"] if len(local) == 1 else "")
') || fail "GET /backups/targets did not answer"
  [ -n "$target_id" ] || fail "the stack has no default local backup target"
  run_id=$(api POST /backups/runs "{\"targetId\":\"$target_id\"}" | jsonfield id) \
    || fail "POST /backups/runs refused the default target"
  # The scheduler polls for queued runs; a first run also initializes the repository.
  poll 60 1 backup_run_ended "$run_id" || true
  [ "$status" = ok ] || fail "the backup run ended $status: $(api GET "/backups/runs/$run_id")"
  echo "   run $run_id ok after $((SECONDS - started))s"
  backed_up=true
}

# Whether backup run `$1` has ended, its status left in `status`.
backup_run_ended() {
  status=$(api GET "/backups/runs/$1" | jsonfield status) && [ "$status" != running ]
}

# §6.3 "Updates": once the host agent has run for the stack directory, which systemd would run
# and this step runs itself (setup/agent.sh), system.info carries the update status rather than
# why it has none, read by api from the agent's reports in .update, and system.update is judged
# there: from this checkout, which has no VERSION file, the agent reports no release and api
# refuses with 409 for that reason, before it asks the agent for anything. api asks it only once a backup has finished ok, so the step backs up first where
# this run has not (`step_backups`). Selectable as `updater`; after `backups`, on every shard,
# since it asks for the runtime of this run.
step_updater() {
  [ "${backed_up:-false}" = true ] || step_backups
  echo '== reaching the host agent through system.info and system.update =='
  local info refusal
  ZAMFONO_AGENT_TEST_TREE=1 ZAMFONO_RUNTIME=$RUNTIME bash "$run_dir/setup/agent.sh" || fail "the host agent's report failed"
  info=$(api GET /system/info) || fail "GET /system/info did not answer"
  printf '%s' "$info" | python3 -c '
import json, sys
info = json.load(sys.stdin)
update = info["update"]
if "unavailable" in update or "last" not in update:
    sys.exit("api cannot update the stack: %s" % json.dumps(update))
# §10.3 System, §10.4 "After a restart": core dates itself and the Asterisk it is connected to.
core = info["core"] or {}
if not core.get("startedAt") or not core.get("asteriskStartedAt"):
    sys.exit("system.info carries no core start times: %s" % json.dumps(core))
' || fail "system.info reports no usable update status, or no core start times"
  refusal=$(api_status POST /system/update '{"confirm":true}')
  case $refusal in
    # A checkout runs no release; a stack upgraded from one (UPGRADE_FROM) runs the build as the
    # next patch release, which GitHub's latest is not newer than.
    409$'\n'*'runs no release to update from'* | 409$'\n'*'is not newer than'*)
      echo "   refused as expected: ${refusal#*$'\n'}" ;;
    *) fail "system.update did not answer as expected: $refusal" ;;
  esac
}
