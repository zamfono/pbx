# Deploying Zamfono

Step by step, from a blank Debian 13 host to a running stack. Every other distribution works too;
only the package commands in step 2 differ. The design behind these steps is
[`docs/spec/06-deployment.md` §6](https://github.com/zamfono/pbx/blob/main/docs/spec/06-deployment.md).

Every release on GitHub carries these files as one download, `zamfono-deploy.tar.gz` (or `.zip`),
with `compose.yaml` pinned to that release's images (step 5):

| File                   | What it is                                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `compose.yaml`         | the stack; on its own it has no public reachability                                                                                 |
| `compose.ports.yaml`   | overlay: one stack on the host's own address, through published ports                                                               |
| `compose.macvlan.yaml` | overlay: the stack owns a public address of its own on a `public` network                                                           |
| `Caddyfile`            | the HTTPS front, Let's Encrypt included                                                                                             |
| `.env.example`         | every value the stack reads; copy to `.env`                                                                                         |
| `litestream.caddy`     | disaster-recovery add-on ([`docs/spec/06-deployment.md` §6.5](https://github.com/zamfono/pbx/blob/main/docs/spec/06-deployment.md)) |

`compose.pr.yaml` and `test.sh` stay in the repository: one runs a pull request's images for
review, the other tests this directory.

## 1. Pick a mode and a runtime

**Mode.** The one structural decision, and the overlay the stack runs with: `setup.sh` links it as
`compose.override.yaml`, which Compose reads beside `compose.yaml` on every command from then on:

| Mode                     | Use it when                                                  | Overlay                |
| ------------------------ | ------------------------------------------------------------ | ---------------------- |
| **A — one IP**           | one stack on a VPS or server with one public IPv4            | `compose.ports.yaml`   |
| **B — one IP per stack** | several stacks on one host, each on its own routed public IP | `compose.macvlan.yaml` |

**Runtime.** Docker Engine with Compose v2, or Podman 5 run as root. CI runs the stack on both.
Commands below are written with `docker compose`; on Podman type `podman compose` instead, with
the same arguments.

## 2. Install the runtime

### Docker

Install Docker Engine and its Compose plugin from Docker's own repository
(<https://docs.docker.com/engine/install/debian/>):

```bash
apt-get update && apt-get install -y ca-certificates curl
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \
  https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update && apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
```

**Mode A only:** turn off the userland proxy. Otherwise Docker starts one `docker-proxy` process
for each of the ~200 published RTP ports:

```bash
echo '{ "userland-proxy": false }' > /etc/docker/daemon.json
systemctl restart docker
```

Docker brings `unless-stopped` containers back after a reboot by itself. Its default `json-file`
log driver never rotates a container's log: cap it in `daemon.json`, or log to the journal, as
[Logs](#logs) shows.

### Podman

Run everything as root. Rootless Podman can bind neither ports below 1024 nor a macvlan address.
Podman needs a systemd host, since it runs healthchecks and restart policies through systemd.

```bash
apt-get update && apt-get install -y --no-install-recommends podman aardvark-dns ca-certificates curl
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \
  https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update && apt-get install -y docker-compose-plugin
systemctl enable --now podman.socket
```

`aardvark-dns` is what lets the services find each other by name. Without it `core` fails to
reach `asterisk`. `docker-compose-plugin` is the Compose provider `podman compose` hands the
files to, the same one CI uses; it talks to the root socket enabled above and needs no Docker
daemon. It comes from Docker's repository because mode B needs Compose 2.33 or newer, and
Debian's own `docker-compose` package is older. Use it as the provider: `podman-compose` does not
work at present, as the 1.3.0 that Debian 13 ships turns the services' healthchecks into shell
commands that fail, so `api` and `core` never report healthy and the stack never finishes coming
up.

Podman does **not** restart the stack after a reboot on its own: its `podman-restart.service`
only covers `restart: always`, and the stack uses `unless-stopped`. Step 7 adds a unit for that.

## 3. Network and firewall

### Mode A — one IP

Allow inbound, in the provider's firewall and the host's (if any):

| Port        | Protocol  | For                                                                 |
| ----------- | --------- | ------------------------------------------------------------------- |
| 22          | TCP       | SSH — not the stack's, but yours; restrict it to your IP if you can |
| 80          | TCP       | Let's Encrypt HTTP-01 challenge, redirect to HTTPS                  |
| 443         | TCP       | REST API, MCP, `/healthz`                                           |
| 5060        | UDP + TCP | SIP for trunks and allowlisted desk phones                          |
| 5061        | TCP       | SIP over TLS                                                        |
| 3478        | UDP       | STUN, for phones set to ask the stack for their public address      |
| 10000–10200 | UDP       | RTP; use your own range if you set `RTP_PORT_START`/`RTP_PORT_END`  |

Leave outbound open: the stack reaches Let's Encrypt, your SIP trunk, your mail relay and your
backup target.

Two things that catch people out:

- **Docker bypasses ufw and plain nftables INPUT rules** for published ports: they are forwarded
  through Docker's own chains. A host-level "deny" does not close them; the provider's firewall
  or the `DOCKER-USER` chain does.
- **Don't forget SSH.** A provider firewall that blocks everything not listed locks you out of
  the host the moment it is applied.

To go TLS-only, set `SIP_UDP_ENABLED=false` and/or `SIP_TCP_ENABLED=false` in `.env` (step 5) and
drop the matching 5060 rule; `STUN_ENABLED=false` likewise switches off STUN on 3478. `setup.sh`
asks for these and for the RTP range if you choose to change the ports.

### Mode B — one IP per stack

You need a block of public addresses routed to an interface on the host. The example is a Hetzner
dedicated server with a vSwitch; any provider that routes a subnet to you works the same way.

1. **Order the addresses.** In Hetzner Robot, order a public IPv4 subnet (a /27 holds about 30
   stacks; its first usable address is the gateway) and route it to a vSwitch. Note the VLAN id
   (4000–4091).
2. **Bring up the VLAN interface**, MTU 1400 and no address of its own. With systemd-networkd:

   ```ini
   # /etc/systemd/network/10-vswitch.netdev
   [NetDev]
   Name=vlan4000
   Kind=vlan
   MTUBytes=1400
   [VLAN]
   Id=4000

   # /etc/systemd/network/20-uplink.network — add to the physical interface's existing unit
   [Network]
   VLAN=vlan4000

   # /etc/systemd/network/30-vswitch.network
   [Match]
   Name=vlan4000
   [Link]
   MTUBytes=1400
   ```

   Then `networkctl reload`.

3. **Create the `public` network once**, with the block's first address as gateway:

   ```bash
   # Docker
   docker network create -d macvlan --subnet 203.0.113.32/27 --gateway 203.0.113.33 \
     -o parent=vlan4000 public
   # Podman: the metric makes this network's default route win over the stack's own bridge
   podman network create -d macvlan --subnet 203.0.113.32/27 --gateway 203.0.113.33 \
     -o parent=vlan4000 --interface-name vlan4000 -o metric=50 public
   ```

   Docker needs Engine 28 and Compose 2.33 or newer here: `compose.macvlan.yaml` gives `public`
   the default route with `gw_priority`, which older versions ignore, taking whichever network's
   name sorts first instead, so a stack directory named before `public` (`acme`, `kunde1`) would
   send its replies out through the host's address.

Each stack's address is public and untranslated, and no host firewall sits in front of it. The
ports it answers on are exactly those of the Mode A table; `SIP_UDP_ENABLED`, `SIP_TCP_ENABLED`
and `STUN_ENABLED` are how such a stack switches those listeners off. The host cannot reach a
stack's address from its parent interface (a macvlan property), so check a stack from outside.

Raise the kernel's inotify limit on a host with more than a few stacks. Every stack's processes
share it as root, and the Debian default of 128 runs out somewhere between 10 and 25 stacks:

```bash
echo 'fs.inotify.max_user_instances = 8192' > /etc/sysctl.d/90-zamfono.conf
sysctl --system
```

## 4. DNS

Point an **A record** for the stack's name (`FQDN`) at its address — the host's in mode A, the
stack's `STACK_IPV4` in mode B — before the first start, since Caddy asks Let's Encrypt for the
certificate right away. Add no AAAA record: the stack listens on IPv4 only.

## 5. Get the files and fill in `.env`

One directory per stack (here `/srv/zamfono`), holding the newest release's bundle:

```bash
mkdir -p /srv/zamfono && cd /srv/zamfono
curl -fsSL https://github.com/zamfono/pbx/releases/latest/download/zamfono-deploy.tar.gz \
  | tar xz --strip-components=1
```

For one particular release, replace `latest/download` with `download/vX.Y.Z`.

To check a download, save it to a file instead of piping it into `tar`. Each release lists the
archives' checksums in `SHA256SUMS`, which needs nothing beyond coreutils:

```bash
base=https://github.com/zamfono/pbx/releases/latest/download
curl -fsSLO "$base/zamfono-deploy.tar.gz" && curl -fsSLO "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS
tar xzf zamfono-deploy.tar.gz --strip-components=1
```

That proves the file arrived intact. Each release also carries a signed attestation that the
archives were built by this repository's release workflow at that tag, which proves where they
came from. Checking it needs GitHub CLI 2.49 or newer, logged in (`gh auth login`), so it is
usually easiest on your own machine, against the same file:

```bash
gh attestation verify zamfono-deploy.tar.gz --repo zamfono/pbx
```

On the server itself, Debian 13's own `gh` (2.46) has no `attestation` command; GitHub's
repository has a current one (<https://github.com/cli/cli/blob/trunk/docs/install_linux.md>).

A published release cannot change: GitHub locks its archives, `SHA256SUMS` and tag. Its images'
tags live in the registry, which no such lock covers, so the bundle's `DIGESTS` names the digest
of each image, and `setup.sh` and `update.sh` check every release image they pull against it: an
image tag moved since the release stops them before they change anything. Releases published
before this protection, 0.9.1 and earlier, are not locked. What none of this covers is a new
release cut with a maintainer's stolen credentials, as `RELEASING.md` says.

The bundle's `compose.yaml` pulls the images of its own release. Leave `ZAMFONO_VERSION` in `.env`
empty to keep it that way; set it only to follow something else, such as `edge` for testing,
whose images no `DIGESTS` names and neither script checks.

Then run the setup. From a release's bundle it first pulls the release's images and checks them
against `DIGESTS`, writing nothing where one differs. It then asks for everything only you know,
generates every secret, hashes the owner's password with the `api` image, writes `.env` readable
by root only, and warns about DNS, busy ports, Docker's userland proxy or a missing `public`
network:

```bash
./setup.sh
```

Besides the mode, the stack's names and numbers and the first owner, it asks for:

- a media storage limit, the most the stack's recordings, voicemail and uploads may take
  (`MEDIA_STORAGE_MAX`, e.g. `20G`; empty for none; see [Media storage limit](#media-storage-limit));
- whether webhooks, voice bots and backup targets may be on private networks
  (`ALLOW_PRIVATE_TARGETS`, `true` unless you answer otherwise; see
  [Private networks](#private-networks));
- the mail relay, if you have one;
- the Ringotel Admin API key, if the stack's users are to have Ringotel's apps
  (`RINGOTEL_API_TOKEN`; empty for none), shown neither as you type nor in the summary. The first
  start stores it encrypted, unchecked, so the owner can connect Ringotel right after the first
  login (`zamfono.help ringotel-setup`); later starts ignore it, and the owner changes the key
  through `settings.update`. Like the mail relay's password it stays in `.env`, which only root
  reads and which holds `SECRETBOX_KEY`, the key to the stored copy, anyway;
- if you choose to change the ports, SIP over UDP and TCP, STUN and the RTP range; otherwise each
  keeps its default.

Of the secrets it generates, it prints one, `METRICS_TOKEN`, once: the bearer token of `/metrics`
and the full `/healthz` ([Monitoring](#monitoring)), which `.env` keeps. `INTERNAL_TOKEN`, which
`api`, `core` and the proxy's certificate hook send to each other's internal endpoints, it never
prints.

Run as root on a host with apt, it offers a checkbox, ticked, to keep the host up to date on its
own: it installs `unattended-upgrades` for the distribution's packages, Podman among them, and
Docker's repository, every night at 04:00 host time after the stack's 03:00 backup, since Docker's
upgrade restarts every container. It never reboots; a kernel update waits until you do
(`/run/reboot-required`). The stack's images, Asterisk among them, are not host packages: its
automatic update (step 8) takes those. A second checkbox writes `HOST_CONTROL` to `.env`: with it,
the stack's owners switch those upgrades and reboot the host through the API, now or at a quiet
moment, and a new stack reboots a host that waits for it on its own (`zamfono.help update-stack`).
It is ticked in mode A and unticked in mode B, and false without a terminal unless set: leave it
off wherever stacks of others share the host, whose calls a reboot would drop too. As root on a
systemd host it also installs the host agent, which carries out updates through the API (step 8);
the stack directory and its files must then belong to root, as they do unpacked by root, and
`ZAMFONO_AGENT=false` leaves the agent out.

It uses dialogs where `whiptail` is installed (as on every Debian and Ubuntu) and plain prompts
elsewhere, or with `SETUP_PLAIN=1`. It never overwrites an `.env` that holds values, and refuses
while the stack's `db` volume from an earlier start exists: for a fresh start, run
`docker compose down -v` with the old `.env` first. For automation, every answer can come from the
environment under its `.env` name, plus `ZAMFONO_MODE` (`ports`/`macvlan`), `OWNER_PASSWORD`,
`UNATTENDED_UPGRADES` and `HOST_CONTROL` (`true`/`false`, false unless set);
`SETUP_NONINTERACTIVE=1` makes a missing one an error instead of a question. The header of
`setup.sh` lists them.

Last, in a terminal, it offers to start the stack (step 6), through the boot unit where it
installed one (step 7). Where its checks of DNS and ports warned, it shows the warnings first and
checks again on request, so you can fix DNS or the ports while it waits. Open the firewall
(step 3) first. While the stack's name does not resolve to its address alone, Enter answers Later,
since Let's Encrypt would fail the first certificate. Without a terminal it starts nothing.

### Or by hand

```bash
cp .env.example .env
ln -s compose.ports.yaml compose.override.yaml      # mode A; mode B: compose.macvlan.yaml
```

Set the address for your mode — exactly one of the two:

```bash
EXTERNAL_IPV4=198.51.100.7    # mode A: the host's public address; STACK_IPV4 stays empty
STACK_IPV4=203.0.113.34       # mode B: this stack's address in the block; EXTERNAL_IPV4 stays empty
```

Generate the secrets:

```bash
openssl rand -base64 32                       # JWT_SECRET
printf '1:%s' "$(openssl rand -base64 32)"    # SECRETBOX_KEY
openssl rand -hex 24                          # ARI_PASSWORD, and again for AMI_PASSWORD
openssl rand -hex 24                          # BACKUP_PASSWORD, and again for UPDATER_TOKEN (any value turns updates through the API on)
openssl rand -hex 32                          # METRICS_TOKEN
openssl rand -hex 32                          # INTERNAL_TOKEN (required)
```

**Keep a copy of `.env` outside the host.** `SECRETBOX_KEY` is the only way to read the encrypted
columns; a backup of the database is useless without it. `BACKUP_PASSWORD` opens the local backups:
with it set, the stack backs up every night to the `backups` volume on this host from its first
start. That covers a broken database or a bad upgrade, not a lost host: add a target elsewhere
(`backups.targets.create`) before you rely on the stack.

**Rotating `SECRETBOX_KEY`** later is a redeploy. Move the current value to
`SECRETBOX_KEY_PREVIOUS` and generate the new key one generation higher, `2:` after `1:`:

```bash
printf '2:%s' "$(openssl rand -base64 32)"    # the new SECRETBOX_KEY
```

Run `docker compose up -d`, wait for `api`'s log line `key rotation: {n} re-encrypted, 0 remaining`
(`system.health` reports the same count as `secrets:keyRotation`), then empty `SECRETBOX_KEY_PREVIOUS`.
Keep the retired key outside the stack, like `.env`, for as long as snapshots made under it are
retained: restoring one needs it as `SECRETBOX_KEY_PREVIOUS`.
`api` refuses to start while both keys carry the same generation.

Fill in `FQDN`, `COMPANY_NAME`, `MAIN_DID`, `COUNTRY`, `BOOTSTRAP_OWNER_EMAIL`,
`BOOTSTRAP_OWNER_NAME` and, if you have them, the mail relay (`SMTP_*`, `MAIL_FROM`) and the
Ringotel Admin API key (`RINGOTEL_API_TOKEN`). The comments in `.env.example` explain each value.
For updates through the API, install the host agent (step 8) with
`setup/agent.sh install docker`, or `podman`, as root.

The owner's password hash comes from the `api` image itself, so you never type a password into a
file:

```bash
read -rs PW && printf '%s' "$PW" | docker compose run --rm --no-deps -T api node hash-password.mjs
```

Put the result in `.env` **in single quotes**. An Argon2id hash contains `$`, and Compose reads an
unquoted `$` as a variable reference — the hash arrives with pieces missing and the owner can never
log in:

```bash
BOOTSTRAP_OWNER_PASSWORD_HASH='$argon2id$v=19$m=65536,p=4,t=3$...'
```

It is required: `api` refuses its first boot without it.

## 6. Start it

Unless `setup.sh` started it already:

```bash
docker compose up -d
```

`migrate` applies the schema and exits; `api` starts on its success, `core` once `api` is healthy.
The first boot seeds the owner, the settings, `MAIN_DID`, nine parking slots and the bundled hold
music, and never seeds again. Check it, from outside in mode B:

```bash
curl -sS https://<your FQDN>/healthz | jq .
```

Until a trunk carrying emergency calls exists, its check `trunks:emergency` fails, and with it the
whole document: `{"status":"fail"}` with 503. Every other check should pass; which one fails,
`system.health` shows an owner or admin, and `/healthz` shows the bearer of `METRICS_TOKEN`
([Monitoring](#monitoring)). If the request fails, `docker compose logs proxy api` shows whether
the certificate or the application is the problem; a certificate failure is almost always DNS or
port 80.

## 7. Podman only: start the stack at boot

`setup.sh` offers to install this unit, named after the stack directory, and then prints the
`systemctl` commands to start, stop and inspect the stack through it. By hand, one unit per
stack directory (here `/srv/zamfono`):

```ini
# /etc/systemd/system/zamfono.service
[Unit]
Description=Zamfono stack
Wants=network-online.target
After=network-online.target podman.socket
Requires=podman.socket

[Service]
Type=oneshot
RemainAfterExit=true
WorkingDirectory=/srv/zamfono
Environment=ZAMFONO_RUNTIME=podman
ExecStart=/srv/zamfono/setup/compose.sh up -d
ExecStop=/srv/zamfono/setup/compose.sh down

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload && systemctl enable zamfono.service
```

## 8. Upgrading

Run a backup first (`backups.runs.start`, `POST /backups/runs`). Then, in the stack directory:

```bash
cd /srv/zamfono
./update.sh            # the latest release; ./update.sh 0.2.1 for one in particular
./update.sh --check    # only say what an update would do
./update.sh --current  # the release this directory runs
```

It refuses to start with less than 3 GB free on the stack directory's filesystem, which a
release's images need, and refuses an older release. Then it:

1. downloads the release's bundle and checks it against the release's `SHA256SUMS`;
2. pulls the release's images and checks each against the bundle's `DIGESTS`, changing nothing
   where one differs;
3. unpacks the bundle over the stack directory;
4. changes `.env` only where it must: it moves `ZAMFONO_VERSION` along (below), and gives an
   empty or missing `METRICS_TOKEN` or `INTERNAL_TOKEN` a generated value, which it does not
   print (read it from `.env`). It lists the settings a newer `.env.example` introduced, which
   keep their defaults until you set them;
5. recreates the stack: on Podman through the boot unit of step 7 if there is one, otherwise
   taking the stack `down` first.

It then waits up to three minutes for every service to report healthy, and on Podman as long for
the boot unit's restart, stopping the unit where its start is still running then; an update that
stopped before that, a failed `up` or an unhealthy service, is finished by running `update.sh`
again once the cause is fixed, which takes the stack `down` first. Once the stack is healthy, it removes the Zamfono images no container uses,
those of earlier releases; other images on the host stay. A breaking release (a new minor while
0.x, a new major from 1.0.0 on) shows the release notes in between and asks first; `--yes`
answers for a run without a terminal.

**From an MCP client or the API**, the owner updates without a shell. `system.info` shows the
latest release, whether it can be installed this way, and how the last update went, whichever way
it ran. `system.update` installs it: only a newer release, a breaking one only when the owner sets
`breaking: true` after reading its upgrade notes, and only once a backup run finished `ok` within
the last hour. Notes that ask for work on the host, such as a new `.env` setting, still need
`update.sh` there. It needs `UPDATER_TOKEN` set in `.env`, which `setup.sh` does (empty turns
updates through the API off), and the host agent. With the owner's setting `autoUpdate` on (as it
is on a new stack), the stack installs a new release on its own, after a backup, at a quiet moment
with no call in progress, and mails the owners when that fails or when a breaking release waits
for them, which it never installs on its own (`zamfono.help update-stack`). Since 0.9.1 the stack
runs no `updater` service: `api` reads the host agent's reports and leaves it its requests itself,
and the agent removes the `updater` container an earlier release's `update.sh` left running.

**The host agent** runs `update.sh` on the host for `api`, as root, so no container holds the
runtime's socket. `setup.sh` installs it as root on a systemd host, as units named after the stack
directory: `<name>-agent.path`, which starts `<name>-agent.service` when `api` leaves a request in
`.update/requests`; `<name>-agent.timer`, which runs it every ten minutes; and a mount unit that
makes `.update/requests` a 1 MB tmpfs of its own, `nosuid`, `nodev` and `noexec`. `api` may write
there and nowhere else in the stack directory. The agent takes nothing but a known request, checks
every value, answers it, and reports in `.update/`, which only it writes and only root and root's
group, which `api` runs in, may enter (0750). It runs scripts of the stack directory as root, so it
runs nothing while the directory, anything in it or a directory above it could be written by
anyone but root. `update.sh`, run as root, keeps its units up to date with each release, and where
the agent is missing offers to install it; in a terminal it also asks once whether the stack's
owners may control the host while `.env` leaves `HOST_CONTROL` empty. By hand, and to remove it:

```bash
setup/agent.sh install docker   # or podman: the runtime the stack runs on
setup/agent.sh uninstall
journalctl -u zamfono-agent.service   # what it did; the update's own output is in .update/update.log
```

It needs Docker or rootful Podman as this README installs them, with root in a container being
root on the host: with Docker's `userns-remap` or rootless Podman, `api` cannot reach its
request directory, and updates through the API are refused. The stack directory must be on a
local disk, not a network filesystem, since its request directory is mounted at boot before the
network is up. systemd runs the agent through `/usr/local/libexec/zamfono-agent`, which checks
the directory before anything in it runs as root. Should that mount ever fail, systemd stops
starting the agent and, after many tries, its path unit: once the cause is fixed, run
`systemctl reset-failed zamfono-agent.path && systemctl start zamfono-agent.path` (the units are
named after the stack directory).

**By hand**, without the checks above: unpack the new bundle over the stack directory, then pull
and recreate:

```bash
curl -fsSL https://github.com/zamfono/pbx/releases/latest/download/zamfono-deploy.tar.gz \
  | tar xz --strip-components=1
docker compose pull
docker compose up -d
```

**Podman** refuses to replace `netns` while `asterisk`, `stun` and `proxy` still share its network
namespace, so `up -d` after a pull fails with "has dependent containers which must be removed
before it". Remove the containers first — `down` keeps every volume — or, with the boot unit of
step 7, restart it, which does the same:

```bash
podman compose pull
systemctl restart zamfono.service    # or: podman compose ... down && podman compose ... up -d
```

Read the new release's **Upgrade notes** in `CHANGELOG.md`, which the bundle holds and the release
page shows: anything an upgrade needs beyond these commands is there. Compare the new
`.env.example` with your `.env`: a release that adds a setting adds it there, and `update.sh`
names the ones `.env` lacks. If `ZAMFONO_VERSION` in `.env` pins a release (`0.3.1`) or a line
(`0.3`), `update.sh` changes it to the new release or its line, as `.env.example` describes; by
hand, change it yourself. On a line or `latest`, it tags the images it checked with that tag, so
every later `up` runs them. On `edge` it has no bundle to unpack or check: it pulls the newest
edge images and recreates the stack, files and images unchecked. It refuses an immutable `sha-`
build.

Migrations only go forward. A bad release is undone by stopping the stack, unpacking the previous
release's bundle (`download/vX.Y.Z`) and restoring the snapshot the upgrade began with, by its id
and without Litestream's copy, before `up -d`
([`docs/guide/restore.md`](https://github.com/zamfono/pbx/blob/main/docs/guide/restore.md),
"Rolling back a release").

`asterisk`, `stun` and `proxy` live in the network namespace of `netns`, which holds the stack's
address and published ports: each may restart or be recreated alone. Recreate `netns` only with
the whole stack (`up -d`), since they would stay on the old namespace.

## Private networks

Webhooks, voice bots (`webSocket` forward targets) and backup targets are servers the stack's
admins name, so the stack checks every address it connects them to, as it connects. It never
connects them to loopback, link-local addresses (the cloud metadata service at
`169.254.169.254` among them) or the stack's own Docker network, where its services live; a
receiver on the Docker host itself is reached at the host's LAN address, not that network's
gateway. Private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10` and
`fc00::/7`) are allowed while `ALLOW_PRIVATE_TARGETS` in `.env` is empty or `true`, as on premises,
where a webhook receiver or a NAS for backups sits on the LAN. Where several customers' stacks
share a host, those networks are yours, not theirs: set it to `false` and take it in with
`./setup/compose.sh up -d`. A receiver on the host's own LAN address in one of those ranges is then
refused too, so it needs a public address. A refused address shows as `forbidden address` in a webhook's
`lastError` or a backup run's error, and as `forbiddenAddress` in a voice bot call's trace.

A backup target's server is checked before restic or rclone starts. sftp and plain ftp then
connect to the address checked; for s3, webdav and ftps the tool resolves the name again itself,
so that TLS can check the certificate against it, and a name whose DNS answer changes in that
moment, or a server that redirects, could still lead it elsewhere.

## Media storage limit

`MEDIA_STORAGE_MAX` in `.env` bounds the stack's `media` volume, all of it: greetings, hold music
and other uploaded audio, voicemail and call recordings. Set it where several stacks share a host,
so that one customer's recordings or uploads cannot fill the disk for the others. The value is
bytes with an optional `K`, `M`, `G` or `T` (powers of 1024), e.g. `20G`; empty, the default, is
no limit. It is counted against the space the volume's files take on disk, not their lengths, so
many small files count a whole block each. A malformed value stops `api` and `core` at start with
a message naming it. Take a change in with `docker compose up -d`.

At or over the limit the stack takes no new data: uploads answer 507, no new call recording
starts (the call goes on unrecorded, and `core` logs a warning), and a caller to voicemail hears
that the mailbox is full and is counted as missed, and no greeting is recorded by phone. A
recording, message or greeting already running finishes, so the volume can pass the limit a little. `zamfono_media_bytes` against
`zamfono_media_limit_bytes` in `/metrics`, and the warning `media:storage` in the full
`/healthz` and `system.health`, show where it stands. Deleting voicemail or recordings
(`voicemails.delete`, `recordings.delete`, or a shorter `recording_retention_days`) frees space at
once; deleted uploaded audio only once the daily purge removes it,
`soft_delete_retention_days` later, since it can be restored until then.

## Your own overlay

Anything you add to the stack goes into an overlay of your own, `compose.local.yaml` in the
stack directory: the continuous replication below, an extra mount such as a backup disk
(mounted into `api` at `/backups/<name>`), and so on. Where that file exists, `update.sh` and
the boot unit of step 7 run Compose on `compose.yaml`, `compose.override.yaml` and
`compose.local.yaml`, so an update or a reboot keeps it, and no update writes it. Leave
`compose.override.yaml` alone: it is the link to the mode's published overlay, which an update
replaces. By hand, run Compose through `setup/compose.sh`, which names the same files and, as
root, gives an empty or missing `METRICS_TOKEN` or `INTERNAL_TOKEN` a generated value, as
`update.sh` does:

```bash
./setup/compose.sh up -d
```

## Continuous replication

The optional Litestream sidecar of `docs/spec/06-deployment.md` §6.5 goes into `compose.local.yaml`. A
starting point, with every `<…>` yours to fill in. The service must be called `litestream`,
since `litestream.caddy` routes `/metrics/litestream` to `litestream:9090`:

```yaml
# compose.local.yaml
services:
  litestream:
    image: litestream/litestream:<version> # an exact release, e.g. 0.5.17; a new 0.x minor is a migration
    command: replicate
    user: '1000:1000' # like every container writing the db volume
    depends_on:
      migrate:
        condition: service_completed_successfully
    networks:
      - internal
    environment:
      LITESTREAM_ACCESS_KEY_ID: <access key id>
      LITESTREAM_SECRET_ACCESS_KEY: <secret access key>
    volumes:
      - db:/data
      - ./litestream.yml:/etc/litestream.yml:ro
    restart: unless-stopped

  proxy:
    volumes:
      - ./litestream.caddy:/etc/caddy/conf.d/litestream.caddy:ro
```

```yaml
# litestream.yml
addr: ':9090' # metrics, published as /metrics/litestream
dbs:
  - path: /data/zamfono.sqlite3
    replica:
      url: s3://<bucket>/<path>
      region: <region>
      endpoint: <https://s3.example.com> # leave out for AWS
```

The bucket needs server-side encryption: the stream is not encrypted on the client, unlike the
restic repository. Keep a copy of both files with `.env`, since a restore needs them.

## Logs

`compose logs <service>` reads the running container's own log, and an upgrade recreates every
container. Where that log survives depends on the runtime's log driver:

- **Podman** on a systemd host logs to the journal (`podman info --format '{{.Host.LogDriver}}'`
  says `journald`), which outlives the container. Read an earlier container's log by its name, as
  `podman ps` shows it:

  ```bash
  journalctl CONTAINER_NAME=zamfono-core-1 --since yesterday
  ```

- **Docker** keeps a container's log in a file it deletes with the container, so a log from before
  the last upgrade is gone. To keep them, make the journal Docker's default log driver; containers
  created from then on, on the next `up -d` or upgrade, log there, and `journalctl` reads them as
  above:

  ```bash
  echo '{ "log-driver": "journald" }' > /etc/docker/daemon.json   # merge by hand if the file exists
  systemctl restart docker
  ```

  Staying on Docker's default `json-file` driver instead, cap each container's log file, which
  otherwise grows until the container is recreated:

  ```bash
  echo '{ "log-opts": { "max-size": "10m", "max-file": "5" } }' > /etc/docker/daemon.json   # merge by hand if the file exists
  systemctl restart docker
  ```

`compose.yaml` names no log driver itself: a host without journald could then start no container.
The journal survives a reboot only where it is persistent, which it is when `/var/log/journal`
exists.

## Lost second factor

Owners and admins pass a second factor at every password sign-in (`docs/spec/05-security.md` §5.2). Someone
who lost their authenticator app, passkeys and recovery codes is reset by an owner or admin with
`users.resetMfa` (an owner only by another owner), and sets the factor up again at their next
sign-in. An owner whom no other owner can reset is reset from the host, in the stack directory:

```bash
docker compose exec api node reset-mfa.mjs owner@example.com
```

It removes the owner's methods and recovery codes, signs them out everywhere, revokes the personal
access tokens they hold and writes the reset to the audit log. They then sign in with their
password and set up a second factor again.

## Monitoring

Point an uptime check at `https://<FQDN>/healthz`; its HTTP status suffices. The body is
`application/health+json`: a `status` that is the worst of the stack's checks and, only with
`Authorization: Bearer <METRICS_TOKEN>`, one entry per check under `checks`, which would tell
anyone else which protection or job is down; owners and admins read them with `system.health`.
`fail` (a closed or unmigrated database, `core` or its Asterisk down, no emergency trunk, no
usable certificate, a stopped SIP ban helper) answers 503; `warn` (an owed config
propagation or Ringotel push, configuration rows left out of the render, which `system.info`
names, a failed automatic update, an expiring certificate, secrets left under a retired key, a
media volume at its limit) answers 200 and is worth an alert of its own.

```bash
curl -sS https://pbx.example.com/healthz | jq -e '.status == "pass"'
```

For Prometheus, take `METRICS_TOKEN` from `.env`, where `setup.sh` and `update.sh` put one, and
scrape `https://<FQDN>/metrics` with `Authorization: Bearer <METRICS_TOKEN>`; with the variable
empty, `/metrics` answers 404. The Litestream overlay adds `/metrics/litestream` under the same
token.

```yaml
scrape_configs:
  - job_name: zamfono
    scheme: https
    authorization: { credentials: <METRICS_TOKEN> }
    static_configs: [{ targets: [pbx.example.com] }]
```

| Metric                                                                            | Alert when                                                                 |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `zamfono_ari_connected`                                                           | 0: `core` has lost Asterisk, no call works                                 |
| `zamfono_trunk_registered{trunk}`                                                 | 0 for a trunk that registers                                               |
| `zamfono_trunk_channels{trunk}` / `zamfono_trunk_max_channels{trunk}`             | in use reaches the maximum                                                 |
| `zamfono_backup_last_success_age_seconds{target}`                                 | above your backup interval plus a few hours (26 h for the nightly default) |
| `zamfono_certificate_sync_ok`                                                     | 0 for more than an hour                                                    |
| `zamfono_config_propagation_pending`, `zamfono_config_propagation_failures_total` | pending is 1                                                               |
| `zamfono_config_render_skipped_rows`                                              | above 0: `system.info` names the rows left out                             |
| `zamfono_auto_update_failed`, `zamfono_auto_update_failed_attempts`               | 1                                                                          |
| `zamfono_breaking_update_available`                                               | 1: a breaking release waits for an owner                                   |
| `zamfono_recording_mix_failures_total`                                            | it increases: raw recording files await salvage                            |
| `zamfono_media_bytes` / `zamfono_media_limit_bytes`                               | above 90 %: soon no uploads, recordings or voicemail are taken             |
| `zamfono_recordings_refused_total`                                                | it increases: calls go unrecorded at the media storage limit               |
| `zamfono_active_calls`, `zamfono_registered_devices`, `zamfono_db_bytes`          | for dashboards                                                             |
| `zamfono_api_request_seconds`, `zamfono_build_info{version, revision}`            | for dashboards                                                             |

## Next

Connect an MCP client and read [`docs/guide/`](https://github.com/zamfono/pbx/blob/main/docs/guide) — both are described in the
[top-level `README.md`](https://github.com/zamfono/pbx/blob/main/README.md), along with what to settle before you go live: emergency
calls, recording consent and backups.
