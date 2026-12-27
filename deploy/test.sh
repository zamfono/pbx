#!/bin/sh
# Verifies the compose stack, the release bundle, setup.sh, update.sh and the Caddyfile
# (docs/spec/06-deployment.md §6.3). Run from anywhere; it resolves its own paths from its own location.
#
# Caddy isn't assumed to be installed on the host (it isn't, on the CI runner): the Caddyfile is
# validated inside the `proxy` image instead: the one PROXY_IMAGE, docker-bake.hcl's variable,
# names (CI's own build), else one bake builds fresh here under :test. setup.sh checks COUNTRY
# with the `api` image API_IMAGE names, built the same way.
set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
repo_root=$(CDPATH='' cd -- "$script_dir/.." && pwd)

if [ -z "${PROXY_IMAGE:-}" ]; then
  PROXY_IMAGE=zamfono/proxy:test
  export PROXY_IMAGE
  (cd "$repo_root" && docker buildx bake --load proxy) >/dev/null
fi
if [ -z "${API_IMAGE:-}" ]; then
  API_IMAGE=zamfono/api:test
  export API_IMAGE
  (cd "$repo_root" && docker buildx bake --load api) >/dev/null
fi

echo "==> compose config (ports overlay, .env.example values)"
env_file=$(mktemp)
bundle_dir=$(mktemp -d)
trap 'rm -rf "$env_file" "$bundle_dir"' EXIT
# Only the variables compose.yaml has no fallback for need a value; the rest are meant to be
# exercised at their documented defaults.
required=$(grep -ohE '\$\{[A-Z0-9_]+(:?\?[^}]*)?\}' "$script_dir/compose.yaml" "$script_dir/compose.ports.yaml" \
  | sed -E 's/^\$\{([A-Z0-9_]+).*/\1/' | sort -u | paste -sd'|')
sed -E "s/^($required)=\$/\1=placeholder/" "$script_dir/.env.example" >"$env_file"
(cd "$script_dir" && docker compose --env-file "$env_file" -f compose.yaml -f compose.ports.yaml config) >/dev/null

echo "==> compose config: netns holds the namespace and its ports, asterisk, stun and proxy join it (§6.1)"
(cd "$script_dir" && docker compose --env-file "$env_file" -f compose.yaml -f compose.ports.yaml \
  config --format json) | python3 -c '
import json, sys
s = json.load(sys.stdin)["services"]
for name in ("asterisk", "stun", "proxy"):
    assert s[name].get("network_mode") == "service:netns", name + " does not join netns"
    assert not s[name].get("ports") and not s[name].get("networks"), name + " has a network of its own"
assert s["netns"].get("ports"), "netns publishes no port"
'

echo "==> compose config (reviewer override, compose.pr.yaml)"
pr_config=$(cd "$script_dir" && ZAMFONO_PR=1-0123abc docker compose --env-file "$env_file" \
  -f compose.yaml -f compose.ports.yaml -f compose.pr.yaml config)
echo "$pr_config" | grep -qx '    image: ghcr.io/zamfono/api-pr:1-0123abc'
echo "$pr_config" | grep -qx '    image: ghcr.io/zamfono/proxy-pr:1-0123abc'
[ "$(echo "$pr_config" | grep -cx '    image: ghcr.io/zamfono/asterisk-pr:1-0123abc')" = 2 ]   # asterisk and stun
[ "$(echo "$pr_config" | grep -cx '      ZAMFONO_VERSION: 1-0123abc')" = 2 ]
# Without ZAMFONO_PR, Compose stops rather than run a release; ZAMFONO_VERSION does not stand in.
if (cd "$script_dir" && ZAMFONO_VERSION=1 docker compose --env-file "$env_file" \
  -f compose.yaml -f compose.ports.yaml -f compose.pr.yaml config) >/dev/null 2>&1; then
  echo "compose.pr.yaml ran without ZAMFONO_PR" >&2
  exit 1
fi

echo "==> release bundle (.github/scripts/deploy-bundle.sh)"
# With the digests the stub runtime of update-test.sh reports for its images.
bash -c '. "$1" && stub_digests' _ "$script_dir/test-stubs/docker" >"$bundle_dir/digests"
# One that misses an image compose.yaml runs is refused.
grep -v '^core ' "$bundle_dir/digests" >"$bundle_dir/digests-core"
if bash "$repo_root/.github/scripts/deploy-bundle.sh" 1.2.3 "$bundle_dir/y" "$bundle_dir/digests-core" 2>/dev/null; then
  echo "deploy-bundle.sh packed a release without core's digest" >&2
  exit 1
fi
bash "$repo_root/.github/scripts/deploy-bundle.sh" 1.2.3 "$bundle_dir" "$bundle_dir/digests"
(cd "$bundle_dir" && sha256sum -c --quiet SHA256SUMS)
mkdir "$bundle_dir/x"
tar -xzf "$bundle_dir/zamfono-deploy.tar.gz" -C "$bundle_dir/x" --strip-components=1
[ "$(cat "$bundle_dir/x/VERSION")" = 1.2.3 ]
cmp "$bundle_dir/x/DIGESTS" "$bundle_dir/digests"
# ZAMFONO_VERSION empty, as .env.example leaves it: every image is the bundle's own release.
bundle_images=$(cd "$bundle_dir/x" && ZAMFONO_VERSION='' docker compose --env-file "$env_file" \
  -f compose.yaml -f compose.ports.yaml config --images)
if [ -z "$bundle_images" ] || echo "$bundle_images" | grep -v ':1\.2\.3$'; then
  echo "the bundle's compose.yaml runs an image that is not the release's own" >&2
  exit 1
fi
# update.sh checks the release images Compose's config names (setup/checks.sh, release_images):
# all five, and not one compose.local.yaml puts in place of the release's.
release_images() {
  (cd "$bundle_dir/x" && ZAMFONO_VERSION=1.2.4 docker compose --env-file "$env_file" -f compose.yaml \
    -f compose.ports.yaml "$@" config | bash -c '. setup/checks.sh && release_images 1.2.4' | paste -sd' ')
}
[ "$(release_images)" = 'api asterisk core migrate proxy' ]
printf 'services:\n  api:\n    image: ghcr.io/zamfono/api:mine\n' >"$bundle_dir/x/compose.local.yaml"
[ "$(release_images -f compose.local.yaml)" = 'asterisk core migrate proxy' ]
rm "$bundle_dir/x/compose.local.yaml"

echo "==> setup.sh (non-interactive, in the unpacked bundle)"
[ -x "$bundle_dir/x/setup.sh" ]
[ -f "$bundle_dir/x/CHANGELOG.md" ]
# The password hasher defaults to the bundle's own api image.
(cd "$bundle_dir/x" && bash -c '. setup/checks.sh && api_image') | grep -qx 'ghcr.io/zamfono/api:1.2.3'
# run_setup [NAME=VALUE...] — setup.sh with every answer from the environment, plus these.
run_setup() {
  # Never the host agent: its units would be this host's, started on a directory this test removes.
  # ZAMFONO_VERSION=edge: no image of the bundle's 1.2.3 exists to check against its DIGESTS, which
  # update-test.sh tests on a stub runtime.
  (cd "$bundle_dir/x" && env SETUP_NONINTERACTIVE=1 ZAMFONO_AGENT=false ZAMFONO_API_IMAGE="$API_IMAGE" \
    ZAMFONO_VERSION=edge \
    ZAMFONO_MODE=ports EXTERNAL_IPV4=198.51.100.7 \
    FQDN=pbx.example.com COMPANY_NAME="O'Brien & \$ons" MAIN_DID=+4930123456 COUNTRY=de \
    BOOTSTRAP_OWNER_NAME=Owner BOOTSTRAP_OWNER_EMAIL=owner@example.com \
    BOOTSTRAP_OWNER_PASSWORD_HASH='$argon2id$v=19$m=65536,p=4,t=3$c2FsdA$aGFzaA' \
    "$@" ./setup.sh </dev/null >"$bundle_dir/setup.out" 2>&1)
}
# Without the owner's password or its hash, a relay notwithstanding, nothing is written.
if run_setup BOOTSTRAP_OWNER_PASSWORD_HASH= SMTP_HOST=smtp.example.com MAIL_FROM=pbx@example.com \
  || [ -e "$bundle_dir/x/.env" ]; then
  echo "setup.sh wrote an .env without the owner's password" >&2
  exit 1
fi
# A TZ that names no time zone is refused before anything is written.
if run_setup TZ=Europe/Viena || [ -e "$bundle_dir/x/.env" ]; then
  echo "setup.sh took TZ=Europe/Viena" >&2
  exit 1
fi
# A COUNTRY api's first boot refuses (UK is no ISO 3166-1 code; GB is) is refused here already.
if run_setup COUNTRY=UK || [ -e "$bundle_dir/x/.env" ]; then
  echo "setup.sh took COUNTRY=UK, which api's first boot refuses" >&2
  exit 1
fi
# An RTP range that takes in STUN's port, or ends below its start, is refused.
for range in 'RTP_PORT_START=3000 RTP_PORT_END=4000' 'RTP_PORT_START=20000 RTP_PORT_END=19000'; do
  # shellcheck disable=SC2086 # two NAME=VALUE words
  if run_setup $range || [ -e "$bundle_dir/x/.env" ]; then
    echo "setup.sh took $range" >&2
    exit 1
  fi
done
# A hash that is no Argon2id one, and an owner's password under 8 characters, are refused.
if run_setup BOOTSTRAP_OWNER_PASSWORD_HASH=secret || [ -e "$bundle_dir/x/.env" ]; then
  echo "setup.sh took a BOOTSTRAP_OWNER_PASSWORD_HASH that is no Argon2id hash" >&2
  exit 1
fi
if run_setup BOOTSTRAP_OWNER_PASSWORD_HASH= OWNER_PASSWORD=short || [ -e "$bundle_dir/x/.env" ]; then
  echo "setup.sh took an OWNER_PASSWORD under 8 characters" >&2
  exit 1
fi
# An UNATTENDED_UPGRADES, HOST_CONTROL or ALLOW_PRIVATE_TARGETS that is neither true nor false,
# and a MEDIA_STORAGE_MAX api and core would refuse to start on, are refused; the apt file the
# first writes parses.
for answer in UNATTENDED_UPGRADES=yes HOST_CONTROL=yes MEDIA_STORAGE_MAX=20GB MEDIA_STORAGE_MAX=0G \
  ALLOW_PRIVATE_TARGETS=no; do
  if run_setup "$answer" || [ -e "$bundle_dir/x/.env" ]; then
    echo "setup.sh took $answer" >&2
    exit 1
  fi
done
if command -v apt-config >/dev/null; then
  (cd "$bundle_dir/x" && bash -c '. setup/host-updates.sh && host_updates_text') >"$env_file.apt"
  apt-config -c "$env_file.apt" dump | grep -qF 'Origins-Pattern:: "origin=Docker,label=Docker CE'
  rm "$env_file.apt"
fi
# While the stack's database volume from an earlier start exists, a new .env is refused.
docker volume create x_db >/dev/null
if run_setup || [ -e "$bundle_dir/x/.env" ]; then
  docker volume rm x_db >/dev/null
  echo "setup.sh wrote an .env beside the database volume of an earlier start" >&2
  exit 1
fi
docker volume rm x_db >/dev/null
# An FQDN in capitals is written in lower case, the form Caddy names its certificate by.
run_setup FQDN=Pbx.Example.com
(cd "$bundle_dir/x" && docker compose config) | grep -qF 'FQDN: pbx.example.com' || {
  echo "setup.sh wrote FQDN=Pbx.Example.com as given" >&2
  exit 1
}
rm -f "$bundle_dir/x/.env" "$bundle_dir/x/compose.override.yaml"
# The listeners and the RTP range reach the services and the published ports.
run_setup SIP_UDP_ENABLED=false STUN_ENABLED=false RTP_PORT_START=20000 RTP_PORT_END=20100
net_config=$(cd "$bundle_dir/x" && docker compose config)
for line in 'SIP_UDP_ENABLED: "false"' 'SIP_TCP_ENABLED: "true"' 'STUN_ENABLED: "false"' \
  'RTP_PORT_START: "20000"' 'published: "20100"'; do
  echo "$net_config" | grep -qF "$line" || {
    echo "setup.sh's network answers did not reach compose: no $line" >&2
    exit 1
  }
done
# Unasked, there is no Ringotel API key.
[ "$(echo "$net_config" | grep -cF 'RINGOTEL_API_TOKEN: ""')" = 1 ] || {
  echo "setup.sh wrote a Ringotel API key nobody gave" >&2
  exit 1
}
rm -f "$bundle_dir/x/.env" "$bundle_dir/x/compose.override.yaml"
run_setup TZ=Europe/Vienna MEDIA_STORAGE_MAX=20G RINGOTEL_API_TOKEN='rt-$ecret'
[ "$(stat -c %a "$bundle_dir/x/.env")" = 600 ]
# The mode's overlay is linked as compose.override.yaml, which a plain `compose` reads.
[ "$(readlink "$bundle_dir/x/compose.override.yaml")" = compose.ports.yaml ]
setup_config=$(cd "$bundle_dir/x" && docker compose config)
echo "$setup_config" | grep -qF 'published: "5061"'
echo "$setup_config" | grep -qF "COMPANY_NAME: O'Brien & \$\$ons"
echo "$setup_config" | grep -qF 'BOOTSTRAP_OWNER_PASSWORD_HASH: $$argon2id$$v=19$$m=65536,p=4,t=3$$c2FsdA$$aGFzaA'
echo "$setup_config" | grep -qF 'COUNTRY: DE'
echo "$setup_config" | grep -qF 'TZ: Europe/Vienna'
# Without a terminal, nobody was asked: the owners do not control the host unless told so.
[ "$(echo "$setup_config" | grep -cF 'HOST_CONTROL: "false"')" = 1 ]   # api's
echo "$setup_config" | grep -qE 'SECRETBOX_KEY: "?1:'
echo "$setup_config" | grep -qE 'BACKUP_PASSWORD: "?[0-9a-f]{48}'
echo "$setup_config" | grep -qF 'source: backups'
# The media storage limit reaches api and core (§11.6).
[ "$(echo "$setup_config" | grep -cF 'MEDIA_STORAGE_MAX: 20G')" = 2 ]
# A generated 256-bit METRICS_TOKEN reaches api and proxy, and setup.sh printed it once.
metrics_token=$(echo "$setup_config" | sed -nE 's/^ *METRICS_TOKEN: "?([0-9a-f]{64})"?$/\1/p' | sort -u)
[ -n "$metrics_token" ] && [ "$(echo "$setup_config" | grep -cE "METRICS_TOKEN: \"?$metrics_token")" = 2 ] || {
  echo "setup.sh generated no 256-bit METRICS_TOKEN for api and proxy" >&2
  exit 1
}
[ "$(grep -cF "$metrics_token" "$bundle_dir/setup.out")" = 1 ] || {
  echo "setup.sh did not print METRICS_TOKEN once" >&2
  exit 1
}
# A generated 256-bit INTERNAL_TOKEN reaches api, core and proxy (§3.1), and is never printed.
internal_token=$(echo "$setup_config" | sed -nE 's/^ *INTERNAL_TOKEN: "?([0-9a-f]{64})"?$/\1/p' | sort -u)
[ -n "$internal_token" ] && [ "$(echo "$setup_config" | grep -cE "INTERNAL_TOKEN: \"?$internal_token")" = 3 ] || {
  echo "setup.sh generated no 256-bit INTERNAL_TOKEN for api, core and proxy" >&2
  exit 1
}
if grep -qF "$internal_token" "$bundle_dir/setup.out"; then
  echo "setup.sh printed INTERNAL_TOKEN" >&2
  exit 1
fi
# The Ringotel API key reaches api alone, and is never printed.
[ "$(echo "$setup_config" | grep -cF 'RINGOTEL_API_TOKEN: rt-$$ecret')" = 1 ] || {
  echo "setup.sh did not write RINGOTEL_API_TOKEN for api alone" >&2
  exit 1
}
if grep -qF 'rt-$ecret' "$bundle_dir/setup.out"; then
  echo "setup.sh printed RINGOTEL_API_TOKEN" >&2
  exit 1
fi
# Unasked, private targets are allowed, in api and core alike (§3.1).
[ "$(echo "$setup_config" | grep -cF 'ALLOW_PRIVATE_TARGETS: "true"')" = 2 ] || {
  echo "setup.sh did not write ALLOW_PRIVATE_TARGETS=true for api and core" >&2
  exit 1
}
# A second run must refuse: the .env it would replace holds the only SECRETBOX_KEY.
if (cd "$bundle_dir/x" && ./setup.sh </dev/null >/dev/null 2>&1); then
  echo "setup.sh overwrote an existing .env" >&2
  exit 1
fi

# Asked in a terminal, the Ringotel API key is written to .env, an empty answer leaving it empty,
# and the confirmation says only whether one is set. Every other answer comes from the
# environment; the questions left: a mail relay (n), the key, other ports (n), Write (y), the
# checks' warnings where there are any (n: go on) and Start (n).
for key in rt-terminal-key ''; do
  rm -f "$bundle_dir/x/.env" "$bundle_dir/x/compose.override.yaml"
  printf 'n\n%s\nn\ny\nn\nn\n' "$key" | (cd "$bundle_dir/x" && env SETUP_PLAIN=1 ZAMFONO_AGENT=false \
    ZAMFONO_API_IMAGE="$API_IMAGE" ZAMFONO_VERSION=edge ZAMFONO_MODE=ports EXTERNAL_IPV4=198.51.100.7 \
    FQDN=pbx.example.com COMPANY_NAME=Acme MAIN_DID=+4930123456 COUNTRY=DE EXT_LENGTH=3 \
    TZ=Europe/Vienna MEDIA_STORAGE_MAX=20G ALLOW_PRIVATE_TARGETS=true UNATTENDED_UPGRADES=false \
    HOST_CONTROL=false BOOTSTRAP_OWNER_NAME=Owner BOOTSTRAP_OWNER_EMAIL=owner@example.com \
    BOOTSTRAP_OWNER_PASSWORD_HASH='$argon2id$v=19$m=65536,p=4,t=3$c2FsdA$aGFzaA' \
    script -qec ./setup.sh /dev/null) >"$bundle_dir/setup.out" 2>&1 || {
    cat "$bundle_dir/setup.out" >&2
    echo "setup.sh in a terminal failed" >&2
    exit 1
  }
  shown=none
  [ -z "$key" ] || shown="set"
  grep -qx "RINGOTEL_API_TOKEN='$key'" "$bundle_dir/x/.env" &&
    tr -d '\r' <"$bundle_dir/setup.out" | grep -qx "Ringotel API key: $shown" || {
    cat "$bundle_dir/setup.out" >&2
    echo "setup.sh did not take the Ringotel API key '$key' from the terminal, shown as $shown" >&2
    exit 1
  }
done

echo "==> the Podman boot unit and setup/compose.sh, with and without compose.local.yaml"
unit=$(cd "$bundle_dir/x" && bash -c '. setup/boot-unit.sh && unit_text')
echo "$unit" | grep -qx "ExecStart=$bundle_dir/x/setup/compose.sh up -d"
echo "$unit" | grep -qx 'Environment=ZAMFONO_RUNTIME=podman'
services=$(cd "$bundle_dir/x" && ZAMFONO_RUNTIME=docker setup/compose.sh config --services)
if echo "$services" | grep -qx litestream; then
  echo "setup/compose.sh ran a litestream service without compose.local.yaml" >&2
  exit 1
fi
printf 'services:\n  litestream:\n    image: busybox\n' >"$bundle_dir/x/compose.local.yaml"
services=$(cd "$bundle_dir/x" && ZAMFONO_RUNTIME=docker setup/compose.sh config --services)
echo "$services" | grep -qx litestream
echo "$services" | grep -qx asterisk
# The ports overlay still applies beside it.
(cd "$bundle_dir/x" && ZAMFONO_RUNTIME=docker setup/compose.sh config) | grep -qF 'published: "5061"'
rm "$bundle_dir/x/compose.local.yaml"

echo "==> update.sh (a local release, a stub runtime)"
bash "$script_dir/update-test.sh" "$bundle_dir/x"

echo "==> Caddyfile"
docker run --rm -e FQDN=x -v "$script_dir/Caddyfile:/etc/caddy/Caddyfile:ro" "$PROXY_IMAGE" \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 | grep -q "Valid configuration"

echo "==> Caddyfile with litestream.caddy (compose.local.yaml's mount)"
# Litestream serves its metrics at /metrics only, so the route hands it that path.
docker run --rm -e FQDN=x -v "$script_dir/Caddyfile:/etc/caddy/Caddyfile:ro" \
  -v "$script_dir/litestream.caddy:/etc/caddy/conf.d/litestream.caddy:ro" "$PROXY_IMAGE" \
  caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null |
  grep -qF '{"handler":"rewrite","uri":"/metrics"}]},{"handle":[{"handler":"reverse_proxy","upstreams":[{"dial":"litestream:9090"}]'

echo "OK"
