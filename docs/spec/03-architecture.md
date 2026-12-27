# 3. Architecture Overview

![Architecture overview](../architecture.svg)

Each stack runs:

- three long-running application services: `asterisk`, `core` and `api`;
- the TLS proxy;
- a one-shot migration container that runs before them (§6.3).

The host agent, a script systemd runs on the host, carries out `system.update` and the automatic updates (§6.3 "Updates").

## `asterisk`

`asterisk` does media and SIP signaling only. It contains almost no call logic: every inbound and outbound call is handed to the core through a Stasis application over ARI. The dialplan is a thin shim that ends in `Stasis(zamfono)` for everything.

## `core`

`core` (Node.js) is the ARI client. It has one AMI connection for what ARI does not carry:

- the outcome of outbound trunk registrations (§9.4 "Provisioning and status");
- device contacts (§9.3);
- the security events (§5.6).

It owns:

- call routing, ring groups and forwarding;
- voicemail and recording;
- presence and device state, and MWI;
- the writing of call history.

The voicemail and missed-call mails are rendered and sent by `api` on the core's request (§3.1).

`core` exposes a small internal HTTP and WebSocket API on the Docker network for the `api` service:

- live-call actions: originate, transfer, pickup, hangup, park, consult, add a party, hold, resume and decline (§10.3 "Live calls");
- live state: calls in progress, trunk registration and reachability, presence;
- config-changed and reload triggers;
- a mailbox-changed trigger for MWI (§3.1);
- a realtime event stream.

## `api`

`api` (Node.js, SvelteKit on `adapter-node`) is the operations layer (§10.3): one `Operation` object per v1 operation, each carrying its description, input schema and role. One runner applies validation, RBAC and audit around all of them.

Around the operations layer sit its callers:

- the configuration REST API;
- the OAuth authorization server with its pages (§5.2);
- the MCP server (§10.5);
- the public `/events` WebSocket;
- in the UI phase, the tenant UI's remote functions.

`api` also:

- reads and writes SQLite;
- handles audio upload and transcoding;
- renders the PJSIP configuration;
- proxies live-call actions to `core`;
- relays `core`'s event stream to `/events` subscribers and webhooks (§10.6).

The tenant UI runs inside this process because config tables have one primary writer and every config write also renders PJSIP config and triggers the core reload.

## 3.1 Process split

### Write ownership

Each SQLite table has a primary writer. Both processes read everything.

Concurrent writers are safe through WAL mode, `busy_timeout` and transactions that begin `IMMEDIATE`. A read-only transaction begins `DEFERRED` and takes no write lock. A cross-write is therefore allowed where a flow naturally lands in the other process.

**`api` owns the configuration tables:**

| Area | Tables |
| --- | --- |
| Users and groups | users, user_groups, user_group_users, user_group_groups, ring_groups, ring_group_members |
| Devices | devices, device_blf_keys, device_mwi_ring_groups |
| Trunks and routes | trunks, trunk_hosts, outbound_routes, outbound_route_users, outbound_route_user_groups, outbound_route_numbers |
| Numbers | dids, did_blocks, extensions, blocked_numbers |
| Call flow | forward_targets, user_forward_rules, ring_group_forward_rules, opening_hours, opening_hours_intervals, ooo_rules, menus, menu_targets, decisions, decision_cases, decision_conditions, http_requests, after_call_requests |
| Audio and contacts | audio_assets, contacts, contact_phones |
| Tenant | settings, mail_templates |
| SIP bans | sip_allowlist, sip_bans |
| Authentication | tokens, oauth_clients, personal_access_tokens, totp_credentials, webauthn_credentials, recovery_codes |
| Webhooks | webhooks, webhook_deliveries |
| Operation of the stack | backup_targets, backup_runs, update_state, maintenance_gate, audit_log |

**`core` owns the runtime tables:** calls, call_qos, voicemails, recordings, presence_log.

**Known cross-writes of `api`:** it updates and deletes `voicemails` and `recordings` rows through their REST endpoints. After a voicemail change it calls `core`'s internal `/internal/mwi/{mailbox}` so the MWI counts follow (§9.3).

**Known cross-writes of `core`:**

- It toggles `users.dnd` through the `*90`/`*91` feature codes.
- It stamps `devices.last_registered_at` when a `PeerStatusChange` event reports the device's endpoint `Reachable`. This is a timestamp of an event rather than a state: the last time the device became reachable, not its latest REGISTER, since Asterisk raises no event for a registration refresh.
- For a greeting recorded by phone (§10.2) it inserts the `audio_assets` row, writes its file to `media/prompts/` and sets the mailbox's `mailbox_audio_id`.

Live state such as a trunk's registration status never lands in a table (§10.1); `api` reads it from the core when a request needs it.

### Config propagation

After a config write:

1. `api` regenerates the PJSIP configuration where needed.
2. `api` calls `core`'s internal `/internal/configChanged` endpoint.
3. `core` invalidates its config cache and triggers the Asterisk reload over its ARI connection.

**A failed propagation.** A propagation fails when a render throws, or when `core` refuses or does not answer.

- The write stays committed. Its result carries a `warnings` entry naming the failure.
- `api` owes the propagation, which `settings.config_propagation_pending` records.
- While one is owed, every propagation renders and reloads every module.
- `api` tries again 5 seconds after a failure, doubling up to a minute, and at its start.
- The first propagation that succeeds, a later write's included, clears the marker.

**Steps that wait.** What must wait for Asterisk to hold a write, its Ringotel push (§10.4), waits for that success, and the write's result says so. What waits only for the commit, such as a mail, runs regardless.

The waiting steps are held in memory, so an `api` that starts while a propagation is owed has lost them. Once the first propagation succeeds, after that write's own steps, it pushes every `ringotel` device's stored credentials instead (§10.4). The tenant profile push needs nothing of the kind, since `settings.ringotel_profile_pending` keeps it owed across the restart.

**Where it shows.** `/healthz` shows the marker as its check `config:propagation`. `/metrics` shows it as `zamfono_config_propagation_pending`, with the failed propagations since `api` started in `zamfono_config_propagation_failures_total` (§7).

**Rows that cannot be rendered.** A row with a value the render cannot write into Asterisk's configuration is left out of the files whole, and everything else is rendered. This applies to a user, device, ring group, parking slot, trunk or hold-music asset. `api` logs each such row once, by type, id and field, never the value. Until a render keeps it:

- `/healthz` warns `config:render` with the number of rows left out;
- `system.info` names them as `skippedConfigRows`;
- `/metrics` counts them as `zamfono_config_render_skipped_rows`.

### Mail

`api` is the only mail sender. It holds the templates (§10.2 "Mail") and is the one process that can read the relay password, since the encryption key exists in the `api` container alone (§6.3).

`core` posts a mail request to `api`'s internal `/internal/mail` endpoint. The request holds the kind, the placeholder values and the voicemail's file name; `api` reads that file from its own mount of the media volume. The retries of §10.2 run in `api`.

### HTTP requests

The requests an admin configures are sent by the process the work falls to, with one sender (§10.6 "HTTP requests"):

- `api` delivers webhooks and after-call requests from its outbox.
- `core` sends a call flow's HTTP request itself, since the call waits for the answer (§10.1 step 7 "HTTP requests").

`core` holds no key. For a request with a secret or a secret header it asks `api`'s internal `/internal/httpRequestSecrets` for them as it sends the request, and keeps them no longer than that (§5.4).

For after-call requests `core` posts a call's forward-target attempts to `api`'s internal `/internal/afterCall` once the call's history row and recordings are written (§10.6 "After-call requests"). This is one request and is not retried, as an event to an `api` that is down is not.

### Internal trust

`api`'s `/internal/*` paths are reachable from the `internal` network only:

- Caddy answers 404 for the prefix (§6.3).
- `api` refuses a request for it that carries `X-Forwarded-For`, which only the proxy hop sets (§5.5).

That network is no trust boundary of its own, though. The `asterisk`, `stun` and `proxy` containers share a network namespace on it (§6.3), so code running in any of them reaches `api` and `core` there.

Every request to `api`'s or `core`'s `/internal/*`, `core`'s `/internal/events` handshake included, therefore carries the stack's `INTERNAL_TOKEN` as `Authorization: Bearer <token>`. The receiver compares it in constant time and answers 401 when it is missing or wrong. The callers are:

| Caller | Receiver | For |
| --- | --- | --- |
| `core` | `api` | `/internal/mail`, `/internal/sipBan`, `/internal/afterCall` and `/internal/httpRequestSecrets` |
| `api` | `core` | the event stream and every config, state, version, call-control, parking, MWI, trunk re-registration and session-token request |
| the proxy's `cert_obtained` hook | `api` | `/internal/certificate` (§6.4) |

`INTERNAL_TOKEN` lives in `.env` (§6.3) and reaches `api`, `core` and `proxy` alone; Asterisk never sees it.

The readiness endpoint `/readyz` of either process and `core`'s `/healthz` need no token: they tell whether the database and ARI are up and nothing else. Caddy answers `/readyz` 404 from outside. `api`'s `/healthz` is public, with rules of its own (§6.3 "Health").

### Outbound targets

The URLs and hosts an admin names are connected to only on an allowed address. They are:

- a webhook, an after-call request and a call flow's HTTP request (§10.6);
- a `webSocket` forward target (§9.4);
- a backup target's server (§6.5).

The check runs against the very DNS answer the connection uses, so a name whose answer changes between a check and the connection (rebinding) gains nothing.

| Address | Allowed |
| --- | --- |
| Loopback: 127.0.0.0/8, ::1 | never |
| Link-local: 169.254.0.0/16 (cloud metadata services among them), fe80::/10 | never |
| The unspecified addresses | never |
| The subnets of the `internal` network as `api` and `core` see them on their own interfaces, where the stack's services, `api`, `core` and `asterisk`, live | never |
| Private networks: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, carrier-grade NAT's 100.64.0.0/10 (which VPNs such as Tailscale use) and fc00::/7 | unless `ALLOW_PRIVATE_TARGETS=false` (§6.3) |

*Why private networks are a setting:* on premises a receiver commonly sits on the LAN, while on a provider's host shared by several customers those networks are the provider's.

A name with any refused address is refused whole.

**Plaintext schemes.** A URL with a plaintext scheme, `http://` or `ws://`, is connected to only on a private network as above, so only while `ALLOW_PRIVATE_TARGETS` allows those. `https://` and `wss://` are unaffected.

- It is one more condition of the same check, against the same DNS answer: a name with any address that is not private fails the connection as `plain HTTP to a public address`.
- A write refuses a plaintext URL whose host is a public address literal with 422.

*Why:* an event's phone numbers, a call's audio, a bearer token or a recording's link do not cross the public internet in the clear, while a receiver on the LAN or a VPN, which often has no certificate the system trust store knows, stays reachable.

**Refusals.** A refusal is a failure of its own kind, which says nothing of the address:

| Target | Reported as |
| --- | --- |
| Webhook | `lastError` `forbidden address` (§10.6) |
| `webSocket` target | cause `forbiddenAddress` (§9.4) |
| Backup run | `error` `forbidden address` (§6.5) |

A write whose URL or host is a loopback, link-local or unspecified address literal is refused with 422, since no connection could ever use it. Every other case is decided as the connection is made, since a name's answer and the private ranges' setting can change.

### Events

`core` produces these events (§10.6 "Event types"):

- `call.state`, `call.legs` and `presence`;
- `voicemail.new` and `history.appended`;
- `trunk.status`;
- `ooo` and `hours`.

Its sweep for OOO and opening hours writes nothing; it evaluates and emits. The sweep runs:

- at the next instant any scope's OOO rule starts or expires or its opening hours open or close;
- at once after a config change;
- at least hourly.

`api` produces the `backup.*` events of its own jobs and `sipBan.added` (§5.6). It subscribes to `core` over the internal WebSocket, and fans both streams out to authenticated `/events` clients and to webhooks (§10.6).

### Independence

Either process can restart on its own. An `api` restart never affects live calls.

On SIGTERM or SIGINT `core` takes no new call and winds down the calls in progress:

- A caller not answered yet, and the caller of a call arriving during the stop, is released with SIP 503, so a provider can try elsewhere.
- An answered call is hung up with normal clearing (Q.850 16). Its recordings and a voicemail deposit in progress are saved as on a hang-up.
- Each call's `calls` row is closed as on any other end, an unanswered call's as `failed`.

`core` waits for the wind-down and the calls' event handling for a bounded time below the container's stop grace period. It then closes its ARI and AMI connections and exits.

## 3.2 Design rules

**Asterisk is a dumb media engine.** All business logic lives in Node.

- Asterisk's own config files are static and templated from the environment at container start.
- Per-customer runtime configuration lives exclusively in SQLite.
- The files `api` renders from SQLite onto the `asterisk-config` volume (§9.1: PJSIP endpoints and trunks, hints, MoH classes, the TLS certificate) are derived artifacts and are never edited by hand.

**SQLite is the single source of truth** for configuration and call metadata. Asterisk `.conf` files hold nothing beyond transport and system-level settings.

**One tenant per stack.** Each customer gets their own Compose stack with its own Asterisk, its own Node processes and its own database. This keeps isolation trivial and matches the cost-conscious 5–20-user sizing. Multitenancy in one deployment is future work (§12).
