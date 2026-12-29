# 6. Deployment (Docker Compose)

## 6.1 Hosting & network model

A stack runs on any Linux host with a container runtime that implements the Compose Specification: Docker Engine with Compose v2, or Podman 5 with `podman compose`. Both are Apache 2.0 and free for commercial use.

The stack asks two things of that host:

- **One public IPv4 address per stack**, reachable on 80 and 443 (TCP), 5060 (UDP and TCP), 5061 (TCP), 3478 (UDP) and the RTP range (UDP).
- **Outbound internet access** from the `internal` network: Let's Encrypt, SIP trunks, the mail relay, backup targets and the Ringotel Admin API (§10.4).

Everything else is the operator's choice. The stack contains no host-specific values (§12 "Day-one discipline"). §6.2 walks through one deployment of each mode.

### Attachment modes

The stack attaches to its public address in one of two ways, selected by a compose overlay (§6.3):

| Overlay | Address | Setting in `.env` | For |
| --- | --- | --- | --- |
| **`compose.macvlan.yaml`** | The `netns` container owns the address itself, on a `macvlan` or `ipvlan` network named `public`. The host creates that network once, over an interface carrying routed public addresses. | `STACK_IPV4`: each stack takes one address. | several stacks per host |
| **`compose.ports.yaml`** | The stack uses the host's own address through published ports. | `EXTERNAL_IPV4`: tells Asterisk which address to write into SIP and SDP (§9.1). | a single stack on a machine with one address |

The macvlan mode has no NAT anywhere.

### One IP, three listeners

The `netns` container holds the stack's network namespace. It is an idle container of the `proxy` image that owns the address, the published ports and the attachment to `internal`, where it answers to the name `asterisk`. The `asterisk`, `stun` and `proxy` containers run with `network_mode: service:netns` and therefore bind their ports in that same namespace.

Three listeners split the one address by port:

| Listener | Ports |
| --- | --- |
| Caddy | 80 for the automatic redirect to HTTPS and the ACME HTTP-01 challenge, 443 for everything |
| Asterisk | 5060, 5061, in the macvlan mode also 5062 (§9.1 "Transports"), and the RTP range, `RTP_PORT_START`–`RTP_PORT_END`, default 10000–10200 |
| the STUN server | 3478/udp |

Caddy binds both of its ports as uid 1000 without a capability (§6.3 "Capabilities").

In the macvlan mode the address is public and nothing translates it. In the ports mode the host maps each of these ports but 5062 1:1 onto the namespace. Port numbers therefore survive and only the address changes, which `EXTERNAL_IPV4` accounts for.

Two consequences follow from the shared namespace:

- The containers share only the network stack; filesystems and processes stay separate.
  - `asterisk`, `stun` and `proxy` each restart or are recreated alone and find the namespace as they left it, the ban list's nftables table included (§9.1).
  - A recreated `netns` is a new namespace, which they would miss. It is therefore recreated only with the whole stack (`docker compose up -d`).
- Caddy reaches `api` over the `internal` network, to which the namespace is attached. In the macvlan mode the host itself reaches stack services only via `internal`, since traffic to a macvlan network is not reachable from its parent interface.

### STUN

The stack offers its own STUN server, so a phone set to use one can name `<FQDN>:3478` instead of a third party's. The stack itself needs no STUN for NAT (§9.1).

The `stun` service runs coturn from the `asterisk` image:

- It answers Binding requests on 3478/udp alone, in RFC 5389's form and in the classic RFC 3489 form older phones send.
- It runs no TURN relay.
- It runs no TCP, TLS or DTLS listener. A phone asks for the public mapping of the UDP port its RTP uses, which a TCP connection's mapping does not tell.
- It does not answer RFC 5780's NAT-behaviour discovery, which needs a second address.
- Its answers name neither the server's software nor its own address, which in the ports mode would be the container's.

`STUN_ENABLED` (`.env`, default `true`) switches the server off. `false` binds it to `127.0.0.1`, as the SIP transports' flags do theirs, and `yealink` devices are provisioned without STUN (§10.4).

## 6.2 Example deployments

Both examples use the files of §6.3 unchanged. They differ only in the attachment overlay and two `.env` values.

### 6.2.1 Many stacks on a Hetzner dedicated server (vSwitch, macvlan)

One dedicated server hosts up to about thirty stacks, each on its own public address.

1. **Order the addresses.** In Hetzner Robot, order a public IPv4 subnet and route it to a vSwitch. Sizes are /29 to /24. A /27 holds 32 addresses, of which the first usable one is the gateway, so about 30 stacks. Note the vSwitch VLAN id (4000–4091).
2. **Bring up the VLAN interface** on the host, with the MTU of 1400 Hetzner recommends for a vSwitch and no address of its own. The host does not need to be a member of the block. With systemd-networkd:

   ```ini
   # /etc/systemd/network/10-vswitch.netdev
   [NetDev]
   Name=vlan4000
   Kind=vlan
   MTUBytes=1400
   [VLAN]
   Id=4000

   # /etc/systemd/network/20-uplink.network — add to the physical interface's unit
   [Network]
   VLAN=vlan4000

   # /etc/systemd/network/30-vswitch.network
   [Match]
   Name=vlan4000
   [Link]
   MTUBytes=1400
   ```

3. **Create the `public` network once**, with the block's first address as gateway. Docker and Podman use the same driver name:

   ```sh
   docker network create -d macvlan --subnet 203.0.113.32/27 --gateway 203.0.113.33 \
     -o parent=vlan4000 public
   # podman: podman network create -d macvlan --subnet 203.0.113.32/27 --gateway 203.0.113.33 \
   #   -o parent=vlan4000 --interface-name vlan4000 -o metric=50 public
   ```

   **inotify limits.** A host with many stacks also raises the kernel's inotify limits, which every stack's processes share as root: `sysctl -w fs.inotify.max_user_instances=8192`, kept in `/etc/sysctl.d/`. The Debian default of 128 instances runs out somewhere between 10 and 25 stacks.

   **Default route.** `netns` sits on two networks, `public` and the stack's `internal` bridge. Its default route must be `public`'s, or replies to phones, trunks and Let's Encrypt leave through the bridge, translated to the host's address.

   - Docker takes the network with the higher `gw_priority`, which `compose.macvlan.yaml` gives `public`. This needs Docker Engine ≥ 28, and the file needs Compose ≥ 2.33 on either runtime, Podman's provider included. Without it Docker takes the network whose name sorts first, so a stack directory such as `acme` (network `acme_internal`) would lose.
   - Podman ignores `gw_priority` and installs a default route per network, the lower metric winning. Hence `metric=50` against the bridge's default 100.

4. **Per stack**: a directory with `compose.yaml`, `compose.macvlan.yaml`, `Caddyfile` and an `.env` holding `STACK_IPV4=203.0.113.34`, the `FQDN` whose A record points at that address, and the rest of §6.3. Then:

   ```sh
   ln -s compose.macvlan.yaml compose.override.yaml   # setup.sh makes this link
   docker compose up -d
   ```

The RTP range needs no coordination between stacks, since every stack has its own address.

The host cannot reach a stack's public address from its parent interface (a macvlan property), so host-side checks go through the `internal` network or from outside.

### 6.2.2 One stack on a root VPS with a single public address

This works on any VPS with root access, one public IPv4 and Docker or Podman installed. The stack takes the host's address.

1. **Firewall**: allow inbound 80/tcp, 443/tcp, 5060/udp, 5060/tcp, 5061/tcp, 3478/udp and the RTP range (`RTP_PORT_START`–`RTP_PORT_END`/udp, default 10000–10200) on the provider's firewall and the host's, if any. A listener that `SIP_UDP_ENABLED`, `SIP_TCP_ENABLED` or `STUN_ENABLED` switches off needs no rule.
2. **Docker only**: disable the userland proxy, so the published RTP ports are plain iptables rules and not one `docker-proxy` process per port:

   ```json
   // /etc/docker/daemon.json
   { "userland-proxy": false }
   ```

   Podman (rootful) publishes ports through netavark and needs no such setting.
3. **`.env`**: `EXTERNAL_IPV4=<the VPS address>`, `STACK_IPV4` unset, the `FQDN` pointing at that address, and the rest of §6.3. Then:

   ```sh
   ln -s compose.ports.yaml compose.override.yaml     # setup.sh makes this link
   docker compose up -d
   ```

Clients and trunks see the VPS address in SIP and SDP. The host forwards each port unchanged into the container, so RTP works without ICE or STUN.

A second stack on the same host would need a second address and the macvlan mode.

## 6.3 Compose stack

The stack is defined by files in `deploy/`. They are the authoritative text of what they contain; this section states what they establish and what the rest of this specification relies on.

| File | Content |
| --- | --- |
| [`compose.yaml`](../../deploy/compose.yaml) | the services, the `internal` network and the volumes |
| [`compose.macvlan.yaml`](../../deploy/compose.macvlan.yaml) | attachment overlay: the stack owns a public address |
| [`compose.ports.yaml`](../../deploy/compose.ports.yaml) | attachment overlay: the stack uses the host's address through published ports |
| [`Caddyfile`](../../deploy/Caddyfile) | the stack's only public HTTP listener |
| [`litestream.caddy`](../../deploy/litestream.caddy) | the metrics route of the optional Litestream sidecar (§6.5) |

### Services

| Service | Image | Role | Network | Starts once |
| --- | --- | --- | --- | --- |
| `netns` | `proxy`, idle | owns the network namespace and the address (§6.1) | `internal`, with the alias `asterisk`; `public` in the macvlan mode | – |
| `asterisk` | `asterisk` | Asterisk and the ban helper (§9.1) | `netns`' namespace | `netns` has started |
| `stun` | `asterisk`, its coturn package's `turnserver` | the STUN server (§6.1) | `netns`' namespace | `netns` has started |
| `migrate` | `migrate` | applies pending migrations, then exits ("Migrations") | `internal` | – |
| `api` | `api` | web app, REST, MCP and jobs (§3) | `internal` | `migrate` has exited 0 |
| `core` | `core` | the call pipeline (§3) | `internal` | `migrate` has exited 0, `asterisk` has started, and `api` is healthy, so its config propagation is up |
| `proxy` | `proxy` | Caddy | `netns`' namespace; it reaches `api` over `internal` | `netns` has started |

- Every long-running service has `restart: unless-stopped`. `migrate` has `restart: "no"`, since a container that exited 0 is the success `api` and `core` wait for.
- `netns` and `stun` are stopped with SIGKILL, since they hold no state and ignore SIGTERM as PID 1.
- `asterisk` has an open-file limit of 65536 (§6.6).

### Networks and attachment overlays

The `internal` network joins the services. ARI, AMI and SIP keep Asterisk's name on it through `netns`' alias `asterisk`. `compose.yaml` alone runs the stack with no public reachability: exactly one of the two overlays attaches the public address. `setup.sh` links it as `compose.override.yaml`, which Compose reads beside `compose.yaml` without any `-f` (§6.1).

- **`compose.macvlan.yaml`** puts `netns` on the external network `public` at the address `STACK_IPV4` and gives that network the higher `gw_priority`, which makes it the default route on Docker; on Podman the network's metric does (§6.2.1 step 3). It requires `STACK_IPV4` and passes it to `asterisk`, `core` and `api`.
- **`compose.ports.yaml`** publishes the ports on `netns`, the owner of the shared namespace, so they cover Asterisk, STUN and Caddy alike. Every port maps 1:1: 80/tcp, 443/tcp, 5060/udp, 5060/tcp, 5061/tcp, 3478/udp and `RTP_PORT_START`–`RTP_PORT_END`/udp. It requires `EXTERNAL_IPV4` and passes it to `asterisk`, `core` and `api`.

The three services use the address they are given as follows:

| Service | Use of `STACK_IPV4` or `EXTERNAL_IPV4` |
| --- | --- |
| `asterisk` | the transports bind `STACK_IPV4`; `EXTERNAL_IPV4` is written into SIP and SDP (§9.1) |
| `core` | Asterisk's own address, for the SIP message direction (§7) |
| `api` | the stack's public address, shown by `system.info` (§10.3) |

### Volumes

| Volume | Mounted by | Holds |
| --- | --- | --- |
| `db` | `migrate`, `core`, `api` at `/data` | the database, `/data/zamfono.sqlite3` |
| `media` | `asterisk`, `core`, `api` at `/media` | prompts, hold music, voicemail and recordings |
| `asterisk-config` | `asterisk`, `api` at `/etc/asterisk/gen` | what `api` renders: PJSIP users and trunks, hints, music on hold, the ban list and the TLS certificate (§9.1) |
| `astdb` | `asterisk` at `/var/lib/asterisk/astdb` | the PJSIP contacts (§9.1) |
| `caddy-data` | `proxy` alone, at `/data` | Caddy's certificates and ACME account |
| `cert-copy` | `proxy` read-write, `api` read-only, at `/cert-copy` | the certificate hook's copy (§6.4) |
| `backups` | `api` at `/backups` | the default local backup target's repository (§6.5) |

Two services also mount from the stack directory:

- `proxy` mounts `Caddyfile` read-only.
- `api` mounts `.update` read-only at `/update`, the host agent's reports, and `.update/requests` writable at `/update/requests`, the one place it writes there ("Updates").

### Fixed paths and ports

These are the services' own defaults, the same in every stack:

- paths: `/data/zamfono.sqlite3`, `/media` and `/etc/asterisk/gen`;
- internal ports: `api` 3000, `core` 3000, Asterisk ARI 8088 and AMI 5038, and HEP 9060/udp.

Every optional value that `compose.yaml` hands over as an empty `${VAR:-}` takes the service's own default too.

### Caddyfile

The file is validated with `caddy validate`. Its only inputs are two environment variables of the `proxy` service, `FQDN` and `METRICS_TOKEN`. It establishes:

- **TLS**: everything is Caddy's default, that is Let's Encrypt, TLS 1.2 or newer, and a redirect to HTTPS on port 80.
- **Response headers**: `Strict-Transport-Security` with `max-age=31536000; includeSubDomains`, and `Content-Security-Policy: frame-ancestors 'none'`, so no page is shown in a frame (§5.1).
- **Access log**: written to stdout, without the credentials a URI or its `Referer` carries (§7).
- **Request bodies**: at most 512 KiB, else 413, except an audio upload, which `api` caps at 50 MB and authenticates before it reads the body (§10.2).
- **Routes**:

| Path | Answer |
| --- | --- |
| `/metrics`, `/metrics/*` | proxied to `api` with the bearer token `METRICS_TOKEN`; 404 without it, and for every request while the token is unset (§7) |
| `/internal/*`, `/readyz` | 404, since both are served on the internal network only (§3.1, "Health") |
| everything else, `/healthz` and the `/events` WebSocket included | proxied to `api`, with `X-Forwarded-For` set (§5.5) |

**Global options.** They wire the certificate hook (§6.4) and import `/etc/caddy/global.d/*.caddy`. That directory is empty in a deployment. The integration harness adds `local_certs` there, so it can test the certificate sync without reaching Let's Encrypt.

**Admin endpoint.** Caddy's admin endpoint is off. A change of the Caddyfile therefore takes a restart of `proxy`.

*Why:* by default it listens on `localhost:2019` in the network namespace `proxy` shares with `asterisk` and `stun` (§6.1), where it would take a new configuration and serve Caddy's metrics and profiles without a credential. Nothing needs it, since the certificate hook and renewal run inside Caddy (§6.4).

**Litestream metrics.** With continuous replication, the operator's own overlay `compose.local.yaml` (§6.5) mounts one more file into the proxy, `litestream.caddy` at `/etc/caddy/conf.d/`. The `import` inside the authorized metrics block picks it up. It serves `/metrics/litestream` from the sidecar's own `/metrics` at `litestream:9090`.

### Images

The stack's own images are `asterisk`, `migrate`, `api`, `core`, `proxy` and `updater`. The last is retired and kept for older releases' `update.sh` ("Updates"). They are published to GitHub Container Registry as `ghcr.io/zamfono/<name>`, linked to the `zamfono/pbx` repository.

Each tag is one image for `linux/amd64` and `linux/arm64`, both built and tested by CI, so a runtime pulls the host's own. Both platforms' `asterisk` install the same Asterisk version, or nothing is published.

**`proxy`** is Caddy built with `xcaddy` from the official `caddy` builder and runtime images and the `caddy-events-exec` plugin.

- Each is pinned to one exact version in `images/proxy/Dockerfile`, which alone names them.
- Its Caddy runs as uid 1000. The image's `/data` and `/cert-copy` belong to that uid, so a fresh `caddy-data` or `cert-copy` volume does too.
- Its binary carries no file capability ("Capabilities").
- A newer Caddy is adopted by changing the pins in a pull request that passes CI. Dependabot opens it for the two images; the plugin's pin moves by hand.

**Upstream pins.**

- Every base image a Dockerfile starts from, `debian:trixie-slim`, `node:26-slim` and Caddy's two, is named by tag and index digest, `<image>:<tag>@sha256:<digest>`. An upstream tag moved under the same name therefore changes no build until a pull request moves the digest, which Dependabot opens weekly.
- The `asterisk` image fetches the Zamfono APT repository's keyring package before it has a key to check anything with. It is installed only with the SHA-256 the image's Dockerfile names.
- The one upstream image the stack runs unmodified, the Litestream sidecar of §6.5, is pinned exactly by the operator, in `compose.local.yaml`.

#### Tags

| Published by | Tags |
| --- | --- |
| every push to `main` that passes CI | `edge` and `sha-<short commit>` |
| a `vX.Y.Z` tag on a commit of `main` | `X.Y.Z`, `X.Y`, `X` and `latest`, added to the image `main` already built and tested for that commit |

A release is therefore byte-identical to the edge build it came from. The `vX.Y.Z` tag also removes the `sha-` images of the commits that release contains. `latest` only ever names a release.

**Untagged images.** A `main` build reaches the registry before its tests end: CI pushes both platforms by digest, untagged, while the tests run, and only once every test has passed are `edge` and `sha-<short commit>` put on those digests. A build whose tests fail therefore leaves untagged images that no tag names.

A weekly job deletes the untagged versions that no tag reaches. Untagged is not unused here: a tag's per-platform images, and whatever refers to a tagged image such as an attestation, are untagged versions themselves, and they stay. So does every unreached version younger than 30 days.

*Why:* a run's failed jobs can be re-run for 30 days after it started. A re-run repeats only the failed jobs, not the push that succeeded, so the tagging step then names the digests of the first attempt, which must still exist.

Every image carries the full commit it was built from as the label `org.opencontainers.image.revision`. The `api` and `core` images also carry it as the environment variable `ZAMFONO_REVISION`. A release keeps it, since it adds tags and rebuilds nothing.

#### Release bundle

Once the tags are added, the same `vX.Y.Z` tag publishes a GitHub release. It attaches the operator files of `deploy/` as `zamfono-deploy.tar.gz` and `zamfono-deploy.zip`, with their `SHA256SUMS` and a build-provenance attestation of both. The bundle holds:

- `compose.yaml` and both overlays, `Caddyfile` and `litestream.caddy`;
- `.env.example`, `README.md` and `CHANGELOG.md`;
- `update.sh` ("Updates"), `setup.sh` and the `setup/` helpers the two share;
- `VERSION`, which names the release as data. `update.sh` and `setup.sh` read the release a stack directory runs from it, unless `.env` pins one in `ZAMFONO_VERSION` ("Updates");
- `DIGESTS`, which names each image's index digest for the release, `<name> <digest>` per line, the digest every tag the release added names. `SHA256SUMS` therefore covers the images too.

In the bundle, every `${ZAMFONO_VERSION:-latest}` default of `compose.yaml` names the release, so the files and the images they pull come from one commit.

The release is created as a draft, the assets are attached, and only then is it published. The repository's releases are immutable: once published, a release's tag and assets cannot change, only its title and notes, and the `v*` tags cannot be deleted or moved either.

#### `setup.sh`

`setup.sh` writes a new stack's `.env`. It:

- asks for the values only the operator knows. On request it also asks for the listeners to switch off (`SIP_UDP_ENABLED`, `SIP_TCP_ENABLED`, `STUN_ENABLED`) and the RTP range, which must leave out 3478 and 5060. It reads any of these from the environment instead of asking;
- offers unattended upgrades of the host's packages (`UNATTENDED_UPGRADES`), the distribution's and Docker's repository's, at 04:00 host time and never rebooting. It offers them on a host with apt and run as root, as a checkbox ticked unless set, false without a terminal;
- writes `HOST_CONTROL` ("Host control"), a checkbox ticked in the ports mode and unticked in the macvlan mode, false without a terminal unless set;
- asks for `MEDIA_STORAGE_MAX` (§11.6 "Media storage limit"), empty for no limit;
- asks for `ALLOW_PRIVATE_TARGETS` (§3.1 "Outbound targets"), `true` unless answered otherwise, as for an on-premises install;
- installs the host agent ("Updates") as root on a systemd host unless `ZAMFONO_AGENT=false`;
- generates every secret, checks `COUNTRY` and hashes the owner's password (at least 8 characters, or a given Argon2id hash) with the `api` image;
- never overwrites an `.env` that holds values, and refuses while the stack's `db` volume from an earlier start exists;
- in a release's bundle, first pulls the release's images and checks each against `DIGESTS`, unless `ZAMFONO_VERSION` names another tag than the bundle's. It writes nothing where a digest differs or has no entry;
- last, in a terminal, offers to start the stack, through the Podman boot unit where it installed one:
  - It first shows what its checks of DNS, ports and the `public` network warned about. It checks again on request until they pass or the operator goes on.
  - Enter answers no while `FQDN` does not resolve to the stack's address alone.
  - Without a terminal it starts nothing.

#### Pull request images

A maintainer labels a pull request `publish-image` after reading it. Its six CI-built images are then published for review as `ghcr.io/zamfono/<name>-pr:<N>` and `<N>-<short commit>`, never `latest`.

- They are run with `deploy/compose.pr.yaml`. It takes the tag from `ZAMFONO_PR`, never from `ZAMFONO_VERSION`, and passes it to `api` and `core` as their version.
- A later push removes the label.
- Closing the pull request deletes the images.

### Runtimes

`compose.yaml` is written to the Compose Specification and is run with `docker compose` or `podman compose`; every command in this document accepts either prefix. CI brings the stack up on both (§8).

Four features of the file differ between runtimes and are therefore what that test guards:

- the network namespace `asterisk`, `stun` and `proxy` share with `netns` (`network_mode: service:`);
- the health-gated `depends_on`;
- the `service_completed_successfully` condition on the one-shot `migrate` service;
- the static address on the `public` network.

Podman needs a systemd host, since it runs healthchecks and restart policies through systemd.

### Capabilities

| Service | Capabilities | `no-new-privileges` | Root filesystem |
| --- | --- | --- | --- |
| `netns` | none | yes | read-only |
| `asterisk` | adds back five, below | no | writable |
| `stun` | none | no | read-only |
| `migrate` | none | yes | read-only |
| `core` | none | yes | read-only |
| `api` | none | no | writable |
| `proxy` | none | no | read-only |

**Dropped capabilities.** Every service runs with every capability dropped (`cap_drop: [ALL]`), so no process gains a capability through a file-capability binary. Only `asterisk` adds any capability back, for its entrypoint and the ban helper, which run as root:

- `NET_ADMIN` for the ban list's nftables table in the stack's namespace (§5.6, §9.1);
- `CHOWN` to hand `asterisk-config` and the `astdb` volume to user `asterisk`;
- `DAC_OVERRIDE` to render the configuration into `/etc/asterisk`, which belongs to user `asterisk`, and for a root `exec` of `asterisk -rx` to reach Asterisk's control socket;
- `SETUID` and `SETGID` to start Asterisk as user `asterisk`. The entrypoint does so with `setpriv`, so Asterisk itself holds no capability; Asterisk's own `-U` would have kept `NET_ADMIN`.

**`no-new-privileges`.** `netns`, `migrate` and `core` run with it, so none of them gains another user through a setuid or setgid binary either. `asterisk`, `stun`, `proxy` and `api` run without it. Their images hold no setuid or setgid file instead (`stun` runs the `asterisk` image).

*Why:* with it, Podman's crun stacks its own AppArmor profile onto the container's on a host that has one for crun, as Ubuntu does. The stack of profiles refuses the signals a container's threads send each other:

- the one with which Asterisk wakes the thread of an AMI session, so `core` would read no event until its next action;
- the one with which the Go runtime of Caddy, restic and rclone preempts a goroutine;
- the one with which glibc applies coturn's change of groups to all its threads.

**Setuid files on volumes.** A volume could still carry a setuid or setgid file, as Docker, unlike Podman, mounts volumes without `nosuid`. Only root in `asterisk` could leave one there for a user its reader does not already run as, on `media` or `asterisk-config`, which `api` mounts. Running it would take code already running in `api`, which holds every secret `api` has, and give that code uid 0 without any capability.

**Ports 80 and 443.** `proxy`'s Caddy, uid 1000, binds them without `CAP_NET_BIND_SERVICE`: `netns` sets `net.ipv4.ip_unprivileged_port_start` to 80 in the namespace it holds. Docker sets it to 0 by itself, but Podman, rootful or rootless, leaves it at the kernel's 1024. Caddy's binary carries no file capability, which the dropped capabilities would make unexecutable.

**Root filesystem.** `netns`, `stun`, `migrate`, `core` and `proxy` run with a read-only root filesystem and write only to their volumes. `proxy` also writes to a tmpfs at `/config` for Caddy's autosaved configuration. Its mode is 1777, so Caddy's uid 1000 writes it where the runtime would make it root's 0755, as Docker does. Two services keep a writable one:

- `asterisk`, since its entrypoint renders the configuration into `/etc/asterisk` beside the image's own files on every start;
- `api`, since its backups write the database snapshot to `/tmp` and restic's cache under its home directory, which a tmpfs would hold in memory (§6.5).

### Environment

One `.env` per deployment holds the deployment-specific values. Compose reads it for interpolation only and interpolates the values into the service definitions of `compose.yaml`. A service sees only the variables listed for it there, so the encryption key and the JWT secret exist in the `api` container alone.

**Address and name**

- `FQDN`, which `setup.sh`, `api`, `core` and `proxy` take in lower case, the form Caddy names its certificate by.
- `STACK_IPV4` (macvlan mode) or `EXTERNAL_IPV4` (ports mode), §6.1. That mode's overlay requires it, and `api` and `core` refuse to start without it.

**Secrets**

- `ARI_PASSWORD` and `AMI_PASSWORD`, for Asterisk.
- `JWT_SECRET`, the JWT secret.
- `SECRETBOX_KEY`, the encryption key, plus `SECRETBOX_KEY_PREVIOUS` while a key rotation is under way (§5.4). The encryption key is the only way to read the `*_enc` columns and secret settings, so `.env` is restored before the database in any recovery (§6.5).
- `INTERNAL_TOKEN`, the bearer token of `api`'s and `core`'s `/internal/*` (§3.1 "Internal trust"). `api`, `core` and `proxy` alone receive it, and `api` and `core` refuse to start without it. `setup.sh` generates a random 256-bit one and never prints it; `update.sh` adds one where it is empty or missing ("Updates").

**First-boot seeds**

- The first-boot seed itself ("First boot").
- The optional mail relay: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER`, `SMTP_PASSWORD`, copied into `settings.smtp_*` where owners edit them afterwards (§10.2 "Mail").
- The optional Ringotel Admin API key: `RINGOTEL_API_TOKEN`, stored encrypted as `settings.ringotel_api_token_enc`, where owners change it afterwards (§10.4 "Configuration and lifecycle"). `setup.sh` asks for it without showing it, an empty answer meaning no Ringotel. Like `SMTP_PASSWORD`, it stays in `.env` after the seed, since `.env` is root's alone and holds `SECRETBOX_KEY`, which reads the stored copy anyway.

**Other settings**

| Variable | Default | Meaning |
| --- | --- | --- |
| `RTP_PORT_START`, `RTP_PORT_END` | 10000, 10200 | Asterisk's RTP range (§9.1) |
| `ALLOW_PRIVATE_TARGETS` | `true` | `false` keeps webhooks, after-call requests, call flows' HTTP requests, `webSocket` targets and backup targets off private networks, for a provider's host shared by several customers (§3.1 "Outbound targets") |
| `BACKUP_PASSWORD` | none | the restic password of the default backup target (§6.5 "Default target") |
| `UPDATER_TOKEN` | none | turns updates through the API on while set ("Updates") |
| `HOST_CONTROL` | off | `true` lets the stack's owners look after its host ("Host control") |
| `TZ` | unset | the stack's time zone, where `settings.timezone` names none (§6.4) |
| `TLS_RELOAD_HOUR` | unset | the hour of a certificate swap where `settings.tls_reload_hour` names none (§6.4) |
| `CALL_LOG_MAX_BYTES` | 1 MB | the cap of one call's log (§7) |
| `HEP_ENABLED` | `true` | mirroring of SIP messages to `core` over HEP (§7) |
| `SIP_UDP_ENABLED`, `SIP_TCP_ENABLED` | `true` | the plain SIP transports (§9.1) |
| `STUN_ENABLED` | `true` | the STUN server (§6.1) |
| `METRICS_TOKEN` | none | Without it there is no metrics endpoint and there are no checks in `/healthz` (§7). `setup.sh` generates a random 256-bit one and prints it once; `update.sh` adds one where it is empty or missing. |
| `MEDIA_STORAGE_MAX` | no limit | §11.6 "Media storage limit". A malformed value stops `api` and `core` at start with a message naming it. |
| `ZAMFONO_VERSION` | `latest` | the tag of the five `zamfono/` images `compose.yaml` runs, the retired `updater` not among them, which Compose also passes to `api` and `core` as the version they report (§7) |

### Migrations

The `migrate` service is the only thing that changes the schema. Its image is built from the repository root by `images/migrate/Dockerfile` with the `db` workspace's production dependencies alone. It holds `db/migrate.ts`, `db/migrations/` and the shared `stackPaths.ts` that names the database file's default.

It applies the migrations with Kysely's `Migrator` to the `db` volume, then exits. For a file that is briefly locked it retries five times at 5 s intervals. Its exit status is:

- 0 when every migration is applied, which is also the idle case on every later start;
- 1 when a migration fails on its own merits.

`api` and `core` start only on that exit 0, so a failed migration stops the deployment before any code runs against an older schema.

Migrations are forward-only. A bad release is undone by restoring the snapshot the upgrade began with ("Upgrades", §6.5) and setting `ZAMFONO_VERSION` to the previous release.

**Shared uid.** Every container that writes a shared volume runs as uid 1000: the three images that open the database as `node`, the `asterisk` image with its `asterisk` user mapped to that uid, and the `proxy` image. These files are therefore readable and writable across containers:

- the migration's database file;
- the rendered configuration and certificate on `asterisk-config`;
- the voicemail and prompt files on `media`;
- the certificate copy on `cert-copy`.

### First boot

On its first start against a freshly migrated, empty database, `api` seeds it from `.env`:

- **The owner**, from `BOOTSTRAP_OWNER_EMAIL`, `BOOTSTRAP_OWNER_NAME` and `BOOTSTRAP_OWNER_PASSWORD_HASH`.
  - The hash is an Argon2id PHC string stored verbatim as `users.password_hash`. The `api` image ships a one-line generator for it.
  - The owner gets an extension too, so they have both an e-mail and an extension (§11.2). It is the highest of the tenant's extension length less one: 98, 998, 9998. All nines stays free because `999` is the emergency number in several countries (§10.1 "Emergency calls"), and no internal extension may shadow one.
- **The main number**: a `dids` row for `MAIN_DID` whose target is the owner, referenced by `settings.main_did_id` (§11.4). The owner retargets it to a menu or ring group later like any other DID.
- **The `settings` row**:
  - from `COMPANY_NAME`, `COUNTRY` and `EXT_LENGTH`;
  - the mail relay from `SMTP_*` with `MAIL_FROM`. `MAIL_FROM` is required whenever `SMTP_HOST` is set and is validated at boot; a missing or malformed value stops `api` with an error before it serves a request;
  - `ringotel_api_token_enc` from `RINGOTEL_API_TOKEN`, encrypted and not checked against Ringotel, whose outage must not stop a first boot (§11.4);
  - `auto_update` on ("Automatic updates") and `auto_reboot` on ("Host control");
  - `emergency_numbers_json` from the per-country table shipped in the `api` image (JSON keyed by ISO 3166-1 alpha-2). A country without an entry gets `["112"]` and a `WARN` log line, and the owner completes the list through `PATCH /settings`.
- **Nine parking slots** as `extensions` rows with `is_parking_slot` set (§10.2). They are numbered `7` followed by zeros and the digits 1 to 9 at the tenant's extension length: 71 to 79 for two digits, 701 to 709 for three, 7001 to 7009 for four. The length's floor of 2 (§11.4) is what leaves room for them.
- **The bundled hold music**: the five opsound tracks (§10.2), copied from the image into `media/prompts/` and registered as `audio_assets` rows of kind `moh` with `uploaded_by` NULL, so they are selectable like uploaded music.
- **The default backup target**, when `BACKUP_PASSWORD` is set (§6.5 "Default target"). One an admin deletes later stays deleted.

The hash is required. Without it, or with a value that is not an Argon2id PHC string, `api` refuses the first boot, so the first owner always has a password and no setup mail goes to them.

The seed variables are ignored once the database holds a user.

The owner creates everything else through REST or MCP after the first login:

- the first trunk, which brings the catch-all outbound route with it (§9.4);
- the Ringotel organization and branch (§10.4), whose setup needs no key set by hand where `RINGOTEL_API_TOKEN` seeded one;
- the users.

### Upgrades

An upgrade is, in order:

1. a backup run (`POST /backups/runs`, §6.5);
2. unpacking the new release's bundle over the stack's files, which leaves `.env` alone;
3. `docker compose pull && docker compose up -d`.

A deployment whose `ZAMFONO_VERSION` names a release or a line moves it to the new one first ("Updates").

On Podman, `down` comes between the pull and `up -d`.

*Why:* Podman refuses to remove `netns` while `asterisk`, `stun` and `proxy` still share its network namespace, which Docker allows, so `up -d` cannot replace it. `down` keeps every volume. The Podman boot unit stops with `down` for the same reason.

Then the `migrate` service applies pending migrations and exits, `api` starts on its success, and `core` starts once `api` reports healthy. Asterisk's static configuration is regenerated from the environment on start.

### Updates

The bundle's `update.sh` carries out an upgrade. In order, it:

1. refuses, changing nothing, while the stack directory's filesystem has less than 3 GB free;
2. downloads the named release's bundle, or the latest release's, and checks it against the release's `SHA256SUMS`;
3. pulls the new release's images, so a failed pull changes nothing;
4. checks each release image the stack's Compose files name (`ghcr.io/zamfono/<name>:X.Y.Z`) against the bundle's `DIGESTS`, whose digest the image's `RepoDigests` must hold, Docker's and Podman's alike. An image the operator's `compose.local.yaml` puts in a service's place is no release's. The script stops, changing nothing, where a digest differs or has no entry, or where the files name no release image;
5. where `.env` follows a line or `latest`, tags each image it checked with the tag `.env` names after the update, so the stack runs exactly the images checked, at this `up` and every later one;
6. unpacks the bundle over the stack directory one file at a time, never into `.update`, whose request directory a container may write;
7. gives an empty or missing `METRICS_TOKEN` or `INTERNAL_TOKEN` a generated 256-bit one, which it writes only to `.env`, never to its output. A stack from before `INTERNAL_TOKEN` thus comes up on the new release with one its `api`, `core` and `proxy` share;
8. lists the other settings a newer `.env.example` introduced, which take their defaults until set;
9. recreates the stack.

**Who runs it.** Every run is on the host, the host agent's too. An operator starts it by hand; for `system.update` and the automatic update, `api` asks for the same script's run and the host agent carries it out ("The host agent" below).

**One run at a time.** One lock on the stack directory keeps two runs from overlapping.

**Older and breaking releases.** The script refuses an older release. For a breaking one it shows the release notes in between and asks first. A breaking release is a new major from 1.0.0 on and a new minor while 0.x.

#### Tokens an older `update.sh` leaves out

An update is run by the `update.sh` of the release it starts from, which knows nothing of a setting a later release requires. Three other places therefore fill in the same two tokens, each only where `.env` lacks one:

- the host agent's `setup/agent.sh`, when it installs or refreshes its units. An earlier release's `update.sh` runs it from the new bundle before it recreates the stack;
- `setup/compose.sh`, through which the boot unit and the operator start the stack, where it may write `.env`. It says so on its standard error. This covers an earlier release's `update.sh` restarting the Podman boot unit on the new files;
- a rerun of this `update.sh` that finishes or repeats an update.

A stack on 0.8.x, or without the host agent, therefore reaches the new release in at most two runs of `./update.sh`.

#### What `ZAMFONO_VERSION` follows

`ZAMFONO_VERSION` takes every tag the workflows publish ("Images"). One rule reads the release a stack runs from it and moves it along on an update:

| Value | The release the stack runs | On an update |
| --- | --- | --- |
| `X.Y.Z` | that release, pinned | becomes the new release |
| `X.Y`, `X` | the bundle's `VERSION`; the value follows that line | becomes the new release's line |
| empty, `latest` | the bundle's `VERSION`; the value follows the releases | stays |
| `edge` | the value follows main | pulls the newest `edge` images and recreates the stack; refuses a release |
| `sha-<short commit>` | none; one immutable build | `update.sh` refuses |
| any other value | – | refused |

An `edge` update leaves the files and `.env` unchanged and the images unchecked, since main publishes no bundle and so no `DIGESTS`.

#### Recreating the stack

Every run is on the host, so it recreates every service and removes the containers of a service the files no longer name, such as the `updater` of a release before 0.9.1.

On Podman the stack goes down first, since Podman refuses to replace `netns` while `asterisk`, `stun` and `proxy` share its network namespace:

- Where there is a boot unit, `update.sh` restarts it.
  - It waits for that restart no longer than for the healthchecks below, since a oneshot unit's start has no timeout of its own.
  - When the unit's start runs on past that, it stops the unit, which ends the start's `up -d` before the run ends.
- Where there is none, it takes the stack `down` before `up -d`.

It then waits up to three minutes for the recreated services to report healthy; the update fails otherwise. `up --wait` waits on their healthchecks where the Compose has it. Without it (`podman-compose`) the script polls the containers' own healthchecks until each reports healthy.

Once they are healthy, it removes the images labelled `org.opencontainers.image.source=https://github.com/zamfono/pbx` that no container uses, those of earlier releases. It only warns where that fails.

**Rerun.** A rerun finishes an update that stopped before its stack reported healthy.

- It takes the stack `down` first on Docker too, since a Compose cut off halfway through a recreate can leave a container under a temporary name that a plain `up` waits on.
- `--check` of that release answers 0, so a run `api` asks for, the automatic update's retry among them, finishes it too.

#### The host agent

No container holds the runtime's socket. `api` leaves a request in the stack directory, and the host agent, `setup/agent.sh`, carries it out as root on the host.

**Mounts.** `api` mounts the stack directory's `.update` read-only, which it reads in root's group, and `.update/requests` writable, where it leaves one request at a time.

**Units.** `setup.sh` installs the agent as root on a systemd host, as three units named after the stack directory and a mount unit:

- a path unit that starts its service when a request arrives;
- the service. It has no start limit, so requests in quick succession never leave it failed;
- a timer that runs the service every ten minutes;
- the mount unit, which makes `.update/requests` a tmpfs of its own: 1 MB, `nosuid`, `nodev` and `noexec`, with at most 64 files. It is mounted at boot before the runtime starts the stack. `api` therefore fills at most that, and nothing it leaves there runs.

**When the tmpfs is not in place.**

- The agent serves no request while the request directory is not its tmpfs.
- On any run, the timer's included, it recreates `api` where `api`'s bind of the directory is not the tmpfs mounted there now, as after the tmpfs went missing and systemd mounted a fresh one.
- While an update holds the lock, the agent leaves the stack's containers to that update's own recreate, which Compose aborts where another removes a container at the same time.
- It holds the lock itself while it recreates `api` or removes an old `updater`, so no update starts meanwhile.

**Running scripts as root.** The agent runs scripts from the stack directory as root:

- It runs nothing while the stack directory, anything in it but the request directory, or a directory above it could be written by anyone but root, and installs only there.
- systemd starts it through a launcher outside every stack directory, `/usr/local/libexec/zamfono-agent`. The launcher checks the stack directory, the files its links name and the directories above it before anything in it runs as root.
- Its units are named after the stack directory and refuse to serve a second directory of the same name.

**Reading a request.** The agent moves a request out of the container's reach and reads it once. It accepts a regular file of at most 1 KB, no older than 10 seconds, of complete known `key=value` lines only, each value checked, lengths in bytes.

**Answering a request.** Before the work, the agent answers the request's id in `.update/result`: `ok` or the refusal's reason. `api` waits for the answer and passes it on, a refusal as 409. The agent then runs `update.sh` as root on the host, with who asked passed on.

**Reports.** The agent reports in `.update/`. Only root and root's group may enter that directory (0750), and only the agent writes in it, its request directory, 0770, aside. Every report is readable by root's group whatever root's umask:

| File | Content |
| --- | --- |
| `agent` | when the agent last ran |
| `stack.json` | the release the stack directory runs, as `update.sh --current` prints it |
| `state.json` | the run's record |
| `host.json` | the host, with `HOST_CONTROL` only ("Host control") |

Without `agent` or `stack.json`, `api` reports updates unavailable. `api` runs as uid 1000 with root's group added, the one group besides root's own that reaches `.update`, so no other user of the host does.

**Timing.** `api` sends one request at a time.

- It is done with each, its answer included, within 8 seconds of the operation that asked for it, which answers within 10. Nothing therefore happens on the host after `api` has given up. The agent refuses a request older than 10 seconds for the same reason.
- A request the agent does not take within that time is withdrawn and refused with 503. One taken but not answered within it is refused with 503 too.
- Concurrent `system.checkHost` calls share one request.
- A reboot follows its answer by five seconds, so `api` records it before the host goes down.
- A Docker host is rebooted only while `docker.service` is enabled.

**Other files in the request directory.** A setuid file or device node `api` could leave beside the request reaches no other user of the host. The agent removes everything there but the request and `api`'s own files of the last minute.

**Installing and refreshing the units.** This applies to every `update.sh` run as root on a systemd host, the agent's own runs included:

- It rewrites the agent's units after a run where the new release changed their text.
- Where none are installed, it offers to install them in a terminal, else says how.
- `ZAMFONO_AGENT=false` leaves them alone.

In a terminal it also asks, once, whether the stack's owners may control the host, while `.env` leaves `HOST_CONTROL` empty. The default is `setup.sh`'s by mode, and a no is written as `false`. A run without a terminal, the agent's among them, never sets it, so no owner can grant it themselves ("Host control").

#### The retired `updater`

There is no `updater` service: `api` and the host agent do what that of 0.9.0 and earlier did.

- The updater of a release before 0.9.0 runs `update.sh` in its own container. `update.sh` refuses it, but for `--check` and `--current`: a stack on such a release installs the new one with `update.sh` on the host.
- The `updater` image is still published with every release, as the `proxy` image, idle. The `update.sh` of 0.9.0 and earlier pulls a new release's images by its own `compose.yaml`, which names it.
- The release it installs runs none. The agent's runs, but while an update runs, and `update.sh`'s remove the container such an `update.sh` left running beside the stack, with its image.

#### Updates through the API

`api` asks for updates only while `.env` sets `UPDATER_TOKEN`, whose value nothing checks. It takes the stack only to a published, newer GitHub release. A breaking one it takes only when an owner's request sets `breaking`, which the agent then runs as `update.sh --yes`. The automatic update never sets it, and `api` refuses it on an automatic request.

**Judging a release.** `update.sh --check <version>` says by its exit status whether a release may be installed:

| Exit status | Meaning |
| --- | --- |
| 0 | an update it may install |
| 10 | a breaking release |
| 11 | a release not newer than the stack's |
| 12 | a directory that runs no release |

- `api` judges the same way from the agent's `stack.json`. That file names the release the stack runs, as `update.sh --current` prints it, and the release of an update that stopped before its stack reported healthy, which an update to it finishes.
- Both follow one table of cases their tests share, and `update.sh` judges again on the run itself.
- Reading the release the stack runs lives in the script alone. The agent's report and `update.sh`, at the end of every run, keep `stack.json` current.

**`edge` stacks.** On a stack that follows `edge`, which `--current` prints as `edge`, the latest is main's newest build instead: the commit of the latest successful `main.yaml` run, which GitHub's API names and `api` caches like the latest release.

- It is newer while that commit differs from the one `api` was built from.
- An edge stack always takes edge (`update.sh --check edge` answers 0, as `api` judges too). `system.update` and the automatic update therefore take it, re-pulling edge, as they take a release.

**`system.update`** takes `breaking: true` for a breaking release, whose upgrade notes the owner has read. It requires a backup run finished `ok` within the last hour. It answers once the host agent has taken the request, with the run's record once it began.

**`system.info`** reports the latest release, whether it can be installed this way, and the last update's outcome. The host agent's run keeps that outcome in the stack directory's `.update/`, read by `api` itself.

**Asking GitHub.** GitHub's anonymous API allows 60 requests an hour per address.

- `api` therefore asks it for the latest release at most once an hour. It names the ETag of its last answer, whose `304` counts against no limit.
- `system.checkUpdate` has it ask now, at most once a minute; a call within the minute answers from the cache.
- `system.checkUpdate` answers 503 with `Retry-After` while GitHub refuses for its spent rate limit: with a 429, or a 403 carrying `x-ratelimit-remaining: 0` or `retry-after`. The hint is taken from GitHub's `retry-after`, else its `x-ratelimit-reset`, else a minute.

#### The record of a run

`update.sh` writes the record of every run, the host agent's and one started on the host alike, and `api` reports it. The record is `running` from the run's start and then `succeeded` or `failed`, with both versions and times. `--check` and `--current` write none.

`trigger` names who asked for the run:

| `trigger` | Run | `by` |
| --- | --- | --- |
| `manual` | `system.update` | the owner |
| `automatic` | the automatic update | absent |
| `host` | `update.sh` run on the host | – |

- A run the agent started that ended before `update.sh` recorded it, a breaking release without `breaking` among them, the agent records as failed with the script's last words.
- A record still `running` an hour after its start was cut off, its host stopped mid-run. `api` reports it failed.

### Automatic updates

With `settings.auto_update` on (owner-only; a new stack's first boot turns it on), `api` looks up the latest release hourly and installs a newer non-breaking one on its own through the maintenance gate (§6.4). Once the gate opens, it runs:

1. a backup of every enabled target, taking turns with the scheduled and manual runs;
2. the request `system.update` makes, attributed to `automatic`.

**Failed attempts.** Each of these counts as a failed attempt on that release:

- a failed or missing backup;
- a refusal;
- a failed run;
- a maintenance gate that gave up 3 maintenance moments in a row.

A refusal because an update is already running, one started by hand or on the host, is no failed attempt. It is audited, and the release is tried again once that run ended.

**Retries.** The release is tried again at a later maintenance moment, no sooner than 20 hours after the last failed attempt, until 3 attempts on it failed. It is then left until a newer release appears or an update succeeds.

**`edge` stacks.** Each of `main`'s builds is a release of its own. The update status names the newest build's commit, on which the attempts count and which `autoUpdate.failed` names as the release.

**What reports a failure.** From the first failed attempt until an update succeeds:

- `/healthz`'s check `update:automatic` warns;
- `/metrics`' `zamfono_auto_update_failed` is 1, with the attempts in `zamfono_auto_update_failed_attempts` (§7);
- `system.info` carries the release, the last reason and the attempts as `autoUpdate.failed`.

Every owner gets one `updateFailed` mail (§10.2) once the last attempt failed.

**Audit.** Every attempt and outcome is an audit entry `system.autoUpdate` on channel `job` (§5.7).

- `outcome` is `started`, `noBackupTarget`, `backupFailed`, `busy`, `refused`, `succeeded` or `failed`, with both versions.
- On a failure `reason` gives the concrete cause, which `system.info` and the mail name too: `no enabled backup target`, the target and error of a failed backup, the refusal, the run's error, or what kept the system busy at the last of those moments.
- A run's own outcome is entered once its record says it ended, after the update restarted `api`, even before the host agent of the release it installed reported the stack directory.

**Breaking releases.** The automatic update never installs a newer breaking release; only `system.update` with `breaking: true` or `update.sh` on the host do. Whatever the setting, such a release makes `/metrics`' `zamfono_breaking_update_available` 1, and every owner gets one `breakingUpdate` mail per such release. `update_state` remembers the release announced, so a restart sends none again.

**No release known.** While no current release is known, there is neither an attempt nor a report of a breaking release, and `api` logs once why.

**Who sees releases.** `/healthz`, the public uptime check, says nothing of releases. `system.info` names them to admins and owners.

**Without updates through the API** (`UPDATER_TOKEN` unset) there are no automatic updates and no report of a breaking release: `update:automatic` passes, the three gauges are 0 and `autoUpdate.failed` is `null`. `update_state` keeps its record for when they come back.

### Host control

With `HOST_CONTROL=true` in `.env`, the stack's owners look after the host it runs on through the host agent ("Updates"). The host operator sets it only where the stack has the host to itself, never where stacks of others share it. `setup.sh` offers it ticked in the ports mode and unticked in the macvlan mode.

**Without it**, nothing of the host is shown or offered:

- `system.reboot` and `system.checkHost` are unknown operations, absent from `tools/list` and the OpenAPI document;
- `settings.get` leaves out `settings.host_updates` and `settings.auto_reboot`, and `settings.update` refuses them with 422;
- `system.info`'s `host` and `maintenanceGate.reboot` are absent;
- `/metrics`' `zamfono_host_reboot_required` is absent.

**Agent and report.** The host agent acts only while `.env` sets `HOST_CONTROL=true`; a request is answered once the agent took it. It reports the host in `.update/host.json`, after each request and every ten minutes. `system.checkHost` (admin) has it report now, answers with `system.info`'s `host` and runs the host job at once.

**Unattended upgrades.** `settings.host_updates` (owner-only) switches the host's unattended upgrades, which `setup.sh` offers too. They cover the distribution's packages and Docker's repository, at 04:00 host time, never rebooting. That is after the 03:00 backup, since Docker's upgrade restarts every container.

- The agent runs `setup/host-updates.sh`'s own functions. They install `unattended-upgrades` where missing and write its apt file, or switch the host's unattended upgrades off, the distribution's own enabling of them included, by a file saying `0`.
- The agent reports the setting's state as apt reads it.
- A host without apt takes none (409).
- While the column is NULL, the first read of the host fills it in.
- Afterwards a change is applied once its write committed. A host that does not take it is a warning of the write.
- The host job keeps the host to the setting at `api` start and hourly.

**Reboot required.** The agent reports a reboot the host waits for by `/run/reboot-required`, which `unattended-upgrades` creates for a kernel upgrade, with the packages `reboot-required.pkgs` lists.

**`system.reboot`** (owner, with confirmation, not undoable) takes `when`:

- `now`, refused while an update runs;
- `maintenance`, the next maintenance moment through the maintenance gate (§6.4). `update_state` keeps it until the reboot begins, and a later `now` drops it.

**Automatic reboot.** With `settings.auto_reboot` on (owner-only; a new stack's first boot turns it on), a host that waits for a reboot is rebooted the same way.

**A reboot through the gate** also waits while a backup run is `running`. One the host agent refuses is tried again at the gate's next look. Once it began, it is an audit entry `system.hostReboot` on channel `job` (§5.7), with the `packages` and its `trigger`: `scheduled`, with `by` the owner, or `automatic`.

**Podman without a boot unit.** Every reboot of a Podman stack whose boot unit is not enabled is refused, by `api` and again by the agent, since such a stack would not start again. `system.info` says so as `host.rebootRefused`.

### Health

Each of `api` and `core` answers two endpoints on its internal port, `/readyz` and `/healthz`.

#### `GET /readyz`

This is the process's own readiness, the one the compose healthchecks read. It answers 200 with an empty body while the process can serve, else 503:

- `api` can serve with its database open and no migration pending;
- `core` can serve with its database open and its ARI connection up.

It is internal. Caddy answers 404 for it ("Caddyfile"), and `api` refuses it, as `/internal/*`, when it carries `X-Forwarded-For`. Unlike `/internal/*`, it needs no `INTERNAL_TOKEN` (§3.1 "Internal trust").

#### `GET /healthz`

This is the health document, `application/health+json` after draft-inadarei-api-health-check-06, an expired Internet-Draft whose format the stack follows. It is served with `Cache-Control: no-store`.

**Format.** The document has a top-level `status` and a `checks` object of one entry per check, keyed `<component>:<measurement>`. Each entry is an array of one object with its own `status` and, where it says more:

- `observedValue`;
- `output`, a short fixed word, never a host name, address or a server's message;
- `time`, ISO 8601 UTC, when a background check last ran.

**Status.** A status is `pass`, `warn` or `fail`. The document's is the worst of its checks:

| Document `status` | HTTP status |
| --- | --- |
| `pass`, `warn` | 200 |
| `fail` | 503 |

A check `api`'s migrated database fails to answer fails the request with 500 rather than reading as all clear.

**What the document leaves out.** The document holds no `version` or `releaseId` and nothing configurational, since `api`'s is public (§10.3 "Health", which lists its checks).

Even so, `api`'s holds its `checks` only for a request carrying `Authorization: Bearer <METRICS_TOKEN>` (§7), compared in constant time. Any other request, one with a wrong token included and every request while the variable is unset, gets the top-level `status` alone, computed from all checks, with the same HTTP status and never 401.

*Why:* a check tells anyone which protection or job is down, such as a stopped SIP ban helper or a failed automatic update.

Admins and owners read the full document with `system.health` (§10.3 "System").

**`core`'s document** is internal and holds `core:database` and `core:ari`. `api` copies its checks into its own.

#### Compose healthchecks

| Service | Check | Gates |
| --- | --- | --- |
| `api` | `GET /readyz` answers 200 | `core`'s start, which is why `api`'s readiness never depends on `core` |
| `core` | `GET /readyz` answers 200 | – |
| `asterisk` | the ban helper's liveness (§9.1) | nothing |

## 6.4 TLS certificates

The stack FQDN serves both HTTPS and SIP-TLS on one shared IP (§6.1). Caddy's automatically obtained and renewed Let's Encrypt certificate is therefore the stack's only certificate. Asterisk cannot do ACME; it reads static PEM files, so the certificate is copied to it.

### From Caddy to `cert-copy`

Whenever Caddy obtains or renews the certificate, its `cert_obtained` event runs a hook in the `proxy` image. The hook:

1. copies chain and key from the paths the event names to `cert.pem` and `privkey.pem` on the `cert-copy` volume;
2. notifies `api` with `POST /internal/certificate` over the internal network.

`cert-copy` holds nothing else. `proxy` mounts it read-write and `api` read-only, so `api` never mounts `caddy-data`, which holds Caddy's ACME account key and private keys. `api` reads only the hook's copy, never Caddy's own certificate store, whose layout is internal to Caddy.

**At `proxy`'s start** the image's entrypoint also runs the hook once for the certificate Caddy holds, since Caddy emits no event for a stored certificate and can emit one before the hook is subscribed. That run also fills a new, empty `cert-copy` volume and removes the `zamfono/` copy earlier releases kept on `caddy-data`.

### From `cert-copy` to Asterisk

`api` compares the copy with the one on the `asterisk-config` volume on each notification and hourly, as a fallback for a missed one. The same sync runs at `api` start.

On a change it copies chain and key over and triggers the PJSIP reload through `core` (§9.1). Both TLS transports pick up the reload because the file paths in their configuration never change: Asterisk restarts a TLS transport's listener when its certificate or key file has changed at the same path. Neither transport has `allow_reload=yes`.

*Why:* `allow_reload=yes` would instead destroy and recreate the transport on a PJSIP reload and crash Asterisk when an outgoing TLS connection is still in its handshake.

The reload is a config propagation (§3.1). One that `core` does not answer or refuses, as at a fresh start, where `api` syncs before `core` runs, leaves the copy in place and is owed like any other. It is retried until a propagation succeeds, which reloads every module and so picks up the certificate.

A transport reload can briefly drop TLS registrations. Clients re-register within seconds and the RTP of running calls is unaffected, but the job still reloads only on an actual change.

### Sync state

`/healthz` reports the sync's state in its check `certificate:sync` (§10.3 "Health"), and `/metrics` as `zamfono_certificate_sync_ok` (1 only for `ok`). `api` thereby alerts when the copy is missing. The state is the first of these that applies:

| State | Condition |
| --- | --- |
| `unknown` | before the first pass |
| `missing` | `cert-copy` holds no copy |
| `failed` | after a pass that could not read, check or copy the certificate, until one succeeds |
| `pending` | the reload of a copied certificate is owed |
| `expired` | the copy on `asterisk-config` has expired |
| `expiring` | the copy on `asterisk-config` expires within 14 days |
| `ok` | otherwise |

### Fresh stack

The Asterisk entrypoint generates a self-signed placeholder certificate when the volume holds none, so `transport-tls` loads before Caddy has obtained anything. The first real certificate replaces the placeholder immediately. The reload-timing rule governs only replacements of a working certificate.

### Reload timing

A detected change is applied at the next maintenance moment once the system is idle ("Maintenance gate"). The moment is resolved in this priority:

1. the midpoint of the current or next scheduled tenant-wide OOO period, if that midpoint lies in the future. Such a period is an `ooo_rules` row with all scope columns NULL and both `starts_at` and `expires_at` set, starting within 7 days;
2. the midpoint of the longest closed period of the tenant-wide opening hours (§10.2) within the coming 7 days, if such a schedule exists and has a closed period. A schedule without open intervals is closed throughout, and the change is applied at once. The longest period, typically the weekend or the night, keeps a lunch break from being chosen;
3. the next occurrence of the hour in `settings.tls_reload_hour`, the quiet hour of a tenant whose schedule never closes or who has none;
4. the next occurrence of the hour in the `TLS_RELOAD_HOUR` environment variable;
5. the next 03:00.

**Time zone.** All hours resolve in the tenant's time zone: `settings.timezone` (an IANA name), else the stack's `TZ`, else UTC. A local time that a DST change skips or repeats resolves to the earlier of its two possible instants.

**Safety valve.** If the certificate currently on the `asterisk-config` volume expires before the gate would next open or look again, the change is applied immediately.

### Maintenance gate

`api` touches the running system on its own only through one gate, for a scheduled certificate swap, an automatic update or a host reboot (§6.3). The gate opens at the next maintenance moment once the system is idle.

**Idle** is what `core`'s live state tells:

- no call;
- no channel open in Asterisk (a parked call, a voicemail deposit and a menu each hold one);
- no recording being made or still being mixed.

A `core` or ARI that does not answer is not idle.

**While the system is busy** the gate looks again every 5 minutes. Two hours past the moment it gives up until the next moment, resolved from then on.

**Giving up**, it logs a warning and writes an audit entry `system.maintenanceGate` on channel `job` (§5.7). The entry names:

- the work that waited: `certSync`, `autoUpdate` or `reboot`;
- the moment;
- what its last look found busy: the live calls, Asterisk channels and recordings in progress that `core` counted (`liveCalls`, `asteriskChannels`, `recordingsInProgress`), or that `core` did not answer, in words as `reason`.

`maintenance_gate` (§11.2) keeps the last give-up per work, which `system.info` shows as `maintenanceGate`. It counts the moments given up in a row until the work goes through or is no longer pending.

The fresh-stack placeholder's replacement and the safety valve do not wait for the gate.

## 6.5 Backups & disaster recovery

### Backups

A scheduled job in the `api` container (cron expression in `settings.backup_cron`, default nightly) takes a consistent `VACUUM INTO` snapshot of SQLite. It backs the snapshot up together with `media/` via restic to every enabled `backup_targets` row: encrypted, deduplicated and snapshotted.

The restore procedure is part of the admin guide.

#### Target kinds

| Kind | Backend | Location |
| --- | --- | --- |
| `local` | restic's native | a directory under `/backups` |
| `sftp` | restic's native | `host`: an FQDN or an IPv4 address |
| `s3` | restic's native | `endpoint` |
| `ftp`, `ftps` | restic's rclone backend | `host`: an FQDN or an IPv4 address |
| `webdav` | restic's rclone backend | `url`: an `http` or `https` URL |

An sftp username cannot begin with `-` or contain whitespace, a quote or a backslash, since host and username become arguments of the `ssh` command restic runs.

**Local paths.** A `local` target's `path` is `/backups`, the `backups` volume, or an absolute path below it without a `..` segment. It is checked on every write and again by each run. restic therefore never takes it for another backend (`sftp:…`, `rest:…`, `rclone:…`) or for a directory of the stack's own state (`/media` would back itself up into every snapshot).

A disk of its own is mounted into `api` below that path, at `/backups/<name>`, through the operator's own overlay `compose.local.yaml` ("Continuous replication"), which boots and updates keep. It is never mounted through `compose.override.yaml`, the mode's published overlay, which an update replaces.

**Remote servers.** A remote target's server, an s3 `endpoint`'s host, a webdav `url`'s, an sftp, ftp or ftps `host`, must be on an allowed address (§3.1 "Outbound targets").

- A write naming a loopback, link-local or unspecified address literal is refused with 422.
- Each run resolves the name and checks every address it has before restic or rclone starts. Where one is refused, the run fails with the `error` `forbidden address` and runs nothing.
- sftp and plain ftp then connect to the address checked, ssh keeping the host key under the name (`HostKeyAlias`).
- s3, webdav and ftps hand restic or rclone the name, which their TLS checks the server's certificate against, so the tools resolve it again themselves.

**Residual risk.** With s3, webdav and ftps, two things can still lead one of the tools elsewhere: a DNS answer that changes in the moment between the check and that lookup, or a server that answers with an HTTP redirect, which the tools follow. That window is the residual risk of the tools `api` spawns. What they send there is restic's ciphertext under its fixed file names.

#### Secrets

- restic, rclone, `sshpass` and `ssh` get the target's own variables and, of `api`'s environment, only `PATH`, `HOME`, `TMPDIR`, `TZ`, `LANG` and `LC_ALL`. Neither `SECRETBOX_KEY` nor `JWT_SECRET` reaches them.
- The restic repository password lives in the target's `secret_enc` next to the backend credentials, one JSON object. That column is readable only with the `.env` encryption key, so every restore starts from the preserved `.env` (§6.3).
- A change of a target's `kind`, or of any field of its `params` but the `forget` policy, needs its `secret` again (§5.4). `enabled` and `forget` change without it. The new location's first run creates a repository there, whose key file is sealed (scrypt) with the `resticPassword` given with the change.

#### Retention

Retention is a per-target restic forget policy in `params_json`, default 7 daily, 4 weekly, 6 monthly. Every snapshot carries the host `zamfono`, so a recreated `api` container keeps its target's snapshots in one forget group.

#### Default target

When `.env` sets `BACKUP_PASSWORD` at first boot, the seed creates a `local` target (§6.3 "First boot"). Its repository is `/backups/restic` on the `backups` volume and `BACKUP_PASSWORD` is its restic password, so a restore needs only `.env` to open it.

It shares the host with the stack: it covers a damaged database or a bad upgrade, not the loss of the host.

#### Runs

- A run creates its target's repository when there is none at the location yet.
- Every run is a `backup_runs` row (§11.2), the store behind `GET /backups/runs`.
- Every run emits events over `/events` and webhooks (§10.6): `backup.started`, `backup.finished` (snapshot id, bytes added and total, duration) and `backup.failed`.
- A run records two sizes from restic's summary: `bytes_added` (`data_added`), what it uploaded after deduplication, and `bytes_total` (`total_bytes_processed`), the snapshot's full size.
- A row still `running` when `api` starts belongs to a run its previous process did not finish. The start marks it `failed` with error `interrupted`.

### Continuous replication (optional)

An operator who wants a recovery point of seconds for the database adds a Litestream sidecar through `compose.local.yaml`.

**`compose.local.yaml`** is the operator's own compose overlay in the stack directory. It also holds anything else the operator adds to the stack, such as a backup disk ("Backups").

- Its name is fixed. When it exists, the boot unit and `update.sh` run Compose on `compose.yaml`, `compose.override.yaml` and then `compose.local.yaml`, otherwise on the first two alone.
- No update writes it, so boots and updates keep it.
- The published files run unmodified. The overlay carries the sidecar's own image pin and bucket credentials, and mounts `litestream.caddy` into the proxy (§6.3).

**The sidecar** mounts the `db` volume and streams the SQLite WAL continuously to an S3-compatible bucket. Nothing in the applications integrates with it, since Litestream works at file level. Restic remains the backup of record, for point-in-time history, retention policy and `media/`.

Litestream is the sole WAL checkpointer: it holds a long-lived read lock, and the applications' auto-checkpoints skip harmlessly. Exactly one instance runs per stack.

### Moving a stack

Moving a stack to another host is a restore. Before the first start:

1. unpack the release's bundle into the stack directory;
2. put the preserved `.env` (same encryption key, JWT secret and ARI password) beside it, with the `compose.override.yaml` link `setup.sh` would make. `setup.sh` itself refuses an `.env` that holds values;
3. copy the database into the `db` volume, from `litestream restore` or the latest restic snapshot (`tmp/zamfono-backup/<targetId>/zamfono.sqlite3` in it);
4. copy `media/` from the latest restic snapshot into the `media` volume.

Then run `docker compose up -d`.

- With replication, configuration, users and history are current to within seconds, and media newer than the last restic run is lost.
- Without it, everything is as old as that snapshot.
- A snapshot made under a retired encryption key is restored with that key set as `SECRETBOX_KEY_PREVIOUS`. The boot sweep re-encrypts its secrets under the current one (§5.4).

### Conditions of the overlay

1. The Litestream image version is pinned exactly.
   - A change of its first non-zero version component can change the replica format. That component is the minor while it is 0.x, as from 0.3 to 0.5, which replaced the replica format, and the major from 1.0 on. Such a change is executed as a deliberate migration with a fresh snapshot afterwards, never as a casual pull.
   - Releases that change only later components are ordinary updates.
2. The bucket uses server-side encryption. The WAL stream is not client-side encrypted; the restic repository is.
3. Replication age is exported through Litestream's Prometheus endpoint, published as `/metrics/litestream` through Caddy (§7).

## 6.6 Sizing envelope

*(informative)* The stack is designed for 5–20 users and is comfortable to roughly **200**, where the first two constraints bind at a similar scale:

1. **RTP range.** The default range of 201 ports is ≈ 100 RTP sessions (one RTP and one RTCP port per leg; `rtcp_mux` reduces a leg to one port where the peer negotiates it). That is 100 legs, or ≈ **50 concurrent bridged calls** at two legs each.
   - Via Erlang B at 1 % blocking, 50 call slots carry ~38 Erlangs ≈ 220 office users at the traditional planning load of 6 CCS (≈ 0.17 Erlang, 10 busy-hour minutes) per station.
   - Parallel-ringing legs consume ports while ringing, so simultaneous-ring groups eat into this transiently.
   - The range is a `.env` change to raise (in the ports mode the overlay publishes the same variables, §6.3).
   - Each call also holds about eleven open files in Asterisk (two channels with their RTP and RTCP sockets, timers and alert pipes), which the runtime's default limit of 1024 would cap at about 90 calls. `compose.yaml` raises Asterisk's limit to 65536, far past any range the ports allow.
2. **Reload-based provisioning** (§9.1). The artifacts that grow with tenant size are `pjsip_users.conf` (one endpoint + auth + aor section per device) and the generated hints file (one line per user/ring-group extension).
   - Every config change re-renders these files, and the global reload re-creates all PJSIP objects and re-parses all hints. The cost is therefore linear in the total endpoint count, not in the size of the change.
   - The reload is invisible to devices: registrations are state in AstDB and survive it, as do calls and subscriptions. Only a TLS-transport reload on certificate change is disruptive (§6.4).
   - It takes less than a second into the hundreds of endpoints. Beyond that the remedy is incremental provisioning (e.g. ARI push configuration), not a faster reload.
3. **On-demand statistics** (§10.3): fine to ~5–10 M `calls` rows, then rollup tables.
4. **SQLite writes**: ~10 write transactions per call at ≤ 60 busy-hour calls per extension ≈ 0.17 writes/s per extension, against ≥ 1,000 sustained write tx/s (WAL, `synchronous=NORMAL`, local NVMe). That is comfortable into the thousands of extensions, an order of magnitude past every other constraint.

The database is therefore never the reason to re-architect. The single-tenant stack itself is outgrown first (§12 multitenancy/HA, which revisits the embedded-DB choice).
