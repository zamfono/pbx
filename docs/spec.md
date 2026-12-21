# Zamfono — Technical Specification

Changes made to this specification during implementation, and why, are logged in [spec-changes.md](spec-changes.md), newest first.

## 1. Product Summary

Zamfono is a cloud PBX ("All-in-One Cloud-Telefonanlage") for small businesses (5–20 users). It combines an **Asterisk** media/signaling core with a **Node.js** control plane that drives all call logic via **ARI** (Asterisk REST Interface) and exposes a **configuration REST API** backed by **SQLite3**. The whole system ships as a **Docker Compose** stack.

The name Zamfono is also the Stasis app id (`zamfono`), the image names (`ghcr.io/zamfono/*`), the database filename (`zamfono.sqlite3`) and the webhook signature header (`X-Zamfono-Signature`).

Target customer:

| Profile          | Details                                                    |
| ---------------- | ---------------------------------------------------------- |
| Company size     | Small businesses, 5–20 users                               |
| Decision maker   | Non-technical (office manager, business owner, IT contact) |
| Work environment | Office & home office, no VPN/Citrix                        |
| Primary devices  | Desktop & mobile (native apps)                             |
| Budget           | Cost-conscious                                             |

Guiding principle: *Enterprise telephony without enterprise complexity.*

## 2. Scope

### 2.1 MVP scope

- DIDs & extensions
- Ring groups (simultaneous / sequential / random, configurable timeouts, greeting & waiting music, fallback rule)
- User groups (organizational, nestable; usable as ring-group members)
- Call forwarding (to voicemail, to other users, manual DND → mailbox)
- Anonymous outbound calls (CLIR) per call, per user, per trunk and tenant-wide
- Inbound blocklist (tenant-wide numbers and prefixes) and anonymous-call rejection per user
- Call parking on shared slots
- Ad-hoc three-way calls by feature code
- Click-to-dial through the API (`POST /calls`), the hook for CRM integrations and the MCP assistant
- Find-me: external numbers rung alongside or after a user's devices, staged by delay, with an accept key
- Out-of-Office rules per user, per ring group, per menu, plus a tenant-wide fallback rule (inbound → mailbox / external number / announcement; optional scheduled start and expiry; without an expiry the rule holds until deactivated)
- Opening hours (recurring weekly schedules per user, ring group, menu, and tenant; outside hours → forward target)
- Auto-attendant menus (IVR): a greeting, DTMF strings mapped to forward targets, nesting through targets that are menus, optional dial-by-extension, own out-of-office rules and opening hours
- Voicemail (mailboxes per user and per ring group, configurable greetings & notifications)
- Greetings & audio management (greetings, hold music, voicemail audio)
- Company phone book (Microsoft 365 contact sync is future work, §12)
- Presence status (Available, Busy) + BLF-style live presence with one-click transfer & pickup
- Call history with filtering
- Call recording (stereo, centralized management; search comes later)
- HD voice (modern codecs)
- Role & rights management (owner, admin, end user)
- Desktop & mobile clients: **third-party SIP softphones** (e.g. Ringotel) as primary clients — Zamfono provides the telephony stack and provisioning contract, not its own apps (no web app in initial release)
- QR-code login for the mobile app — fulfilled by Ringotel's native onboarding (activation e-mail / QR, §10.4)
- Search bar (users, extensions, contacts)

### 2.2 Explicit non-goals (MVP)

**No web-phone.** A tenant UI for customer self-administration follows the MVP as the next step. The `api` service is designed as its backend from day one: the tenant UI runs as pages inside it over the operations layer (§10.3), and external tooling consumes REST and `/events`. In the MVP itself, administration happens directly against the REST API or conversationally through the MCP interface (§10.5) with any MCP client. The only browser-served surfaces in the MVP are the authentication pages (§5.2).

**No call-center features**: queues, skill-based routing, whisper, monitor, barge-in, voice bots and speech recognition, dashboards. These are future releases.

**No AI features**: voicemail transcription, call summaries, AI receptionist, intelligent routing. These are a future extension, and the architecture must not block them.

**No high availability or clustering.** The MVP is a single-node deployment; HA belongs to the vision.

**No external contact sources.** The phone book is managed through the REST API. Microsoft 365 sync is future work (§12).

**No fax.** Neither T.38 nor audio fax pass-through is supported or tested; fax over SIP trunks with modern codecs is unreliable by nature, and every trunk provider in this segment offers fax-to-mail on their side. The admin guide points there.

### 2.3 Out of scope of this document

This document specifies the server platform and its external contracts: REST API, MCP, WebSocket events and SIP provisioning. End-user clients are third-party SIP softphones such as Ringotel and are out of scope. They constrain the server only through standard SIP mechanisms (registration, SRTP, BLF via SUBSCRIBE/NOTIFY, MWI) and through the provisioning contract. Mobile push wake-up is the softphone vendor's responsibility.

## 3. Architecture Overview

![Architecture overview](architecture.svg)

Three long-running application services run per stack, plus the TLS proxy and a one-shot migration container that runs before them (§6.3); the host agent, a script systemd runs on the host, carries out `system.update` and the automatic updates (§6.3 "Updates").

**`asterisk`** does media and SIP signaling only. It contains almost no call logic: every inbound and outbound call is handed to the core through a Stasis application over ARI, and the dialplan is a thin shim that ends in `Stasis(zamfono)` for everything.

**`core`** (Node.js) is the ARI client, with one AMI connection for the state ARI does not carry, the outcome of outbound trunk registrations (§9.4, "Provisioning and status"). It owns call routing, ring groups, forwarding, voicemail, recording, presence and device state, MWI, and the writing of call history; the voicemail and missed-call mails are rendered and sent by `api` on the core's request (§3.1). It exposes a small internal HTTP and WebSocket API on the Docker network for the `api` service: live-call actions (originate, transfer, pickup, hangup), live state (calls in progress, trunk registration and reachability, presence), config-changed and reload triggers, a mailbox-changed trigger for MWI (§3.1), and a realtime event stream.

**`api`** (Node.js, SvelteKit on `adapter-node`) is the operations layer (§10.3): one `Operation` object per v1 operation, each carrying its description, input schema and role, with one runner applying validation, RBAC and audit around all of them. Around it sit the callers: the configuration REST API, the OAuth authorization server with its pages (§5.2), the MCP server (§10.5), the public `/events` WebSocket and, in the UI phase, the tenant UI's remote functions. `api` reads and writes SQLite, handles audio upload and transcoding, renders the PJSIP configuration, proxies live-call actions to `core`, and relays `core`'s event stream to `/events` subscribers and webhooks (§10.6). The tenant UI runs inside this process because config tables have one primary writer and every config write also renders PJSIP config and triggers the core reload.

### 3.1 Process split

**Write ownership.** Each SQLite table has a primary writer. Both processes read everything; WAL mode, `busy_timeout` and transactions that begin `IMMEDIATE` make concurrent writers safe (a read-only transaction begins `DEFERRED` and takes no write lock), so a cross-write is allowed where a flow naturally lands in the other process.

- `api` owns the configuration tables: users, devices, trunks, trunk_hosts, outbound_routes, outbound_route_users, outbound_route_user_groups, outbound_route_numbers, dids, did_blocks, ring_groups, ring_group_members, user_groups, user_group_users, user_group_groups, extensions, device_blf_keys, device_mwi_ring_groups, forward_targets, user_forward_rules, ring_group_forward_rules, opening_hours, opening_hours_intervals, audio_assets, contacts, contact_phones, settings, ooo_rules, menus, menu_targets, http_requests, after_call_requests, blocked_numbers, sip_allowlist, sip_bans, mail_templates, tokens, oauth_clients, personal_access_tokens, totp_credentials, webauthn_credentials, recovery_codes, webhooks, webhook_deliveries, backup_targets, backup_runs, update_state, maintenance_gate, audit_log.
- `core` owns the runtime tables: calls, call_qos, voicemails, recordings, presence_log.
- Known cross-writes: `api` updates and deletes `voicemails` and `recordings` rows through their REST endpoints and, after a voicemail change, calls `core`'s internal `/internal/mwi/{mailbox}` so the MWI counts follow (§9.3). `core` toggles `users.dnd` through the `*90`/`*91` feature codes and stamps `devices.last_registered_at` when a `PeerStatusChange` event reports the device's endpoint `Reachable`, a timestamp of an event rather than a state: the last time the device became reachable, not its latest REGISTER, since Asterisk raises no event for a registration refresh; a greeting recorded by phone (§10.2) makes `core` insert the `audio_assets` row, write its file to `media/prompts/` and set the mailbox's `mailbox_audio_id`. Live state such as a trunk's registration status never lands in a table (§10.1); `api` reads it from the core when a request needs it.

**Config propagation.** After a config write, `api` regenerates the PJSIP configuration where needed and calls `core`'s internal `/internal/configChanged` endpoint. `core` invalidates its config cache and triggers the Asterisk reload over its ARI connection. A propagation that fails, a render that throws or `core` refusing or not answering, leaves the write committed: its result carries a `warnings` entry naming the failure, and `api` owes the propagation, which `settings.config_propagation_pending` records. While one is owed, every propagation renders and reloads every module; `api` tries again 5 seconds after a failure, doubling up to a minute, and at its start, and the first propagation that succeeds, a later write's included, clears the marker. What must wait for Asterisk to hold a write, its Ringotel push (§10.4), waits for that success, and the write's result says so; these waiting steps are held in memory, so an `api` that starts while a propagation is owed has lost them and, once the first propagation succeeds, after that write's own steps, pushes every `ringotel` device's stored credentials instead (§10.4); the tenant profile push needs nothing of the kind, since `settings.ringotel_profile_pending` keeps it owed across the restart. What waits only for the commit, such as a mail, runs regardless. `/healthz` shows the marker as its check `config:propagation`, and `/metrics` as `zamfono_config_propagation_pending`, with the failed propagations since `api` started in `zamfono_config_propagation_failures_total` (§7). A row with a value the render cannot write into Asterisk's configuration, a user, device, ring group, parking slot, trunk or hold-music asset, is left out of the files whole, and everything else is rendered; `api` logs each such row once, by type, id and field, never the value. Until a render keeps it, `/healthz` warns `config:render` with the number of rows left out, `system.info` names them as `skippedConfigRows`, and `/metrics` counts them as `zamfono_config_render_skipped_rows`.

**Mail.** `api` is the only mail sender: it holds the templates (§10.2 "Mail") and is the one process that can read the relay password, since the encryption key exists in the `api` container alone (§6.3). `core` posts a mail request, the kind, the placeholder values and the voicemail's file name, which `api` reads from its own mount of the media volume, to `api`'s internal `/internal/mail` endpoint; the retries of §10.2 run in `api`.

**HTTP requests.** The requests an admin configures are sent by the process the work falls to, with one sender (§10.6 "HTTP requests"): `api` delivers webhooks and after-call requests from its outbox, and `core` sends a call flow's HTTP request itself, since the call waits for the answer (§10.1 step 7 "HTTP requests"). `core` holds no key, so for a request with a secret or a secret header it asks `api`'s internal `/internal/httpRequestSecrets` for them as it sends the request, and keeps them no longer than that (§5.4). For after-call requests `core` posts a call's forward-target attempts to `api`'s internal `/internal/afterCall` once the call's history row and recordings are written (§10.6 "After-call requests"): one request, not retried, as an event to an `api` that is down is not.

**Internal trust.** `api`'s `/internal/*` paths are reachable from the `internal` network only: Caddy answers 404 for the prefix (§6.3), and `api` refuses a request for it that carries `X-Forwarded-For`, which only the proxy hop sets (§5.5). That network is no trust boundary of its own, though: the `asterisk`, `stun` and `proxy` containers share a network namespace on it (§6.3), so code running in any of them reaches `api` and `core` there. Every request to `api`'s or `core`'s `/internal/*`, `core`'s `/internal/events` handshake included, therefore carries the stack's `INTERNAL_TOKEN` as `Authorization: Bearer <token>`; the receiver compares it in constant time and answers 401 when it is missing or wrong. The callers are `core` → `api` for `/internal/mail` and `/internal/sipBan`; `api` → `core` for the event stream and every config, state, version, call-control, parking, MWI, trunk re-registration and session-token request; and the proxy's `cert_obtained` hook → `api` for `/internal/certificate` (§6.4). `INTERNAL_TOKEN` lives in `.env` (§6.3) and reaches `api`, `core` and `proxy` alone; Asterisk never sees it. The readiness endpoint `/readyz` of either process and `core`'s `/healthz` need no token: they tell whether the database and ARI are up and nothing else, and Caddy answers `/readyz` 404 from outside. `api`'s `/healthz` is public, with rules of its own (§6.3 "Health").

**Outbound targets.** The URLs and hosts an admin names, a webhook, an after-call request and a call flow's HTTP request (§10.6), a `webSocket` forward target (§9.4) and a backup target's server (§6.5), are connected to only on an allowed address. The check runs against the very DNS answer the connection uses, so a name whose answer changes between a check and the connection (rebinding) gains nothing.

- Never allowed: loopback (127.0.0.0/8, ::1), link-local (169.254.0.0/16, cloud metadata services among them, fe80::/10), the unspecified addresses, and the subnets of the `internal` network as `api` and `core` see them on their own interfaces, where the stack's services, `api`, `core` and `asterisk`, live.
- Private networks (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, carrier-grade NAT's 100.64.0.0/10, which VPNs such as Tailscale use, and fc00::/7) are allowed unless `ALLOW_PRIVATE_TARGETS=false` (§6.3): on premises a receiver commonly sits on the LAN, while on a provider's host shared by several customers those networks are the provider's.
- A name with any refused address is refused whole.
- A URL with a plaintext scheme, `http://` or `ws://`, is connected to only on a private network as above, so only while `ALLOW_PRIVATE_TARGETS` allows those: an event's phone numbers, a call's audio, a bearer token or a recording's link do not cross the public internet in the clear, while a receiver on the LAN or a VPN, which often has no certificate the system trust store knows, stays reachable. It is one more condition of the same check, against the same DNS answer: a name with any address that is not private fails the connection as `plain HTTP to a public address`. A write refuses a plaintext URL whose host is a public address literal with 422. `https://` and `wss://` are unaffected.

A refusal is a failure of its own kind, which says nothing of the address: a webhook's `lastError` `forbidden address` (§10.6), a `webSocket` target's cause `forbiddenAddress` (§9.4), a backup run's `error` `forbidden address` (§6.5). A write whose URL or host is a loopback, link-local or unspecified address literal is refused with 422, since no connection could ever use it. Every other case is decided as the connection is made, since a name's answer and the private ranges' setting can change.

**Events.** `core` produces all call, presence, OOO and opening-hours events. Its sweep for OOO and opening hours writes nothing; it evaluates and emits. It runs at the next instant any scope's OOO rule starts or expires or its opening hours open or close, at once after a config change, and at least hourly. `api` produces the `backup.*` events of its own jobs and `sipBan.added` (§5.6), subscribes to `core` over the internal WebSocket, and fans both streams out to authenticated `/events` clients and to webhooks (§10.6).

**Independence.** Either process can restart on its own. An `api` restart never affects live calls. On SIGTERM or SIGINT `core` takes no new call and winds down the calls in progress: a caller not answered yet, and the caller of a call arriving during the stop, is released with SIP 503, so a provider can try elsewhere; an answered call is hung up with normal clearing (Q.850 16), its recordings and a voicemail deposit in progress saved as on a hang-up. Each call's `calls` row is closed as on any other end, an unanswered call's as `failed`. `core` waits for the wind-down and the calls' event handling for a bounded time below the container's stop grace period, then closes its ARI and AMI connections and exits.

### 3.2 Design rules

**Asterisk is a dumb media engine.** All business logic lives in Node. Asterisk's own config files are static and templated from the environment at container start. Per-customer runtime configuration lives exclusively in SQLite. The files `api` renders from SQLite onto the `asterisk-config` volume (§9.1: PJSIP endpoints and trunks, hints, MoH classes, the TLS certificate) are derived artifacts and are never edited by hand.

**SQLite is the single source of truth** for configuration and call metadata. Asterisk `.conf` files hold nothing beyond transport and system-level settings.

**One tenant per stack.** Each customer gets their own Compose stack with its own Asterisk, its own Node processes and its own database. This keeps isolation trivial and matches the cost-conscious 5–20-user sizing. Multitenancy in one deployment is future work (§12).

## 4. Technology Choices

**Telephony core:** Asterisk 24 (current LTS) — chan_pjsip only, beside chan_audiosocket for a voice bot's media (§9.4 "WebSocket targets"); chan_sip removed upstream in Asterisk 21

**Control protocol:** ARI (WebSocket events + REST); AMI for outbound registration state (§9.4) and device contacts (§9.3) — Stasis app name: `zamfono`; AMI user `zamfono` with the `system` read class and the `system` write class for `PJSIPShowRegistrationsOutbound` and `PJSIPShowEndpoint` (§9.1)

**App runtime:** Node.js 26, TypeScript — two processes: `core` + `api`

**ARI client:** a thin custom WebSocket + fetch client (`packages/core/src/ari/`)

**Application framework:** SvelteKit on `adapter-node` — the `api` process: REST catch-all, OAuth pages, MCP endpoint, later the tenant UI via remote functions; a custom server entry adds the first-boot seed, schedulers and the `/events` WebSocket (§10)

**Input schemas:** zod (Standard Schema, JSON Schema export) — one schema per operation drives remote-function validation, REST validation, OpenAPI and MCP tool definitions (§10.3)

**Database:** SQLite3 via `better-sqlite3`, **Kysely** query builder — type-safe queries; migrations applied by Kysely's `Migrator` in the one-shot `migrate` service (§6.3); WAL mode

**Realtime events:** WebSocket `/events` on the `api` service — for admin UIs & integrations; softphones use SIP-native mechanisms instead

**E-mail:** nodemailer in `api`, the only mail sender (§3.1), via the relay in `settings.smtp_*`, owner-editable, seeded from `SMTP_*` in `.env` at first boot (§6.3; mail rules in §10.2 "Mail") — voicemail notifications (compressed audio attached), user setup & password-reset mails

**Auth:** OAuth 2.1 authorization server in `api` (PKCE, discovery metadata, Client ID Metadata Documents with dynamic client registration as fallback); JWT access + rotating refresh tokens; Argon2id local passwords; SSO via upstream OpenID Connect: presets for Microsoft and Google, or any issuer with discovery — one auth stack for REST, MCP and later UIs (§5)

**AI/agent interface:** MCP server (Streamable HTTP, protocol revision 2026-07-28) — in `api`; tools derived from the operation schemas (§10.5)

**Codecs:** tenant default `settings.codecs_json`, per-trunk override `trunks.codecs_json` (§9.4, §11.4); default Opus, G.722, G.711 A-law — the image ships `opus`, `g722`, `amrwb`, `amr`, `alaw`, `ulaw`; "HD Voice" comes from the default order

**Container base:** `asterisk` on Debian 13 (`trixie`) slim, installing from the Zamfono APT repository; `migrate`, `api` and `core` on `node:26-slim`, so `better-sqlite3` and `argon2` use glibc prebuilds; `proxy` on the official Caddy image (§6.3 "Images")

**Container runtime:** Docker Engine with Compose v2, or Podman ≥ 5 with `podman compose` — the stack is one Compose Specification file; CI brings it up on both runtimes (§6.3, §8)

**Image registry:** GitHub Container Registry (`ghcr.io`) — the stack's own images, linked to the `zamfono/pbx` repository, among them `proxy`, Caddy built from its official images with the `caddy-events-exec` plugin (§6.3 "Images")

**Reverse proxy / TLS:** Caddy — HTTPS/WSS termination + automatic Let's Encrypt; SIP-TLS uses the same certificate, handed over by a hook on Caddy's certificate event (§6.4)

## 5. Security

### 5.1 Transport

- HTTPS and WSS only, terminated by the reverse proxy: TLS 1.2 or newer, HSTS. No page may be shown in a frame: every response carries `Content-Security-Policy: frame-ancestors 'none'`.
- SIP over TLS with SRTP for clients: TLS 1.2 or newer.
- Trunks follow the provider's requirements (§9.4).

### 5.2 Authentication

`api` is an OAuth 2.1 authorization server, and it issues every token, for REST and MCP alike: through OAuth, or as a personal access token. It publishes discovery metadata (RFC 8414 and RFC 9728), implements the authorization-code grant with PKCE, and serves `/oauth/token` and `/oauth/revoke`. Authorization responses carry `iss` (RFC 9207). Authorization codes and their PKCE challenges live in `api`'s memory for 60 seconds, single-use; an `api` restart voids the codes in flight, and the client starts the flow again.

**Client registration.** Two mechanisms, in the priority order MCP clients apply:

1. **Client ID Metadata Documents.** The `client_id` is an HTTPS URL to the client's JSON metadata. The server fetches the document within 5 seconds and 64 KiB, without following a redirect, and only from an address §3.1 "Outbound targets" allows, private networks never; it checks that its `client_id` equals the URL, validates the redirect URI against it, and caches it per its HTTP cache headers, for at most 24 hours and at most 1000 documents at a time, the oldest dropped first. Support is advertised with `client_id_metadata_document_supported: true`.
2. **Dynamic client registration** (RFC 7591) at `/oauth/register`, for clients without a metadata document. `application_type`, the OpenID Connect registration field, is required: `native` for CLIs and desktop apps, `web` otherwise. Registration is stateless: the endpoint validates the request (`client_name` at most 100 characters, at most 5 redirect URIs of at most 512 characters each, each an absolute `https` or `http` URI, or for `native` a private-use scheme named by a reverse domain name, RFC 8252 §7.1; a metadata document follows the same rule, limits included) and returns a `client_id` that is the metadata itself, encrypted with the stack's secretbox key (§5.4) and base64url-encoded. Nothing is written, so the anonymous endpoint cannot fill the database.
Registered clients are public clients: PKCE, no secret. A redirect URI matches a registered one exactly, except that an `http` URI on a loopback host, `127.0.0.1`, `[::1]` or `localhost`, carries any port when a registered URI names the same host, path and query (RFC 8252 §7.3), whatever the client's `application_type`. An authorization request that fails validation shows the error page on this origin and never redirects to the client, since nobody has acted on it yet (RFC 9700 §4.11.2); the OAuth error response at the redirect URI answers only a consent step the person denied or that could not complete.

**Client rows.** At `/oauth/authorize` the server decrypts a metadata `client_id` or fetches the document behind a URL `client_id`, and validates the redirect URI from that. On the first successful authorization it upserts the client's `oauth_clients` row (id, name, kind), so a row exists exactly for clients a real user has logged in with, and the foreign key from `tokens` holds for every kind. The daily job deletes a row once no `tokens` row references it and its last token expired more than 30 days ago.

**Integrations.** An interactive or MCP client, or a script a person can log in for, is an OAuth client like any other: it registers through one of the two mechanisms, a person logs in once and approves it, and it continues headlessly on its refresh token. A server application that cannot do a login uses a personal access token instead. Either acts, and is audited, as its user, so an integration gets its own dedicated user.

**Login and SSO.** The login page authenticates with a local password (Argon2id) or with SSO through an upstream OpenID Connect provider. One code flow with discovery serves every provider; each of its requests to the provider, discovery, token and key set, has the bounds of a metadata document's fetch, 5 seconds and a body of at most 64 KiB, since a person waits on it (the largest a provider sends, Microsoft's key set, is about 13 KB). `settings.sso_provider` selects a preset, `microsoft` or `google`, which fixes the issuer, the button and the claim quirks: Microsoft may deliver the address in `preferred_username` instead of `email`, Google carries the workspace domain in `hd`. The `microsoft` preset discovers against the customer's tenant, `https://login.microsoftonline.com/<sso_tenant_id>/v2.0`, so the issuer carries the tenant id and ordinary issuer validation rejects a token from any other tenant. The value `oidc` covers any other issuer, Nextcloud, Keycloak, Authentik or an IT partner's service; the admin enters `sso_issuer` and `sso_label` for the button. For the presets, one multi-tenant app registration on the operator's side serves every stack. UIs, including the future tenant UI, authenticate through the code flow like any other client and never render their own credential form.

SSO rules:

- The first SSO login matches the verified e-mail against an existing user, then binds the account by OIDC `sub` (`users.sso_subject`). A bound user is matched by `sub` alone: a token whose `sub` is unknown but whose e-mail belongs to a bound user is refused and logged. A change of `settings.sso_provider`, `settings.sso_issuer` or `settings.sso_tenant_id` clears every binding in the same transaction, since a `sub` is meaningful only within the issuer that minted it; the next login re-binds by e-mail.
- An e-mail counts only when the issuer vouches for it: `email_verified` must be true for `google` and `oidc`; for `microsoft` the pinned tenant vouches for every address, since the `email` and `preferred_username` claims are set by that tenant's own administrators, who already control its accounts.
- An e-mail match never binds an owner, whatever the provider: an unbound owner's SSO login is refused and logged, and the error page tells them to sign in with their password; an owner already bound by `sub` signs in by SSO as any bound user does. A tenant's administrators are the customer's IT, at most the stack's admins, while the stack's owners are the hosting provider, so a tenant account carrying an owner's address must not yield the owner.
- An e-mail that matches no active user is refused. Accounts are created by admins, never by SSO.
- Each stack's `https://<fqdn>/oauth/callback` must be listed on the shared app registration. Microsoft allows 256 redirect URIs on a work-and-school-accounts registration; Google's console enforces a cap its documentation does not state, around 100 as observed; the registration is part of onboarding a stack.
- With `settings.sso_allowed_domain` set, an SSO login whose e-mail domain differs is refused before the user lookup, and for `google` so is one whose `hd` differs, so a private Google account on a company address is refused; NULL accepts any domain the provider vouches for.
- Users may be SSO-only (`password_hash NULL`). Every owner who can log in has a local password, as break-glass against identity-provider outages: an owner without one, created by an owner or promoted from SSO-only, cannot log in at all (no password login, SSO login, refresh-token rotation or personal access token) until they set it through their set-password link, and the SSO callback shows them the error page saying so. Promoting an SSO-only user to owner revokes their sessions and personal access tokens in the same transaction and returns that link, as `POST /users/{id}/resetPassword` does. A user without an e-mail (§11.2) has no login of any kind: no set-password link, password, SSO login or personal access token.
- The `sso_*` settings are owner-only (§11.4): whoever controls the issuer decides who logs in as whom, since the first login after a provider change binds by e-mail.

**Two-factor authentication.** Every password login of a user who has a second factor, or who must have one, passes a second step on the login page, between the password and the consent step: a code from an authenticator app (TOTP, RFC 6238: HMAC-SHA-1, 6 digits, 30-second steps, one step either side; a step already accepted is never accepted again), a passkey (WebAuthn: the stack's FQDN as relying party at `https://<FQDN>`, user verification preferred, no attestation; a user may hold several, each named) or one of the user's recovery codes; an owner's break-glass login is no exception. Owners and admins must have a second factor, every user once `settings.mfa_required_for_all` is set. SSO logins skip the step, since the identity provider's own MFA applies; there is no remember-device. Between its two steps a login lives in `api`'s memory for 5 minutes, single-use, reached only through the random id of an HttpOnly cookie, and an `api` restart voids it. Each code or passkey submitted counts against the account lock and the per-address login limit as a password attempt does (§5.5).

A user who must have a second factor and has none sets it up in that same login, before consent, with no way to skip it: an authenticator app, for which the page shows the `otpauth://totp/<issuer>:<email>` URI as a QR code, the issuer being `settings.company_name`, and its 160-bit secret as base32 text, and which counts once one code from it is accepted; or a passkey, through the browser's own prompt. Setting up the first method issues ten single-use recovery codes of 80 random bits, shown once with copy and download and an "I have saved them" confirmation before the login continues. The authenticator app's secret is stored encrypted (§5.4), a passkey as its credential id, public key, signature counter and transports, each recovery code as its SHA-256 hash; each passkey challenge is answered once at most, and a counter that goes back is refused.

No operation creates a method; only the person sets one up, at the login or on the security page (`/auth/security`). That page opens only after a fresh sign-in on it, password and second factor (or SSO for an SSO user), counted like a login (§5.5). It then stays open for 10 minutes, on a session of its own in `api`'s memory behind an HttpOnly cookie, never an OAuth token, and only while its user may log in as a token requires (an e-mail, and for an owner a password) and has had no password or MFA reset since the sign-in (Tokens). There the person adds and removes passkeys, sets up, replaces or removes the authenticator app and generates new recovery codes, shown once. A user who must have a second factor cannot remove the last one; removing the last method of one who need not removes the recovery codes too.

`POST /users/{id}/resetMfa` removes a user's methods and codes and, as a redeemed password reset does, ends their sessions, their sign-ins in flight and the personal access tokens they hold (Tokens, §10.3); a user who must have a second factor sets one up again at the next login. An owner whom no other owner can reset is reset on the host with `docker compose exec api node reset-mfa.mjs <email>`, which the audit log records under the system's actor. A method set up, removed or reset is mailed to the user (`mfaChanged`, §10.2 "Mail").

**Authentication pages.** The browser-served surface of the MVP: six SvelteKit pages inside `api`, server-rendered in `settings.language`, in one design that carries `settings.company_name` as its title.

| Page                                   | Purpose                                                                                                                 |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Login and consent (`/oauth/authorize`) | E-mail and password form, SSO buttons when a provider is configured, the second step (§5.2 "Two-factor authentication"), a consent step naming the requesting client |
| Set password (`/auth/setPassword`)     | Target of the setup and reset mail links (§10.2 "Mail"); the person types a new password                                |
| Forgot password                        | Form posting the reset request; linked from the login page                                                              |
| SSO callback and error page            | OIDC return handler; a plain error page for a rejected redirect URI, an SSO e-mail matching no user, an expired link, an owner yet to set a password, an owner SSO would bind by e-mail |
| Post-login landing                     | For a sign-in without client redirect: one line confirming the login, with the command to connect an MCP client (§10.5) and a link to the security page |
| Security (`/auth/security`)            | Behind a fresh sign-in on the page: the person's own passkeys, authenticator app and recovery codes ("Two-factor authentication") |

The first-boot owner needs none of them: their password hash is seeded (§6.3). Every later user sets their password through the mail link, or through the link an admin hands over (§10.2).

**Tokens.** JWT access tokens live 15 minutes and are signed HS256 with `JWT_SECRET` from `.env`; the authorization server is the only party that verifies them, so there is no JWKS and no asymmetric key pair. Rotating the secret is changing the value and redeploying: only access tokens younger than 15 minutes are invalidated, every client meets a 401, refreshes and continues, and nobody signs in again, because refresh tokens are not JWTs. Refresh tokens live 30 days, rotate on use, are revocable and are stored hashed; rotation and revocation set `tokens.revoked_at`, and the row stays until it expires. A login starts a session (`tokens.session_id`): its first refresh token and every rotation of it, the old token revoked and its successor issued in one transaction; an access token carries its session as the `sid` claim. A session lives while it holds a refresh token neither revoked nor expired, and ends when its tokens are revoked: through `/oauth/revoke`, a replay, a password reset, an MFA reset or the soft delete of its user. Presenting a revoked refresh token is therefore recognised and revokes every token of that user and client, per OAuth 2.1. Every request an access token authenticates checks that its session still lives, and one whose session has ended meets a 401 like an expired token, so a sign-out takes effect at once on REST and MCP. Headless access uses a refresh token from one interactive login; the device-code grant (RFC 8628) is a noted extension if that proves cumbersome.

Set-password links are single-use tokens of kind `reset`: a setup link from `POST /users` or `POST /users/{id}/resetPassword` is valid for 7 days, since a new employee may open the invitation days later and an admin hands such a link on; a reset link from the forgot-password form for 1 hour, since it is requested and used at once. Redeeming one revokes, in the same transaction as the new password, every other live set-password token of that user, the user's sessions and the personal access tokens they hold; issuing one revokes nothing.

What a sign-in issues before its session starts is bound to the user's `credential_epoch`: the security page's session, a login between its two steps, the consent step's sealed cookie and an authorization code carry the epoch read at the sign-in's password step (or SSO callback), an MCP file link (§10.5) the one read by the request that minted it, and each is refused once the user's epoch has moved on. The epoch increases in the transaction of everything that ends a user's sessions and personal access tokens: a redeemed password reset, an MFA reset (`resetMfa` or `reset-mfa.mjs`), the soft delete, promoting a user without a password to owner and removing a user's e-mail. Nothing issued before such a change mints a session or opens a link after it, not even a consent cookie replayed within its 300 s. Where the check lets a durable credential through, the check and its write are one transaction, which takes the write lock before it reads: a session from the token exchange, a second factor or recovery codes stored at the sign-in or on the security page, a personal access token created by a request (whose epoch is its access token's, or one read in the same statement as the personal access token it presented, which the change revoked); a change committing between them is either seen by the check or takes the credential back with the user's others.

**Personal access tokens.** A personal access token is an opaque bearer token, `zpat_` followed by 256 random bits in base64url, created for one user through `POST /users/{id}/personalAccessTokens`: by the user for themselves, or by an `admin` or `owner` for any user, an owner's only by an owner. The create response returns it once; it is stored as its SHA-256 hash with a name unique among the user's live tokens, who created it, and an optional expiry, NULL never expiring. It is accepted wherever an access token is, on REST, MCP and `/events`, and acts exactly as its user, with the role they hold at the request (§5.3), without scopes. Its last use is recorded at most once a minute. An `admin` or `owner` lists every user's tokens through `GET /personalAccessTokens`, an admin's list without owners' tokens. Revoking a token (`POST /personalAccessTokens/{id}/revoke`, by the same callers as its creation) takes effect at once. So do the soft delete of its user (§5.9), a redeemed password reset and an MFA reset of its user (Tokens), each of which revokes every token the user holds. The tokens a user created for others stay, so an admin whose forgotten password is reset keeps the integrations they set up; the audit log names who created each token (`personalAccessTokens.create`), for an incident to follow up. The daily job deletes a revoked or expired token.

**Session tokens.** A voice bot a `webSocket` target hands a call to (§9.4 "WebSocket targets") gets a session token in its stream's metadata: `zcs_` followed by 256 random bits in base64url, minted by `core` for that bot's leg and held in its memory alone, looked up by its SHA-256 through `GET /internal/callSessions/{sha256}`, which answers the call and the bot's leg, or 404. It is accepted on REST alone, as a bearer token, and acts as the bot on its own live call: `calls.hangup`, `calls.transfer`, `calls.hold`, `calls.resume` and `calls.park` with that call's id, the bot's leg id as the actor `core` records; any other call or operation is refused with 403, and an action that takes the actor's own other party names the leg instead (§10.3 "Live calls"). It stops working when the bot's leg leaves the call, however it leaves, so a leaked token is worthless once the call is over.

**SIP credentials.** The response that creates a `manual` device returns the SIP credentials; for a provisioned device they are pushed to the provider. Afterwards an `admin` or `owner` can reveal a device's credentials with `GET /devices/{id}/credentials`, which is audited as `devices.revealCredentials`, so who looked at a password and when is always answerable; for a `yealink` device it carries the phone's admin password too (§10.4). `POST /devices/{id}/rotate` generates a new password, re-pushes it for provisioned devices and returns it, for a credential suspected leaked. Trunk passwords, webhook secrets and the `*_enc` settings are write-only: they are re-entered from the provider's side, never read back.

### 5.3 Authorization

Every operation (§10.3) performs its own RBAC check, so REST, MCP, undo and UI calls share one enforcement point. Roles are ordered `owner` > `admin` > `user`. A request acts with the role its user holds in `users` at that moment, not the one its access token was issued with, and a token whose user is soft-deleted or holds none of the three roles is refused, on REST, MCP and `/events` alike.

- A user reads only their own voicemails (including the mailboxes of ring groups they belong to), their own history and their own devices.
- Recordings are readable by `admin` and `owner` only, including recordings of a user's own calls.

### 5.4 Secrets

All stored secrets are encrypted at rest with libsodium's XChaCha20-Poly1305 IETF AEAD (`crypto_aead_xchacha20poly1305_ietf`) under `SECRETBOX_KEY` from `.env`: SIP passwords and every `*_enc` column in `devices`, `trunks`, `webhooks`, `after_call_requests`, `http_requests`, `backup_targets`, `totp_credentials` and `settings`, and the dynamic OAuth client ids (§5.2). Every blob is `version(1 byte) || nonce(24) || ciphertext`; the version byte is a generation counter that names the key the blob was written with. Every blob is bound to its purpose, the AEAD's additional data: a stored secret's `<table>.<column>`, a sealed cookie's name, the client ids' own label; a blob made for one purpose never decrypts as another.

**Key rotation** is a redeploy, never a command. `.env` holds `SECRETBOX_KEY` (generation N) and, during a rotation, `SECRETBOX_KEY_PREVIOUS` (generation N−1); a read decrypts with the key its version byte names, and a byte matching neither is refused. `api` refuses to start when both keys carry the same generation. At boot, before it serves a request, `api` sweeps every `*_enc` column and re-encrypts each blob still on the previous generation under the current key, then logs `key rotation: {n} re-encrypted, {m} remaining`; `m` counts the blobs the current key cannot decrypt, a non-zero `m` after the sweep is a secret nobody can read, and `/healthz` reports the same count as `secrets:keyRotation`. The procedure:

1. move the old value to `SECRETBOX_KEY_PREVIOUS` and generate the new key into `SECRETBOX_KEY` as `<N+1>:<base64 of 32 random bytes>`, one generation above the old one;
2. `docker compose up -d`;
3. confirm the log line reports 0 remaining;
4. remove `SECRETBOX_KEY_PREVIOUS`, and keep the retired key outside the stack, like `.env`, for as long as snapshots made under it are retained (§6.5).

Dynamic client ids are encrypted but not stored, so a client whose id was issued under a retired key registers again; that is the one visible effect. ARI and AMI credentials exist only on the internal Docker network; neither port is published. The one stored secret that leaves `api` decrypted is that of a call flow's HTTP request, which `core` sends: `api` hands the request's signing secret and its secret headers' values to `core` over the internal API, under `INTERNAL_TOKEN`, each time `core` sends it (§3.1 "HTTP requests"), as a trunk's password reaches Asterisk in its rendered configuration.

Every stored secret is write-only through the API: a read says only whether it is set (§10.3, conventions). Nor can a write send a stored secret somewhere new. A stored secret may be the hosting provider's (an owner's storage account, a SIP wholesale account), and the stack must not hand it to a host an admin names, so while one is stored, a change of where it is sent must carry the secret again and is refused with 422 without it: a backup target's kind or location (§6.5), an outbound host or outbound proxy a trunk's password would newly reach (§9.4), a new `smtp_host` or SSO issuer (§11.4). A cosmetic or behavioural field changes without it.

### 5.5 Rate limiting

An in-memory limiter in the server hooks covers the login, token, password-reset and client-registration endpoints and the fetch of a client's metadata document. It keeps two kinds of counter: a volume limit per client address, and a lockout per account after repeated failed logins. The second catches a distributed attack on one account, and keeps one colleague's typos from locking out an office behind a single NAT address.

The limits are constants of the implementation:

| Endpoint                                            | Key            | Limit                               | When exceeded                                       |
| --------------------------------------------------- | -------------- | ----------------------------------- | --------------------------------------------------- |
| Login (`/oauth/authorize` password form)            | account        | 5 failed attempts within 15 minutes | account locked for 15 minutes                       |
| Login                                               | client address | 60 attempts per minute              | 429                                                 |
| Token endpoint                                      | client address | 60 requests per minute              | 429                                                 |
| Forgot-password request (`POST /auth/resetRequest`) | account        | 3 per hour                          | accepted silently, no further mail                  |
| Forgot-password request                             | client address | 30 per hour                         | 429                                                 |
| Client registration (`/oauth/register`)             | client address | 60 per minute                       | 429 (a CPU guard only; the endpoint writes nothing) |
| Provisioning link (`GET /provision/*`, §10.4)        | client address | 300 per minute                      | 429 (a CPU guard only, sized for an office's phones starting at once; the token's 256 random bits make guessing infeasible) |
| Client metadata document fetch (`client_id` URL at `/oauth/authorize`, §5.2) | client address | 240 fetches the cache cannot answer per minute | 429 (a brake on the server fetching URLs for anyone) |

**Account lock.** The lock is a fixed window. A code at the second step of a login (§5.2 "Two-factor authentication") counts as an attempt too, and a correct password's attempt stays counted until the second step has passed. Attempts made while locked neither count nor extend it, so nobody can keep an account locked by hammering the form. That protects the owners' break-glass accounts too. A successful login resets the account's counter. The login form answers a locked account exactly as it answers a wrong password, so the lock reveals nothing about the account's existence. Counters and locks live in `api`'s memory, so an `api` restart clears them; the limits are a brake, the passwords' strength is the guarantee.

**Per-address limits** are sized for an office behind one NAT address on the day everyone signs in and sets up their MCP client. A client registers once per installation and stores its `client_id`, so registration traffic is rare after that.

**Forgot password.** The endpoint answers identically whether the address exists or not. Exceeding the per-account limit drops the mail without telling the caller. Redeeming a set-password link (`POST /auth/reset`) and the setup links created by `POST /users` are outside these limits, so a new user setting their first password never touches the request endpoint.

**Token endpoint.** The limit is generous because legitimate clients refresh every 15 minutes and MCP clients may hold several sessions. The 30-day random tokens already make bulk guessing infeasible.

**Client metadata documents.** Anyone can name any HTTPS URL as `client_id` at `/oauth/authorize` and have the server fetch it. Each fetch the document cache cannot answer therefore counts against the address the request came from, whichever step of a sign-in resolves the client: the page, the login or SSO submission, the SSO callback or the consent. A sign-in resolves its client at most four times, so the limit is the login's 60 a minute times four. A client whose document allows caching is fetched once and then never counts, however often its people sign in.

**Bearer tokens.** A bearer token presented to the API, MCP or `/events`, an access token or a personal access token (§5.2), is outside these limits: a wrong one answers 401, and an access token's signature, like a personal access token's 256 random bits, makes guessing infeasible.

Lockouts and limit hits are logged with the account or address, and an active lock is visible to admins on the user record.

Every request reaches `api` from Caddy's address on the `internal` network. The client address is therefore taken from `X-Forwarded-For`, which Caddy sets on every proxied request. `api` runs with `ADDRESS_HEADER=X-Forwarded-For` and `XFF_DEPTH=1` (§6.3): exactly one proxy hop is trusted, and that hop is the only path to `api` from outside; `core` reaches `api`'s `/internal/*` endpoints directly (§3.1), without the header; `getClientAddress()` throws while the header is absent, so the limiter resolves the address only on the endpoints it covers. The per-address key is the IPv4 address, or the /64 of an IPv6 address, since one subscriber controls a whole /64 and per-address counting would be bypassed by rotating within it.

### 5.6 SIP hardening

- No `anonymous` endpoint is defined, so a request that matches no endpoint is rejected before any dialplan runs.
- Requests and responses name `Zamfono` in `User-Agent` and `Server`, never the Asterisk release.
- Endpoints are bound to auth and identified by auth username (`identify_by=auth_username`).
- Trunks are identified by source address, by the registered contact's `line` tag for registration trunks, or by digest authentication where `inbound_auth` is set (§9.4).
- An `inbound_auth` trunk with `inbound` or `both` hosts accepts its credential only from them. One without accepts it from any address, so its provider credential is open to online guessing, slowed only by the ban below; this remains a risk the operator takes by listing no host.
- Plaintext registration is restricted per device by IP allowlist (§9.3). A TLS device's credentials remain technically usable over UDP/TCP. This is accepted: guessing a 24-character random password is infeasible, and a leaked credential works over TLS too.

SIP brute force is made infeasible by the passwords, and its sources are banned. Asterisk raises a security event for every failed authentication and unidentified request and bans nothing itself; PJSIP's `unidentified_request_count` rates only requests that match no endpoint, never a failed challenge.

**Counting.** `core` reads the security events over its AMI connection (§9.1) and counts the failed attempts per source address and protocol. The protocol is the transport class of the event's `RemoteAddress` (`IPV4/UDP/203.0.113.7/5060`): `udp`, or `tcp` for TCP and TLS alike; an event naming no transport or another one is not counted, since no drop rule covers it. An IPv6 source counts as its /64, as in §5.5. The counted events are:

- `InvalidAccountID` (no endpoint matched), except for an account name that is one of the stack's own endpoints, a live device's SIP username or a live `inbound_auth` trunk's username. Endpoints are identified by `auth_username` (above), so every device's first request, which carries no credentials, raises it under its own name, as does a device or trunk registering before Asterisk has loaded its endpoint, as a batch of new phones does while their reload is under way; a propagation refreshes `core`'s config cache before it reloads PJSIP (§3.1), so the name is known by then;
- `ChallengeResponseFailed` and `InvalidPassword` (a wrong credential);
- `FailedACL` (a device's address allowlist, §9.3).

`ChallengeSent` and `SuccessfulAuth` never count. Asterisk writes a field's value unescaped, so an account name with an escaped CR/LF, legal in a SIP From user, splits the event into AMI frames of the sender's making. `core` therefore takes only frames Asterisk could have written, as fail2ban's filter anchored to the whole log line does: it drops a frame that repeats a key, an unsolicited one that does not open with `Event` then `Privilege`, and a security event lacking any of `EventTV`, `Severity`, `Service`, `EventVersion`, `AccountID`, `SessionID`, `LocalAddress` and `RemoteAddress` (a `Registry` event, §9.4, any of `ChannelType`, `Username`, `Domain` and `Status`); its actions' `ActionID`s are random, so no such frame answers one.

`settings.sip_ban_failures` failures over one protocol within `sip_ban_window_s` (§11.4), by default 10 within an hour, ban the address on that protocol; failures over UDP and over TCP never add up. `core` reads these settings, like every other, from its config cache, which each config propagation refreshes (§3.1). An address is exempt, and never banned, when:

- it authenticated successfully (`SuccessfulAuth`) over the same protocol within the last `sip_ban_success_exempt_s`, by default 24 hours, as far as `core` saw since it started (0 exempts nothing), so a success over TLS exempts the address's `tcp` failures, not its `udp` ones. A softphone vendor's servers reach the stack for many accounts and raise `InvalidAccountID` for some beside their successes, and the working phones of an office behind one NAT address keep it reachable when one phone has a stale password;
- it is a host of a trunk (`trunk_hosts`) of any direction, since an `outbound` host's responses arrive on the SIP ports too: an address, a CIDR range, or an FQDN as its A and AAAA records resolve when the threshold is reached; a provider that sends from SRV targets resolving elsewhere goes on the allowlist;
- it is in a device's `allowed_ips_json` or in the allowlist (`sip_allowlist`);
- it is the stack's own: a loopback address, `STACK_IPV4` or `EXTERNAL_IPV4`, or an address in `core`'s subnet of the `internal` network, which holds that network's gateway.

**Bans.** A ban is per address and protocol. `core` reports the address, the protocol and the failures counted to `api`'s internal `/internal/sipBan` (§3.1). `api` writes the `sip_bans` row and its audit entry, `sipBans.ban` with channel `job` and actor `system`, in one transaction, renders the ban list onto the `asterisk-config` volume (§9.1), emits `sipBan.added` (§10.6) and logs a warning naming the address and protocol; a report for an address with an active ban on that protocol changes nothing. Bans escalate through the steps of `settings.sip_ban_steps_json` (§11.4), by default a day, a year, then permanent: a ban takes the step after its address's previous ban on the same protocol when that ban ended within the last `sip_ban_lookback_s`, by default 30 days, the last step again past the end of the list, and the first step otherwise. A changed list applies to new bans only; an active ban keeps its `expires_at`. An empty list switches banning off: `api`, the one place that reads it, ignores `core`'s reports and renders an empty ban list, and the rows of active bans stay, so switching it on again renders those not yet expired. An admin ends a ban early, a permanent one included, with `sipBans.lift` (`DELETE /sipBans/{id}`), which leaves the address's ban on the other protocol in place; a new allowlist entry ends every active ban it covers, on either protocol. A ban's row stays as its address's history until `api`'s daily job (§5.9) deletes it once it ended longer ago than `sip_ban_lookback_s`, so the history always holds what the escalation looks at; a permanent ban's row stays while it is active.

**Enforcement** is an nftables table in the stack's network namespace, which `netns` holds (§6.1, §9.1), never the host's firewall. It drops a banned source's packets of the banned protocol to the SIP ports 5060–5062, silently, before Asterisk sees or logs them, and counts them per protocol (§7 "Metrics"). A ban over UDP leaves TCP and TLS open; one over TCP, which carries TLS too, leaves UDP open. A real attacker banned over UDP can switch to TCP and is banned there after another `sip_ban_failures`, which against the passwords costs nothing. The ports Caddy serves in the same namespace (§6.1), 80 and 443, stay open, since the HTTP side has its own limiter (§5.5) and an admin behind a banned address must still reach the API to lift the ban; RTP carries no credential and stays open too.

The heartbeat of the ban helper that applies the sets (§9.1) is the `asterisk` container's healthcheck: once the helper stops writing it the container reads unhealthy and `/healthz`'s check `sipBan:helper` fails (§10.3), since enforcement stops with it.

Residual risks:

- A UDP request needs no round trip, so a sender able to forge source addresses can get any address that is not exempt banned over UDP with `sip_ban_failures` forged requests: every counted event can be produced from a first packet (`InvalidAccountID` for an unknown user, `ChallengeResponseFailed` whatever the nonce, `FailedACL` for a known device username), and stock Asterisk gives `core` no proof over AMI that the challenge reached the source. The ban per protocol keeps such a ban off TCP and TLS, which need a handshake; an address whose UDP must never be blocked, a device's or an office's, belongs on the allowlist or in the device's `allowed_ips_json`.
- Every attempt is logged until its source reaches the threshold.
- A permanent ban of an address that later passes to a legitimate user holds until an admin lifts it.
- A guess spread over many addresses, each below the threshold, is never banned.
- `core` counts from nothing at each start, its memory of successes too.
- An attempt whose account name holds a CR/LF is dropped, so not counted; it names no account that exists.
- Where the runtime hides the source address, as rootless Podman with slirp4netns does, every request appears from the `internal` network's gateway, which is never banned, so no ban happens; `core` logs that once per start, at the first threshold the gateway reaches.

### 5.7 Audit log

Every operation (§10.3) that changes configuration, destroys data or reveals a secret writes an `audit_log` entry: the actor (id and name captured at write time), the channel the call arrived on (`rest`, `mcp`, `ui`, `undo`, `job`) and, for token-based calls, the OAuth client's id and name, the operation name, the entity, and a field-level diff (`changes_json`: `[{field, from, to}]`).

Outside the audited scope:

- read-flag changes (`voicemails.read`);
- DND (`users.dnd`), presence state that a user toggles many times a day, through `PUT /users/{id}/presence` and through the `*90`/`*91` feature codes alike; its transitions are in `presence_log`;
- live-call actions (originate, transfer, pickup, hangup, park), which are recorded with the acting user in the call's own history entry (`calls.log`, §7);
- the personal voicemail greeting, recorded on `*96` and set or removed through `PUT`/`DELETE /users/{id}/voicemailGreeting` alike.

Seven operations record what an effect outside Zamfono answered rather than a change: `ringotel.push`, a device's Ringotel push that ran after its operation committed, `ringotel.profile`, the tenant profile's push (§10.4 "Tenant profile push"), `ringotel.roster`, the roster's push (§10.4 "Colleague presence"), `ringotel.rereg`, the re-registration after an Asterisk restart (§10.4), `system.autoUpdate`, an automatic update's attempt and outcome (§6.3 "Automatic updates"), `system.maintenanceGate`, the maintenance gate giving up on a moment (§6.4 "Maintenance gate"), and `system.hostReboot`, a reboot of the host the gate let through (§6.3 "Host control"). Their entries are written outside any transaction, are never undoable, and, like a pure action's, never block an undo of the entity's earlier entries (§5.8). A job's entries carry the actor id `system`, named `Zamfono`.

A recording deleted through the link an after-call request carried (§10.6 "After-call requests") acts for no user: its entry's actor is the forward target, `actor_user_id` the target's id and `actor_user_name` `after-call request of forward target <id>`, on channel `rest` with no client.

`GET /audit` exposes the log read-only to `admin`, filterable by entity kind and id, actor, channel, client, operation, time range and state (live, undone, all).

Audit rows are deleted only by the retention job (`settings.audit_retention_days`, NULL = kept forever). The API offers no delete.

### 5.8 Undo

`POST /audit/{id}/undo` reverts exactly one entry. Undo is per entity, which is why the call takes an id: the latest change to a ring group can be reverted after other entities were edited, and with several admins the globally newest entry is usually someone else's.

What an undo does:

- It appends its own entry: operation `audit.undo`, channel `undo`, the same entity, the reverse diff, `reverts_id` pointing at the reverted entry, `undoable=0`.
- It stamps the reverted entry with `undone_at`.
- Field changes are reverted by writing the `from` values back through the normal operations, and a creation by deleting its row. Such a replay obeys the undoing actor's role, scope and owner-only rules as a direct call does (§10.3), without asking confirmation: an admin cannot undo an owner's creation, since an owner's soft delete is owner-only.

History stays one chronological, append-only sequence. An undo is a revert, never a branch.

An entry is undoable while all of the following hold:

- No later live change exists for its entity. Entries that are themselves undone, and undo entries, do not count. Several consecutive changes to one entity are therefore peeled back by repeated calls, and a new change closes the door on everything before it. A refused undo answers with a conflict naming the later live entries.
- For a deletion: its row has not been hard-purged yet (`settings.soft_delete_retention_days`). Field changes have no time limit, since their `from` values live in the diff.
- For a deletion: the revived row points at no row deleted since, neither itself nor through its forward targets or those of the rules it owns (a menu's greeting, a DID's target user, a forwarding rule's ring group, a decision's case target), nor, for a decision, through a user its conditions name. The undo is refused with a 409 naming each such row, as the delete of that row would have been refused while this one was live (§5.9); the admin undoes that deletion first. A column recording who created a row is no such reference.
- The reverted state violates no uniqueness rule. A deleted user's extension and e-mail, a deleted DID's number, a deleted group's name are free for reuse at once (§5.9); if a newer live row has taken one of them, the undo is refused with a 409 naming that row, and the admin changes the newer row first. The same applies to reverting a field change that would recreate a duplicate.
- `undoable` is 1. The operation sets `undoable=0` where reversal is impossible:
  - secret-bearing changes: trunk, webhook and backup credentials, SIP and user passwords, the `*_enc` settings, a write of headers with a secret one among them (§10.6 "Request headers"), and a write of a target's after-call request that sets its secret or a secret header's value, leaves out or makes plain a secret header it had, or deletes the request, whose secrets are then gone; a write that leaves every stored secret as it is can be undone, as the target keeps its request in place. Secret values are masked in `changes_json`, so there is no `from` to restore;
  - pure actions with no prior state: manual backup runs, sent e-mails, a trunk's re-registration;
  - creating or revoking a personal access token (§5.2): a credential is revoked, never revived;
  - hard deletes of runtime rows, voicemails and recordings, whose files are gone;
  - undo entries themselves.

### 5.9 Soft delete

Config tables carry a `deleted_at` column. `DELETE` sets it; reads, config rendering and routing skip soft-deleted rows; undo clears it. The row's id and every row referencing it survive the round-trip.

A soft delete is refused with a conflict while routing still depends on the row:

- forward targets pointing at it or its mailbox from rules owned by other entities: DIDs, other users' forward rules, other groups' fallbacks, menu options and menu fallbacks, OOO rules and opening-hours schedules of other scopes, block fallbacks and the tenant fallback;
- for a trunk: the outbound routes using it, and the rules, numbers and fallbacks whose `sip` forward target dials over it;
- for a DID: the users and outbound routes presenting it as caller-ID and the tenant main number (`settings.main_did_id`, §9.4), since a number the tenant no longer holds must not be presented;
- for a block: live DIDs whose number lies within it, that is, begins with its base (and, for a digits block, has the block's digit count); membership is derived from the number, never stored;
- for a menu: the DIDs and forward targets pointing at it from other menus, rules and schedules;
- for a decision: the DIDs and forward targets pointing at it from other decisions, menus, rules and schedules (§10.1 step 7 "Decisions");
- for an HTTP request: the same, the targets pointing at it from decisions, menus, rules, schedules, numbers and other HTTP requests (§10.1 step 7 "HTTP requests"); a template that reads its answer is no reference, and renders that value empty afterwards;
- for a user: besides the targets above, the live decisions whose `presence` or `callerUser` conditions name them;
- for an audio asset: the greetings, MoH classes, announcements and menus using it;
- for an owner: being the last owner with a password (§5.2).

The response lists those references, a forward target's fallback (§10.1 step 7) by whatever holds the first target of its chain. The admin retargets them first, each as its own audited and undoable change, or promotes another owner first. Ring-group memberships and route caller lists never block a delete; the member is skipped while soft-deleted (§11.1).

An entity's own rules and their forward targets travel with it. A ring group's rules may point at the group's own mailbox, a user's rules at their own, and a decision's cases and default at the decision itself, as an HTTP request's two targets at the request; these are deleted with the entity and restored by undo, and never count as blocking references. A decision's conditions travel with it too. A forward target's after-call request (§10.6) is the target's own row and goes with the target: a write of the target updates both in place (§11.2 `forward_targets`), and the request is deleted with its target or by a write of the target that leaves it out (§10.3 "Forward targets").

Soft-deleting a user also soft-deletes their devices, so the rendered configuration drops the endpoints and their registrations end. It revokes their tokens, set-password links included, and their personal access tokens, and increases their `credential_epoch` (§5.2 "Tokens"), so no session and no sign-in in flight survives; and it deletes their second factors and recovery codes (§5.2). Undo restores the devices; tokens stay revoked and the person signs in again, setting up a second factor again where one is required.

Soft-deleting a user, ring group, decision or menu also deletes its `extensions` row and, through the FK, the BLF keys of other devices watching it, both recorded in the audit diff, so the extension is free for a new owner at once. Endpoint names carry a random per-device slug (§9.3), so a new owner's devices never collide with the old ones. Undo re-inserts the row, or is refused if the extension has been taken (§5.8).

A personal voicemail greeting that a new one replaces or a clear removes is not soft-deleted: its `audio_assets` row and files are deleted at once, unless another live row still uses it (§10.2 "Mailbox access"). Greetings are outside the audit log (§5.7), so nothing could restore it: should the soft delete of a user or ring group that named it be undone, the mailbox comes back with the language default prompt.

A daily job in `api`, the primary writer of config tables, hard-deletes rows and their audio files once `settings.soft_delete_retention_days` has passed, and deletes `forward_targets` rows that no owner column references any more, with their fallback chains (§11.2), the backstop for their ownership by construction: a write updates its target in place and leaves none behind, so what the job finds are the targets of owners that are gone. It purges in dependency order: an entity's soft-deleted rules and schedules before the entity, decisions before the users their conditions name, and orphaned `forward_targets` before the users, ring groups, menus, decisions and audio assets those targets reference, so no `RESTRICT` fires (§11.1); a trunk that a soft-deleted entity's `sip` target still dials over stays until that target is purged.

### 5.10 GDPR

Data export and deletion per user are achievable through the existing endpoints. Recording announcement and consent are the operator's responsibility and are documented in the admin guide. Audit entries keep the actor's name (`audit_log.actor_user_name`) after the user's deletion, retained under legitimate interest as an accountability record.

A full-erasure request is served by `POST /users/{id}/erase`, owners only; it accepts ids whose user row is already hard-purged. It:

- soft-deletes the user if still present;
- anonymizes `actor_user_name` in the user's entries;
- scrubs the user's personal field values from `changes_json` where they are the entity;
- marks the scrubbed entries `undoable=0`.

`actor_user_id` remains as a pseudonymous key. The erase call is itself audited, content-masked, `undoable=0`.

## 6. Deployment (Docker Compose)

### 6.1 Hosting & network model

A stack runs on any Linux host with a container runtime that implements the Compose Specification: Docker Engine with Compose v2, or Podman 5 with `podman compose`. Both are Apache 2.0 and free for commercial use. It asks two things of that host:

- **One public IPv4 address per stack**, reachable on 80 and 443 (TCP), 5060 (UDP and TCP), 5061 (TCP), 3478 (UDP) and the RTP range (UDP). The stack attaches to it in one of two ways, selected by a compose overlay (§6.3):
  - **`compose.macvlan.yaml`**: the `netns` container owns the address itself, on a `macvlan` or `ipvlan` network named `public` that the host creates once over an interface carrying routed public addresses. Each stack takes one address as `STACK_IPV4`. No NAT anywhere; the mode for several stacks per host.
  - **`compose.ports.yaml`**: the stack uses the host's own address through published ports, and `EXTERNAL_IPV4` tells Asterisk which address to write into SIP and SDP (§9.1). The mode for a single stack on a machine with one address.
- **Outbound internet access** from the `internal` network: Let's Encrypt, SIP trunks, the mail relay, backup targets and the Ringotel Admin API (§10.4).

Everything else is the operator's choice; the stack contains no host-specific values (§12, "Day-one discipline"). §6.2 walks through one deployment of each mode.

**One IP, three listeners.** The `netns` container holds the stack's network namespace: an idle container of the `proxy` image that owns the address, the published ports and the attachment to `internal`, where it answers to the name `asterisk`. The `asterisk`, `stun` and `proxy` containers run with `network_mode: service:netns` and therefore bind their ports in that same namespace. Caddy (80 for the automatic redirect to HTTPS and the ACME HTTP-01 challenge, 443 for everything; it binds both as uid 1000 without a capability, §6.3 "Capabilities"), Asterisk (5060/5061 and the RTP range, `RTP_PORT_START`–`RTP_PORT_END`, default 10000–10200) and the STUN server (3478/udp) split the one address by port. In the macvlan mode that address is public and nothing translates it; in the ports mode the host maps each port 1:1 onto the namespace, so port numbers survive and only the address changes, which `EXTERNAL_IPV4` accounts for.

Two consequences follow from the shared namespace:

- The containers share only the network stack; filesystems and processes stay separate. `asterisk`, `stun` and `proxy` each restart or are recreated alone and find the namespace as they left it, the ban list's nftables table included (§9.1). A recreated `netns` is a new namespace, which they would miss: it is recreated only with the whole stack (`docker compose up -d`).
- Caddy reaches `api` over the `internal` network, to which the namespace is attached. In the macvlan mode the host itself reaches stack services only via `internal`, since traffic to a macvlan network is not reachable from its parent interface.

**STUN.** The stack offers its own STUN server, so a phone set to use one can name `<FQDN>:3478` instead of a third party's. The `stun` service runs coturn from the `asterisk` image and answers Binding requests on 3478/udp alone, RFC 5389's and the classic RFC 3489 form older phones send. It runs no TURN relay and no TCP, TLS or DTLS listener: a phone asks for the public mapping of the UDP port its RTP uses, which a TCP connection's mapping does not tell. Nor does it answer RFC 5780's NAT-behaviour discovery, which needs a second address. Its answers name neither the server's software nor its own address, which in the ports mode would be the container's. The stack itself needs no STUN for NAT (§9.1). `STUN_ENABLED` (`.env`, default `true`) switches the server off: `false` binds it to `127.0.0.1`, as the SIP transports' flags do theirs, and `yealink` devices are provisioned without STUN (§10.4).

### 6.2 Example deployments

Both examples use the files of §6.3 unchanged; they differ only in the attachment overlay and two `.env` values.

#### 6.2.1 Many stacks on a Hetzner dedicated server (vSwitch, macvlan)

One dedicated server hosts up to about thirty stacks, each on its own public address.

1. **Order the addresses.** In Hetzner Robot, order a public IPv4 subnet (sizes /29 to /24; a /27 holds 32 addresses, of which the first usable one is the gateway, so about 30 stacks) and route it to a vSwitch. Note the vSwitch VLAN id (4000–4091).
2. **Bring up the VLAN interface** on the host, with the MTU of 1400 Hetzner recommends for a vSwitch and no address of its own; the host does not need to be a member of the block. With systemd-networkd:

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

   A host with many stacks also raises the kernel's inotify limits, which every stack's processes share as root (the Debian default of 128 instances runs out somewhere between 10 and 25 stacks): `sysctl -w fs.inotify.max_user_instances=8192`, kept in `/etc/sysctl.d/`.

   `netns` sits on two networks, `public` and the stack's `internal` bridge, and its default route must be `public`'s, or replies to phones, trunks and Let's Encrypt leave through the bridge, translated to the host's address. Docker takes the network with the higher `gw_priority`, which `compose.macvlan.yaml` gives `public` (Docker Engine ≥ 28; the file needs Compose ≥ 2.33 on either runtime, Podman's provider included); without it Docker takes the network whose name sorts first, so a stack directory such as `acme` (network `acme_internal`) would lose. Podman ignores `gw_priority` and installs a default route per network, the lower metric winning, hence `metric=50` against the bridge's default 100.

4. **Per stack**: a directory with `compose.yaml`, `compose.macvlan.yaml`, `Caddyfile` and an `.env` holding `STACK_IPV4=203.0.113.34`, the `FQDN` whose A record points at that address, and the rest of §6.3. Then:

   ```sh
   ln -s compose.macvlan.yaml compose.override.yaml   # setup.sh makes this link
   docker compose up -d
   ```

The RTP range needs no coordination between stacks, since every stack has its own address. The host cannot reach a stack's public address from its parent interface (a macvlan property), so host-side checks go through the `internal` network or from outside.

#### 6.2.2 One stack on a root VPS with a single public address

Any VPS with root access, one public IPv4 and Docker or Podman installed; the stack takes the host's address.

1. **Firewall**: allow inbound 80/tcp, 443/tcp, 5060/udp, 5060/tcp, 5061/tcp, 3478/udp and the RTP range (`RTP_PORT_START`–`RTP_PORT_END`/udp, default 10000–10200) on the provider's firewall and the host's, if any; a listener `SIP_UDP_ENABLED`, `SIP_TCP_ENABLED` or `STUN_ENABLED` switches off needs no rule.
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

Clients and trunks see the VPS address in SIP and SDP; the host forwards each port unchanged into the container, so RTP works without ICE or STUN. A second stack on the same host would need a second address and the macvlan mode.

### 6.3 Compose stack

```yaml
# Values in ${…} come from the deployment's .env, which Compose reads for interpolation only. Each
# service receives exactly the variables it uses, so the encryption key and the JWT secret exist in
# the api container alone. Fixed paths (/data/zamfono.sqlite3, /media, /etc/asterisk/gen) and fixed
# internal ports (api 3000, core 3000, Asterisk ARI 8088 and AMI 5038, HEP 9060/udp) are the services'
# own defaults, as is every optional value an empty ${VAR:-} hands over.
# The public address is attached by exactly one overlay, compose.macvlan.yaml or compose.ports.yaml
# (§6.1), which requires it; this file alone runs the stack with no public reachability.
# api's and core's healthcheck: GET /readyz on the internal port answers 200 (§6.3 "Health"). The
# script holds no space, since Podman's Docker-compatible API splits a CMD argument at its spaces.
# Every service drops every capability, and netns, migrate and core run with no-new-privileges;
# asterisk, stun, proxy and api, whose images hold no setuid or setgid file, run without it, and
# asterisk adds back what its root entrypoint and ban helper need (§6.3 "Capabilities"). read_only
# where a service writes only to its volumes and tmpfs.
x-readyz: &readyz ["CMD", "node", "-e", "fetch('http://127.0.0.1:3000/readyz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

networks:
  internal:

services:
  # Owns the stack's network namespace and its address (§6.1): asterisk, stun and proxy join it,
  # so each restarts or is recreated alone and finds the namespace where it left it. The proxy
  # image, idle; SIGKILL, since it holds no state and `sleep` as PID 1 ignores SIGTERM.
  netns:
    image: ghcr.io/zamfono/proxy:${ZAMFONO_VERSION:-latest}
    entrypoint: ["sleep", "infinity"]
    stop_signal: SIGKILL
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    read_only: true
    sysctls:                                    # proxy, uid 1000 without capabilities, binds 80 and 443 in this namespace
      net.ipv4.ip_unprivileged_port_start: 80
    networks:
      internal:
        aliases:
          - asterisk                            # ARI, AMI and SIP keep Asterisk's name on internal
    restart: unless-stopped

  asterisk:
    image: ghcr.io/zamfono/asterisk:${ZAMFONO_VERSION:-latest}   # debian:trixie-slim + asterisk from the Zamfono APT repo + envsubst entrypoint
    network_mode: service:netns                 # the stack's address; reaches core over internal
    depends_on:
      - netns
    environment:
      RTP_PORT_START: ${RTP_PORT_START:-}
      RTP_PORT_END: ${RTP_PORT_END:-}
      ARI_PASSWORD: ${ARI_PASSWORD}             # ARI user is 'zamfono', fixed in ari.conf
      AMI_PASSWORD: ${AMI_PASSWORD}             # AMI user is 'zamfono', fixed in manager.conf: system and security read, system write (§9.1)
      HEP_ENABLED: ${HEP_ENABLED:-}             # hep.conf enabled=…; collector = core's current address (§7)
      SIP_UDP_ENABLED: ${SIP_UDP_ENABLED:-}     # false binds transport-udp to loopback (§9.1)
      SIP_TCP_ENABLED: ${SIP_TCP_ENABLED:-}     # false binds transport-tcp to loopback (§9.1)
      TZ: ${TZ:-}
    cap_drop: [ALL]
    cap_add:                                    # the root entrypoint's and ban helper's; Asterisk starts as user asterisk with none
      - NET_ADMIN                               # the ban helper's nftables table, in this namespace only (§5.6, §9.1)
      - CHOWN                                   # hands asterisk-config and astdb to user asterisk
      - DAC_OVERRIDE                            # renders into /etc/asterisk, user asterisk's; a root exec reaches Asterisk's CLI socket
      - SETUID                                  # starts Asterisk as user asterisk
      - SETGID
    # no no-new-privileges: with it, Podman's crun stacks its own AppArmor profile onto the container's
    # where the host has one for crun, as Ubuntu does, and the stack refuses the signals a container's
    # threads send each other, here the SIGURG Asterisk wakes an AMI session with, so core's events
    # wait for its next action; the image has no setuid or setgid file instead (§6.3 "Capabilities")
    # not read_only: the entrypoint renders the configuration into /etc/asterisk on every start
    healthcheck:                                # the ban helper's heartbeat in sip_ban_helper.status is fresh (§9.1)
      test: ["CMD", "/usr/local/bin/ban-helper-alive"]
    ulimits:
      nofile: 65536                             # ~11 per call: the runtime's default 1024 caps a stack at ~90 calls (§6.6)
    volumes:
      - media:/media
      - asterisk-config:/etc/asterisk/gen       # rendered by api: pjsip_users/trunks, hints, MoH, TLS cert
      - astdb:/var/lib/asterisk/astdb           # PJSIP contacts: UDP registrations survive a recreated container (§9.1)
    restart: unless-stopped

  # The STUN server phones can name to learn their public address (§6.1): coturn, from the asterisk
  # image, answering Binding requests on 3478/udp and nothing else. `-c /dev/null` skips Debian's
  # turnserver.conf, which logs to syslog and drops the RFC 3489 requests older phones send; no
  # RESPONSE-ORIGIN, which would name the container's own address in the ports mode. STUN_ENABLED=false
  # binds it to loopback, as the SIP transports' flags do theirs (§9.1). SIGKILL, since it holds no
  # state and ignores SIGTERM as PID 1.
  stun:
    image: ghcr.io/zamfono/asterisk:${ZAMFONO_VERSION:-latest}   # its coturn package's turnserver
    network_mode: service:netns                 # the stack's address
    depends_on:
      - netns
    environment:
      STUN_ENABLED: ${STUN_ENABLED:-}
    user: turnserver
    entrypoint:
      - sh
      - -c
      - >-
        [ "$$STUN_ENABLED" != false ] || set -- --listening-ip 127.0.0.1;
        exec turnserver -c /dev/null --stun-only --no-tcp --no-tls --no-dtls --no-cli --no-rfc5780
        --response-origin-only-with-rfc5780 --no-software-attribute --pidfile /dev/null
        --log-file stdout --simple-log "$$@"
      - stun
    stop_signal: SIGKILL
    cap_drop: [ALL]
    # no no-new-privileges, as asterisk, whose image it runs (§6.3 "Capabilities"): the signal glibc
    # applies coturn's setgroups to its threads with
    read_only: true
    restart: unless-stopped

  migrate:
    image: ghcr.io/zamfono/migrate:${ZAMFONO_VERSION:-latest}   # node:26-slim + Kysely + db/migrations; applies pending migrations, then exits
    networks:
      - internal
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    read_only: true
    volumes:
      - db:/data
    restart: "no"                 # a container that exited 0 is the success api and core wait for

  core:
    image: ghcr.io/zamfono/core:${ZAMFONO_VERSION:-latest}   # node:26-slim + ffmpeg (recording mix, §10.2)
    depends_on:
      migrate:
        condition: service_completed_successfully
      asterisk:
        condition: service_started
      api:
        condition: service_healthy   # api's config propagation is up
    networks:
      - internal
    environment:
      FQDN: ${FQDN}                             # the From host of trunk calls (§9.4)
      ARI_PASSWORD: ${ARI_PASSWORD}
      AMI_PASSWORD: ${AMI_PASSWORD}             # outbound registration state (§9.4)
      HEP_ENABLED: ${HEP_ENABLED:-}             # HEP listener on 9060/udp (§7)
      SIP_UDP_ENABLED: ${SIP_UDP_ENABLED:-}     # false turns trunks on that transport unreachable (§9.4)
      SIP_TCP_ENABLED: ${SIP_TCP_ENABLED:-}
      CALL_LOG_MAX_BYTES: ${CALL_LOG_MAX_BYTES:-}
      MEDIA_STORAGE_MAX: ${MEDIA_STORAGE_MAX:-} # at or over it, no new recording, voicemail message or phone greeting (§11.6)
      INTERNAL_TOKEN: ${INTERNAL_TOKEN}         # the bearer token of api's and core's /internal/* (§3.1)
      ALLOW_PRIVATE_TARGETS: ${ALLOW_PRIVATE_TARGETS:-}   # false: no webSocket target on a private network (§3.1)
      ZAMFONO_VERSION: ${ZAMFONO_VERSION:-latest}   # the tag pulled, reported as the version (§7)
      TZ: ${TZ:-}
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    read_only: true
    volumes:
      - media:/media
      - db:/data                  # /data/zamfono.sqlite3
    healthcheck:                  # internal HTTP server (§3): ARI connected + DB open
      test: *readyz
    restart: unless-stopped

  api:
    image: ghcr.io/zamfono/api:${ZAMFONO_VERSION:-latest}    # node:26-slim + ffmpeg + restic/rclone
    depends_on:
      migrate:
        condition: service_completed_successfully
    networks:
      - internal
    environment:
      FQDN: ${FQDN}                             # public host name; https://<FQDN> is the OAuth issuer, redirect and link base (§5.2)
      ADDRESS_HEADER: X-Forwarded-For           # client address for rate limiting (§5.5)
      XFF_DEPTH: "1"                            # trust exactly one proxy hop (Caddy)
      BODY_SIZE_LIMIT: 50M                      # largest request body, sized for audio uploads (§10.2)
      JWT_SECRET: ${JWT_SECRET}
      INTERNAL_TOKEN: ${INTERNAL_TOKEN}         # the bearer token of api's and core's /internal/* (§3.1)
      SECRETBOX_KEY: ${SECRETBOX_KEY}           # encryption key for every *_enc column (§5.4)
      SECRETBOX_KEY_PREVIOUS: ${SECRETBOX_KEY_PREVIOUS:-}   # set only during a key rotation (§5.4)
      BACKUP_PASSWORD: ${BACKUP_PASSWORD:-}     # restic password of the default local backup target; empty = none (§6.5)
      UPDATER_TOKEN: ${UPDATER_TOKEN:-}         # set = owners update the stack through the API, the host agent carrying it out; empty = no updates through the API (§6.3)
      HOST_CONTROL: ${HOST_CONTROL:-}           # true shows and offers the host's upgrades and reboot (§6.3 "Host control")
      HEP_ENABLED: ${HEP_ENABLED:-}             # false rejects call_log_level 'sip' (§7)
      SIP_UDP_ENABLED: ${SIP_UDP_ENABLED:-}     # false rejects trunks on that transport; both false reject plain devices (§9.3, §9.4)
      SIP_TCP_ENABLED: ${SIP_TCP_ENABLED:-}
      STUN_ENABLED: ${STUN_ENABLED:-}           # false provisions phones without STUN (§10.4)
      TLS_RELOAD_HOUR: ${TLS_RELOAD_HOUR:-}     # certificate swap hour when settings.tls_reload_hour is NULL (§6.4)
      METRICS_TOKEN: ${METRICS_TOKEN:-}         # empty = GET /metrics answers 404 (§7)
      MEDIA_STORAGE_MAX: ${MEDIA_STORAGE_MAX:-} # at or over it, uploads answer 507; empty = no limit (§11.6)
      ALLOW_PRIVATE_TARGETS: ${ALLOW_PRIVATE_TARGETS:-}   # false: no webhook or backup target on a private network (§3.1)
      ZAMFONO_VERSION: ${ZAMFONO_VERSION:-latest}   # the tag pulled, reported as the version (§7)
      TZ: ${TZ:-}
      # first-boot seed, read only while the database holds no user (§6.3 "First boot")
      BOOTSTRAP_OWNER_EMAIL: ${BOOTSTRAP_OWNER_EMAIL}
      BOOTSTRAP_OWNER_NAME: ${BOOTSTRAP_OWNER_NAME}
      BOOTSTRAP_OWNER_PASSWORD_HASH: ${BOOTSTRAP_OWNER_PASSWORD_HASH:-}
      COMPANY_NAME: ${COMPANY_NAME}
      MAIN_DID: ${MAIN_DID}
      MAIL_FROM: ${MAIL_FROM:-}                 # required when SMTP_HOST is set
      SMTP_HOST: ${SMTP_HOST:-}                 # the mail relay, seeded into settings.smtp_* (§10.2 "Mail"); empty = no mail until an owner sets one
      SMTP_PORT: ${SMTP_PORT:-}
      SMTP_SECURITY: ${SMTP_SECURITY:-}         # tls | starttls
      SMTP_USER: ${SMTP_USER:-}
      SMTP_PASSWORD: ${SMTP_PASSWORD:-}
      RINGOTEL_API_TOKEN: ${RINGOTEL_API_TOKEN:-}   # the Ringotel Admin API key, seeded into settings.ringotel_api_token_enc (§10.4); empty = none until an owner sets one
      COUNTRY: ${COUNTRY}                       # ISO 3166-1 alpha-2
      EXT_LENGTH: ${EXT_LENGTH:-}
    cap_drop: [ALL]
    # no no-new-privileges, as asterisk (§6.3 "Capabilities"): the signals restic's and rclone's Go
    # runtime preempts a goroutine with; the image has no setuid or setgid file instead
    # not read_only: a backup writes its database snapshot to /tmp and restic its cache under HOME,
    # which a tmpfs would hold in memory (§6.5)
    volumes:
      - media:/media
      - db:/data
      - asterisk-config:/etc/asterisk/gen
      - cert-copy:/cert-copy:ro                 # the cert_obtained hook's copy, the certificate sync's source (§6.4)
      - backups:/backups                        # the default local backup target's repository (§6.5)
      - ./.update:/update:ro                    # the host agent's reports: root's, 0750 (§6.3 "Updates")
      - ./.update/requests:/update/requests     # the one place it writes there: its requests to the host agent, a tmpfs
    group_add:
      - "0"                                     # root's group, which alone may read .update besides root
    healthcheck:                                # gates core's start; 200 = database open, no pending migration (§6.3 "Health")
      test: *readyz
    restart: unless-stopped

  proxy:
    image: ghcr.io/zamfono/proxy:${ZAMFONO_VERSION:-latest}   # Caddy, built with caddy-events-exec (images/proxy/Dockerfile), uid 1000
    network_mode: service:netns      # binds :80 and :443 on the stack IP; reaches api over internal
    depends_on:
      - netns
    environment:
      FQDN: ${FQDN}                             # Caddyfile site address, Let's Encrypt; also read by the cert_obtained hook (§6.4)
      METRICS_TOKEN: ${METRICS_TOKEN:-}         # Caddyfile refuses /metrics while unset (§7)
      INTERNAL_TOKEN: ${INTERNAL_TOKEN}         # the cert_obtained hook's notification of api (§3.1, §6.4)
    cap_drop: [ALL]
    # no no-new-privileges, as asterisk (§6.3 "Capabilities"): the signals Caddy's Go runtime preempts
    # a goroutine with; the image has no setuid or setgid file
    read_only: true
    tmpfs:
      - /config:mode=1777                       # Caddy's autosave of the config it runs; uid 1000 writes it
    volumes:
      - caddy-data:/data                        # Caddy's certificates and ACME account; proxy's alone
      - cert-copy:/cert-copy                    # the cert_obtained hook writes its copy for api here (§6.4)
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
    restart: unless-stopped

volumes:
  media:
  db:
  backups:
  caddy-data:
  cert-copy:
  asterisk-config:
  astdb:
```

**Attachment overlays.** Exactly one of the two is in use: `setup.sh` links it as `compose.override.yaml`, which Compose reads beside `compose.yaml` without any `-f` (§6.1).

```yaml
# compose.macvlan.yaml — the netns container owns a public address on the host's `public` network
networks:
  public:
    external: true

# STACK_IPV4, the stack's own address in the routed block, is required in this mode (§6.1).
services:
  netns:
    networks:
      public:
        ipv4_address: ${STACK_IPV4:?the macvlan mode needs the stack's own IPv4}
        gw_priority: 1                          # default route via public, not internal, whatever the project name (Docker; Podman: the network's metric)

  asterisk:
    environment:
      STACK_IPV4: ${STACK_IPV4:?the macvlan mode needs the stack's own IPv4}   # transports bind this address (§9.1)

  core:
    environment:
      STACK_IPV4: ${STACK_IPV4:?the macvlan mode needs the stack's own IPv4}   # Asterisk's own address, for the SIP message direction (§7)

  api:
    environment:
      STACK_IPV4: ${STACK_IPV4:?the macvlan mode needs the stack's own IPv4}   # the stack's public address, shown by system.info (§10.3)
```

```yaml
# compose.ports.yaml — the stack uses the host's address; ports are published on netns, the owner
# of the shared namespace, so they cover Asterisk, STUN and Caddy alike. Every port maps 1:1.
# EXTERNAL_IPV4, the host's public IPv4, is required in this mode (§6.1).
services:
  netns:
    ports:
      - "80:80/tcp"
      - "443:443/tcp"
      - "5060:5060/udp"
      - "5060:5060/tcp"
      - "5061:5061/tcp"
      - "3478:3478/udp"                         # STUN (stun)
      - "${RTP_PORT_START:-10000}-${RTP_PORT_END:-10200}:\
         ${RTP_PORT_START:-10000}-${RTP_PORT_END:-10200}/udp"   # one string; the escaped line break joins it

  asterisk:
    environment:
      EXTERNAL_IPV4: ${EXTERNAL_IPV4:?the ports mode needs the host's public IPv4}   # written into SIP and SDP (§9.1)

  core:
    environment:
      EXTERNAL_IPV4: ${EXTERNAL_IPV4:?the ports mode needs the host's public IPv4}   # Asterisk's own address, for the SIP message direction (§7)

  api:
    environment:
      EXTERNAL_IPV4: ${EXTERNAL_IPV4:?the ports mode needs the host's public IPv4}   # the stack's public address, shown by system.info (§10.3)
```

**Caddyfile.** Validated with `caddy validate`; its only inputs are two environment variables of the `proxy` service, `FQDN` and `METRICS_TOKEN`. Its global options wire the certificate hook (§6.4) and import `/etc/caddy/global.d/*.caddy`, which is empty in a deployment and where the integration harness adds `local_certs`, so it can test the certificate sync without reaching Let's Encrypt. Caddy's admin endpoint is off. By default it listens on `localhost:2019` in the network namespace `proxy` shares with `asterisk` and `stun` (§6.1), where it would take a new configuration and serve Caddy's metrics and profiles without a credential. Nothing needs it, since the certificate hook and renewal run inside Caddy (§6.4); a change of the Caddyfile takes a restart of `proxy`.

```caddyfile
# Caddyfile — the stack's only public HTTP listener (§6.1). Site address and metrics token come
# from the proxy service's environment. Everything TLS is Caddy's default: Let's Encrypt, TLS 1.2+,
# and :80 answering with a redirect to HTTPS.
#
# The global options block, first and only (Caddy allows exactly one): the `cert_obtained` hook
# that copies a new certificate onto cert-copy and notifies `api` (§6.4, images/proxy/Dockerfile
# for the plugin and the hook script itself). `import`ing a glob that matches nothing is
# harmless, which is what lets the test harness add its own global option — switching automatic
# HTTPS to Caddy's internal CA, so it can prove §6.4 with no internet reachable
# (test/integration/Caddyfile.local-ca) — by mounting a snippet here instead of wrapping this
# file, since a second global block of its own would make Caddy refuse the config.
{
	# No admin endpoint: Caddy's default, localhost:2019, would accept a new config without a
	# credential from asterisk and stun, which share this network namespace (§6.1). A config
	# change therefore takes a restart of the proxy container.
	admin off
	events {
		on cert_obtained exec /usr/local/bin/zamfono-cert-hook {event.data.certificate_path} {event.data.private_key_path} {event.data.identifier}
	}
	import /etc/caddy/global.d/*.caddy
}

{$FQDN} {
	# access log to stdout, shipped with the container logs (§7), without the credentials a URI
	# carries: in its query a set-password token, an upload link's access token, an SSO code, in
	# its path a provisioning link's token (§10.4). One filter per field, so the URI's is one
	# multi_regexp.
	log {
		format filter {
			request>uri multi_regexp {
				regexp ^/provision/[^/?]+ /provision/REDACTED
				regexp ([?&](?:token|access_token|code)=)[^&]* ${1}REDACTED
			}
			request>headers>Referer query {
				delete token
				delete access_token
				delete code
			}
		}
	}
	header Strict-Transport-Security "max-age=31536000; includeSubDomains"
	header Content-Security-Policy "frame-ancestors 'none'"   # no page is shown in a frame (§5.1)

	# Request bodies (§10.2): 512 KiB, refused with 413 once api has read past it, except an
	# audio upload — the REST upload endpoints, an upload link and its page's `upload` remote
	# form — which api caps at 50 MB and authenticates before it reads the body. A post to an
	# upload link counts as one only while its `/remote` query, SvelteKit's remote form posted
	# without JavaScript, is absent or names that form: `<id>/upload`, the id one segment, since
	# `<id>/login/"k/upload"`, a keyed instance of another form, ends in `/upload` too. `*` in
	# `path` spans one segment, so the enhanced call's id is exactly `<id>/upload` as well.
	@notUpload {
		not expression `method('POST') && path('/api/v1/audio') || method('PUT') && path('/api/v1/users/*/voicemailGreeting') || path('/_app/remote/*/upload')`
		not {
			path /upload/*
			vars_regexp {http.request.uri.query./remote} ^([^/]+/upload)?$
		}
	}
	request_body @notUpload {
		max_size 512KiB
	}

	# /metrics and /metrics/*: bearer token from .env; refused outright while the token is unset (§7)
	@metrics path /metrics /metrics/*
	handle @metrics {
		@authorized expression `{env.METRICS_TOKEN} != "" && {header.Authorization} == "Bearer " + {env.METRICS_TOKEN}`
		handle @authorized {
			import /etc/caddy/conf.d/*.caddy     # compose.local.yaml drops litestream.caddy here (§6.5)
			handle {
				reverse_proxy api:3000
			}
		}
		handle {
			respond 404
		}
	}

	# /internal/* and /readyz: the process-to-process endpoints of §3.1 and the compose healthcheck's
	# readiness (§6.3 "Health") are served on the internal network only
	@internal path /internal/* /readyz
	handle @internal {
		respond 404
	}

	# everything else, /healthz and the /events WebSocket included; X-Forwarded-For is set by default (§5.5)
	handle {
		reverse_proxy api:3000
	}
}
```

With continuous replication, the operator's own overlay `compose.local.yaml` (§6.5) mounts one more file into the proxy, `litestream.caddy` at `/etc/caddy/conf.d/`, which the `import` inside the authorized metrics block picks up:

```caddyfile
# litestream.caddy — mounted into /etc/caddy/conf.d/ by compose.local.yaml (§6.5)
handle /metrics/litestream {
	rewrite * /metrics     # Litestream serves its metrics at /metrics
	reverse_proxy litestream:9090
}
```

**Images.** The stack's own images, `asterisk`, `migrate`, `api`, `core`, `proxy` and `updater`, the last retired and kept for older releases' `update.sh` (Updates), are published to GitHub Container Registry as `ghcr.io/zamfono/<name>`, linked to the `zamfono/pbx` repository. Each tag is one image for `linux/amd64` and `linux/arm64`, both built and tested by CI, so a runtime pulls the host's own; both platforms' `asterisk` install the same Asterisk version, or nothing is published. `proxy` is Caddy built with `xcaddy` from the official `caddy` builder and runtime images and the `caddy-events-exec` plugin, each pinned to one exact version in `images/proxy/Dockerfile`, which alone names them. Its Caddy runs as uid 1000, and the image's `/data` and `/cert-copy` belong to that uid, so a fresh `caddy-data` or `cert-copy` volume does too; its binary carries no file capability (Capabilities). A newer Caddy is adopted by changing the pins in a pull request that passes CI, which Dependabot opens for the two images; the plugin's pin moves by hand. Every base image a Dockerfile starts from, `debian:trixie-slim`, `node:26-slim` and Caddy's two, is named by tag and index digest, `<image>:<tag>@sha256:<digest>`, so an upstream tag moved under the same name changes no build until a pull request moves the digest, which Dependabot opens weekly. The Zamfono APT repository's keyring package, which the `asterisk` image fetches before it has a key to check anything with, is installed only with the SHA-256 its Dockerfile names. The one upstream image the stack runs unmodified, the Litestream sidecar of §6.5, is pinned exactly by the operator, in `compose.local.yaml`.

Every push to `main` that passes CI publishes `edge` and `sha-<short commit>`. A `vX.Y.Z` tag on a commit of `main` adds `X.Y.Z`, `X.Y`, `X` and `latest` to the image `main` already built and tested for that commit, so a release is byte-identical to the edge build it came from, and removes the `sha-` images of the commits that release contains. `latest` only ever names a release.

Once the tags are added, the same `vX.Y.Z` tag publishes a GitHub release. It attaches the operator files of `deploy/` as `zamfono-deploy.tar.gz` and `zamfono-deploy.zip`, with their `SHA256SUMS` and a build-provenance attestation of both: `compose.yaml`, both overlays, `Caddyfile`, `litestream.caddy`, `.env.example`, `README.md`, `CHANGELOG.md`, `update.sh` (Updates), `setup.sh` and the `setup/` helpers the two share. The release is created as a draft, the assets attached, and only then published, since the repository's releases are immutable: once published, a release's tag and assets cannot change, only its title and notes, and the `v*` tags cannot be deleted or moved either. In the bundle, every `${ZAMFONO_VERSION:-latest}` default of `compose.yaml` names the release, so the files and the images they pull come from one commit. A `VERSION` file names the release as data: `update.sh` and `setup.sh` read the release a stack directory runs from it, unless `.env` pins one in `ZAMFONO_VERSION` (Updates). A `DIGESTS` file names each image's index digest for the release, `<name> <digest>` per line, the digest every tag the release added names, so `SHA256SUMS` covers the images too.

`setup.sh` writes a new stack's `.env`. It:

- asks for the values only the operator knows, and on request for the listeners to switch off (`SIP_UDP_ENABLED`, `SIP_TCP_ENABLED`, `STUN_ENABLED`) and the RTP range, which must leave out 3478 and 5060, or reads them from the environment;
- offers, on a host with apt and run as root, unattended upgrades of the host's packages, the distribution's and Docker's repository's, at 04:00 host time and never rebooting (`UNATTENDED_UPGRADES`, a checkbox ticked unless set, false without a terminal);
- writes `HOST_CONTROL` (Host control), a checkbox ticked in the ports mode and unticked in the macvlan mode, false without a terminal unless set;
- asks for `MEDIA_STORAGE_MAX` (§11.6 "Media storage limit"), empty for no limit, and for `ALLOW_PRIVATE_TARGETS` (§3.1 "Outbound targets"), `true` unless answered otherwise, as for an on-premises install;
- installs the host agent (Updates) as root on a systemd host unless `ZAMFONO_AGENT=false`;
- last, in a terminal, offers to start the stack, through the Podman boot unit where it installed one, Enter answering no while `FQDN` does not resolve to the stack's address alone; what its checks of DNS, ports and the `public` network warned about it shows first, checking again on request until they pass or the operator goes on; without a terminal it starts nothing;
- generates every secret, checks `COUNTRY` and hashes the owner's password (at least 8 characters, or a given Argon2id hash) with the `api` image;
- never overwrites an `.env` that holds values, and refuses while the stack's `db` volume from an earlier start exists;
- in a release's bundle, first pulls the release's images and checks each against `DIGESTS`, writing nothing where one differs or has no entry, unless `ZAMFONO_VERSION` names another tag than the bundle's.

A pull request that a maintainer has labelled `publish-image` after reading it has its six CI-built images published for review as `ghcr.io/zamfono/<name>-pr:<N>` and `<N>-<short commit>`, never `latest`, run with `deploy/compose.pr.yaml`, which takes the tag from `ZAMFONO_PR`, never from `ZAMFONO_VERSION`, and passes it to `api` and `core` as their version; a later push removes the label, and closing the pull request deletes them. Every image carries the full commit it was built from as the label `org.opencontainers.image.revision`, and the `api` and `core` images also as the environment variable `ZAMFONO_REVISION`, which a release keeps, since it adds tags and rebuilds nothing.

**Runtimes.** The file is written to the Compose Specification and is run with `docker compose` or `podman compose`; every command in this document accepts either prefix. CI brings the stack up on both (§8). Four features of the file are the ones that differ between runtimes and are therefore what that test guards: the network namespace `asterisk`, `stun` and `proxy` share with `netns` (`network_mode: service:`), the health-gated `depends_on`, the `service_completed_successfully` condition on the one-shot `migrate` service, and the static address on the `public` network. Podman needs a systemd host, since it runs healthchecks and restart policies through systemd.

**Capabilities.** Every service runs with every capability dropped (`cap_drop: [ALL]`), so no process gains a capability through a file-capability binary. `netns`, `migrate` and `core` also run with `no-new-privileges`, so none gains another user through a setuid or setgid binary either. `asterisk`, `stun`, `proxy` and `api` run without it, since with it Podman's crun stacks its own AppArmor profile onto the container's on a host that has one for crun, as Ubuntu does, and the stack refuses the signals a container's threads send each other: the one with which Asterisk wakes the thread of an AMI session, so `core` would read no event until its next action; the one with which the Go runtime of Caddy, restic and rclone preempts a goroutine; and the one with which glibc applies coturn's change of groups to all its threads. Their images hold no setuid or setgid file instead (`stun` runs the `asterisk` image). A volume could still carry one, as Docker, unlike Podman, mounts volumes without `nosuid`, but only root in `asterisk` could leave one there for a user its reader does not already run as, on `media` or `asterisk-config`, which `api` mounts; running it would take code already running in `api`, which holds every secret `api` has, and give that code uid 0 without any capability. Only `asterisk` adds any capability back, for its entrypoint and the ban helper, which run as root:

- `NET_ADMIN` for the ban list's nftables table in the stack's namespace (§5.6, §9.1);
- `CHOWN` to hand `asterisk-config` and the `astdb` volume to user `asterisk`;
- `DAC_OVERRIDE` to render the configuration into `/etc/asterisk`, which belongs to user `asterisk`, and for a root `exec` of `asterisk -rx` to reach Asterisk's control socket;
- `SETUID` and `SETGID` to start Asterisk as user `asterisk`, which the entrypoint does with `setpriv`, so Asterisk itself holds no capability; Asterisk's own `-U` would have kept `NET_ADMIN`.

`proxy`'s Caddy, uid 1000, binds 80 and 443 without `CAP_NET_BIND_SERVICE`. Docker sets `net.ipv4.ip_unprivileged_port_start` to 0 by itself, but Podman, rootful or rootless, leaves it at the kernel's 1024, so `netns` sets it to 80 in the namespace it holds. Caddy's binary carries no file capability, which the dropped capabilities would make unexecutable.

`netns`, `stun`, `migrate`, `core` and `proxy` run with a read-only root filesystem, writing only to their volumes and, for `proxy`, a tmpfs at `/config` for Caddy's autosaved configuration, mode 1777 so its uid 1000 writes it where the runtime would make it root's 0755, as Docker does. `asterisk` keeps a writable one, since its entrypoint renders the configuration into `/etc/asterisk` beside the image's own files on every start, and so does `api`, whose backups write the database snapshot to `/tmp` and restic's cache under its home directory, which a tmpfs would hold in memory (§6.5).

**Environment.** One `.env` per deployment holds the deployment-specific values; Compose interpolates them into the service definitions above, and a service sees only the variables listed for it:

- `FQDN`, which `setup.sh`, `api`, `core` and `proxy` take in lower case, the form Caddy names its certificate by, plus `STACK_IPV4` (macvlan mode) or `EXTERNAL_IPV4` (ports mode), which that mode's overlay requires and without which `api` and `core` refuse to start, §6.1;
- `RTP_PORT_START`, `RTP_PORT_END`, `ARI_PASSWORD` and `AMI_PASSWORD` for Asterisk;
- the JWT secret and the encryption key `SECRETBOX_KEY`, plus `SECRETBOX_KEY_PREVIOUS` while a key rotation is under way (§5.4). The encryption key is the only way to read the `*_enc` columns and secret settings, so `.env` is restored before the database in any recovery (§6.5);
- `INTERNAL_TOKEN`, the bearer token of `api`'s and `core`'s `/internal/*` (§3.1 "Internal trust"), which `api`, `core` and `proxy` alone receive and without which `api` and `core` refuse to start. `setup.sh` generates a random 256-bit one and never prints it; `update.sh` adds one where it is empty or missing (Updates);
- optional `ALLOW_PRIVATE_TARGETS` (§3.1 "Outbound targets", default `true`): `false` keeps webhooks, `webSocket` targets and backup targets off private networks, for a provider's host shared by several customers;
- optional `BACKUP_PASSWORD`, the restic password of the default backup target (§6.5 "Default target");
- optional `UPDATER_TOKEN`, which turns updates through the API on while set ("Updates"), and `HOST_CONTROL`, `true` to let the stack's owners look after its host ("Host control");
- the optional mail relay as a first-boot seed: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER`, `SMTP_PASSWORD`, copied into `settings.smtp_*` where owners edit them afterwards (§10.2 "Mail");
- the optional Ringotel Admin API key as a first-boot seed: `RINGOTEL_API_TOKEN`, stored encrypted as `settings.ringotel_api_token_enc`, where owners change it afterwards (§10.4 "Configuration and lifecycle"). `setup.sh` asks for it without showing it, an empty answer meaning no Ringotel. Like `SMTP_PASSWORD`, it stays in `.env` after the seed, since `.env` is root's alone and holds `SECRETBOX_KEY`, which reads the stored copy anyway;
- the first-boot seed ("First boot");
- optional `TZ`, `TLS_RELOAD_HOUR` (§6.4), `CALL_LOG_MAX_BYTES` and `HEP_ENABLED` (§7, default `true`), `SIP_UDP_ENABLED` and `SIP_TCP_ENABLED` (§9.1, default `true`), `STUN_ENABLED` (§6.1, default `true`), `METRICS_TOKEN` (§7; absent = no metrics endpoint and no checks in `/healthz`; `setup.sh` generates a random 256-bit one and prints it once, `update.sh` adds one where it is empty or missing), `MEDIA_STORAGE_MAX` (§11.6 "Media storage limit"; empty = no limit; a malformed value stops `api` and `core` at start with a message naming it), and `ZAMFONO_VERSION`, the tag of the six `zamfono/` images (default `latest`), which Compose also passes to `api` and `core` as the version they report (§7).

**Migrations.** The `migrate` service is the only thing that changes the schema. Its image, built from the repository root by `images/migrate/Dockerfile` with the `db` workspace's production dependencies alone, holds `db/migrate.ts`, `db/migrations/` and the shared `stackPaths.ts` that names the database file's default, and applies them with Kysely's `Migrator` to the `db` volume, retrying five times at 5 s intervals for a file that is briefly locked, then exits: 0 when every migration is applied, which is also the idle case on every later start, 1 when a migration fails on its own merits. `api` and `core` start only on that exit 0, so a failed migration stops the deployment before any code runs against an older schema. Migrations are forward-only; a bad release is undone by restoring the snapshot the upgrade began with (Upgrades, §6.5) and setting `ZAMFONO_VERSION` to the previous release. Every container that writes a shared volume runs as uid 1000: the three images that open the database as `node`, the `asterisk` image with its `asterisk` user mapped to that uid, and the `proxy` image, so the migration's database file, the rendered configuration and certificate on `asterisk-config`, the voicemail and prompt files on `media` and the certificate copy on `cert-copy` are readable and writable across containers.

**First boot.** On its first start against a freshly migrated, empty database, `api` seeds it from `.env`:

- the owner, from `BOOTSTRAP_OWNER_EMAIL`, `BOOTSTRAP_OWNER_NAME` and `BOOTSTRAP_OWNER_PASSWORD_HASH`. The hash is an Argon2id PHC string stored verbatim as `users.password_hash`; the `api` image ships a one-line generator for it. The owner gets an extension too, the highest of the tenant's extension length less one — 98, 998, 9998 — so they have both an e-mail and an extension (§11.2). All nines stays free because `999` is the emergency number in several countries (§9.4 "Emergency calls"), and no internal extension may shadow one;
- the main number: a `dids` row for `MAIN_DID` whose target is the owner, referenced by `settings.main_did_id` (§11.4); the owner retargets it to a menu or ring group later like any other DID;
- the `settings` row, from `COMPANY_NAME`, `COUNTRY`, `EXT_LENGTH`, and the mail relay `SMTP_*` with `MAIL_FROM`, and `ringotel_api_token_enc` from `RINGOTEL_API_TOKEN`, encrypted and not checked against Ringotel, whose outage must not stop a first boot (§11.4); with `auto_update` on (Automatic updates) and `auto_reboot` on (Host control). `MAIL_FROM` is required whenever `SMTP_HOST` is set and is validated at boot; a missing or malformed value stops `api` with an error before it serves a request. `emergency_numbers_json` comes from the per-country table shipped in the `api` image (JSON keyed by ISO 3166-1 alpha-2); a country without an entry gets `["112"]` and a `WARN` log line, and the owner completes the list through `PATCH /settings`;
- nine parking slots as `extensions` rows with `is_parking_slot` set (§10.2), numbered `7` followed by zeros and the digits 1 to 9 at the tenant's extension length: 71 to 79 for two digits, 701 to 709 for three, 7001 to 7009 for four; the length's floor of 2 (§11.4) is what leaves room for them;
- the bundled hold music: the five opsound tracks (§10.2) copied from the image into `media/prompts/` and registered as `audio_assets` rows of kind `moh` with `uploaded_by` NULL, so they are selectable like uploaded music;
- the default backup target, when `BACKUP_PASSWORD` is set (§6.5 "Default target"); one an admin deletes later stays deleted.

The hash is required: without it, or with a value that is not an Argon2id PHC string, `api` refuses the first boot, so the first owner always has a password and no setup mail goes to them. The seed variables are ignored once the database holds a user. Everything else is created by the owner through REST or MCP after the first login: the first trunk, which brings the catch-all outbound route with it (§9.4), the Ringotel organization and branch (§10.4), whose setup needs no key set by hand where `RINGOTEL_API_TOKEN` seeded one, and the users.

**Upgrades** are a backup run (`POST /backups/runs`, §6.5), then unpacking the new release's bundle over the stack's files, which leaves `.env` alone, and `docker compose pull && docker compose up -d`; a deployment whose `ZAMFONO_VERSION` names a release or a line moves it to the new one first (Updates). On Podman, `down` comes between the two: Podman refuses to remove `netns` while `asterisk`, `stun` and `proxy` still share its network namespace, which Docker allows, so `up -d` cannot replace it; `down` keeps every volume, and the Podman boot unit stops with `down` for the same reason. The `migrate` service applies pending migrations and exits, `api` starts on its success, and `core` starts once `api` reports healthy. Asterisk's static configuration is regenerated from the environment on start.

**Updates.** The bundle's `update.sh` carries out an upgrade. In order, it:

1. refuses, changing nothing, while the stack directory's filesystem has less than 3 GB free;
2. downloads the named release's bundle, or the latest release's, and checks it against the release's `SHA256SUMS`;
3. pulls the new release's images, so a failed pull changes nothing;
4. checks each release image the stack's Compose files name (`ghcr.io/zamfono/<name>:X.Y.Z`; one the operator's `compose.local.yaml` puts in a service's place is no release's) against the bundle's `DIGESTS`, whose digest the image's `RepoDigests` must hold, Docker's and Podman's alike; it stops, changing nothing, where one differs or has no entry, or where the files name none of them;
5. where `.env` follows a line or `latest`, tags each image it checked with the tag `.env` names after the update, so the stack runs exactly the images checked, at this `up` and every later one;
6. unpacks the bundle over the stack directory one file at a time, never into `.update`, whose request directory a container may write;
7. gives an empty or missing `METRICS_TOKEN` or `INTERNAL_TOKEN` a generated 256-bit one, which it writes only to `.env`, never to its output, so a stack from before `INTERNAL_TOKEN` comes up on the new release with one its `api`, `core` and `proxy` share (the other ways the token gets there follow the list);
8. lists the other settings a newer `.env.example` introduced, which take their defaults until set;
9. recreates the stack.

An update is run by the `update.sh` of the release it starts from, which knows nothing of a setting a later release requires. So three other places fill in the same two tokens, each only where `.env` lacks one: the host agent's `setup/agent.sh` when it installs or refreshes its units, which an earlier release's `update.sh` runs from the new bundle before it recreates the stack; `setup/compose.sh`, through which the boot unit and the operator start the stack, where it may write `.env`, saying so on its standard error, which covers an earlier release's `update.sh` restarting the Podman boot unit on the new files; and a rerun of this `update.sh` that finishes or repeats an update. A stack on 0.8.x, or without the host agent, therefore reaches the new release in at most two runs of `./update.sh`.

`ZAMFONO_VERSION` takes every tag the workflows publish (Images), and one rule reads the release a stack runs from it and moves it along on an update:

- `X.Y.Z` is that release, pinned, and becomes the new release;
- `X.Y` and `X` follow that line, the release being the bundle's `VERSION`, and become the new release's line;
- empty and `latest` follow the releases, the release being `VERSION`, and stay;
- `edge` follows main: its update pulls the newest `edge` images and recreates the stack, with files and `.env` unchanged and the images unchecked, since main publishes no bundle and so no `DIGESTS`, and it refuses a release;
- `sha-<short commit>` is one immutable build, no release, which `update.sh` refuses to update;
- any other value is refused.

Podman refuses to replace `netns` while `asterisk`, `stun` and `proxy` share its network namespace, so on Podman `update.sh` restarts the boot unit where there is one, waiting for that restart no longer than for the healthchecks below, since a oneshot unit's start has no timeout of its own, and stopping the unit when its start runs on past that, which ends the start's `up -d` before the run ends, and takes the stack `down` before `up -d` where there is none. Every run is on the host, the host agent's too, so it recreates every service and removes the containers of a service the files no longer name, such as the `updater` of a release before 0.9.1, and one lock on the stack directory keeps two runs from overlapping. It then waits up to three minutes for the recreated services to report healthy: `up --wait` waits on their healthchecks where the Compose has it, and without it (`podman-compose`) the script polls the containers' own healthchecks until each reports healthy; the update fails otherwise. Once they are healthy, it removes the images labelled `org.opencontainers.image.source=https://github.com/zamfono/pbx` that no container uses, those of earlier releases, warning only where that fails. A rerun finishes an update that stopped before its stack reported healthy, taking the stack `down` first on Docker too, since a Compose cut off halfway through a recreate can leave a container under a temporary name that a plain `up` waits on; `--check` of that release answers 0, so a run `api` asks for, the automatic update's retry among them, finishes it too. It refuses an older release; a breaking one, a new major from 1.0.0 on and a new minor while 0.x, shows the release notes in between and asks first.

`api` asks for the same script's run for `system.update` and the automatic update, and the host agent carries it out: no container holds the runtime's socket. `api` mounts the stack directory's `.update` read-only, which it reads in root's group, and `.update/requests` writable, where it leaves one request at a time. The host agent is `setup/agent.sh`, which `setup.sh` installs as root on a systemd host as three units named after the stack directory (a path unit that starts its service when a request arrives, the service, and a timer that runs it every ten minutes) and a mount unit. The mount unit makes `.update/requests` a tmpfs of its own, 1 MB, `nosuid`, `nodev` and `noexec`, with at most 64 files, mounted at boot before the runtime starts the stack, so `api` fills at most that and nothing it leaves there runs. The agent serves no request while that directory is not its tmpfs, and on any run, the timer's included, recreates `api` where `api`'s bind of it is not the tmpfs mounted there now, as after the tmpfs went missing and systemd mounted a fresh one; while an update holds the lock, it leaves the stack's containers to that update's own recreate, which Compose aborts where another removes a container at the same time, and it holds the lock itself while it recreates `api` or removes an old `updater`, so no update starts meanwhile. systemd starts the agent through a launcher outside every stack directory, `/usr/local/libexec/zamfono-agent`, which checks the stack directory, the files its links name and the directories above it before anything in it runs as root.

The agent moves a request out of the container's reach and reads it once. It accepts a regular file of at most 1 KB, no older than 10 seconds, of complete known `key=value` lines only, each value checked, lengths in bytes. Before the work it answers the request's id in `.update/result`, `ok` or the refusal's reason, which `api` waits for and passes on, a refusal as 409; it then runs `update.sh` as root on the host, with who asked passed on. It reports in `.update/`, which only root and root's group may enter (0750) and only the agent writes, its request directory, 0770, aside, every report readable by root's group whatever root's umask: `agent`, when it last ran; `stack.json`, the release the stack directory runs as `update.sh --current` prints it (without either of the two, `api` reports updates unavailable); `state.json`, the run's record; and, with `HOST_CONTROL`, `host.json` (Host control). `api` runs as uid 1000 with root's group added, the one group besides root's own that reaches `.update`, so no other user of the host does.

`api` sends one request at a time, and is done with each, its answer included, within 8 seconds of the operation that asked for it, which answers within 10, so nothing happens on the host after `api` has given up; the agent refuses a request older than 10 seconds for the same reason, and a Docker host is rebooted only while `docker.service` is enabled. A reboot follows its answer by five seconds, so `api` records it before the host goes down. A request the agent does not take within that time is withdrawn and refused with 503; one taken but not answered within it is refused with 503 too.

A setuid file or device node `api` could leave beside the request reaches no other user of the host, and the agent removes everything there but the request and `api`'s own files of the last minute. Its service unit has no start limit, so requests in quick succession never leave it failed, and concurrent `system.checkHost` calls share one request. The agent runs scripts from the stack directory as root, so it runs nothing while the stack directory, anything in it but the request directory, or a directory above it could be written by anyone but root, and installs only there; its units are named after the stack directory and refuse to serve a second directory of the same name.

An updater of a release before 0.9.0, which ran `update.sh` in its own container, is refused by `update.sh`, but for `--check` and `--current`: such a release is installed with `update.sh` on the host. The `updater` service of 0.9.0 and earlier is gone since 0.9.1: `api` and the host agent do what it did. Its image is still published with every release as the `proxy` image, idle, since the `update.sh` of those releases pulls a new release's images by its own `compose.yaml`, which names it; the release it installs runs none, and the agent's runs, but while an update runs, and `update.sh`'s remove the container such an `update.sh` left running beside the stack, with its image.

`update.sh` run as root on a systemd host, the agent's own runs included, rewrites the agent's units after a run where the new release changed their text, and, where none are installed, offers to install them in a terminal, else says how; `ZAMFONO_AGENT=false` leaves them alone. In a terminal it also asks, once, whether the stack's owners may control the host while `.env` leaves `HOST_CONTROL` empty, with `setup.sh`'s default by mode, writing a no as `false`; a run without a terminal, the agent's among them, never sets it, so no owner can grant it themselves (Host control).

`api` asks for updates only while `.env` sets `UPDATER_TOKEN`, whose value nothing checks since 0.9.1, and takes the stack only to a published, newer GitHub release, a breaking one only when an owner's request sets `breaking`, which the agent then runs as `update.sh --yes`; the automatic update never sets it, and `api` refuses it on an automatic request. `update.sh --check <version>` says which by its exit status: 0 for an update it may install, 10 for a breaking one, 11 for a release not newer than the stack's and 12 for a directory that runs no release. `api` judges the same way from the agent's `stack.json`, which names the release the stack runs, as `update.sh --current` prints it, and the release of an update that stopped before its stack reported healthy, which an update to it finishes; both follow one table of cases their tests share, and `update.sh` judges again on the run itself. Reading the release the stack runs lives in the script alone, and the agent's report and `update.sh`, at the end of every run, keep `stack.json` current. On a stack that follows `edge`, which `--current` prints as `edge`, the latest is main's newest build instead: the commit of the latest successful `main.yaml` run, which GitHub's API names and `api` caches like the latest release. It is newer while that commit differs from the one `api` was built from, and an edge stack always takes edge (`update.sh --check edge` answers 0, as `api` judges too), so `system.update` and the automatic update take it, re-pulling edge, as they take a release.

`system.update` takes `breaking: true` for a breaking release, whose upgrade notes the owner has read; it requires a backup run finished `ok` within the last hour and answers once the host agent has taken the request, with the run's record once it began; `system.info` reports the latest release, whether it can be installed this way, and the last update's outcome, which the host agent's run keeps in the stack directory's `.update/`, read by `api` itself. GitHub's anonymous API allows 60 requests an hour per address, so `api` asks it for the latest release at most once an hour, naming the ETag of its last answer, whose `304` counts against no limit; `system.checkUpdate` has it ask now, at most once a minute (a call within the minute answers from the cache), and answers 503 with `Retry-After` while GitHub refuses for its spent rate limit, with a 429, or a 403 carrying `x-ratelimit-remaining: 0` or `retry-after`, the hint taken from GitHub's `retry-after`, else its `x-ratelimit-reset`, else a minute.

`update.sh` writes the record of every run, the host agent's and one started on the host alike, `running` from its start and then `succeeded` or `failed` with both versions and times, and `api` reports it; a run the agent started that ended before `update.sh` recorded it, a breaking release without `breaking` among them, the agent records failed with the script's last words; `--check` and `--current` write none. The record names who asked for the run in `trigger`: `manual`, with `by` naming the owner, for `system.update`; `automatic`, without `by`; `host` for `update.sh` run on the host. A record still `running` an hour after its start was cut off, its host stopped mid-run, and `api` reports it failed.

**Automatic updates.** With `settings.auto_update` on (owner-only; a new stack's first boot turns it on), `api` looks up the latest release hourly and installs a newer non-breaking one on its own through the maintenance gate (§6.4): once the gate opens, a backup run of every enabled target, taking turns with the scheduled and manual runs, then the request `system.update` makes, attributed to `automatic`. A failed or missing backup, a refusal, a failed run and a maintenance gate that gave up 3 maintenance moments in a row each count as a failed attempt on that release, which is tried again at a later maintenance moment, no sooner than 20 hours after the last failed attempt, until 3 attempts on it failed; it is then left until a newer release appears or an update succeeds. On an `edge` stack each of `main`'s builds is a release of its own: the update status names the newest build's commit, on which the attempts count and which `autoUpdate.failed` names as the release. A refusal because an update is already running, one started by hand or on the host, is no failed attempt: it is audited, and the release is tried again once that run ended. From the first failed attempt until an update succeeds, `/healthz`'s check `update:automatic` warns and `/metrics`' `zamfono_auto_update_failed` is 1, with the attempts in `zamfono_auto_update_failed_attempts` (§7), and `system.info` carries the release, the last reason and the attempts as `autoUpdate.failed`; every owner gets one `updateFailed` mail (§10.2) once the last attempt failed. Every attempt and outcome is an audit entry `system.autoUpdate` on channel `job` (§5.7), `outcome` `started`, `noBackupTarget`, `backupFailed`, `busy`, `refused`, `succeeded` or `failed` with both versions and, on a failure, `reason`, the concrete cause, which `system.info` and the mail name too: `no enabled backup target`, the target and error of a failed backup, the refusal, the run's error, or what kept the system busy at the last of those moments; a run's own outcome is entered once its record says it ended, after the update restarted `api`, even before the host agent of the release it installed reported the stack directory. Whatever the setting, a newer breaking release, which the automatic update never installs and only `system.update` with `breaking: true` or `update.sh` on the host do, makes `/metrics`' `zamfono_breaking_update_available` 1, and every owner gets one `breakingUpdate` mail per such release; `update_state` remembers the release announced, so a restart sends none again. While no current release is known, there is neither an attempt nor a report of a breaking release, and `api` logs once why. `/healthz`, the public uptime check, says nothing of releases; `system.info` names them to admins and owners. Without updates through the API (`UPDATER_TOKEN` unset) there are no automatic updates and no report of a breaking release: `update:automatic` passes, the three gauges are 0 and `autoUpdate.failed` is `null`, while `update_state` keeps its record for when they come back.

**Host control.** With `HOST_CONTROL=true` in `.env`, which the host operator sets only where the stack has the host to itself, never where stacks of others share it (`setup.sh` offers it ticked in the ports mode and unticked in the macvlan mode), the stack's owners look after the host it runs on through the host agent; otherwise nothing of the host is shown or offered: neither `system.reboot`, which is then an unknown operation, absent from `tools/list` and the OpenAPI document, nor `settings.host_updates` and `settings.auto_reboot`, which `settings.get` leaves out and `settings.update` refuses with 422, nor `system.info`'s `host` and `maintenanceGate.reboot`, nor `/metrics`' `zamfono_host_reboot_required`. The host agent (Updates) carries it out and reports the host in `.update/host.json`, after each request and every ten minutes, and `system.checkHost` (admin) has it report now, answers with `system.info`'s `host` and runs the host job at once; it acts only while `.env` sets `HOST_CONTROL=true`, a request being answered once the agent took it. `settings.host_updates` (owner-only) switches the host's unattended upgrades, which `setup.sh` offers too: the distribution's packages and Docker's repository, at 04:00 host time, after the 03:00 backup since Docker's upgrade restarts every container, never rebooting. The agent runs `setup/host-updates.sh`'s own functions, which install `unattended-upgrades` where missing and write its apt file, or switch the host's unattended upgrades off, the distribution's own enabling of them included, by a file saying `0`, and reports the setting's state as apt reads it; a host without apt takes none (409). While the column is NULL, the first read of the host fills it in; afterwards a change is applied once its write committed, a host that does not take it being a warning of the write, and the host job keeps the host to the setting at `api` start and hourly. The agent reports a reboot the host waits for by `/run/reboot-required`, which `unattended-upgrades` creates for a kernel upgrade, with the packages `reboot-required.pkgs` lists. `system.reboot` (owner, with confirmation, not undoable) takes `when`: `now`, refused while an update runs, or `maintenance`, the next maintenance moment through the maintenance gate (§6.4), which `update_state` keeps until the reboot begins and a later `now` drops; with `settings.auto_reboot` on (owner-only; a new stack's first boot turns it on), a host that waits for a reboot is rebooted the same way. A reboot through the gate also waits while a backup run is `running`, and one the host agent refuses is tried again at the gate's next look; once it began, it is an audit entry `system.hostReboot` on channel `job` (§5.7), its `trigger` `scheduled`, with `by` the owner, or `automatic`, and the `packages`. Every reboot of a Podman stack whose boot unit is not enabled is refused, by `api` and again by the agent, since such a stack would not start again; `system.info` says so as `host.rebootRefused`.

**Health.** Each of `api` and `core` answers two endpoints on its internal port. `GET /readyz` is the process's own readiness, the one the compose healthchecks read: 200 with an empty body while it can serve, else 503, for `api` the open database with no migration pending, for `core` its open database and ARI connection. It is internal: Caddy answers 404 for it (Caddyfile), and `api` refuses it, as `/internal/*`, when it carries `X-Forwarded-For`; unlike `/internal/*`, it needs no `INTERNAL_TOKEN` (§3.1 "Internal trust"). `GET /healthz` is the health document, `application/health+json` after draft-inadarei-api-health-check-06, an expired Internet-Draft whose format the stack follows, served with `Cache-Control: no-store`: a top-level `status` and a `checks` object of one entry per check, keyed `<component>:<measurement>`, each an array of one object with its own `status` and, where it says more, `observedValue`, `output` (a short fixed word, never a host name, address or a server's message) and `time` (ISO 8601 UTC, when a background check last ran). A status is `pass`, `warn` or `fail`; the document's is the worst of its checks, and the HTTP status is 200 for `pass` and `warn`, 503 for `fail`. A check `api`'s migrated database fails to answer fails the request with 500 rather than reading as all clear. The document holds no `version` or `releaseId` and nothing configurational, since `api`'s is public (§10.3 "Health", which lists its checks). Even so, `api`'s holds its `checks` only for a request carrying `Authorization: Bearer <METRICS_TOKEN>` (§7), compared in constant time; any other request, one with a wrong token included and every request while the variable is unset, gets the top-level `status` alone, computed from all checks, with the same HTTP status and never 401, since a check tells anyone which protection or job is down, such as a stopped SIP ban helper or a failed automatic update. Admins and owners read the full document with `system.health` (§10.3 "System"). `core`'s is internal, holds `core:database` and `core:ari`, and `api` copies its checks into its own. Compose health checks run on `core`, `api` and `asterisk`, whose check is the ban helper's liveness (§9.1) and gates nothing, and the `api` check gates `core`'s start, which is why `api`'s readiness never depends on `core`. Every long-running service has `restart: unless-stopped`; `migrate` has `restart: "no"`.

### 6.4 TLS certificates

The stack FQDN serves both HTTPS and SIP-TLS on one shared IP (§6.1). Caddy's automatically obtained and renewed Let's Encrypt certificate is therefore the stack's only certificate.

Asterisk cannot do ACME; it reads static PEM files. Whenever Caddy obtains or renews the certificate, its `cert_obtained` event runs a hook in the `proxy` image: the hook copies chain and key from the paths the event names to `cert.pem` and `privkey.pem` on the `cert-copy` volume, then notifies `api` with `POST /internal/certificate` over the internal network. `cert-copy` holds nothing else; `proxy` mounts it read-write and `api` read-only, so `api` never mounts `caddy-data`, which holds Caddy's ACME account key and private keys. The `proxy` image's entrypoint also runs the hook once for the certificate Caddy holds when it starts, since Caddy emits no event for a stored certificate and can emit one before the hook is subscribed. That run also fills a new, empty `cert-copy` volume and removes the `zamfono/` copy earlier releases kept on `caddy-data`. `api` compares the copy with the one on the `asterisk-config` volume on each notification, hourly as a fallback for a missed one, and at start. On a change it copies chain and key over and triggers the PJSIP reload through `core` (§9.1), which both TLS transports pick up because the file paths in their configuration never change: Asterisk restarts a TLS transport's listener when its certificate or key file has changed at the same path. Neither has `allow_reload=yes`, which would instead destroy and recreate the transport on a PJSIP reload and crash Asterisk when an outgoing TLS connection is still in its handshake. The same sync runs at `api` start. The reload is a config propagation (§3.1): one that `core` does not answer or refuses, as at a fresh start, where `api` syncs before `core` runs, leaves the copy in place and is owed like any other, retried until a propagation succeeds, which reloads every module and so picks up the certificate.

A transport reload can briefly drop TLS registrations. Clients re-register within seconds and the RTP of running calls is unaffected, but the job still reloads only on an actual change.

`/healthz` reports the sync's state in its check `certificate:sync` (§10.3 "Health") and `/metrics` as `zamfono_certificate_sync_ok` (1 only for `ok`), the first of these that applies: `unknown` before the first pass, `missing` while `cert-copy` holds no copy, `failed` after a pass that could not read, check or copy the certificate until one succeeds, `pending` while the reload of a copied certificate is owed, `expired` while the copy on `asterisk-config` has expired, `expiring` while it expires within 14 days, else `ok`.

**Fresh stack.** The Asterisk entrypoint generates a self-signed placeholder certificate when the volume holds none, so `transport-tls` loads before Caddy has obtained anything. The first real certificate replaces the placeholder immediately. The reload-timing rule governs only replacements of a working certificate.

**Reload timing.** A detected change is applied at the next maintenance moment once the system is idle (Maintenance gate), the moment resolved in this priority:

1. the midpoint of the current or next scheduled tenant-wide OOO period (an `ooo_rules` row with all scope columns NULL and both `starts_at` and `expires_at` set, starting within 7 days), if that midpoint lies in the future;
2. the midpoint of the longest closed period of the tenant-wide opening hours (§10.2) within the coming 7 days, if such a schedule exists and has a closed period; a schedule without open intervals is closed throughout, and the change is applied at once. The longest period, typically the weekend or the night, keeps a lunch break from being chosen;
3. the next occurrence of the hour in `settings.tls_reload_hour`, the quiet hour of a tenant whose schedule never closes or who has none;
4. the next occurrence of the hour in the `TLS_RELOAD_HOUR` environment variable;
5. the next 03:00.

All hours resolve in the tenant's time zone: `settings.timezone` (an IANA name), else the stack's `TZ`, else UTC; a local time that a DST change skips or repeats resolves to the earlier of its two possible instants. Safety valve: if the certificate currently on the `asterisk-config` volume expires before the gate would next open or look again, the change is applied immediately.

**Maintenance gate.** `api` touches the running system on its own, a scheduled certificate swap or an automatic update (§6.3), only through one gate: it opens at the next maintenance moment once the system is idle, which `core`'s live state tells: no call, no channel open in Asterisk (a parked call, a voicemail deposit and a menu each hold one), and no recording being made or still being mixed; a `core` or ARI that does not answer is not idle. While the system is busy the gate looks again every 5 minutes, and two hours past the moment it gives up until the next moment, resolved from then on. Giving up, it logs a warning and writes an audit entry `system.maintenanceGate` on channel `job` (§5.7) naming the work that waited, `certSync`, `autoUpdate` or `reboot`, the moment, and what its last look found busy: the live calls, Asterisk channels and recordings in progress that `core` counted (`liveCalls`, `asteriskChannels`, `recordingsInProgress`), or that `core` did not answer, in words as `reason`. `maintenance_gate` (§11.2) keeps the last give-up per work, which `system.info` shows as `maintenanceGate`, and counts the moments given up in a row until the work goes through or is no longer pending. The fresh-stack placeholder's replacement and the safety valve do not wait for it.

`api` reads only the hook's copy, never Caddy's own certificate store, whose layout is internal to Caddy. It alerts through `/healthz` and metrics when the copy is missing.

### 6.5 Backups & disaster recovery

**Backups.** A scheduled job in the `api` container (cron expression in `settings.backup_cron`, default nightly) takes a consistent `VACUUM INTO` snapshot of SQLite and backs it up together with `media/` via restic — encrypted, deduplicated, snapshotted — to every enabled `backup_targets` row.

- Target kinds: `local` (a directory under `/backups`), `ftp` and `ftps`, `sftp`, `s3`, `webdav`. Local, sftp and s3 use restic's native backends; ftp(s) and webdav go through restic's rclone backend. An sftp, ftp or ftps `host` is an FQDN or an IPv4 address and a webdav `url` an `http` or `https` URL; an sftp username cannot begin with `-` or contain whitespace, a quote or a backslash, since both become arguments of the `ssh` command restic runs.
- A `local` target's `path` is `/backups`, the `backups` volume, or an absolute path below it without a `..` segment, checked on every write and again by each run, so restic never takes it for another backend (`sftp:…`, `rest:…`, `rclone:…`) or for a directory of the stack's own state (`/media` would back itself up into every snapshot). A disk of its own is mounted into `api` below it, at `/backups/<name>`, through the operator's own overlay `compose.local.yaml` (Continuous replication), which boots and updates keep, never through `compose.override.yaml`, the mode's published overlay, which an update replaces.
- A remote target's server, an s3 `endpoint`'s host, a webdav `url`'s, an sftp, ftp or ftps `host`, must be on an allowed address (§3.1 "Outbound targets"). A write naming a loopback, link-local or unspecified address literal is refused with 422. Each run resolves the name and checks every address it has before restic or rclone starts; where one is refused, the run fails with the `error` `forbidden address` and runs nothing. sftp and plain ftp then connect to the address checked, ssh keeping the host key under the name (`HostKeyAlias`). s3, webdav and ftps hand restic or rclone the name, which their TLS checks the server's certificate against, so the tools resolve it again themselves: a DNS answer that changes in the moment between the check and that lookup, or a server that answers with an HTTP redirect, which the tools follow, can still lead one of them elsewhere. That window is the residual risk of the tools `api` spawns; what they send there is restic's ciphertext under its fixed file names.
- restic, rclone, `sshpass` and `ssh` get the target's own variables and, of `api`'s environment, only `PATH`, `HOME`, `TMPDIR`, `TZ`, `LANG` and `LC_ALL`; neither `SECRETBOX_KEY` nor `JWT_SECRET` reaches them.
- Retention is a per-target restic forget policy in `params_json`, default 7 daily, 4 weekly, 6 monthly. Every snapshot carries the host `zamfono`, so a recreated `api` container keeps its target's snapshots in one forget group.
- Default target: when `.env` sets `BACKUP_PASSWORD` at first boot, the seed creates a `local` target (§6.3 "First boot"), its repository `/backups/restic` on the `backups` volume and `BACKUP_PASSWORD` its restic password, so a restore needs only `.env` to open it. It shares the host with the stack: it covers a damaged database or a bad upgrade, not the loss of the host.
- A run creates its target's repository when there is none at the location yet.
- The restic repository password lives in the target's `secret_enc` next to the backend credentials, one JSON object. That column is readable only with the `.env` encryption key, so every restore starts from the preserved `.env` (§6.3).
- A change of a target's `kind`, or of any field of its `params` but the `forget` policy, needs its `secret` again (§5.4); `enabled` and `forget` change without it. The new location's first run creates a repository there, whose key file is sealed (scrypt) with the `resticPassword` given with the change.
- Every run is a `backup_runs` row (§11.2), the store behind `GET /backups/runs`, and emits `backup.started`, `backup.finished` (snapshot id, bytes added and total, duration) and `backup.failed` events over `/events` and webhooks (§10.6). A run records two sizes from restic's summary: `bytes_added` (`data_added`), what it uploaded after deduplication, and `bytes_total` (`total_bytes_processed`), the snapshot's full size.
- A row still `running` when `api` starts belongs to a run its previous process did not finish; the start marks it `failed` with error `interrupted`.

The restore procedure is part of the admin guide.

**Continuous replication (optional).** An operator who wants a recovery point of seconds for the database adds a Litestream sidecar through `compose.local.yaml`. That is the operator's own compose overlay in the stack directory, which also holds anything else the operator adds to the stack, such as a backup disk (Backups). Its name is fixed: when it exists, the boot unit and `update.sh` run Compose on `compose.yaml`, `compose.override.yaml` and then `compose.local.yaml`, otherwise on the first two alone, and no update writes it, so boots and updates keep it. The published files run unmodified; the overlay carries the sidecar's own image pin and bucket credentials, and mounts `litestream.caddy` into the proxy (§6.3).

The sidecar mounts the `db` volume and streams the SQLite WAL continuously to an S3-compatible bucket. Nothing in the applications integrates with it, since Litestream works at file level. Restic remains the backup of record, for point-in-time history, retention policy and `media/`.

Litestream is the sole WAL checkpointer: it holds a long-lived read lock, and the applications' auto-checkpoints skip harmlessly. Exactly one instance runs per stack.

**Moving a stack** to another host is a restore: the release's bundle unpacked into the stack directory, the preserved `.env` (same encryption key, JWT secret and ARI password) beside it with the `compose.override.yaml` link `setup.sh` would make, which refuses an `.env` that holds values, the database from `litestream restore` or the latest restic snapshot (`tmp/zamfono-backup/<targetId>/zamfono.sqlite3` in it) copied into the `db` volume, `media/` from the latest restic snapshot into the `media` volume, both before the first start, then `docker compose up -d`. With replication, configuration, users and history are current to within seconds and media newer than the last restic run is lost; without it, everything is as old as that snapshot. A snapshot made under a retired encryption key is restored with that key set as `SECRETBOX_KEY_PREVIOUS`, and the boot sweep re-encrypts its secrets under the current one (§5.4).

**Conditions of the overlay.**

1. The Litestream image version is pinned exactly. A change of its first non-zero version component (the minor while it is 0.x, as from 0.3 to 0.5, which replaced the replica format; the major from 1.0 on) can change the replica format, so it is executed as a deliberate migration with a fresh snapshot afterwards, never as a casual pull. Releases that change only later components are ordinary updates.
2. The bucket uses server-side encryption. The WAL stream is not client-side encrypted; the restic repository is.
3. Replication age is exported through Litestream's Prometheus endpoint, published as `/metrics/litestream` through Caddy (§7).

### 6.6 Sizing envelope

*(informative)* The stack is designed for 5–20 users and is comfortable to roughly **200**, where the first two constraints bind at a similar scale:

1. **RTP range**: 201 ports ≈ 100 RTP sessions (one RTP + one RTCP port per leg; `rtcp_mux` reduces a leg to one port where the peer negotiates it) = 100 legs ≈ **50 concurrent bridged calls** at two legs each. Via Erlang B at 1 % blocking, 50 call slots carry ~38 Erlangs ≈ 220 office users at the traditional planning load of 6 CCS (≈ 0.17 Erlang, 10 busy-hour minutes) per station. Parallel-ringing legs consume ports while ringing, so simultaneous-ring groups eat into this transiently; the range is a `.env` change to raise (in the ports mode the overlay publishes the same variables, §6.3). Each call also holds about eleven open files in Asterisk (two channels with their RTP and RTCP sockets, timers and alert pipes), which the runtime's default limit of 1024 would cap at about 90 calls; `compose.yaml` raises Asterisk's limit to 65536, far past any range the ports allow.
2. **Reload-based provisioning** (§9.1): the artifacts that grow with tenant size are `pjsip_users.conf` (one endpoint + auth + aor section per device) and the generated hints file (one line per user/ring-group extension). Every config change re-renders these files, and the global reload re-creates all PJSIP objects and re-parses all hints, so the cost is linear in the total endpoint count, not in the size of the change. The reload is invisible to devices — registrations are state in AstDB and survive it, as do calls and subscriptions; only a TLS-transport reload on certificate change is disruptive (§6.4). Sub-second into the hundreds of endpoints; beyond that the remedy is incremental provisioning (e.g. ARI push configuration), not a faster reload.
3. **On-demand statistics** (§10.3): fine to ~5–10 M `calls` rows, then rollup tables.
4. **SQLite writes**: ~10 write transactions per call at ≤ 60 busy-hour calls per extension ≈ 0.17 writes/s per extension, against ≥ 1,000 sustained write tx/s (WAL, `synchronous=NORMAL`, local NVMe) — comfortable into the thousands of extensions, an order of magnitude past every other constraint.

The database is therefore never the reason to re-architect; the single-tenant stack itself is outgrown first (§12 multitenancy/HA, which revisits the embedded-DB choice).

## 7. Observability

**Logs.** Both Node processes write structured JSON logs (pino) to stdout, where `docker logs` and the host log shipper pick them up. Every call-related line carries the per-call correlation id, which is `calls.id` (§11). Asterisk logs the same way, to its console alone at `notice` level and up plus `security`, without colour codes; it writes no log file in its container. `proxy`'s access log leaves out the `token`, `access_token` and `code` query parameters, of the request URI and of its `Referer`, since each is a credential (§6.3 Caddyfile). Shipping the logs off the host is the operator's concern; the stack's only requirement on a shipper is that it reads container stdout.

**Version.** `api` and `core` report the stack's version as `<ZAMFONO_VERSION> (<short ZAMFONO_REVISION>)`, the tag the deployment pulled and the commit its images were built from: `1.2.3 (a1b2c3d)` for a release, `edge (a1b2c3d)` for main's latest build. A stack on `latest` knows its commit but not the release number, which the release that names the commit supplies. Both processes log it in their first line at start; `api` also exports it in `/metrics` as `zamfono_build_info{version, revision} 1` and as the MCP `serverInfo.version` (§10.5), and `GET /system/info` returns `api`'s and `core`'s each to admins and owners, with when each process and the Asterisk `core` is connected to started (§10.3), and `api`'s version alone to a user. It names both, since the handshake's `serverInfo` reaches no tool and the two can differ while one container still runs an older image. `/healthz` never shows it (§10.3), and neither do SIP headers.

**Per-call diagnostics level.** Four levels, `none`, `events`, `qos` and `sip`, each adding to the previous. A call's level is resolved at call setup as the maximum of the tenant default (`settings.call_log_level`, default `events`) and the overrides of the user, the trunk and the ring group that routed the call (`users.log_level`, `trunks.log_level`, `ring_groups.log_level`); a call with a parent (`parent_call_id`: a transfer's onward call, an attended transfer's consultation once it carries the conversation on, a party added to a call) is at least at its parent's level, so a conversation watched at a level stays watched at it wherever it goes on. An override can only raise the level, so its values are `events`, `qos` and `sip`, and NULL means no override; `none` exists only as the tenant default. Overrides expire automatically (`log_level_expires_at`); a request that sets a level without an expiry gets one 7 days out, so diagnostics never stay on by oversight. Level changes are audited like any other mutation (§5.7).

- `events`: a structured routing trace — DID match, or the number that matched none before a 404 release, OOO and opening-hours evaluation (also when no schedule applies), each decision evaluated, naming the decision and the case taken or its default, and a decision met again (§10.1 step 7 "Decisions"), a target whose template rendered no value of its field (`templateInvalid`, with the field and the value, step 7 "Templates"), each HTTP request of the call flow (`httpRequest`: the method, the URL without its query, the status or the class of error and the duration in ms, never a header or a body, step 7 "HTTP requests"), members rung (a device or trunk leg Asterisk would not place marked `cause: placementFailed`), answers (with the answering channel and its device, or its trunk) and declines, the codecs each side of the bridge negotiated, fallback taken and why (the user step's decision with its reason and registered-device count, the reason a call reached a mailbox), trunk and host selection with the caller ID each attempt presented, who ended the call (caller, callee, or the system itself) with the cause, and every REST live-call action (transfer, pickup, hangup) with the acting user; an API pickup's ring on the picker's own phones is relayed into the picked-up call's trace as `pickupRing` lines, `step` naming the original event. Appended to `calls.log` as JSON lines, written once at call end.
- `qos`: a per-leg RTCP summary, as Asterisk sets it on the leg's channel when the leg is hung up (the `RTPAUDIOQOS` variable, which ARI's events carry through `ari.conf`'s `channelvars`), taken from the channel's `ChannelDestroyed` whichever side hung up; stored in `call_qos` (§11) and queryable alongside the call history. The RTCP reports Asterisk mirrors to `core` over HEP (`res_hep_rtcp`, next to the SIP messages of level `sip`, at any level while `HEP_ENABLED` is on) fill in a figure the summary left unmeasured, the summary keeping every figure it measured, and give the row of a leg whose `ChannelDestroyed` never arrived: loss as the packets one side reported missed against those the other side's latest sender report counted, the round trip from the peer's report on Asterisk's last sender report. Jitter is the summary's alone, since a report gives it in the codec's clock units. Each row also counts the packets the leg's RTP instance received from the peer and sent to it (`RTPAUDIOQOS`'s `rxcount` and `txcount`); a row from the reports alone takes the sent count from Asterisk's latest sender report and has no received count, since the peer's sender report counts what the peer sent, not what arrived. A bridged leg no RTP packet reached has a row with nothing measured but a received count of 0, which tells a device whose audio never reached the stack (NAT, a blocked RTP port) from one that sends no RTCP. While the call runs, `core` also appends a media timeline to `calls.log`, read over ARI alone: each channel a `call_qos` row comes from, the caller's and each leg that is up, is sampled about every 2 s, and at once when one of them joins or leaves a bridge (`ChannelEnteredBridge`, `ChannelLeftBridge`), when the core closes the call, which is how a transfer ends the call the transferee leaves, and as a transferee's onward call starts, so the timeline places a change at the event that caused it. Each sample is one `media` line: its time `at`, the `channelId`, the packets the channel's RTP instance sent and received since that channel's previous sample (`sent`, `received`, from `CHANNEL(rtcp,txcount)` and `CHANNEL(rtcp,rxcount)`), the remote address Asterisk sends the channel's RTP to, which symmetric RTP replaces with the address the peer's packets arrive from (`rtpDest`, from `CHANNEL(rtp,dest)`), and Asterisk's own local address for it (`rtpSrc`, from `CHANNEL(rtp,src)`), Asterisk's and the peer's SSRC (`localSsrc`, `remoteSsrc`, from `CHANNEL(rtcp,local_ssrc)` and `CHANNEL(rtcp,remote_ssrc)`), whether the stream is encrypted (`secure`, from `CHANNEL(rtp,secure)`), whether the stream is held by its SDP direction and whether the channel is on hold (`rtpHold`, `onHold`, from `CHANNEL(rtp,hold)` and `CHANNEL(onhold)`), its native, read and write formats (`nativeFormat`, `readFormat`, `writeFormat`, from `CHANNEL(audionativeformat)`, `CHANNEL(audioreadformat)` and `CHANNEL(audiowriteformat)`), and the bridge it is in with that bridge's technology (`bridgeId`, `bridgeTechnology`: `simple_bridge`, `softmix`, `native_rtp`, …, from ARI's bridge list); a sample taken out of turn names what prompted it in `on` (`ChannelEnteredBridge`, `ChannelLeftBridge`, `close`, `onward`). A field Asterisk has no value for is left out, and a channel with no value at all and in no bridge is gone: its timeline ends there, without a line or an error. A call below `qos` makes none of these requests. The lines count toward `CALL_LOG_MAX_BYTES` like any other, so the timeline of a call that runs for hours can fill its log.
- `sip`: the call's SIP messages, stored in `calls.log`. Asterisk mirrors every SIP message it sends or receives to `core` over HEP, the Homer Encapsulation Protocol (`res_hep` and `res_hep_pjsip`; collector address in `hep.conf`, resolved again each time `core`'s ARI connection opens, §9.1). `core`'s UDP listener correlates by Call-ID and keeps messages only for calls at this level. The RTCP reports Asterisk mirrors to the same listener go to `qos` and never into the log: only a datagram of HEP protocol type SIP is logged, or one without a type whose payload opens with a SIP start line. A message is outbound when its source address is one of Asterisk's own: `STACK_IPV4` or `EXTERNAL_IPV4` from the environment plus the `asterisk` service's address on `internal`, since the transports bind the stack address in macvlan mode and the container address in ports mode (§9.1); every other message is inbound. A call at this level holds its join to the SIP dialog before routing starts, joins each leg it places before the leg's INVITE leaves (the channel created, then dialled), and closes a few seconds after it ends, so a call refused at once, or a leg a trunk refuses at once, still records its INVITE, its final response and the ACK. A transfer hangs up the transferrer as the call it leaves closes, before that tail, so the call's log holds the BYE ending the transferrer's dialog and its answer; the transferee's dialog goes on in the log of its onward call.

`HEP_ENABLED=false` in `.env` (§6.3) switches the mirror off in both containers and makes `sip` an invalid level, so the ladder ends at `qos`.

`calls.log` is capped per call at `CALL_LOG_MAX_BYTES` (default 1 MB). The log buffers in `core`'s memory until call end, and a misbehaving peer (a retransmission storm, a re-INVITE loop) can generate messages without limit. On hitting the cap the earliest messages are kept and the log is marked truncated.

**Metrics.** `GET /metrics` exposes Prometheus metrics:

- active calls, registered devices, trunk registration state, channels in use per trunk against `max_channels` (§9.4), ARI connection state, API latency and database size;
- the space the media volume's files take (`zamfono_media_bytes`), its limit (`zamfono_media_limit_bytes`, only while `MEDIA_STORAGE_MAX` is set, since a 0 would read as a volume always over it) and the call recordings `core` did not start at the limit since it started (`zamfono_recordings_refused_total`, a counter, left out without a reading from `core`), §11.6 "Media storage limit";
- the age of the last successful backup per enabled target (`zamfono_backup_last_success_age_seconds`; a target with no successful backup yet reports its age since it was created);
- whether an automatic update failed (`zamfono_auto_update_failed`, 0 or 1) with the failed attempts on its release (`zamfono_auto_update_failed_attempts`), and whether a breaking release waits for an owner (`zamfono_breaking_update_available`, 0 or 1), all 0 without updates through the API (§6.3 "Automatic updates");
- whether the host waits for a reboot (`zamfono_host_reboot_required`, 0 or 1), only with `HOST_CONTROL` (§6.3 "Host control");
- whether a config propagation is owed (`zamfono_config_propagation_pending`, 0 or 1) with the failed propagations since `api` started (`zamfono_config_propagation_failures_total`), and the rows the latest render left out (`zamfono_config_render_skipped_rows`), §3.1 "Config propagation";
- whether the certificate sync is all clear (`zamfono_certificate_sync_ok`, 0 or 1, §6.4);
- the active SIP bans (`zamfono_sip_bans_active`, §5.6) with the packets and bytes their drop rules dropped since the `asterisk` container loaded them (`zamfono_sip_ban_dropped_packets_total`, `zamfono_sip_ban_dropped_bytes_total`, counters, as of the ban helper's last heartbeat and left out while its status is unreadable, §9.1), each of the three labelled `protocol` (`udp`, `tcp`);
- the build (`zamfono_build_info`, Version above).

It is served through Caddy on the stack FQDN behind the bearer token `METRICS_TOKEN` from `.env`. With the variable absent, Caddy answers every `/metrics` request with 404 and `api` does the same, so an unconfigured stack exposes nothing. With continuous replication, `compose.local.yaml` (§6.5) adds the Caddy snippet `litestream.caddy` (§6.3), which routes `/metrics/litestream` to the sidecar's own endpoint under the same token. A scraper thus reads the stack over HTTPS with one static token and no Docker-network plumbing.

Availability monitoring additionally needs an external uptime check on `/healthz`, for which the HTTP status suffices: 503 is a failing check, and a warning shows as the document's `status` `warn` under 200 (§6.3 "Health"). Without credentials the document holds that `status` alone; with the same bearer token `METRICS_TOKEN` it holds each check too.

**Dashboards** are outside the stack. The stack guarantees the data sources: structured stdout logs, `/metrics`, `/healthz`.

## 8. Testing Strategy

- **Unit**: routing pipeline (OOO/forwarding/ring-group decision logic) as pure functions against fixture configs — the highest-value tests, no Asterisk needed.
- **Integration**: a Compose test profile with Asterisk + app + [`sipp`](https://github.com/SIPp/sipp) scenarios (inbound → ring group → answer; → no answer → voicemail; OOO; forwarding chains; blind and attended transfer; pickup). Runs in CI on Docker Compose and on Podman (§6.3, "Runtimes"), on `linux/amd64` and on `linux/arm64` (§6.3 "Images"), each runtime and platform as two parallel runs of a fresh install that split the scenarios, on a runner of that architecture, so nothing is emulated. The harness can also start the stack as an earlier release of the same breaking line and upgrade it to the build under test as §6.3 "Upgrades" describes, where everything that release's first boot seeded must read the same afterwards; CI does not run it while no such release exists.
- **Operations**: the operations layer (§10.3) called directly against an in-memory SQLite — RBAC, audit diffs, undo. The REST catch-all and the MCP adapter each get one smoke test; they are glue over the same functions.
- Manual checklist for device/NAT matrices (office, home office, mobile network).

## 9. Asterisk Layer

### 9.1 Static configuration

Asterisk's own configuration ships in the image and is templated from environment variables at container start by an `envsubst` entrypoint; only what `api` renders comes from a volume (`asterisk-config`, mounted at `/etc/asterisk/gen`). That volume belongs to uid 1000, which `api` and Asterisk both run as, so a link planted in it must not redirect a write by root elsewhere. The entrypoint, root until it starts Asterisk, therefore creates the directory and hands it to `asterisk` (`chown -R`, which follows no link), and writes everything inside it as `asterisk`: the placeholder certificate and the empty files that keep the `#include`s valid. A link there to where `asterisk` cannot write stops the start.

- `pjsip.conf` holds its `global` section (§5.6) and the transports only; the public side is IPv4 in the MVP (§6.1 for the IP model, §12 for the IPv6 switch-on):
  - `transport-tls`: SIP over TLS on 5061, for clients, accepting TLS 1.2 or newer and refusing older versions. It reads the stack certificate from the `asterisk-config` volume, where `api` keeps it synced from Caddy (§6.4). It has no switch, since every client depends on it. It also carries the TLS trunks that check their provider's certificate (§9.4 "Signaling"): `verify_server=yes` against the system CA bundle (`ca_list_path=/etc/ssl/certs`, wildcard certificates allowed), which Asterisk applies to outgoing connections alone, so a connecting client is not asked for anything.
  - `transport-tls-noverify`: the same TLS server on 5062 with `verify_server=no`, for the TLS trunks that do not check their provider's certificate; PJSIP checks certificates per transport, not per endpoint. The ports mode does not publish 5062, so there its Contact and Via name port 5061 (`external_signaling_port`), where a provider opening its own connection reaches `transport-tls`; in the macvlan mode 5062 is reachable at the stack address.
  - `transport-udp` and `transport-tcp`: port 5060, for trunks per provider requirement and for allowlisted desk-phone registration (§9.3). `SIP_UDP_ENABLED` and `SIP_TCP_ENABLED` (`.env`, default `true`) switch them individually; a disabled transport is still defined but bound to `127.0.0.1`, so the rendered configuration stays valid under every flag combination while nothing outside the container reaches the port. A macvlan stack (§6.2.1) has no host firewall in front of it, so these flags are how such a stack becomes TLS-only.
  - Binding: `STACK_IPV4` when set, else `0.0.0.0`. When `EXTERNAL_IPV4` is set, every transport carries it as `external_media_address` and `external_signaling_address`, so SIP and SDP name the host's public address in the ports mode (§6.1).
  - The RTP port range.
- `ari.conf` and `http.conf` enable ARI with credentials from the environment, `ari.conf` naming `RTPAUDIOQOS` in `channelvars` (§7 level `qos`), and `manager.conf` enables AMI for one user, `zamfono`, with `AMI_PASSWORD` from the environment, the `system` read class for the `Registry` events, the `security` read class for the security events §5.6 counts, and the `system` write class for the `PJSIPShowRegistrationsOutbound` and `PJSIPShowEndpoint` actions the core uses (§9.4, §9.3), since Asterisk authorises AMI actions against the write classes. The namespace holds the public IP, so `bindaddr` is never `0.0.0.0`: the entrypoint resolves the namespace's address on the `internal` network at start and binds ARI and AMI to it alone.
- The ban list (§5.6): the entrypoint, as root before it starts Asterisk as user `asterisk`, loads the nftables table in one transaction that first deletes the table an earlier start left in the namespace (§6.1). The table holds one set per family and protocol, whose elements time out on their own, a permanent ban's never, and per family and protocol a rule that counts and drops the set's packets of that protocol (`udp dport` or `tcp dport`) to 5060–5062. The entrypoint then starts the ban helper, a root process of the container that needs its `CAP_NET_ADMIN` (§6.3) while Asterisk holds none. `api` renders `sip_bans.list` at each change of `sip_bans`, `sip_allowlist` or `settings.sip_ban_steps_json` and at its start: a line `<address> <protocol> <expires_at>` per active ban, without `<expires_at>` for a permanent one, the address an IPv4 address or an IPv6 /64 and the protocol `udp` or `tcp`. The helper applies the file at its own start and at each change (inotify; while inotify cannot watch, as when a host's `fs.inotify.max_user_instances` is spent, it logs that once and looks at the file every 2 seconds instead, never spinning): it replaces the sets' elements in one `nft` transaction, each with the time left to its `expires_at` or without a timeout for a permanent ban, so a restart of either container rebuilds the sets from the database. It parses every line as an address, a protocol and an optional instant, refuses a list with any other line as a whole, keeping the sets as they are, and never hands the file's text to `nft`; a missing file is the empty list. The helper is the one writer of `sip_ban_helper.status` on the volume. After every apply and every 30 seconds it writes, as `asterisk`, one line of space-separated fields: the time in ISO 8601 UTC to the second, the hex SHA-256 of the list it applied, and the packets and bytes the drop rules' counters hold, UDP's then TCP's, each summed over both families. It writes into a file `mktemp` creates beside the status file and renames it over that, so it never writes through a link. The container's healthcheck (§6.3) only reads that file and fails once the time is older than 60 seconds; `api` reads the same file for `/healthz` (§10.3).
- `hep.conf` names `core`'s UDP listener on the internal network as HEP collector, with `enabled=no` when `HEP_ENABLED=false` (§7). `res_hep` takes a numeric address only, and `core` starts after Asterisk and gets a new address whenever it is recreated, so the file names none itself: its `#exec` (`execincludes` in `asterisk.conf`) has Asterisk run a script that prints the address `core` resolves to each time it loads the file, or the loopback, with a warning in the log, while `core` does not resolve. `core` reloads `res_hep` over ARI each time its ARI connection opens, which covers a first boot, where Asterisk starts before `core`, and a `core` recreated at another address; nothing polls for the address.
- `asterisk.conf` puts the astdb, where the PJSIP contacts live (`sorcery.conf`), in a directory of its own on the `astdb` volume, so registrations over UDP survive a recreated container. Those over TLS or TCP do not, in any Asterisk: `rewrite_contact` makes such a contact the connection's source address, which dies with the connection, so `res_pjsip_registrar` marks it `prune_on_boot` and Asterisk removes it at start. Those devices register again, and the Ringotel apps, which register over TLS, are told to at once (§10.4 "After a restart").
- `indications.conf` holds one tone zone, ITU-T E.180's, whose congestion tone the core plays for an empty parking slot (§10.1).
- `extensions.conf` is the minimal dialplan; every context ends in `Stasis(zamfono,<context-tag>)`.
- `rtp.conf` sets the RTP range from `RTP_PORT_START` and `RTP_PORT_END` (default 10000–10200/udp) and the ICE and STUN settings for far-end NAT where needed.
- Every tenant language has its own prompt sets in the image, generated ones, and the set of tenant languages is exactly the set of languages the image has prompts for. The core sets every channel's language from `settings.language` and `settings.prompt_voice` as `<language>_<voice>`, so Asterisk plays the tenant's set, which ships under that name. Debian's English set, `asterisk-core-sounds-en`, which the `asterisk` package depends on, stays in the image as a safety net only: Asterisk looks for a prompt missing from `<language>_<voice>` under `<language>` and then `en`, so a prompt the core gains before its clips are generated is heard in English rather than not at all.
- The prompt sets are text-to-speech audio committed to the repository, two per language, a female and a male voice, so neither the build nor a running stack needs the speech service. A set holds every prompt the core can play in its language, the fixed prompts, the mailbox menu, its counted phrases and number clips, the digits and the recording tone, and nothing else, so no prompt the core plays reaches the English safety net; a unit test compares the committed set with the core's own list and the image test the image. Each mailbox menu option is one sentence; a piece that must be joined to others, a count or a number, is spoken alone with the words around it in a sentence passed to the service as context, which it is said as if continuing and continued by without speaking them, so it keeps the intonation it has mid-sentence, and nothing is cut out of a longer recording. The core reads the numbers itself, every number below 100 a clip of its own so only a hundred or a scale word is joined to it, each count in the form its language gives it before the counted noun or a scale word (German "hundert eine", Spanish "veintiún", Polish "dwie", Russian "две тысячи", French "deux millions de"), and the noun phrase in the plural form the count needs; the phrase a single message takes says its numeral itself ("eine neue Nachricht", "одно новое сообщение"). A number that ends what the caller hears, a message's place in its folder or the last digit of a parking slot, ends on a clip spoken at the end of a sentence, so it falls where a count rises into the noun after it. A language's manifest, `images/asterisk/prompts/<language>.json`, names the ElevenLabs voice of each of its two sets and maps a prompt name to its text, a piece's context around it in brackets, and a word to the spelling that makes the voices say it right; `scripts/generate-prompts.mjs <language> <voice> [prompt …]`, run with an ElevenLabs API key in `ELEVENLABS_API_KEY` that never enters the repository or an image, speaks it with that voice and one fixed model and settings, normalizes every clip to one loudness, trims its silence, checks it by having the service's speech-to-text read it back, listing the clips that do not read as their text for the native speaker, and writes 8 kHz `.wav` and `.g722` into `images/asterisk/prompts/<language>/<voice>/`, which the image ships as `sounds/<language>_<voice>`. A native speaker reviews each set before it ships.
- The codec and format modules cover `opus`, `g722`, `amrwb` and `amr` (AMR-WB is ITU G.722.2; both transcode through `codec_amr` from the build's `asterisk-modules-amr` package, the reason the image builds from Debian's source package), `alaw` and `ulaw`. This set is what `codecs_json` values are validated against, since a codec without its module breaks the PJSIP reload. Every endpoint's `allow=` line is rendered from the tenant default or the trunk's own list (§9.4).

Dynamic SIP objects use generated configuration plus reload. `api` renders `pjsip_users.conf`, `pjsip_trunks.conf`, the hints include file and `musiconhold.conf` (one class per `moh` asset) onto the shared `asterisk-config` volume, then asks `core` over the internal API to trigger the matching reloads over ARI: PJSIP, dialplan, `res_musiconhold`. The ban list needs no reload, since the ban helper watches its file. This is boring and debuggable, and a reload is cheap at the tenant sizes of §6.6.

### 9.2 Dialplan (thin shim)

```
[from-trunk]      ; inbound from provider
exten => _[+0-9a-zA-Z*#].,1,Stasis(zamfono,inbound,${EXTEN})   ; a user part: E.164, national digits or an account name
 same => n,Congestion()                                          ; reached only when the core is down: Stasis() returns at once
exten => s,1,Stasis(zamfono,inbound,s)                          ; no user part
 same => n,Congestion()

[from-users]      ; anything a registered client dials
exten => _[0-9*#+]!,1,Stasis(zamfono,outbound,${EXTEN})
 same => n,Congestion()
```

A Request-URI without a user part arrives in `from-trunk` as `s`. A provider's user part, a number or an account name, has at least two characters, so Asterisk's other one-character extensions (`h`, run when a channel hangs up, `i`, `t`) match nothing there. While the core is down, `Stasis()` returns immediately and the next priority releases the call with congestion, so a caller hears a busy tone. SIP `MESSAGE` is outside the MVP: `res_pjsip_messaging` is not loaded, and the core enters no call for a `from-users` channel that is neither a device nor a transferee, nor for a `from-trunk` channel that is neither a chan_pjsip leg nor a transfer's Local channel. All routing decisions (DID → ring group → user → voicemail, OOO, forwarding, permissions) are made in the Node core.

### 9.3 SIP endpoints

Clients are third-party classic SIP softphones such as Ringotel; desk phones are possible too. Zamfono provisions standard SIP accounts. Anything a client needs beyond SIP, such as push wake-up or its own call history, is the softphone vendor's concern.

**One endpoint per device.** A user may have several devices, and each is its own PJSIP endpoint. An inbound call to the user rings all registered devices of that user; the core dials them in parallel. A device registered several times (a Ringotel app on desktop and mobile, §10.4) rings on each reachable contact, as a leg of that device's: the core reads the contacts over AMI (`PJSIPShowEndpoint`) and dials each at `PJSIP/<endpoint>/<contact URI>`, since `PJSIP/<endpoint>` alone reaches only one.

**Naming.** Endpoints are named `e<ext>-d<slug>`, for example `e101-d3kx7`; the slug is a short random identifier generated once per device. A user has at most one extension, and only a user with one has devices (§11.2), so all their devices share the `e<ext>` part and differ only by slug. SIP passwords are 24 random characters generated by the application. Changing a user's extension renames their endpoints: the configuration is regenerated and reloaded, the provisioning provider re-pushes the new names (§10.4), `manual` devices must be updated by hand, and a `yealink` phone takes the new name at its next fetch (§10.4). The `PATCH /users/{id}` response and the audit entry list the affected devices.

**Transport policy.** The policy is declared per device in `devices.transport`:

- `tls`: SIP over TLS with SRTP, from anywhere, no IP restriction.
- `plain`: UDP or TCP, only from the device's admin-configured IP allowlist, rendered as `permit=<devices.allowed_ips_json>`; typically office addresses for desk phones; `manual` devices alone. Creating a `plain` device is refused while both plain transports are disabled (`SIP_UDP_ENABLED`, `SIP_TCP_ENABLED`, §9.1).

PJSIP transports carry no ACL and an endpoint ACL applies to every transport alike, so a `tls` device's credentials are technically accepted over UDP and TCP as well, and any device's over `transport-tls-noverify` where its port is reachable (§9.1). This is an accepted residual risk (§5.6): the passwords are 24 random characters, and a leaked credential is equally usable over TLS. Hardware desk phones are `manual` devices, or `yealink` devices that fetch their whole configuration from a provisioning link (§10.4), without DHCP option 66, TFTP or a vendor's redirect service.

**NAT.** Clients work from the office and from home without a VPN. Endpoints carry `rewrite_contact=yes`, `rtp_symmetric=yes`, `force_rport=yes` and `direct_media=no`. Media always flows through Asterisk, which recording, presence and internal routing depend on. A device endpoint's `from_domain` is the stack's `FQDN`, the domain the device registers in, so every request Asterisk sends a device, a call, an OPTIONS probe or an MWI `NOTIFY`, names it as the `From` host, where the transport's bound address, the container's own in the ports mode, would stand otherwise (§9.4 "Caller-ID"). A call to a device never withholds its caller, so the `anonymous.invalid` host that `from_domain` overrides is never wanted there.

**Connected party.** A device's own call that reaches someone other than the number it dialled, a parking slot's retrieval (§10.2) or a pickup through `*8<ext>`, shows that party on the phone: before answering it, the core sets the channel's connected line to the parked party's or the picked-up caller's number, with the phone book's name for it as the ringing phones show it (§10.2 "Phone book"), and device endpoints carry `send_pai = yes`, so the 200 OK asserts it in `P-Asserted-Identity`. They also carry `send_connected_line = no`, so nothing updates a phone's display during a call: a leg the core places carries its caller's identity, not its own, which Asterisk's update on bridging would hand back to that caller.

**BLF and presence.** Softphones learn extension state through standard SIP `SUBSCRIBE` and `NOTIFY`. The core maintains per-extension state as ARI-controlled device state (`PUT /deviceStates/Stasis:presence-<ext>`; ARI can only drive the `Stasis:` provider), and generated `extensions.conf` hints (`exten => <ext>,hint,Stasis:presence-<ext>`) expose that state to subscribers. Hint states:

- a user, the first that applies: `RINGING` while any of their devices rings, a call waiting during a call included, `INUSE` in a call, `BUSY` on DND, `UNAVAILABLE` with no registered device, else `NOT_INUSE`;
- a ring group: `RINGING` while any call rings the group, else `NOT_INUSE`;
- a parking slot: `INUSE` while a call is parked there, so a BLF key per slot shows where the waiting callers are;
- a decision or a menu with an extension (§10.1 step 7 "Decisions", step 6): always `NOT_INUSE`, since a call passes through at once and nothing rings there, set at the core's start and after every configuration change, so one added or renumbered is lit right; it has no mailbox, so no mailbox hint, and `*8` on it finds nothing to pick up. Its BLF key and Ringotel entry dial and transfer to it in one tap;
- a user's DND, a second hint per user at `<dndToggle code><ext>` (`*92205`) watching `Stasis:dnd-<ext>`: `BUSY` while the user's DND is on, else `NOT_INUSE`, so a desk phone's DND key lights while DND is on whoever set it, and dials the toggle when pressed;
- a mailbox, a hint per user and ring group at `<mailbox code><ext>` (`*95600`) watching `Stasis:mwi-<ext>`: `BUSY` while the mailbox holds new messages, else `NOT_INUSE`, so a desk phone's mailbox key lights while there is something to hear, and opens the mailbox when pressed (`*95`, permission-checked).

A ring group, decision or menu without an extension (§11.2) has none of these hints, so no BLF lamp, Ringotel `blfs` entry, BLF or mailbox key watches it; a ring group's mailbox MWI still reaches its members' devices, and it is opened on the web or over the API.

Any registered device may subscribe to any hint; which lamps a device shows is the device's own configuration: on a `manual` device it is set on the phone, on a `yealink` device it is the device's key list (`device_blf_keys`, §10.4); on a `ringotel` device it is the user's own list of extensions and parking slots (`device_blf_keys`, §10.4), or every extension of the tenant when that list is empty. One-click transfer and pickup in third-party clients use their native SIP transfer; pickup is also available through the `*8<ext>` feature code, handled in Stasis.

**MWI.** The core sets message counts per mailbox through the ARI mailboxes API (`res_mwi_external`), and PJSIP notifies the subscribed devices. A device's message indicator counts its user's own mailbox and the ring-group mailboxes its `mwiRingGroups` names among the user's groups, `null` for every group they belong to, `[]` for the own mailbox alone, the AOR's `mailboxes`; a new `yealink` device gets `[]`, so its indicator means what its message key opens and group mailboxes go on mailbox keys, any other kind `null`. With the counts the core sets the mailbox's hint (BLF and presence above), and every mailbox's at its start, after an Asterisk restart and after every configuration change, as it does every user's presence and DND hint, so a renumbered mailbox's lamp is right at once.

**Feature codes** are handled in Stasis, since the clients are third-party. The codes are the values of `settings.feature_codes_json`, a JSON object with one fixed camelCase key per action: `pickup`, `dndOn`, `dndOff`, `dndToggle`, `mailbox`, `ownVoicemail`, `deposit`, `addParty`, `clirOn`, `clirOff`, `park`. Each value is the dialled prefix; `pickup`, `mailbox`, `deposit`, `addParty`, `clirOn` and `clirOff` are followed by an extension or number, `dndToggle` by nothing or the caller's own extension, the others are dialled alone. The defaults below are the column's default value; an admin remaps a code through `PATCH /settings`.

| Code                | Function                                                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `*8<ext>`           | directed pickup; any user may pick up any ringing call in the tenant, and the picker is recorded as the answerer in the history                                |
| `*90` / `*91`       | DND on / off                                                                                                                                                   |
| `*92`, `*92<own ext>` | DND toggle; with an extension, only the caller's own, the form a desk phone's DND key dials as its BLF target (BLF and presence above); another extension is refused |
| `*95<ext>`          | mailbox access for the user or ring group owning `<ext>`; permission-checked: own mailbox, or member of the group                                              |
| `*96`               | own voicemail access: listen, delete, and record the personal greeting (§10.2)                                                                                 |
| `*97<ext>`          | deposit the caller in the mailbox of the user or ring group owning `<ext>`, without ringing; the usual transfer target for "put them through to her voicemail" |
| `*5<ext or number>` | during a call: add a third party; the answered leg joins the current bridge (§10.2)                                                                            |
| `#31#<number>`      | this call anonymous (CLIR, §9.4)                                                                                                                               |
| `*31#<number>`      | this call with number, overriding a user, trunk or tenant default                                                                                              |
| `*70`               | park the current call on the lowest free slot; the slot number is announced to the parker (§10.2)                                                              |
| `<slot>`            | dialling a parking slot, an extension whose owner is a slot, retrieves the call parked there                                                                   |

Remapped codes must start with `*` or `#`, which keeps them disjoint from extensions and emergency numbers, both digits only, and no code may be a prefix of another, since Stasis resolves a dialled string by its longest matching code; the operation refuses both. Parking slots are `extensions` rows of their own kind, so the primary key keeps them apart from users' and groups' extensions.

### 9.4 Trunks (PSTN connectivity)

SIP trunks are first-class, admin-configurable objects managed through the REST API and stored in the `trunks` table. Any standards-compliant SIP trunk provider must work.

**Auth mode.** Both modes are in the MVP. In `registration` mode Asterisk sends `REGISTER` with the trunk's username and password at `register_expiry_s`, retries every `register_retry_s`, and answers digest challenges on outbound INVITEs. In `ip` mode the provider whitelists the stack IP and Asterisk registers nothing; credentials pass only where `inbound_auth` is set. Where a password is stored, an update that gives it a new destination needs the password again (§5.4): a host of direction `outbound` or `both` whose host and port no such host had before (a host without a port resolves through SRV, so it differs from the same host with one), or an outbound proxy other than the current one. Reordering or removing hosts, clearing the proxy, an `inbound` host, which is never sent anything, and every other field need none. A password takes every character but CR, LF and NUL and cannot begin or end with whitespace or a control character, which Asterisk's config parser strips; the rendered config writes a `;` as `\;`, since an unescaped one starts a comment. A username takes the characters of a SIP URI's user part (RFC 3261 `user`: letters, digits, `-_.!~*'()&=+$,;?/` and `%` followed by two hex digits), since it is the user of the registration's client URI; a stored one with any other character leaves its trunk out of the rendered config (`config:render`, §3.1 "Config propagation").

**Inbound identification.** Asterisk classifies an incoming call by trunk in one of three ways, depending on how the provider sends its INVITEs:

- `ip` trunks are identified by source address: an `identify` section matches every host of the trunk whose `direction` is `inbound` or `both`. A host may be a single IP, a CIDR range or an FQDN (resolved, `srv_lookups=yes`).
- `registration` trunks are identified primarily by the `line` parameter. The outbound registration carries `line=yes`, Asterisk registers a contact tagged `;line=<id>`, and INVITEs sent to that contact carry the tag back. Calls are thus recognized even when the provider's media gateways send from addresses outside the host list. The source-address match is the fallback.
- Trunks with `inbound_auth` set are identified by digest authentication: the provider answers Asterisk's 401 challenge with the trunk's username and password, and the retried INVITE is matched by its `Authorization` username (`identify_by=auth_username`, §5.6). Asterisk looks that username up as an endpoint's name, so such a trunk without `inbound` or `both` hosts has a second endpoint, named by its username, which carries an `auth=` section with the same credentials the trunk uses outbound and delivers into the same context; the trunk's own `trunk-<id>` endpoint keeps `identify_by=ip` and challenges a call its hosts identify with the same section. `trunks.create` and `trunks.update` keep the username free as an endpoint name: 422 for one with a `;`, the `trunk-` prefix or more than 79 characters, the most an Asterisk section name keeps, 409 when a live device or another `inbound_auth` trunk holds it. Such a trunk needs no `inbound` hosts, since the credential identifies the call wherever it comes from; with an `inbound` or `both` host it has no second endpoint, so the credential is accepted only on a call its hosts (or, for a `registration` trunk, its `line` tag) identify (§5.6). Available in both auth modes.

**Hosts.** Every trunk has an ordered list of hosts in `trunk_hosts`, each with a `direction`: `both` (default), `outbound` (a target for our INVITEs and registration only) or `inbound` (a source address the provider sends from, never dialed; typically a media-gateway IP or CIDR). A host that is dialed (`outbound`, `both`) is an FQDN or an IPv4 address, since the public side is IPv4 (§9.1) and the host becomes a `sip:<host>` URI; an IPv6 literal, like a CIDR range, is `inbound` only. A `registration` trunk needs at least one `outbound` or `both` host, its registrar; the API refuses one without.

- Resolution: a host without a port is resolved per RFC 3263, NAPTR for the transport, SRV for the server list with priorities and weights, then A records; a host with an explicit port is resolved by A record alone. Registration and outbound hosts should therefore be entered without a port unless the provider requires one; the API warns on write in that case.
- Inbound: `identify` matches the `inbound` and `both` hosts as described above.
- Outbound, `ip` trunks: the core attempts the `outbound` and `both` hosts in priority order and fails over to the next host on a 5xx or when no provisional response arrives within the 8-second budget of Route fallthrough. Host failover is core logic, since the core originates all legs.
- Outbound, `registration` trunks: every INVITE targets the registrar, the first `outbound` or `both` host, and PJSIP walks that host's SRV targets. The core does not iterate hosts, because for TCP and TLS the registration owns the connection the call should use (Flows). Failover is re-registration: PJSIP walks the SRV targets across registration retries. For providers that publish several explicit registrar hostnames without SRV, failover is manual: the admin reorders the hosts.

**Flows.** A `registration` trunk over TCP or TLS opens one connection to the registrar, and PJSIP keeps it open for the life of the registration, with keepalives.

- Inbound: the registration advertises RFC 5626 SIP Outbound (`support_outbound=yes`), so a provider that supports it sends inbound requests down that connection. A provider that does not opens its own connection to the registered Contact, which the stack's public address accepts without NAT.
- Outbound: INVITEs reuse the open connection whenever they resolve to the server it is connected to, which holds for a single SRV target or one with the highest priority. Behind several equal-weight SRV targets an INVITE may open a second connection to another server; a provider that requires the registered connection for every request is entered with one explicit registrar host, so registration and INVITEs resolve identically.
- State: which server a trunk is registered at, and over which connection, is PJSIP's (`pjsip show registrations`, transport states). The application keeps no copy, since the core originates legs as `PJSIP/<number>@<trunk>` and the endpoint resolves them.

**Signaling.** UDP, TCP or TLS; an outbound proxy is optional. `trunks.outbound_proxy` is a `sip:` or `sips:` URI (host, optional port, `;transport=` and `;lr` parameters), any other value refused with 422; it is used as a loose route, `;lr` added where missing. A trunk transport that `SIP_UDP_ENABLED` or `SIP_TCP_ENABLED` switches off (§9.1) is refused when a write sets it, on create or in an update naming the transport; a trunk configured before the switch turns `unreachable`, whatever its `qualify` or registration reports, and stays editable. A TLS trunk checks its provider's certificate while `trunks.tls_verify` is set, the default for a new trunk: the certificate must chain to a public CA and name the host dialled, else the connection is closed and the trunk turns `unreachable`. With it cleared, for a provider with a self-signed certificate, nothing is checked; the two use `transport-tls` and `transport-tls-noverify` respectively (§9.1). `trunks.srtp` encrypts the trunk's media with SDES-SRTP (`media_encryption=sdes`) like a `tls` device's (§9.3); SDES carries the keys in the SDP, so it is refused on a trunk whose transport is not `tls`.

**Codecs.** `trunks.codecs_json` is the trunk's ordered offer; NULL means the tenant default `settings.codecs_json` (§11.4). Client and trunk lists need not overlap: Asterisk transcodes between the legs of a bridged call, so a G.711-only provider never blocks an Opus client, at the cost of CPU on that call.

**Channels.** `trunks.max_channels` is the number of concurrent calls the provider sells on the trunk; NULL means unlimited. The core counts the active legs per trunk. An outbound call that would exceed the cap skips the route without an INVITE and falls through to the next matching route (Route fallthrough); when no route remains, the call fails with 486 busy and a line in the routing trace. Inbound, the provider enforces its own limit, so the counter is informational there. Channels in use per trunk are exported in `/metrics` (§7).

**Inbound numbers.** An inbound call is matched by called number alone, DID or block, most precise match first (§11.3), whatever trunk delivered it, so a provider's redundant trunk pair delivers every number over whichever account is up. The trunk that identified the call is recorded in the call's routing trace (§7). Numbers are not bound to a trunk: which provider account delivers a number is the provider's business, and a trunk is deleted or replaced without touching the numbers.

**Inbound number normalization.** A called or calling party that consists of digits with an optional leading `+` is normalized to the international form at the trunk boundary per `trunks.inbound_number_format`: `e164`, a leading `+` and digits, taken as they are, or `national`, the number as dialled in `settings.country`, read with libphonenumber and its full metadata: a number valid under that country's real number patterns, dialled with its own international prefix (`00`, `011` in the US, `0011` in Australia …) or as a national number with its trunk prefix (Germany's, Austria's, the UK's and France's leading `0`), bare where the country has none or it is optional (Italy, which keeps its `0` in the international form, Spain, Denmark, the US's ten digits). Under `e164` a number without a leading `+`, `00…` or bare international digits alike, is not guessed, and under `national` anything else, such as `42` or a German number without its `0`, is not normalized. The called party is the Request-URI's user part, unless that is no number and the `To` header's user part is: a registration trunk's provider addresses the INVITE to the contact the stack registered, whose user part is the account name, and many carry the dialled number in `To` alone, which is then normalized the same way and recorded in the routing trace (`calledFrom: to`). Anything else passes the boundary verbatim and is matched verbatim against `dids.number`: a registration trunk whose provider addresses the INVITE to the account name, `acct-4711`, and names it in `To` too, is served by a `dids` row with that string as its `number`. Everything behind the boundary — pipeline, contact lookup, `calls`, `voicemails.caller` — sees the normalized or the verbatim form, never a raw national one. Both formats assume the provider delivers a complete number; a provider that sends only the DDI digits behind a block base is not supported.

**Withheld caller.** A call whose caller number is absent or withheld (a `From` without a usable user part, or an identity suppressed under RFC 3323 privacy) carries the literal `anonymous` as its caller behind the boundary. That single value is what `reject_anonymous` acts on (§10.1, Entry), what the contact lookup skips, and what `calls.from_uri` and `voicemails.caller` store, so no consumer has to recognise the several ways SIP expresses "no number".

**Outbound routing** selects the trunk. `outbound_routes` are evaluated per call in priority order; the call is attempted over the first matching route and, when that attempt fails for a reason listed under Route fallthrough, over the next matching route, down the list. A route matches when both of its lists pass:

- callers: users and user groups, nested groups flattened (`outbound_route_users`, `outbound_route_user_groups`);
- numbers: E.164 entries, each matching exactly or as a prefix (`outbound_route_numbers`).

An empty list passes everything. A soft-deleted caller matches nobody, so a deleted department never opens its route to the rest of the company. Caller lists are about people: a leg the system dials on behalf of a DID, a menu, a ring group or a tenant rule carries no user and matches only routes without callers, while a user's own forwards and find-me legs count as that user's calls.

Creating the first trunk inserts the catch-all route, a row with no callers and no numbers over that trunk, which the admin edits or reorders like any other; kept at the bottom of the list, it is the default every other route falls through to. A call that matches no route is refused with 503 and logged at level `events`; a call whose every matching route failed ends with the last attempt's outcome: 486 when that route was skipped for its channel cap (Channels), 403 when it was skipped for CLIR (Anonymous calls), 503 otherwise. Routes reference their trunk with `RESTRICT`, so a trunk in use cannot be deleted (§5.9). A department's own trunk is a user group in a route's caller list; least-cost routing is a prefix per route.

**Route fallthrough.** An attempt over a route falls through to the next matching route when the trunk could not carry the call:

- the trunk is `unreachable` (Provisioning and status) or its channel cap is reached (Channels); the attempt is skipped without an INVITE;
- the trunk cannot present the call as resolved, a `from` trunk for a withheld number (Anonymous calls);
- every host of an `ip` trunk failed (Hosts);
- no provisional response arrived within 8 seconds of the INVITE; a working provider answers `100 Trying` at once, so this budget catches only a dead trunk without holding the caller for the 32-second SIP transaction timeout;
- a final response arrived before any alerting, other than the four named below; among them 401, 403 and 407 (credentials or the presented number refused by this provider), 404, 410, 484 and 488 (this provider cannot route the number or the offer), 408, and every 5xx and 6xx.

An attempt is final, and the call ends with that outcome, once the far end alerted (a 180 or 183) or answered, whatever follows, since the callee's phone already rang; and on the responses that state the callee's own condition: 480, 486, 600 and 603. Caller-ID and CLIR are resolved per attempt, since each route may carry its own override. Every attempt writes one line to the routing trace at level `events` naming route, trunk and cause; `calls.status` reflects the last attempt. A caller who hangs up ends the dialling: no further host, route or emergency trunk is tried.

**SIP targets.** A forward target of kind `sip` (§10.1 step 7, §11.2 `forward_targets`) names a trunk and the user part of a request URI, such as an AI agent's `proj_…` at `sip.api.openai.com`, which has no number a route could match. It bypasses `outbound_routes`: the core dials `PJSIP/<user>@trunk-<id>/sip:<host>[:<port>]` for each `outbound` or `both` host of an `ip` trunk in priority order, failing over as Hosts describes, and `PJSIP/<user>@trunk-<id>` to a `registration` trunk's registrar, so the INVITE's request URI is `sip:<user>@<host>[:<port>]` and its `To` `<sip:<user>@<host>>`, Asterisk adding no `transport` parameter to either. Everything else is a trunk leg's: the `unreachable`, channel-cap and CLIR pre-checks, whose failure ends the call as the last route's does (Outbound routing), Caller-ID and CLIR as for an external forward with no route override, the attempt's trace line with a `null` route, the channel count, the call history and QoS. A trunk that is soft-deleted, or has no outbound host, releases the call with 503 and a `sipTarget` line at level `events` naming the cause, `trunkMissing` or `noOutboundHost`, as an external forward that matches no route is refused; the target's fallback takes the call instead where it has one, as it does any attempt that fails, and its ring timeout bounds how long it rings (§10.1 step 7). The user part is 1 to 64 characters of `A-Z a-z 0-9 . _ ~ + -`, a subset of RFC 3261's `user` that needs no escaping and cannot reach into the dial string, or a template rendering one (Templates), whose substituted values have every other character `%`-escaped as RFC 3261 escapes a `user`. The target also names the custom headers its leg sends (Forwarded calls). Only an `admin` or `owner` sets one, since it sends calls to whatever host a trunk names; a `user` reads one on their own forwarding, OOO rule or opening hours as a marker, without its trunk, user part or headers (§10.3 Forward targets).

**WebSocket targets.** A forward target of kind `webSocket` (§10.1 step 7, §11.2 `forward_targets`) hands the call to a voice bot over a WebSocket, which answers it; no trunk and no route take part. It names a `wss://` URL of at most 2048 characters, or a `ws://` one for a bot on a private network, a token the bot checks riding in its query string, the protocol the bot speaks and, for `vonage`, the sample rate. The core opens the WebSocket while the caller still waits, with a 10-second handshake timeout, no redirect followed and a `wss://` certificate checked against the system's trust store. It connects only to an allowed address (§3.1 "Outbound targets"), checked as the socket connects: never loopback, link-local or the stack's own network, a private network only while `ALLOW_PRIVATE_TARGETS` allows it, and over `ws://` a private network alone; a URL naming a loopback, link-local or unspecified address literal, or `ws://` with a public one, is refused with 422 when the target is written. Past its host the URL may be a template (Templates). Once the socket is open, the core creates an ARI `externalMedia` channel (AudioSocket over TCP) streaming the call's audio, signed linear at the target's rate, between Asterisk and a TCP server the core listens with on an ephemeral port of its own address on the `internal` network, the one it reaches Asterisk from, for that one channel: the connection must open with the channel's id as its AudioSocket UUID, any other is dropped. AudioSocket rather than RTP, since an RTP `externalMedia` channel takes only the static payload types back, so 16 and 24 kHz linear from the core would be dropped; for `twilio` the core converts between μ-law and 8 kHz linear itself. That channel is the bot's leg: claimed and bridged with the caller as any answer is, so the call is answered by nobody's participation, unless it stands in for the user whose unconditional forward it is (§10.2 "Effective flag"), the `answered` trace line names the leg `webSocket` and its protocol, and the target's `record` records it as an external or SIP target's does; the leg takes no port of the RTP range, and has no QoS row, since its media only crosses the `internal` network. A socket that does not open and media that cannot be set up release the call with 503 and a `webSocket` line at level `events` naming the cause, `connectFailed`, `forbiddenAddress` (an address refused, a public one over `ws://` included) or `mediaFailed`, unless the target has a fallback, which takes the call instead (§10.1 step 7). The bot closing its socket hangs up its leg, which ends the call as the far end hanging up does; the leg ending, the caller hanging up or a transfer included, closes the socket, Twilio's `stop` sent first. After a core restart a bridge holding such a leg is torn down at once (§10.1 "Boot and restart"), since the stream died with the process. The two protocols:

- `twilio`, Twilio Media Streams as a bidirectional `<Connect><Stream>` runs it: `connected`, then `start` with `callSid` the call's own id, `accountSid` the stack's FQDN, `tracks` `["inbound"]`, `mediaFormat` μ-law at 8000 Hz mono and the metadata below as `customParameters`, then the caller's audio as `media` frames of base64 μ-law, `dtmf` for each digit the caller presses and, as the call ends, `stop`, each numbered by `sequenceNumber`. The bot sends `media` (base64 μ-law, any length), `mark`, echoed once the audio sent before it has played, and `clear`, which drops the audio not yet played and echoes the marks dropped with it. Its sample rate is always 8000.
- `vonage`, the Vonage Voice API WebSocket: `websocket:connected` with `content-type` `audio/l16;rate=<rate>` and the metadata below as its properties, then the caller's audio as binary frames of 16-bit little-endian PCM at the target's rate, 8000, 16000 or 24000 Hz, 16000 unless given, and `websocket:dtmf` with the digit and its duration. The bot sends binary PCM in the same format, `{"action":"notify","payload":…}`, answered `websocket:notify` with the payload once the audio sent before it has played, and `{"action":"clear"}`, answered `websocket:cleared`.

The metadata is every placeholder of the call (Templates, the table below) that is not empty, under its name, plus `apiUrl` (`https://<FQDN>/api/v1`), `sessionToken` (§5.2 "Session tokens"), `callerLegId` and `botLegId`, the two legs' ids in the live calls (§10.3 "Live calls"), through which the bot acts on its call: hangs up, or transfers the caller to a person. The core sends the bot's audio to Asterisk one 20 ms frame at a time, whatever pace it arrives at, and silence while the bot sends none, from the moment Asterisk connects (Asterisk 24's AudioSocket channel waits for the next message with the channel locked, so a quiet stream would stall its bridge and every ARI request touching it), queueing up to a minute of it and dropping the rest with a WARN line; the caller's audio goes to the bot as each frame arrives, dropped while the socket holds more than 1 MiB unsent. DTMF reaches the bot as the caller's channel reports it; neither protocol sends DTMF back. Only an `admin` or `owner` sets one, since it sends a call's audio to whatever URL it names; a `user` reads one on their own forwarding, OOO rule or opening hours as a marker, without its URL, which carries the token the bot checks (§10.3 Forward targets).

**Caller-ID** is decided separately from the trunk. The presented number is the first of:

1. the matching route's `caller_id_did_id`, when the route sets one;
2. the caller's own `users.caller_id_did_id`, the primary number; the API sets it when a user receives their first DID and has none, and the admin may change it afterwards;
3. the company main number (`settings.main_did_id`).

A leg the system dials without a user (Outbound routing) presents the main number unless a route overrides it. A forwarded or blind-transferred leg over a trunk with `trunks.forwarded_caller_id` set may present the original caller instead (Forwarded calls). Only a numeric DID can be presented: the operation refuses a DID whose `number` is a provider's verbatim string as `caller_id_did_id`. Number format (E.164, or national: a number of `settings.country`'s calling code as dialled within that country, any other in E.164) and the header layout are per-trunk settings, since providers differ. `trunks.caller_id_header` has three values: `from`, the presented number in `From` and no `P-Asserted-Identity`; `pai`, `From` carrying the trunk's account identity and the presented number in `P-Asserted-Identity`, which some providers require (the account identity is the trunk's `username`, so the API refuses `pai` on a trunk without one); `both`, the presented number in `From` and in `P-Asserted-Identity`. The host of a trunk leg's `From` is a `pai` trunk's `from_domain`, its first outbound host, else the stack's `FQDN` (§6.3), a host name, which Asterisk's multihomed message filter, unlike an address, never rewrites to the address the request leaves from. A `from` trunk's endpoint carries it as `from_domain`, so its OPTIONS probes name it too; a `both` trunk's leg carries it as `SIPFROMDOMAIN`, set by the core, since a `from_domain` would keep its host in a withheld call's anonymous `From`, and an anonymous host set on the leg would reach its `P-Asserted-Identity` too. A transport's `external_signaling_address` rewrites `Contact` and `Via` alone, and `From` would otherwise name the container's own address in the ports mode.

**Anonymous calls (CLIR).** Whether the presented number is shown or withheld is resolved per call from four levels; the first that is set wins:

1. the per-call prefix: `#31#` withholds, `*31#` shows (§9.3);
2. `users.clir`;
3. `trunks.clir` of the selected trunk;
4. `settings.clir`, the tenant default.

The user and trunk levels are tri-state, NULL meaning inherit. A withheld call is sent per RFC 3325: the real number travels in `P-Asserted-Identity` and `Privacy: id` asks the provider to strip it before the callee, while `From` is `"Anonymous" <sip:anonymous@anonymous.invalid>` on a `both` trunk and stays the account identity on a `pai` trunk. That needs a trunk that carries PAI, `caller_id_header` `pai` or `both`, since a `from`-only trunk has nowhere to carry the identity. The API refuses `clir = 1` on a `from` trunk, and the core skips a route whose trunk is `from`-only for a call that resolves to "withhold" (Route fallthrough), refusing the call with 403 and a line at level `events` only when no matching route remains. Emergency numbers are never anonymous, whatever any level says.

**Forwarded calls.** A trunk leg the core dials for a forward target, of kind `external` or `sip`, a ring-group member's followed forward included, carries the call's forwarding context, and so does a leg a blind transfer's onward call (a `REFER` or `calls.transfer`, §10.1) dials to an external number or forwards to, its context starting with one hop: the transferring user, `REDIRECTING` reason `deflection`, `Diversion` reason `deflection`; a forward's leg with no user, a voice bot's or a SIP target's, transfers for the party whose forward reached it, the call's newest hop, else the DID an inbound call came in on, which a menu leaves as no hop. A user's own dial, a find-me leg, an attended transfer and a click-to-dial carry none.

- `Diversion` (RFC 5806), as the trunk's `trunks.diversion` says: `off`, the default, sends none; `last` one entry, the newest hop; `all` one entry per hop, newest first, the order of RFC 5806 §4. Each forward hop of the call (§10.1 step 7) records the diverting party, a user, a ring group, a menu, or a tenant number whose own target is `external` or `sip`: a DID (dialled, entered through another's forward or reached by an inbound call), or the called number of an inbound call a block's or the tenant's fallback routes (§11.3); with the party's name, a DID's or the block's label, and a reason, as Asterisk's `REDIRECTING` reason and the `Diversion` `reason` sent for it: an OOO rule `away` (`away`), a closed schedule `time_of_day` (`time-of-day`), a user's `unconditional` rule and a member's followed forward `cfu` (`unconditional`), `busy` `cfb` (`user-busy`), `noAnswer` and a group's `unanswered` `cfnr` (`no-answer`), `offline` and a group's `unavailable` `unavailable` (`unavailable`), `dnd` `dnd` (`do-not-disturb`), a tenant number's forward `cfu` (`unconditional`). The leg's `REDIRECTING` data holds the first hop as the original party (`orig-*`), the last as the redirecting party (`from-*`, `reason`) and the number of hops (`count`), set without an indication (`,i`) before the INVITE, with a user's primary number or else their extension, a ring group's extension or else its `Diversion` number (its DID, else the tenant's main number), a menu's called number of an inbound call, a DID's number, a fallback's called number, else the tenant's main number; it feeds the header placeholders below and the call log, and nothing is sent from it: every trunk endpoint section, a trunk's username endpoint included, carries `send_diversion = no`, and `send_history_info` stays at its default `no`, since Asterisk builds `History-Info` from the same party. The core writes the header itself, as the originate variable `PJSIP_HEADER(add,Diversion)` beside the custom headers: one header field, its entries comma-separated, RFC 5806 §4's `1#` list, which RFC 3261 §7.3.1 makes equivalent to one field per entry and the one form a single originate variable can carry. An entry is `"<name>" <sip:<number>@<host>>;reason=<reason>`, without a `counter`, which counts 1 when absent (RFC 5806 §9.2.4), one per hop. The number is the diverting party's own, never an extension: a user's primary number, a ring group's DID (of the DIDs in the international form whose target is the group, the one created first), a menu's or a fallback's called number of an inbound call in the international form, a DID's own number in that form; else the tenant's main number (`settings.main_did_id`); formatted as the trunk formats a caller ID (`caller_id_format`). A hop with neither, a main DID since deleted, is left out before `last` or `all` picks. The name has its control characters stripped, `"` and `\` escaped and is cut to 64 bytes; a party without one has no display name. The host is the one chan_pjsip's own `Diversion` took, the host of the leg's `From` ("Caller-ID").
- The caller ID, as the trunk's `trunks.forwarded_caller_id` says: `own`, the default, the number the leg presents under Caller-ID; `original` and `originalPreferred` the original caller, an inbound call's caller or a blind transfer's transferee, as the leg's caller ID, so in `From`, in the trunk's `caller_id_format` and without a display name, and in one `P-Asserted-Identity` (`original`) or `P-Preferred-Identity` (`originalPreferred`) the number `own` would present, in the same format, at the host of the leg's `From`: `<sip:<number>@<host>>`, which the core writes as the originate variable `PJSIP_HEADER(add,…)` beside `Diversion`; the trunk's endpoint has neither `send_pai` nor `send_rpid`, so chan_pjsip adds no identity header of its own. The original caller is presented only when they are an inbound outside caller whose number was transmitted in the international form, and the leg sends a `Diversion`, by which the carrier recognises the forwarding; a withheld or internal caller, or a leg without a `Diversion`, presents as with `own`. The API accepts `original` and `originalPreferred` only on a trunk with `caller_id_header` `from` and `diversion` `last` or `all`, refusing with 422 a create or update that would leave such a trunk without either, as a `trunks` CHECK does (§11.2). Carriers sell this as "CLIP no screening": § 120 (2) TKG allows the caller's transmitted and displayed number as an additional, user-provided number on a forwarded call, while the network-provided identity stays the tenant's own.
- For a `sip` target alone, the target's own headers (§10.3 Forward targets, §11.2 `forward_targets`), each a name and a value template. An `external` forward and a blind transfer carry `Diversion` and the identity header above alone, under the trunk's settings, since a carrier has no use for the rest; some carriers present the original caller's number on a forwarded call only with a `Diversion` naming one of the tenant's numbers.

No other header is added.

**Templates.** A template is literal text with `{{…}}` mustaches, rendered for one call by one renderer in `packages/shared`, Handlebars with its HTML escaping off, which `api` validates a template with on write and `api` and `core` render with. A mustache names a value or calls a helper on values:

- a value is one of the call's placeholders in the table below, or a path into the answer of an HTTP request the call passed, by the request's name (§10.1 step 7 "HTTP requests"): `{{crm.data.tier}}`, `{{crm.items.0.id}}`; an after-call request also reads the call's record under `cdr` (§10.6). A value or a path that is missing renders empty, never an error; text renders as it is, a number or a boolean as its text, an object or a list empty. A placeholder wins over an HTTP request of its name, which no request can have;
- the helpers are a fixed set, each taking values or literals, nested with parentheses: `slice value start end?`, the characters from `start` up to `end` as JavaScript's `String.prototype.slice` reads them, `end` exclusive, a negative index counting from the end (`{{slice did -2}}` is the last two digits); `length value`, the number of characters; `replace value from to`, every occurrence of the literal text `from`; `stripPrefix value prefix`, the value without the prefix it starts with, else unchanged; `digits value`, only its digits. Characters are code points. There are no blocks, no partials, no regular expressions and no arithmetic: a template derives text from text, and branching is a decision's (§10.1 step 7 "Decisions").

The fields that take a template, and how each mustache's output is escaped for the field, so that a substituted value never adds syntax of its own:

| Field                                                              | Escaping of a substituted value                                                  |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| an `external` target's number, an `extension` target's extension   | none; what is rendered must be a number or an extension (§10.1 step 7)           |
| a `sip` target's user part                                         | RFC 3261 `user` escaping, `%XX` for all but `A-Z a-z 0-9 . _ ~ + -`              |
| a `webSocket` target's URL, an HTTP request's URL                  | URL-component escaping; the scheme, host and port are literal                    |
| a `sip` target's header, an HTTP request's header                  | control characters stripped                                                      |
| an HTTP request's body                                             | by its content type: JSON string escaping, form URL encoding, or control characters stripped for `text/plain` |
| a decision's `template` condition                                  | none; the rendered text is compared, not sent                                    |

A write refuses with 422 a template that does not parse, a block, partial, comment or unescaped `{{{…}}}`, an unknown helper or one with the wrong number of arguments, a top-level name that is neither a placeholder nor a live HTTP request's name (nor `cdr` in an after-call request), and literal text its field cannot hold, such as a letter in a number. Only an `admin` or `owner` writes a template into a target (§10.3 "Forward targets"): a number built from what a caller sends is a way to place calls at the tenant's cost. An HTTP request deleted or renamed later leaves the templates that read it rendering that value empty.

**Header templates.** A `sip` target's header value is a template. The core renders each header for the leg it dials: every control character (CR, LF, tab and the rest of C0, DEL and C1) is stripped from each placeholder's value, which is cut to its maximum in the table, and from each mustache's output; the value is trimmed and cut to 256 bytes; and a header whose value renders empty is omitted, which is how a withheld caller's `{{callerNumber}}` leaves its header out. Lengths are bytes of UTF-8, and a cut never splits a character. The rendered value reaches Asterisk as the originate variable `PJSIP_HEADER(add,<name>)`, which is set literally, so a `${…}` in it is sent as written and never expanded. A `sip` target written without headers gets `X-Zamfono-Caller: {{callerNumber}}` and `X-Zamfono-Did: {{did}}`. The hops are the call's forward hops above, first to last. The maxima apply to a SIP header alone; every other field takes a placeholder's value whole.

| Placeholder            | Max bytes | Value                                                                                                                        |
| ---------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `callerNumber`         | 32        | the original caller, an inbound caller's in the international form and an internal caller's extension; empty for `anonymous` |
| `callerName`           | 64        | the phone book's name for the caller (§10.2 Phone book), else an internal caller's user name, else empty                     |
| `did`                  | 16        | the called number of an inbound call in the international form; empty for an internal call and a verbatim one                |
| `calledExtension`      | 16        | the extension of the user or ring group the call was for: the diverting party of the first hop from a user or group; empty for a group without one |
| `calledName`           | 64        | that user's or ring group's name                                                                                             |
| `forwardedByExtension` | 16        | the extension of the last hop's diverting user or ring group; empty for a menu, a number or a group without one              |
| `forwardedByName`      | 64        | the name of the last hop's diverting party, a DID's or block's label                                                         |
| `forwardReason`        | 13        | the last hop's reason: `outOfOffice`, `closed`, `unconditional`, `busy`, `noAnswer`, `unavailable` or `dnd`                  |
| `hopCount`             | 2         | the number of hops, the `REDIRECTING` count                                                                                  |
| `callId`               | 36        | the call's id (`calls.id`)                                                                                                   |
| `direction`            | 8         | `inbound` or `internal`                                                                                                      |
| `language`             | 2         | the tenant's language (`settings.language`)                                                                                  |
| `startedAt`            | 24        | when the call started, ISO 8601 in UTC                                                                                       |

A placeholder that names a hop is empty without one, and `hopCount` is `0`. The reasons are the hop's `REDIRECTING` reasons in the wire's camelCase: `away` is `outOfOffice`, `time_of_day` `closed`, `cfu` `unconditional`, `cfb` `busy`, `cfnr` `noAnswer`, and `unavailable` and `dnd` keep their names.

**Provisioning and status.** Trunk changes regenerate `pjsip_trunks.conf` through the same mechanism as the endpoint generation (§9.1, §9.3) and trigger a PJSIP reload. Trunk status, `registered`, `unreachable`, `unmonitored` or `unknown`, is live state the core holds in memory and resyncs at boot. For `ip` trunks it is the `qualify` reachability of the first host, carried by the ARI `ContactStatusChange` events: Asterisk OPTIONS-probes that host's contact every 60 seconds while `trunks.qualify` is set, the default. An endpoint that answers no OPTIONS would stay `unreachable` although it takes calls, so the admin clears `qualify` for it: its AOR gets `qualify_frequency = 0`, Asterisk probes nothing and reports the contact `NonQualified`, and the core reports the trunk `unmonitored` whatever the contact says, from boot and from the config change that clears it; one whose `qualify` is set again is `unknown` until its first probe answers. No pre-check skips an `unmonitored` trunk, as none skips an `unknown` one, so it fails over on real call failures alone (Hosts, Route fallthrough, Emergency trunks). `qualify` is accepted and ignored on a `registration` trunk, like `tls_verify` on a trunk that is not `tls`. For `registration` trunks it is the registration outcome, which ARI does not carry: the core reads it at boot with the AMI action `PJSIPShowRegistrationsOutbound` and follows it through AMI `Registry` events, whose `Username` and `Domain` are the registration's client URI, `sip:<username>@<registrar host>`, and server URI, `sip:<registrar host>[:<port>]`, as `pjsip_trunks.conf` carries them; `Registered` maps to `registered`, and `Rejected`, `Failed` and `Unregistered` to `unreachable`. Asterisk raises a `Registry` event for every REGISTER it gets an answer to, a refresh that keeps the trunk `registered` included, and the core keeps the time of the last `Registered` one as the trunk's `registeredAt`, so a registration after an Asterisk restart shows although `statusChangedAt` does not move. `registeredAt` is `null` for an `ip` trunk, and for a `registration` trunk until the core sees a REGISTER succeed after its AMI connection opened: one that succeeded while the core was not connected raised an event nobody read. `trunks.reregister` has Asterisk register a `registration` trunk afresh, with the AMI action `PJSIPRegister` on the trunk's registration: Asterisk unregisters it first, a REGISTER with `Expires: 0` during which the trunk reads `unreachable`, then registers it over a fresh transaction and reschedules its refreshes. The operation answers once Asterisk has queued both, and `status` and `registeredAt` show the outcome. The core does the same for every `registration` trunk over TCP or TLS once for each Asterisk start, the ARI `startup_time` it reports as `asteriskStartedAt` (§10.4 "After a restart"), as soon as both its ARI and its AMI connection are up: a new Asterisk does not reliably register again over a connection that died with the one before. A failure is logged and not retried for that start, Asterisk's own retries going on. The start handled last lives in the core's memory, so a reconnect to the same Asterisk sends nothing, and a restart of the core against it registers those trunks once more. Which server a registration is with stays PJSIP's (Flows): AMI names only the configured server URI. `api` merges `status`, `statusChangedAt` and `registeredAt` into `GET /trunks` responses at read time from the core's internal API, answering `unknown` while the core is unreachable, and relays the core's `trunk.status` event on `/events`; the `/metrics` gauge comes from the same source, 1 for `registered` and 0 otherwise, with no line for an `unmonitored` trunk, of which nothing is measured. Nothing about it is stored (§10.1). Per-host reachability is post-MVP.

**Trunk order.** `trunks.priority` (1 = first) is the tenant's trunk order: the order of `GET /trunks`, rewritten as a whole by `PUT /trunks/order`. A new trunk appends. Emergency calls (§10.1) try the emergency trunks in this order; nothing else consumes it in the MVP.

**Emergency trunks.** `trunks.emergency` states that the provider carries emergency calls to the emergency service of the company's registered address, which a provider in another country does not. It is required on `POST /trunks`, so every trunk carries the admin's explicit choice. While no trunk has it set, emergency calls fail (§10.1): a write that leaves the tenant in that state returns the warning `no emergency trunk; emergency calls will fail` and `/healthz`'s check `trunks:emergency` fails.

**Cross-trunk failover** is route fallthrough for ordinary calls, so a second trunk carries them exactly when a matching route names it, and the trunk order (§10.1) for emergency calls. A call whose route list ends in 503, its last route failed, hears the announcement for a failed call, `please-try-call-later`, in the tenant's language; one refused with 486 for a channel cap or 403 for CLIR hears that code's own signal. The call is then released.

## 10. Node.js Application

Two long-running processes plus the one-shot migration container — a monorepo with two application packages, a shared library and the `db` package, npm workspaces of the root that one install and one lockfile cover:

```
packages/
├── core/                # container 1: ARI call handling
│   └── src/
│       ├── main.ts      # boot: env, openDb, ARI and AMI connect, internal server; stops on SIGTERM
│       ├── ari/         # thin ARI client (WebSocket events + REST)
│       ├── ami/         # AMI client for outbound registration state (§9.4) and the security events (§5.6)
│       ├── routing/     # pure decision functions: schedules, entry, user step, ring groups, menus, dialed strings, trunks; no ARI, no database
│       ├── calls/       # the Call aggregate and the ARI-driven flows: pipeline, inbound, outbound, ring groups, menus, voicemail, features, recording, actions, transfers, resync
│       ├── presence.ts  # registrations + call state → device state (BLF), presence_log, events
│       ├── cdr.ts       # call history writer
│       ├── hep.ts       # HEP listener for the SIP messages and RTCP reports Asterisk mirrors (§7); off when HEP_ENABLED=false
│       ├── callLog.ts   # capped per-call log buffer (§7)
│       ├── sweep.ts     # sweep emitting OOO and opening-hours transitions as they happen (§10.2)
│       ├── sipBan/      # count of failed SIP attempts per source address and protocol, its exemptions, reports to `api` (§5.6)
│       ├── internal/    # internal HTTP+WS server for `api` (actions, state, events, reload)
│       └── testing/     # test doubles, outside the build: the in-process ARI and AMI fakes (`ari/`, `ami/`) and test rigs
├── api/                 # container 2: SvelteKit (adapter-node) — operations, REST, OAuth, MCP, /events
│   ├── static/              # the logo and favicons, served as they are (§10.3 "Icons")
│   └── src/
│       ├── server.ts            # entry: http server, CORS of the public endpoints (§10.3), SvelteKit handler, /events WS; stops on SIGTERM
│       ├── hooks.server.ts      # init: first-boot seed and every background job (lib/server/jobs/background.ts); token → actor resolution, rate limits (§5)
│       ├── lib/server/          # `#lib/server`: everything the browser must never receive, which SvelteKit refuses to bundle for it
│       │   ├── ops/             # operations layer (§10.3): registry and runner, then one directory per area
│       │   │   ├── users/       #   one module per operation (list.ts, create.ts, update.ts, …); index.ts registers the area
│       │   │   └── …/
│       │   ├── rest.ts          # REST route table (method + path pattern → operation), OpenAPI generation
│       │   ├── mcp.ts           # MCP server (§10.5) — tools derived from operation schemas
│       │   ├── events.ts        # /events fan-out (subscribed to core's internal WS)
│       │   ├── auth/            # OAuth server, tokens, SSO (§5.2)
│       │   ├── pjsip/           # pjsip_users.conf + pjsip_trunks.conf + hints + musiconhold renderer
│       │   ├── audio/           # upload, transcode (ffmpeg), prompt management
│       │   ├── mail/            # templates, relay, sending (§10.2 "Mail")
│       │   ├── provisioning/    # the Ringotel provider (§10.4)
│       │   └── jobs/            # purge, retention, backups, certificate sync, key rotation, Ringotel re-registration (§5.9, §6.4, §6.5, §10.4)
│       ├── lib/i18n/            # the authentication pages' dictionaries (§5.2), which their browser code shares
│       └── routes/
│           ├── api/v1/[...path]/+server.ts   # REST catch-all → lib/server/rest.ts
│           ├── oauth/, .well-known/          # authorization server + login/consent page (§5)
│           ├── mcp/+server.ts                # Streamable HTTP endpoint (§10.5)
│           └── internal/mail, healthz, readyz, metrics
└── shared/              # db access (Kysely + better-sqlite3), generated row types, wire contracts, time and opening-hours math, the background jobs' repeat schedule, MWI mailbox keys, the Asterisk object names `api` renders and `core` addresses
db/                      # container 3, one-shot: the migrate entry point and migrations (§6.3 "Migrations"); its image is images/migrate/Dockerfile
├── migrate.ts           # applies migrations/ to the file DB_FILE names
├── config.ts            # kysely-ctl's, for creating a migration
└── migrations/
```

Two processes run for the life of the stack; `migrate` is a third container that runs to completion before them.

### 10.1 Core (ARI) — call handling model

**Boot and restart.** On boot the core connects to the ARI WebSocket, registers the Stasis application `zamfono` and resyncs its state. After a crash, live calls keep their media flowing in their Asterisk bridges; an orderly stop ends them first (§3.1 "Independence"). The restarted core adopts the orphaned channels only for cleanup: it marks their `calls` rows `interrupted`, hangs up the bridges when a party leaves, hangs up parked calls whose parker it no longer knows, the bridges holding a voice bot's media leg (§9.4 "WebSocket targets") and every channel in no bridge (a held party, a menu caller, a voicemail depositor), turns every ring-group and parking-slot lamp to `NOT_INUSE`, and deletes voicemail files without a `voicemails` row. When the ARI connection reopens under a running core (Asterisk restarted, or only the WebSocket dropped), the core ends each channel of its calls, parking slots and trunks that Asterisk no longer holds as if its `ChannelDestroyed` had arrived, a call left with none of its channels as `interrupted`; behind an Asterisk that started anew it also turns the lamps to `NOT_INUSE` as at boot. Live state is not reconstructed, so transfer and recording control for those calls is lost. That is accepted for the MVP.

**Call aggregate.** Every call is a Call aggregate in memory: caller channel, callee channels, bridge, timers, routing cursor. SQLite holds only durable outcomes — history, voicemail, recordings, presence transitions — never live state.

**Routing pipeline.** Every call that targets a user or a ring group runs the same pipeline, whether it arrives inbound from a trunk, internally from a colleague, or re-enters through a forward.

1. **Entry.** Resolve the target and screen the caller:
   - a caller on the tenant blocklist (`blocked_numbers`, a number or every number under a prefix, §11.2) is released with 603 and recorded as `blocked` in the history;
   - for an inbound call, the DID resolves to its forward target (`dids.target_id`), or a number without a `dids` row to the block or tenant fallback (§11.3), which Forward targets applies: a user or ring group enters the pipeline without counting a hop, a menu plays, a mailbox or a `hangup` target ends the pipeline, an external number or a SIP target dials out, and a decision, an `extension` target or an HTTP request leads to one of these;
   - for an internal call, the dialed extension is the target;
   - a withheld caller number is then checked against the target user's `reject_anonymous` (NULL = `settings.reject_anonymous`), or against the tenant default for a ring group or menu target; a rejected caller goes to the target's mailbox when it has one enabled, else 603;
   - a forward to a user or ring group re-enters here with the hop counter increased (Forward targets).
2. **Out of office.** Take the in-effect `ooo_rules` row for the target (user, ring-group or menu scope), else the tenant-wide one. If one exists, apply its forward target (§11, `forward_targets`), a forward hop of reason `away` (§9.4 Forwarded calls), and end. This step runs for internal calls too: an OOO rule states that the person or group is absent, and a colleague reaches their mailbox like any other caller. Each scope's OOO rule and opening hours, the tenant's included, are evaluated at most once per call, so a rule whose target leads back into its own scope is not applied twice.
3. **Opening hours.** Inbound calls only, forwarded ones included; internal calls skip this step, forwarded or not, since hours describe when the company is reachable from outside. Take the target's `opening_hours` schedule, else the tenant-wide one. If the tenant clock (`settings.timezone`) falls outside every open interval, apply the schedule's closed target, a forward hop of reason `time_of_day`, and end.
4. **Target user.** Conditions in this order:
   - an `unconditional` rule: apply its target, end;
   - DND: apply the `dnd` rule;
   - no registered device and no find-me entry: apply the `offline` rule;
   - otherwise ring all registered devices in parallel; a user already in a call is still rung on their other devices, as call waiting;
   - find-me legs (`users.find_me_json`) ring alongside: each entry is an outbound leg to an external number through the normal outbound resolution, started `delayS` seconds after ringing begins, so delay 0 rings with the devices and later delays stage the search. An entry that is one of the tenant's own DIDs is refused with 422 when the list is saved, the user behind it added instead, and is never rung. The external party who answers hears a short prompt and presses `1` to accept; a leg not accepted within 5 s is dropped, which keeps a mobile carrier's mailbox from taking the call. Find-me applies to direct calls only; a ring group rings a member's devices;
   - the first accepted answer wins and every other leg is hung up as answered elsewhere, its CANCEL carrying RFC 3326's `Reason: SIP;cause=200;text="Call completed elsewhere"`, so the phone logs no missed call; so is every still-ringing leg of a ring group's win and of a pickup. If every device answers 486 or 600, apply the `busy` rule. If nobody answers within `users.ring_timeout_s`, counted from the start, or every leg has ended without an answer before that, apply the `noAnswer` rule.

   Every rule applied is a forward hop of its condition (§9.4 Forwarded calls). An absent rule resolves to an implicit default: the user's own mailbox when `mailbox_enabled`, otherwise a rejection — 486 busy for `dnd` and `busy`, 480 temporarily unavailable for `noAnswer` and `offline`. An absent `offline` rule falls to the `noAnswer` rule before the default.
5. **Target ring group.** Expand the members: users and user groups, nested user groups flattened and deduplicated. Then decide who is ringable:
   - members who are DND, offline or under an in-effect OOO rule are skipped;
   - members already in a call are skipped while the group's `skip_busy` is set (the default); with it cleared they are rung on their other devices as call waiting;
   - a member's `unconditional` forward to an external number, a SIP target or a user with a registered device is followed, and that target is rung as the member's leg, a SIP target over its trunk as step 7 dials it, with the member's forward as its last hop (§9.4 Forwarded calls), for the target's ring timeout at most, a leg that does not work dropping out without its fallback (step 7); a forward to a user with no registered device rings nothing, a forward to a decision or an `extension` target is resolved, member by member, to the target it picks or leads to (step 7 "Decisions", "Templates"), a decision met again or a template that renders no usable value skipping the member as one past the hop limit, and a forward to a mailbox, a menu, a ring group, a WebSocket target, an HTTP request or `hangup` skips the member, and a followed forward's announcement (step 7) is not played, so a group never drops its caller into one member's voicemail or hands it to a bot.

   If no member is ringable, the `unavailable` rule fires immediately without ringing (absent that rule, the `unanswered` rule). Otherwise the group greeting plays to the caller, if configured, and the strategy runs:
   - `simultaneous` rings everyone for `ring_timeout_s`;
   - `sequential` and `random` (sequential over a shuffled order) ring one member at a time for `ring_timeout_s` each, capped by `ring_total_s`;
   - with `allow_reject` (the default), a member's SIP decline stops ringing all their devices; sequential moves on, and if everyone declined the fallback fires early. With it cleared, a decline is ignored and the member keeps ringing until the timeout, for groups where nobody may opt out of a call;
   - `calls.decline` (§10.3) declines a user's own ringing legs as their phones' SIP 603 would, here and in step 4 alike;
   - the fallback is the group's `unanswered` forward rule, of any target kind, a forward hop like a user's rule. Absent that rule, the implicit default mirrors the user's: the group's own mailbox when `mailbox_enabled`, otherwise 480 temporarily unavailable.
6. **Target menu.** Play the menu's greeting and collect DTMF:
   - keys are collected while the string typed so far is a prefix of a longer mapped string; the string resolves as soon as it matches a mapping that no longer string extends, or when 2 s pass without a further key, so a single-digit menu never waits;
   - a matched string applies its forward target (Forward targets, without counting a hop); an unmatched string that is a live user, ring-group, decision or menu extension routes to it when the menu's `allow_extension_dialing` is set, parking slots excluded;
   - a matched string, or one routed to an extension, clears the decisions met so far (step 7 "Loops"), so a caller navigates back through a decision by key press without bound;
   - silence for `menus.timeout_s` or an unmatched string replays the greeting after the language default prompt; after `menus.max_attempts` the menu's `fallback_target_id` applies;
   - menus reached without a key in between, through fallbacks or OOO and closed targets that are menus, count toward the same attempts limit, so two menus falling back to each other end in a hangup with a trace line.

   Nothing about a menu is recorded; the routing trace lists the path pressed.
7. **Forward targets.** A decision target is resolved first, to the target its conditions pick, which is then applied as if the rule had named it (Decisions below); an `extension` target likewise, to the target its extension leads to, and a target's templated fields are rendered for the call there (Templates below). An HTTP request target sends its request and applies the request's target, or its error target (HTTP requests below). A target of kind user, ring group or menu re-enters at Entry; a user or group target increases the hop counter, a menu does not, and neither does a DID's own target, since that is the call's first hop. An external number is dialed through `outbound_routes` (§9.4), as the forwarding user's call, or without a caller when a DID, menu, ring group or tenant rule forwards. An external number that is one of the tenant's own DIDs never leaves through a trunk (Outbound step 5): its DID's target is entered instead, counting a hop whatever its kind, a ring-group member's forward to one is followed to that target (step 5), through DIDs forwarding to each other to the last one's, each a hop, and a member whose chain passes the hop limit is not rung, and a find-me entry naming one is never rung (step 4). A SIP target is dialed over its own trunk, bypassing `outbound_routes` (§9.4 SIP targets), under the same caller rule, and like an external number neither counts a hop nor re-enters. A WebSocket target hands the call to its bot (§9.4 WebSocket targets), and neither counts a hop nor re-enters either. An OOO rule, a closed schedule, a user's rule and a group's rule are forward hops, recorded for the forwarded leg's `Diversion` (§9.4 Forwarded calls); a DID's, block's or tenant fallback's own target and a menu's option or fallback are not. Mailbox and `hangup` targets end the pipeline. Past `settings.max_forward_hops` hops (§11.4, 3 unless set) the call goes to the last target's mailbox, or is released with 480 if it has none; this bounds every loop through a user, a ring group or an own DID, a fallback's included; one through decisions alone is bounded as Loops below has it.

   **Announcement and hangup.** A target of any kind may name an announcement, an audio asset of kind `announcement`. It plays to the caller as the target is applied, once the hop limit let the call through and before anything the target itself does or checks: the caller is answered first, since there is no early media, and the call goes on to the target once the audio has played to its end, or ends there when the caller hangs up meanwhile. The answer is the caller's leg's alone: it sets no `answered_at` and is nobody's participation, the target decides how the call ends, and a target that then refuses the call hangs up a caller already answered. A fallback's announcement plays when the call falls back to it, and an own DID's target's when the call enters it. No announcement plays for a ring-group member's followed forward (step 5), a three-way call's added leg (§10.2 "Three-way calls") or a call with no caller channel. A `hangup` target ends the call: after its announcement as `answered`, the announcement having answered it, and without one released with 480 as `missed`, as an absent rule without a mailbox ends it (step 4).

   **Fallback and ring timeout.** An external, SIP, WebSocket or `extension` target may name a `fallback`, any target, itself with a fallback of its own, to any depth. When the target does not work, the call goes to its fallback as if the rule had named that one: a user or ring group counts a hop and re-enters, a mailbox or `hangup` ends the pipeline, an external or SIP fallback is dialled as the same forwarding user's call, standing in for them as the target would have, and recorded as its own `record` says (§10.2 "Effective flag"). Falling back is no forward hop of its own: the hop that reached the target stays the last, and its `Diversion` is the one the fallback's leg sends. A target does not work when its attempt ends without an answer for any reason but the caller hanging up: for an external number, no matching route, every matching route failed (Route fallthrough, §9.4), any final response from 300 to 699, busy included, or its ring timeout; for a SIP target, `trunkMissing`, `noOutboundHost`, the trunk's pre-checks, every host failed, any such final response, or its ring timeout; for a WebSocket target, `connectFailed`, `forbiddenAddress` or `mediaFailed`; for any of them and for an `extension` target, `templateInvalid`, a template that rendered no value of its field (Templates below). A bot that closes its socket once it answered hangs up as any far end does. The call trace notes the fallback taken, at level `events`, as `fallback` with the kind it falls back from, the cause (the far end's final status, else what kept the target from answering) and the kind it goes to. Without a fallback the call ends as before: 503 for an unusable SIP target or a bot that cannot be reached, the route outcome of Outbound routing for a dial, 480 once the ring timeout ran out or for a template that rendered no usable value. An external or SIP target's `ringTimeoutS` (1 to 86400, `null` for none, the far end deciding as before) bounds how long it rings, counted from the start of its attempt across every route and host it is tried on: when it runs out, the attempt is cancelled and the call goes to the fallback. An external number that is one of the tenant's own DIDs enters that DID's target instead and neither its fallback nor its ring timeout apply. A ring-group member's followed forward (step 5) rings for its target's ring timeout at most and never follows its fallback, and nor does a three-way call's added leg (§10.2 "Three-way calls"): such a leg that does not work just ends.

   **Decisions.** A decision (`decisions`, §11.2) picks one of several targets: an ordered list of cases, each a list of conditions (`when`) and a target, and a default target. The first case whose conditions all match is taken, else the default; every condition reads only the time, the party on the caller channel, the status of the users it names and the call's template values, is instant and has no side effect, and its result depends on nothing else, not how the call reached the decision nor what its target will do. Wherever a target is applied, the decision is resolved in one place, in this order:
   1. the loop check (Loops below);
   2. the decision is evaluated, and a decision it picks likewise, each evaluation a trace line at level `events` naming the decision and the case taken (`decisionCase`, from 0) or `default` (§7);
   3. the target it resolves to is applied exactly as if the rule had named it: the hop limit checks that target's kind, then the decision target's own announcement plays, each nested decision's, and the resolved target's, in that order, then its hop and its `Diversion` entry are recorded and its kind runs. So no announcement plays for a call the hop limit sends to a mailbox or 480, and a DID whose target is a decision forwarding to an external number keeps the DID's `Diversion` entry, as the same DID forwarding there directly has it.

   The contexts that only resolve and never play (a ring-group member's followed forward, step 5; `*5`, a consultation and an added party, §10.2 "Three-way calls"; the dry run, §10.3 "Decisions") resolve with steps 1 to 3 and no announcement, each chain with a loop set of its own, an own DID it passes through counting a hop and clearing the set. A loop there, or a template that renders no usable value, means the member is not rung, or the party is refused with 480 as past the hop limit; the call goes on. None of them sends an HTTP request: a chain that reaches one ends there, the member skipped and the party refused as for a menu. OOO and opening hours stay as they are and apply behind a decision where they are set, so they can override its outcome, the tenant's included: a decision sending a call to a group at 18:00 because its own schedule says open until 20:00 reaches the tenant's closed target when the tenant closes at 17:00 and the group has no schedule of its own. A decision describes where a number goes, hours and OOO when a person or group is reachable.

   **Conditions.** Each condition is typed by `type`; a case takes one or more, which must all match. Every condition applies to internal and external callers alike, unlike opening hours (step 3).
   - `schedule`, `intervals`: weekly intervals in the opening-hours shape (`weekday`, `opens`, `closes`, none across midnight), matched in the tenant time zone with DST edges as opening hours treat them;
   - `dates`, `ranges`: date ranges `{ from, to }`, both ends inclusive, in the tenant time zone, either one-off (`YYYY-MM-DD`, `from` no later than `to`) or yearly (`MM-DD`, which may wrap the year end, `12-24` to `01-06`; `02-29` matches in leap years only); a range mixing the forms, or naming a day no calendar has, is refused with 422;
   - `caller`, `number`, `isPrefix`: a caller who is none of the tenant's users, whose number (`calls.from`) equals `number` (E.164), or begins with it with `isPrefix`, matched as the blocklist matches (step 1); `number` `null` matches a withheld caller, and needs `isPrefix` false;
   - `callerUser`, `userId`: one of the tenant's users is the party on the caller channel, the one `userId` names where it is not `null`;
   - `presence`, `userId`, `status`: the user's effective status is one of `status`, the first that applies of `away` (the user's own OOO rule is in effect), `closed` (outside the user's own opening hours, whoever calls) and the presence core publishes (§10.2 "Presence and BLF": `busy`, any call state but idle, ringing included, `dnd`, `offline`, no registered device, and `available`), so a decision and `/events` never disagree on the latter; the tenant's OOO and hours are the tenant's and do not count. `offline` ignores find-me entries, which the user step rings anyway (step 4);
   - `template`, `template`, `equals`: the template (§9.4 "Templates") renders for the call exactly the text `equals`, compared case-sensitively and whole. There is no other operator: a prefix, a suffix, a length or a part comes from the helpers, and several values from `any`, so a decision stays a list of conditions and no expression language. It serves several numbers with one decision (`{{slice did -2}}`) and routes on an HTTP request's answer (`{{crm.data.tier}}`); a value that is missing renders empty and equals only `""`;
   - `any` and `all`, `conditions`, one or more, and `not`, `condition`, combine them, nesting at most 32 levels deep, a bound that only keeps validation and evaluation off the stack's limit.

   Time conditions read the time of the evaluation. The caller is the party on the caller channel, not the call's direction: the user that channel is (`presentCallerUserId`), else its number. A customer whom a user blind-transfers to a decision is the onward call's caller, matched by `caller`; `*5`, a consultation and an added party resolve for the user who dials them, matched by `callerUser`, an added party or a consultation over the API for the user on the channel the action goes through, else by `caller` on the running call's number. A decision reached after an attended transfer reads the number the call kept, the transferrer's extension (§10.1 "Transfers and pickup").

   **Templates.** An `external` target's number, a `sip` target's user part and headers and a `webSocket` target's URL may be templates, and a target of kind `extension` is one: its template renders an extension, and the call goes where that extension leads, a user, a ring group, a menu or a decision, exactly as if the rule had named that target, a user or ring group counting a hop; a parking slot and an extension nobody owns lead nowhere. It keeps "stays internal" a kind of its own: an `external` target takes no extension and leaves through `outbound_routes` like any number, which stay the one place that says who may call where. A target's templates are rendered where its decisions are resolved, with the call's values at that moment (§9.4 "Templates"): the placeholders after the forward hops taken so far, and the answers of the HTTP requests the call passed. What a template rendered is checked: a number must be E.164, an extension the digits of a live extension, a user part 1 to 64 characters of its set and its escapes, a URL a `ws(s)://` URL of at most 2048 characters. A value that is none counts as the target not working: the call goes to the target's fallback, else it is released with 480 as `missed`, with a trace line `templateInvalid` at level `events` naming the target's kind, the field and the rendered value. Nothing of this is checked on write beyond the template itself, since the values are the call's.

   **HTTP requests.** An HTTP request (`http_requests`, §11.2) asks an outside system while the call waits, and the call goes on by the answer. It is no condition, since it is slow, can fail and produces data, but a node of its own: a request (§10.6 "HTTP requests"), a timeout, a target and an error target. Applied as a target, in this order: its announcement, if any, as for every target; the loop check (Loops below); then the request is sent, once, while the caller is indicated ringing and is not answered for it. A `2xx` answer whose body is JSON of at most 64 KiB, the limit of a client metadata document (§5.2), is kept on the call, in memory only, under the request's name, where the templates of everything the call meets afterwards read it; the call then goes to the request's target. Any other outcome sends it to the error target with nothing kept: a status that is not 2xx, a body that is no JSON or too large, the timeout (`timeout_s`, 5 unless set), a failed connection, a refused address (§3.1 "Outbound targets"), a URL template that rendered no URL, or secrets `api` could not hand over. There is no retry, since the caller waits. Either target is applied as a fallback is: no forward hop of its own, the same forwarding user. The trace line `httpRequest`, at level `events`, carries the request's id, the method, the URL without its query, which can carry a token, the status or the class of error and the duration, and never a header or a body. The request counts no hop. The dry run and the contexts that only resolve send none.

   **Loops.** A call keeps the set of decisions evaluated and HTTP requests sent since the last clearing event; one met again in that set ends the call as at the hop limit (the last target's mailbox, else 480), with a trace line `decisionLoop` naming it. The set is cleared when the hop counter rises (a user or ring group entered through a forward, an own DID entered), when an OOO rule, a closed schedule, a user's rule or a group's rule forwards, whatever its target's kind, and when a menu key matches an option or an extension (step 6). Nothing else clears it, so decisions and HTTP requests leading to each other, a menu's fallback leading back, and a way back through an external, SIP or WebSocket target stay bounded by it, while a loop through users, groups or own DIDs runs to the hop limit, as without the decision; each scope's OOO and hours run at most once per call (step 2). Nothing is checked on write.

**Outbound.** The dialed string is resolved in this order:

1. a feature code (§9.3); the CLIR prefixes are stripped and remembered, and resolution continues with the remaining digits; `*97<ext>` ends the pipeline in that extension's mailbox, like a DID whose target is a mailbox;
2. an emergency number (Emergency calls), always external and never a valid extension; the list lives in `settings.emergency_numbers_json`, seeded per country at first boot (DE: 112, 110; `112` alone for a country without a shipped list, §6.3) and owner-editable. The two are kept disjoint from both sides: assigning an extension that the list holds is refused with 422, and so is adopting an emergency number that a live extension holds;
3. an internal extension: one owned by a user or ring group enters the pipeline at Entry, one owned by a decision or a menu is entered as its target, without a caller and without a hop, as a menu option is (step 7); a parking slot retrieves the call parked there, or plays a short error tone when the slot is empty; a digit string of extension length or shorter that no row owns is refused with 404;
4. anything longer than an extension is normalized to E.164 with the rules of `inbound_number_format = 'national'` (§9.4): a leading `+` is international, anything else is read as dialled in `settings.country`, and digits that are no valid number dialled that way are refused with 484 address incomplete. The following steps, route patterns and the call history see only the E.164 form;
5. a `dids` row: the company's own numbers are routed to their target internally and never leave through a trunk;
6. otherwise an external number. Every authenticated user may dial any external number. The core selects trunk and caller-ID through `outbound_routes` (§9.4), originates the second leg (with host failover for `ip` trunks, over the registrar's flow for `registration` trunks), falls through to the next matching route when the trunk could not carry the call (§9.4, Route fallthrough), and bridges. While an attempt is out, the caller's channel indicates ringing from the far end's first alert, and a far end answering 183 is bridged with the caller at once, so its early media reaches them; an emergency call and an external or SIP forward target are dialled the same way.

**Emergency calls** bypass outbound routing: no route, caller list, CLIR level or channel cap applies. They try the tenant's emergency trunks, those with `trunks.emergency` set, in `trunks.priority` order (§9.4, "Trunk order"), skipping `unreachable` ones and failing over to the next on timeout or error, and fail with 503 and an `ERROR` log line only while no live emergency trunk exists. A trunk without the flag never carries one, since a provider outside the company's country cannot route its emergency numbers to the company's local emergency centre: a US trunk has no use for `112`, and a German number has no E911 record. They present the caller's own number, never anonymous, and their routing trace is kept at level `events` whatever the tenant default. They reach the emergency service responsible for the address the provider has registered for the presented number, which is the company's address: a softphone in a home office dialling 112 is answered by the office's local emergency centre. The admin guide carries this warning for remote workers. The one exception is the Ringotel mobile app: it receives the tenant's emergency numbers in its branch profile (§10.4) and dials them through the phone's own cellular dialer, which reaches the emergency service where the person is, with the phone's own location (AML), without data or the PBX; such a call bypasses Zamfono entirely, so it has no history entry, uses no emergency trunk and leaves no trace. A change to the emergency numbers is stored and in force on the PBX once `PATCH /settings` commits, whether or not Ringotel is reachable; it reaches the apps' profile afterwards, and a push Ringotel refuses is kept pending and sent again (§10.4 "Tenant profile push"), so an outage never loses it. Ringotel's desktop apps and every other device dial emergency numbers through the PBX as above.

Timers, the hop counter and busy handling live entirely in the core.

**Transfers and pickup.** The softphone sends SIP `REFER`; Asterisk executes it and the core follows the ARI events.

- Blind transfer: `BridgeBlindTransfer` closes the transferrer's participation. Asterisk swaps a Local channel pair in for the transferrer (the event's `replace_channel`) and sends the pair's other half into `from-users`, where it enters Stasis as a new StasisStart, which the core routes through the pipeline as a new `calls` row with `parent_call_id` set to the original call. The Local pair links the two and stands in for the transferee's line: either end hanging up ends the other. A transfer to an external number is routed as the transferrer's call (§9.4). A `REFER` from the trunk side re-enters `from-trunk` instead, as an inbound call to the number it names, without `parent_call_id`.
- Attended transfer: `BridgeAttendedTransfer` merges the two bridges or, where Asterisk cannot merge two bridges the core controls, links them through a Local channel pair swapped in for the transferrer's two channels; the core then moves the transferee into the consultation's bridge and ends the pair, so the conversation is one bridge of two parties again. The core closes the transferrer's participations in both calls; the consultation call continues as the conversation and receives `parent_call_id` set to the original call.
- Over the API (§10.3 "Live calls"), `calls.transfer` with a target is the blind transfer. Its `legId` names the leg that moves to the target, which lets an admin who is not in the call transfer it: the other side is released as the transferrer is, so a call a DID forwards to a SIP target, with no user in it, is transferred like any other. `calls.consult` puts the other party on hold in the core (§10.2 "Hold music") and dials the target from the actor as a three-way call's added leg (§10.2 "Three-way calls"), in the bridge the actor is in; `calls.transfer` with `toCallId` then joins the held party to the consultation in the actor's place, with the same rows, `parent_call_id`, trace and recording rule as the attended transfer above. The consulted party leaving, or the consultation being hung up, leaves the actor with the party still held, to resume; the actor's own channel leaving ends both.
- Each row keeps its own `answered_by_user_id`. Recordings follow the participation rule (§10.2) per row. History renders the chain through `parent_call_id`.
- Pickup: `*8<ext>` (§9.3) finds the ringing call for that extension, answers the picker's channel into its bridge and stops the original ring. The `calls` row records the picker as `answered_by_user_id`.
- Voicemail: `POST /calls/{id}/transfer` with `voicemail: true` transfers the other party to `*97<target>`, the mailbox of the user or ring group owning that extension, without ringing (§9.3); an extension nobody owns is refused with 422.

### 10.2 Feature implementation notes

**Auto-attendant menus.** A menu (`menus`, §11.2) is a greeting plus a map of DTMF strings to forward targets (`menu_targets`). Because the targets are the shared vocabulary, a menu option can ring a user, run a group, open another menu, deposit in a mailbox, play an announcement and hang up, or dial out, and a menu is usable wherever a target is: as a DID's target, as a closed-hours or OOO target, as a group fallback or a user's forward. A menu carries its own OOO rules and opening hours like a user or group, so a support line offers "press 5 for technical assistance" while open and, through its closed target, another menu offering "press 15 to leave a message for the tech team" after hours. Menu playback and collection are the Target-menu step of §10.1. A menu may have an extension of its own, as a decision may (§10.1 step 7 "Decisions"), so it is dialled, transferred to and reached by another menu's extension dialling like a ring group; it has a presence hint and no mailbox (§9.3).

**Ring groups.** The core places each member device as it places every leg, the channel created and then dialled once it is in the app, at every diagnostics level (§7 Levels): all at once for `simultaneous`, one by one with a per-member timeout for `sequential`, the same over a shuffled order for `random`. The first answer wins and the other legs are hung up. The group greeting plays to the caller before ringing; the group's hold music replaces ringback while members ring. A group with neither leaves the caller unanswered, hearing ringback, until a member answers.

**Out of office.** `ooo_rules` holds any number of rules per scope (user, ring group, menu, tenant), so future absences can be scheduled in advance. Active periods must not overlap within a scope, which is validated on write. The target's in-effect rule wins over the tenant's. Each rule has an optional scheduled start, an expiry (after the start; NULL means until deactivated) and a forward target (§11, `forward_targets`): mailbox, external number, an announcement and hangup, menu, or routing to a user or another group. Start and expiry are evaluated on each call; a sweep in `core` emits the transition events at the start and expiry themselves and writes nothing (§3.1).

**Opening hours.** `opening_hours` and `opening_hours_intervals` (§11) hold recurring weekly open intervals, one schedule per user, ring group, menu or tenant scope. Outside every interval, inbound calls route to the schedule's closed target. Times are in the tenant time zone (`settings.timezone`); an interval edge at a local time that a DST change skips or repeats lies at the earlier of its two possible instants. Precedence: an in-effect OOO rule, then the target's own schedule, then the tenant schedule. The OOO sweep also emits open and close transitions on `/events`, at the interval edges themselves. One-off closures are OOO rules; public-holiday calendars are future work.

**Voicemail.** Over ARI: answer; a mailbox that already holds its `mailbox_max_messages` (§11.5), or any mailbox while the media volume is at or over `MEDIA_STORAGE_MAX` (§11.6 "Media storage limit"), plays the `vm-mailboxfull` prompt instead, takes no message and hangs up. The call is then missed, its `missedCall` mail going as for any missed call, and the call's log names the cause as `voicemailFailed`'s `reason`, `mailboxFull` or `mediaFull`. Otherwise play the mailbox greeting or the language default prompt (`settings.language`) when none is set, then `POST /channels/{id}/record` capped at `settings.voicemail_max_s`, with a 5 s silence stop and `#` to end; a message being recorded when the media volume reaches its limit is finished. The silence threshold is a constant: it has to outlast a caller's pause for thought, 2 to 3 seconds, and stay short enough that a dropped line does not record long stretches of dead air, which leaves no room for a per-tenant choice. The file lands on the media volume and a row in `voicemails`. MWI is updated through the ARI mailboxes API, the e-mail notification with the audio attached follows the rules in "Mail", and a `voicemail.new` event is emitted.

**Mailbox access** (`*96`, `*95<ext>`) is a small DTMF menu in the core: play new and old messages, delete, and record a greeting. The identity is the device's owner, and there is no PIN, so a shared desk phone belongs to one user. A recorded greeting is stored as an `audio_assets` row of kind `vmGreeting` uploaded by that user and set as the mailbox's `mailbox_audio_id`, replacing the previous one, so the REST API and the phone share one greeting; `PUT /users/{id}/voicemailGreeting` stores an upload the same way, transcoded as `POST /audio` transcodes one, and `DELETE` returns the mailbox to the language default prompt. A replaced or removed greeting is deleted at once, its row in the same transaction and its files once that has committed, unless another live row still uses it (§5.9); greetings are outside the audit log (§5.7), so nothing could undo it. While the media volume is at or over `MEDIA_STORAGE_MAX` (§11.6 "Media storage limit"), recording a greeting records nothing and keeps the current one: after the instructions the caller hears the `vm-mailboxfull` prompt and is back at the menu, and the call's log has `mailboxGreeting` with the `reason` `mediaFull`; a greeting being recorded when the volume reaches the limit is finished.

**Greetings and audio.** Uploaded via REST as WAV or MP3, transcoded with ffmpeg to 16-bit signed linear WAV for Asterisk playback, and referenced by `sound:` URIs from the media volume. An upload is at most 50 MB, about 50 minutes of MP3 at 128 kbit/s (`api`'s `BODY_SIZE_LIMIT`); every other request body is at most 512 KiB, refused by `proxy` (§6.3) as it streams to `api`, and the REST, MCP and OAuth bodies `api` reads itself are held to the same limit, by their `Content-Length` before they are read and by the bytes received for one sent in chunks; a larger body is refused with 413. An upload link (§10.5) checks its token before it reads the body, through its page's `upload` remote form too: `api`'s server hook refuses a submission of that form, with or without JavaScript, before reading its body unless the URL of the page it was sent from carries a valid upload link, and the page then shows the link as expired; the form checks the link in its body again.

An upload's audio is at most one hour. ffmpeg reads an upload only as its declared type, WAV or MP3, probing no other format; it stops a second past the hour and writes at most that second's output, 16 kHz mono 16-bit linear at 32,000 bytes a second plus the WAV header. An upload whose audio is longer than one hour, whatever codec a WAV carries, or that is no readable file of its declared type, is refused with 422, and nothing of it is kept. An ffmpeg run that has not finished after two minutes is killed and the upload refused. At most one ffmpeg run per CPU (`os.availableParallelism()`) transcodes at a time; further uploads wait their turn.

With `MEDIA_STORAGE_MAX` set (§11.6 "Media storage limit"), an upload, through `POST /audio`, `PUT /users/{id}/voicemailGreeting` or an upload link (§10.5), is checked twice in its ffmpeg turn. While the media volume is at or over the limit, it is refused with 507 before ffmpeg runs; when the volume with the upload's new master and playback WAV (and hold music's per-class copy) is over the limit after it, those files are deleted and it is refused with 507. Concurrent uploads therefore overshoot the limit by at most the ones transcoding at once.

**Hold music.** One MoH class per `moh` asset, plus Asterisk's built-in `default` class. `musiconhold.conf` is rendered by `api` and reloaded like the PJSIP files (§9.1); the files live on the media volume. A party put on hold by a softphone (re-INVITE with `sendonly`) hears `settings.hold_moh_audio_id`, else the static default class, and so does one held through `calls.hold` or `calls.consult` (§10.3), which the core takes out of the bridge while the phone shows nothing of it, a hold or resume from the phone staying independent of it; ring groups choose their ringing music separately (`ring_groups.moh_audio_id`). The bundled music is the opsound set that Asterisk itself ships:

- installed in the image from Debian's `asterisk-moh-opsound-wav` and `asterisk-moh-opsound-g722` packages, 8 kHz and 16 kHz, so wideband calls get wideband music;
- seeded at first boot (§6.3) as five `audio_assets` rows, so a ring group or the hold default can name one track like any upload; the built-in `default` class plays all five in a shuffle and is what a NULL `hold_moh_audio_id` falls back to;
- CC BY-SA 3.0, attributed in the admin guide. The artists are not registered with a collecting society, which is what makes the bundled music free of GEMA and AKM fees; music a tenant uploads is the tenant's own licensing matter, and the admin guide says so next to the upload.

**Call forwarding.** Per-user rules, one per condition, in `user_forward_rules`, set by the user themselves or an admin (§10.3 Users): `unconditional`, `busy`, `noAnswer`, `dnd`, `offline` — the classic CFU, CFB and CFNR plus presence-aware conditions. All draw on the shared target vocabulary `forward_targets`: user, ring group, external number, SIP target (§9.4 SIP targets), mailbox, menu, decision (§10.1 step 7 "Decisions"), hangup, each with an optional announcement first (§10.1 step 7). Ring-group fallbacks and OOO actions use the same targets (§11).

**Presence and BLF.** Device registration events (ARI `PeerStatusChange`: Asterisk keeps a device's endpoint reachable while any of its contacts is) and the core's call state combine into per-user presence: available, busy, offline, dnd. It is published two ways: SIP-native for softphones (`Stasis:` device state and hints, §9.3) and on `/events` for admins and integrations. Transfer and pickup for softphones use native SIP transfer and the `*8` feature code, and are also available as REST actions (`POST /calls/{id}/transfer`, `/pickup`) proxied to the core. Every presence transition is appended to `presence_log` with the call counterpart and group context while busy, so past status can be reconstructed per timestamp.

**Call recording.** Off by default; enabled per user (`users.record_calls`), per ring group (`ring_groups.record_calls`) and per external, SIP or WebSocket forward target (`forward_targets.record_calls`), all admin-set. A call yields one recording per recorded participation; the full semantics are in "Recording semantics". Technique: two snoop channels on the recorded user's leg, mixed after the call into one stereo file with ffmpeg (left the recorded user, right what they heard), stored on the media volume with a row in `recordings`. While the media volume is at or over `MEDIA_STORAGE_MAX`, no new participation starts recording: the call goes on unrecorded, `core` logs a warning per participation refused and counts it in `/metrics` (§7), and a recording already in progress finishes (§11.6 "Media storage limit"). Download is RBAC-guarded; files are purged per the retention policy (§11.6).

**Call history.** The core writes one `calls` row per call, plus one per transfer leg linked by `parent_call_id`; there is no Asterisk CDR engine. Rows carry caller and callee user, ring group and answering user where applicable, so consumers can render "group, answered by X" versus a direct call. A call answered on the trunk leg of a user's `unconditional` forward to an external number or a SIP target, a ring-group member's followed forward included, is answered by that user ("Effective flag"). The REST filter covers direction, date, user, ring group and answered or missed.

**Phone book.** The `contacts` table is the company-wide phone book, managed via REST, with one `contact_phones` row per number and label. Numbers are stored in the international form of §9.4, which the contacts operation produces on write, so the core's caller-name lookup is one indexed equality on `contact_phones.number` against the normalized caller; the contact's display name is set as caller-ID name on the legs pushed to the softphones.

**Search.** `GET /search?q=` is the type-ahead behind the search bar: one query, one call, matches across kinds. It matches a user's name, e-mail and extension, a ring group's, decision's and menu's name and extension, and a contact's display name, company and phone numbers, the last so that a pasted number finds the customer. Each hit is `{ kind, id, label, matched }`, with `kind` one of `user`, `ringGroup`, `decision`, `menu`, `contact`, `label` the display text ("Anna Huber · 101", "Huber GmbH · +43 1 …") and `matched` the field that hit, by its name in the resource (a user's `name`, `extension`, `email`, a ring group's, decision's or menu's `name`, `ext`, a contact's `displayName`, `company`, `phones`), so a client renders one mixed list and links each item to its resource. A `user` receives names, extensions and contacts, since colleagues' extensions are what everyone dials, and decisions and menus only with an extension, one without giving nothing to dial; e-mail addresses appear only for `admin`. Case-insensitive `LIKE` over the live rows suffices at this scale; SQLite FTS5 is the upgrade path.

**Call parking.** `*70` during a call moves the other party into a holding bridge with the default hold music, assigns the lowest free slot and reads the slot number to the parker, who then hangs up. A blind transfer to `*70`, which a phone's park key may send as a `REFER`, parks the transferee the same way, its transferrer the parker, and one to a free slot, as a slot's BLF key sends it, parks them on that slot; the transfer's onward call is the parked call, and nobody hears the slot, the transferrer's phone having left the call. Such a transfer to a taken slot, or to `*70` with every slot taken, rings the transferrer back at once as the timeout does, so the transferee is not dropped. Dialling a slot as a call of its own only retrieves. Slots are the `extensions` rows with `is_parking_slot` set (§11.2): nine seeded at first boot in the `7` block of the tenant's extension length (§6.3), replaced as a set through `PUT /parking/slots`. Dialling the slot from any device takes the call out of the bridge. A call parked for longer than `settings.parking_timeout_s` (default 300) rings the parker back as an internal call to the parker's extension, so the parker's own rules apply; if that call ends without an answer, a forward or mailbox of the parker's takes the parked party, otherwise the tenant fallback target (§11.3) does; either way as a blind transfer's transferee goes on (§10.1 "Transfers and pickup"): the parked call ends as answered, and the party's call onward is a new `calls` row with `parent_call_id` set to it. With no tenant fallback target either, the party is released with 404 and the parked call still ends as answered, with no missed-call mail. Slots are tenant-wide (§9.3 for the hint per slot); a call carries its parker in the routing trace. Also through `POST /calls/{id}/park`, which returns the slot instead of reading it out and hangs up the parker's leg in the call as `*70` does, its `legId` naming the party parked and the other side the parker, whose user the ring-back rings (409 `noParker` when that side is no user's); the call of a party added to another (Three-way calls) is not parked, `*70` from it is released and the API answers 409 `notBridged`, as it does for a transfer, consultation or hold of that call; `GET /parking/calls` lists every parked call to every user, as every phone's BLF shows every slot: slot, call, the parked party's number (none when withheld), since when and by whom. A click-to-dial to the slot retrieves (Click-to-dial). A parked call has no connected user (§10.3 "Live calls"), so only an admin ends it over the API, until the parker answers the ring-back and is connected in it again.

**Three-way calls.** `*5<target>` dialled from a device that is in a call originates a leg to the target, an extension or an external number, through the normal outbound resolution. On answer the leg joins the caller's current bridge, which mixes all three parties. The added leg is its own `calls` row with `parent_call_id` set to the running call, the same shape as a transfer leg: history renders "Anna and customer, Ben joined at 14:02", and the recording rule ("Recording semantics") evaluates Ben's participation on its own flags; an own DID as the target, forwarding to an external or SIP target, dials that target as the DID's own forward, for its ring timeout at most and never to its fallback (§10.1 step 7), and one that records records the added leg as that target's ("Effective flag"). A decision's extension, or an own DID whose target is a decision, is taken by the kind the decision resolves to, playing nothing, for the user who dials (§10.1 step 7 "Decisions"); a menu, mailbox, `hangup` or WebSocket outcome, and a menu's extension, are refused as an unowned number is, 422 `invalidTarget` over the API, and a decision met again with 480. Hanging up the added leg leaves the original two-party call intact; the initiator hanging up ends the bridge for everyone. The same leg is also added through `calls.addParty` (§10.3), from the actor's side of the call; with no line of anyone's dialling it, it only rings its target, without the target's forward or mailbox rules.

**Click-to-dial.** `POST /calls` with a target, an extension or an external number, originates a call on behalf of a user. The core rings the user's devices first, or with the optional `deviceId` that one device of theirs alone; when one answers, it dials the target exactly as if that device had dialled it, so CLIR, routes, caller-ID and the channel cap all apply. A parking slot as target retrieves the call parked there, as dialling it does, and the optional `clir` is the call's own CLIR, as `#31#`/`*31#` give it (§9.4), which an emergency call ignores. A `user` may originate for themselves, an `admin` for any user. The call is a normal `calls` row with the originating actor in its routing trace (§7). A user with no registered device, or a named device without a registered contact, is refused with a 409 problem whose `detail` names the cause, `noRegisteredDevice`, and the attempt appears in the history with a trace line; a `deviceId` that is not a live device of the user's is refused with 404. This is the operation behind a CRM's call button and the MCP assistant's "call John".

**Device provisioning.** See §10.4: `manual` devices, set up by hand from their connection settings, `yealink` desk phones, provisioned from a link, and the `ringotel` provider. QR-code login is provided by Ringotel's own onboarding flow.

#### Mail

Mail is optional. The relay is `settings.smtp_host`, `smtp_port`, `smtp_security`, `smtp_user` and `smtp_password_enc`, owner-editable and seeded from `.env` at first boot (§6.3), and `api` sends every mail through it once `smtp_host` is set; the mails the core triggers arrive as requests over the internal API (§3.1). Zamfono runs no mail server and handles neither inbound mail nor bounces. The mails:

- on the core's request: the voicemail notification with the audio attached;
- on the core's request: the missed-call mail, one per missed inbound call to a user with `notify_missed_calls` set, carrying caller number, the phone-book name where known, time and the targeted DID; a call that leaves a message sends only the voicemail mail;
- from `api` itself: the setup mail with the set-password link, sent when an admin creates an account (§5.2); and the admin-triggered and self-service reset mails;
- from `api` itself, to the user: the notice that a second factor of theirs was set up, removed or reset (§5.2 "Two-factor authentication");
- from `api` itself, to every owner: the failed automatic update and the breaking release that needs a manual update (§6.3 "Automatic updates").

**Without a relay**, `POST /users` and `POST /users/{id}/resetPassword` return the one-time set-password link in their response, and the admin passes it on. The login page offers no forgot-password form, voicemail notifications are skipped (MWI and the `voicemail.new` event remain), and `/healthz` has no `mail:relay` check. The link is returned to the admin in both modes, since a mailed link can land in a spam folder.

**Sender.** `settings.mail_from`, seeded at first boot from `MAIL_FROM` in `.env` (§6.3) and editable by owners afterwards like the relay itself, with `settings.company_name` as display name. It is NULL while no relay is configured. The operator seeds an address the relay is authorized to send for, such as `no-reply@<operator-domain>`, since a small company's own domain rarely authorizes the relay under SPF, DKIM and DMARC. An owner who changes it to the company's domain must have that authorization in place.

**Attachments.** Voicemail audio is attached as a compressed transcode, MP3 or Opus, never as WAV; at the default 180 s cap that is roughly 1.5 MB. A link is no alternative, since `GET /voicemails/{id}/audio` requires a bearer token, or a download link that opens for five minutes only (§10.5), and would not open from a mail client later.

**Failure.** A relay outage never affects a call. The notification is a courtesy next to MWI and the `voicemail.new` event, so a send is retried a few times over some minutes in process, then logged as a warning and dropped. There is no persistent mail queue.

**Relay check.** `api` checks a configured relay in the background with nodemailer's `verify()`, which connects, upgrades to TLS and authenticates but sends nothing: at its start, after each change of the relay (`smtp_host`, `smtp_port`, `smtp_security`, `smtp_user`, `smtp_password_enc`) and every `settings.smtp_check_interval_s` seconds, never for a request, since `/healthz` is public. Every delivery attempt of a real mail counts as well, a test mail's included, so a relay that takes the connection but refuses the mail at send time shows too. The latest outcome, of a check or a send, is the relay's state: `/healthz` passes `mail:relay` after a success and warns after a failure, naming only its class, `unreachable` (no connection), `tls` (the TLS handshake or upgrade), `authentication` or `rejected` (the relay refused the envelope or the message), and warns without an `output` until the first outcome; `system.info` adds the relay's own message for signed-in users (§10.3 "System"). With `smtp_check_interval_s` NULL there is no periodic check; the checks at start and after a change and the outcomes of real sends still count.

**Transport.** `settings.smtp_security` is `tls` (implicit TLS on connect) or `starttls` (required upgrade); there is no plaintext mode, and a relay that offers neither is refused, also on the `internal` network. `POST /mailTemplates/{kind}/test` ("Templates") is how an owner checks a changed relay.

**Templates.** Every mail is rendered from a template with a subject, a plain-text body and an optional HTML body. The `api` package ships one template per kind and language (`de`, `en`, `es`, `fr`, `it`, `pl`, `ru`); a tenant overrides any of them through `PUT /mailTemplates/{kind}/{language}`, and `DELETE` removes the override. An admin writes and removes the overrides of `voicemail`, `missedCall`, `setup`, `reset` and `mfaChanged`, only an owner those of `updateFailed` and `breakingUpdate` (§10.3). Resolution per mail: the tenant's template for the kind in `settings.language`, else the shipped template for that language. A mail to an owner, by the recipient's role when it is sent, after the operation that sends it, takes the tenant's template only of a kind only owners write, `updateFailed` and `breakingUpdate`, and the shipped one of every other kind. Creating an owner or promoting someone to owner therefore sends them the shipped mail, and a ring-group mailbox's mail with an owner among its members is rendered from the shipped template.

Owners are the hosting provider and admins the customer's IT managers, a boundary an admin must not cross. A `setup` or `reset` template carries the recipient's one-time set-password link, which an admin's template could hand to another host, in a link, a form, a `ping` attribute or the plain-text body alike, so no rule for where `{{link}}` may stand closes it; that host would set an owner's password and, since an owner without a second factor sets one up at the next login, enrol its own. Any other user's link an admin gets directly anyway (§10.3 "Users"), so an override is harmless as long as it never reaches an owner, and admins keep editing the mails their users get.

The shipped subjects of `setup`, `reset`, `mfaChanged`, `updateFailed` and `breakingUpdate` name the stack, as `{{companyName}} ({{fqdn}})`, or `{{fqdn}}` alone while no company name is set, since a provider's staff get these mails from many stacks; those of `voicemail` and `missedCall` name the caller, and every shipped body ends with `{{companyName}} · {{fqdn}}`, or the FQDN alone while no company name is set.

Templates are Handlebars: `{{placeholder}}` substitution, the built-in `if`, `unless`, `each` and `with` blocks, and one registered helper, `{{date value}}`, which formats a timestamp in the tenant's time zone and language. No other helpers and no partials are available, so a template can only read the values its kind offers and can never run code; values are HTML-escaped in the HTML body.

The API parses a template on write and rejects one that names a placeholder its kind does not offer, calls anything but the allowed helpers, or omits a required placeholder. `POST /mailTemplates/{kind}/test` sends the effective template to the caller with sample values, the tenant's even to an owner, since it carries no real link. Every kind offers `companyName`, `recipientName` and `fqdn`; the rest per kind:

Per kind, the placeholders a template may use and the ones it must use:

A withheld caller's `callerNumber` is empty, as in the header templates (§9.4), and the shipped `voicemail` and `missedCall` templates name a withheld number in their language.

**`voicemail`** — placeholders: `callerNumber`, `callerName` (phone book, else empty, so `{{#if callerName}}` chooses the wording), `mailboxName`, `receivedAt`, `durationS`; the audio is attached.

**`missedCall`** — placeholders: `callerNumber`, `callerName`, `receivedAt`, `didLabel`.

**`setup`** — placeholders: `link`, `linkExpiresAt`, `invitedBy` (the admin who created the account; empty for the first owner at first boot, so the shipped template branches on it and carries the MCP connect hint in that branch); required: `link`.

**`reset`** — placeholders: `link`, `linkExpiresAt`; required: `link`.

**`updateFailed`** — to owners alone, written by owners alone; placeholders: `fromVersion` (empty when unknown), `toVersion`, `reason`, `failedAt`.

**`breakingUpdate`** — to owners alone, written by owners alone; placeholders: `currentVersion`, `version`, `releaseUrl`, `publishedAt` (each empty when GitHub names none).

**`mfaChanged`** — placeholders: `added`, `removed`, `reset` (exactly one is true), `passkeyName` (the passkey's name; empty for the authenticator app and for a reset), `changedAt`.

#### Recording semantics

A recording captures one user's participation in a call. Flags are evaluated per participation, and a call yields zero or more `recordings` rows, one per recorded participation.

**Effective flag.** A participation is recorded when the participant's `users.record_calls` is set, or when `ring_groups.record_calls` is set on the group that routed this participation. This OR-resolution has the same shape as the §7 log level. A participation created outside a group, such as a direct call or a transfer target, is governed by the user flag alone. A user's `unconditional` forward to an external number, a SIP target or a WebSocket target makes its answered trunk or bot leg that user's participation, the forwarded leg of a ring-group member's included (§10.1 step 5): its row names the user, left the far end, right what it heard; any other forward's trunk leg is nobody's. An external, SIP or WebSocket forward target with `record_calls` set records the trunk or bot leg it answers on, however the call reached it (a DID's own target, a user's or ring group's forward under any condition, a menu, an OOO rule, a schedule): left the far end, right what it heard, the row naming the user whose participation the leg is, else nobody; a leg already recorded as a user's is still one recording, and a leg a transfer hands on (§10.1) goes on being recorded as its own participation in the row it continues in, naming nobody unless its user's own flag is set. DIDs carry no recording flag: users and groups are also reachable internally without a DID, through a group extension or a transfer, which a DID-level flag cannot cover. Per-number granularity can be added later if a concrete need appears.

**Channels and stereo mapping.** The snoop pair attaches to the recorded user's answering channel. Left is the recorded user's voice, right is everything they heard: counterpart, hold music, announcements. The mapping is constant across inbound and outbound calls.

**Sample rate.** A recording is 16 kHz when at least one leg of the bridge it records runs a wideband codec (Opus, G.722, AMR-WB), and 8 kHz otherwise, so a wideband call is not recorded at narrowband quality.

**Start and end.** Recording starts when the user's leg enters the bridge, that is at answer; ringing, early media and group greetings are not captured. It ends when the user leaves the bridge, by hangup or transfer-away. The next participation after a transfer is evaluated on its own flags and, if recorded, gets its own row and file.

**Internal calls** with both parties flagged produce two recordings with identical content and swapped channels. This is accepted: deduplication would trade a rare redundancy for perspective and RBAC special-casing.

**Never recorded**: unanswered calls, voicemail deposits (the voicemail file is the record), and feature-code service calls (`*95`, `*96` and `*97` would duplicate voicemail audio into recordings).

**Best effort.** A snoop or mixing failure never affects the call. A failed mix leaves the raw per-leg files on the media volume for manual salvage, logs an error and is visible in `/metrics`. A `recordings` row asserts that a playable file exists.

Pause and resume and on-demand recording are call-center features (§12). A recording announcement or beep remains the operator's responsibility (§11.6).

### 10.3 Operations layer & configuration REST API

#### Operations layer

Every v1 operation is one module, `packages/api/src/lib/server/ops/<area>/<operation>.ts` (`users/update.ts` for `users.update`, `backups/targets/create.ts` for `backups.targets.create`), exporting one `Operation` object, a plain record built with a `defineOperation` helper that infers `In` from the schema and `Out` from the body:

```ts
type Operation<In, Out, Prepared = void> = {
  name: string                         // e.g. 'users.update' — stored as audit_log.operation; the MCP tool name
  description: string                  // one line; the MCP tool description and the OpenAPI summary
  input: ZodType<In>                   // validation, OpenAPI, MCP tool schema
  output: ZodType<Out>                 // the result on the wire: the OpenAPI response, the MCP tool's outputSchema
  problems?: ProblemStatus[]           // the problem statuses run answers with besides the runner's (422, 403, 409)
  minRole: 'owner' | 'admin' | 'user'
  scope: 'any' | ((ctx: Context, input: In) => Promise<boolean>)   // required with minRole 'user': whether what the input names is a user's own (§5.3)
  readOnly?: boolean                   // true for reads; the MCP readOnlyHint, so clients need not confirm them
  writesDatabase?: false               // a write that changes nothing in the database (a live-call action core carries out)
  confirm?: (ctx: Context, input: In) => Promise<string>   // present on destructive operations: the question a human must answer first
  audit?: false                        // takes a write out of the audit log (§5.7)
  pureAction?: true                    // an audited call that changes no state of its entity (§5.8)
  entity?: (input: In, out: Out) => { kind: string, id: string | null }   // on a write: the entity its audit_log row names
  prepare?: (ctx, input: In) => Promise<Prepared>   // work too slow to hold the database (transcoding an upload, a Ringotel call): reads only, runs after the gates, before the transaction
  run(ctx: Context, input: In, prepared: Prepared): Promise<Out>
}

type Context = {
  actor: User                          // the authenticated user; RBAC and audit use it
  db: Kysely                           // the runner's transaction, body and audit entry commit together; the database itself for readOnly and writesDatabase: false
  now: string                          // one ISO 8601 instant per operation, for every timestamp it writes
  channel: 'rest' | 'mcp' | 'ui' | 'undo' | 'job'   // how the call arrived; recorded in audit_log.channel
  clientId?: string                    // the OAuth client behind the token, when there is one
  clientName?: string                  // that client's name, for the audit entry
  requestId: string                    // correlation id for the operation's log lines
  effects: Effects                     // what run accumulates for the runner: the audit diff, reload kinds, after-commit steps
}
```

A registry, filled by each area's `index.ts`, maps every name to its object; the REST route table, the MCP tool list and the OpenAPI document are all generated from that one map, which is what keeps the three surfaces from drifting. One runner wraps every `run` and does the four things they share: it validates the input against `input`, enforces `minRole` and the own-scope rules of §5.3 (a `user` reading only their own voicemails) through `scope`, for a `user` before confirmation and before `run` (403 when not their own), writes the `audit_log` entry with the field-level diff, and performs config propagation (§3.1) after a config write. It also builds the `Context`: it opens the transaction that `run` and the audit entry share (none for a call that writes nothing to the database, so `api`'s connection serves other requests while it waits on `core`), fixes `now`, and records how the call arrived, so the trail can tell a person's own change from their assistant's. `run` holds only what differs between operations.

**Confirmation.** An operation with `confirm` runs only after a human has answered its question, built from the rows the input names, after the own-scope check and a 404 for an unknown id, for example "Delete Anna Huber (extension 101)? The deletion can be undone for 30 days.", the days being `settings.soft_delete_retention_days` ("at any time" while that is NULL). The runner enforces it per channel:

- MCP: elicitation where the client supports it, else a `confirm: true` tool input (§10.5);
- REST: the request body carries `confirm: true`; without it the answer is 409 with the question text, so a client can show it and retry;
- the tenant UI: the question is its dialog;
- undo and jobs never ask.

Every `DELETE` carries `confirm`, as do `users.erase`, `devices.rotate`, `devices.resendActivation`, `personalAccessTokens.revoke`, `provisioning.ringotelAdopt` and `system.update`; the deletion of a voicemail or a recording, `users.erase`, `devices.rotate` and `devices.resendActivation` cannot be undone. The guard is not a substitute for undo, which is what makes a wrong deletion cheap; it is there so that neither a human nor an assistant deletes by momentum.

**Callers.** The callers add transport and nothing else:

- the REST catch-all (`routes/api/v1/[...path]/+server.ts`) via a route table `(method, path pattern) → operation`;
- the MCP server (§10.5), one tool per operation;
- undo (§5.8), which replays `from` values through the owning operation;
- the tenant UI's remote functions (§12), in the same process.

#### REST surface

Base: `https://<host>/api/v1`. JSON only. Bearer auth, on every endpoint but the public OpenAPI document: a JWT access token issued by the OAuth server, or a personal access token (§5.2). RBAC roles: `owner`, `admin`, `user` — any number of owners, at least one; only owners change roles, reset an owner's password, change an owner's e-mail, soft-delete an owner, write or remove the `updateFailed` and `breakingUpdate` mail templates, create an admin or owner, or undo the soft delete of an admin or owner or the creation of an owner (an admin gets 403, before any confirmation), and the last owner with a password (§5.2) cannot be demoted or soft-deleted.

The endpoints by area, as a sketch, each with the minimum role it needs:

**Auth** (public, outside the `/api/v1` base like `/oauth/*`) — `POST /auth/resetRequest` (sends the reset-link e-mail; 404 while no relay is configured), `POST /auth/reset`; token issuance exclusively via OAuth 2.1 (§5): `/oauth/authorize` (login/consent, PKCE), `/oauth/token`, `/oauth/revoke`, `/oauth/register` (dynamic client registration, fallback for clients without a Client ID Metadata Document), discovery under `/.well-known/*`

**Audit** (min. role: admin) — `GET /audit` (filters: entity kind/id, actor, channel, client, operation, time range, `state` = live | undone | all), `POST /audit/{id}/undo` (one entry per call, §5)

**Confirmation** — every `DELETE`, `POST /users/{id}/erase`, `POST /users/{id}/resetMfa`, `POST /devices/{id}/rotate`, `POST /devices/{id}/resendActivation`, `POST /personalAccessTokens/{id}/revoke`, `POST /provisioning/ringotel/adopt` and `POST /system/update` require `confirm: true` in the body and answer 409 with the question text without it (§10.3, "Confirmation")

**Users** (min. role: admin (self-service subset for `user`)) — `GET/POST /users` (`POST` takes an `email`, an `extension` or both, an owner or admin always an `email`, and returns the one-time set-password link, mailed too with a relay, `null` without an e-mail; reads return `null` for the one absent; a `PATCH` setting `extension` to `null` answers 409 while the user has devices or ring-group memberships or no e-mail, one setting `email` to `null` answers 409 for an owner or admin or a user without an extension, §11.2), `GET /users/me` (the user the caller's credential acts as, in the shape of `GET /users/{id}`, so a client can check whose personal access token it holds, §5.2), `GET/PATCH/DELETE /users/{id}` (`DELETE` answers 409 with the blocking references, §5.9; a `PATCH` promoting a user without a password to owner returns the same link, §5.2), `POST /users/{id}/resetPassword` (same link semantics), `POST /users/{id}/resetMfa` (removes the user's second factors and recovery codes and ends their sessions, sign-ins in flight and the personal access tokens they hold, §5.2; an owner's owner-only), `POST /users/{id}/erase` (owners only, §5.10), `GET /users/{id}/forwarding` (the rules, in the shape the `PUT` takes, `sip` targets with their `headers`, an admin target shown to a `user` as its marker, Forward targets), `PUT /users/{id}/forwarding` (the rules replaced as a whole), `PUT /users/{id}/presence` (dnd; outside the audit log, §5.7), `PUT/DELETE /users/{id}/voicemailGreeting` (the personal greeting, a WAV or MP3 upload; outside the audit log, §5.7). Self-service: `GET /users/me`, and on the user's own id alone (403 for another's): `GET /users/{id}`, `GET /users/{id}/forwarding`, `PUT /users/{id}/forwarding` (no new or changed admin target; one already set is kept by sending back its marker, Forward targets), `PUT /users/{id}/presence`, `PUT/DELETE /users/{id}/voicemailGreeting` and the `PATCH` fields `clir`, `rejectAnonymous`, `ringTimeoutS`, `notifyMissedCalls`, `findMe`; `callerIdDidId` is admin-set (§9.4)

**Personal access tokens** (min. role: user (own) / admin; an owner's owner-only) — `GET/POST /users/{id}/personalAccessTokens` (`POST` takes `name` and an optional `expiresAt` and returns the token once; `GET` lists the user's tokens, never their values, with `createdBy`, `createdAt`, `expiresAt`, `lastUsedAt` and `revokedAt`), `GET /personalAccessTokens` (min. role admin: every user's tokens, paginated, in the shape `GET` lists them, each with its `user`, its `id`, `name` and `email`; an admin's list leaves out owners' tokens), `GET /personalAccessTokens/current` (the token the caller authenticated with, in the shape `GET` lists it, to any role; 404 for a caller without one), `POST /personalAccessTokens/{id}/revoke` (§5.2)

**Devices** (min. role: user (own, `tls` only) / admin; `plain` devices, reveal, rotate and resending the welcome mail admin) — `GET /users/{id}/devices`, `POST` (transport class + allowlist for `plain`, refused while both plain transports are disabled, §9.3; returns a `manual` or `yealink` device's connection settings and a `yealink` device's provisioning link, §10.4), `PATCH /devices/{id}` (label, `allowedIps`, a `yealink` device's `ringtone`, `mwiRingGroups`, also taken by `POST`, §9.3 "MWI"), `DELETE /devices/{id}`, `GET /devices/{id}/credentials` (reveal, audited; a `manual` or `yealink` device's connection settings), `POST /devices/{id}/rotate` (new password, re-pushed and returned), `POST /devices/{id}/resendActivation` (a `ringotel` device's new welcome mail, §10.4 "Configuration and lifecycle"), `POST /devices/{id}/provisioningLink` (admin; a new provisioning link for a `yealink` device, returned once, revoking the one before, §10.4), `GET/PUT /devices/{id}/blf` (the device's key list, replaced as a whole, §10.4: entries told apart by `kind`: `{kind: "blf", ext}` on an extension or parking slot, for both kinds; on a `yealink` device also `{kind: "quickDial", number, label}`, `{kind: "feature", feature, label}`, `{kind: "mailbox", ext, label}`, `{kind: "line"}` and `{kind: "empty"}`)

**Provisioning** (min. role: owner) — `POST /provisioning/ringotel/setup` (input: Ringotel `domain`, `region`, `packageid`) — runs `createOrganization` + `createBranch` (§10.4) and stores the ids in `settings`; a `region` or `packageid` the account does not offer is refused with 422 before anything is created, naming the ones it does, and a domain the account already has with 409, naming its organization and the adoption call that takes it over. `GET /provisioning/ringotel/options` lists those choices live (`getRegions`, `getPackages`, each package with the registrations per user it allows), since Ringotel adds regions and the packages are the account's own. Setup and adoption set `ringotel_max_regs` to the package's while it is still at its default (§11.4). `POST /provisioning/ringotel/adopt` (input: `orgId`, `domain`, optional `branchId`; confirmed) takes over an organization that already exists instead (§10.4)

**Trunks** (min. role: admin) — `GET/POST /trunks`, `GET/PATCH/DELETE /trunks/{id}` (auth mode, inbound auth, transport — refused for a disabled transport, §9.4 —, qualify — `true` unless given, §9.4 "Provisioning and status" —, diversion — `off`, `last` or `all`, `off` unless given, §9.4 "Forwarded calls" —, forwarded caller ID — `own`, `original` or `originalPreferred`, `own` unless given, the latter two only with caller-ID header `from` and diversion `last` or `all`, §9.4 "Forwarded calls" —, emergency — required on create, §9.4 "Emergency trunks" —, codecs, clir, max channels, hosts, status; `DELETE` answers 409 with the outbound routes and the owners of the live `sip` forward targets using the trunk, §5.9), `PUT /trunks/order` (the ordered trunk ids, §9.4 "Trunk order"), `POST /trunks/{id}/reregister` (a `registration` trunk registers afresh, §9.4 "Provisioning and status"; 409 for an `ip` trunk, 503 while `core` or Asterisk does not answer; audited as a pure action, §5.8), `GET/PUT /outboundRoutes` (the ordered routes, each with its users, user groups and numbers, replaced as a whole)

**Extensions & DIDs** (min. role: admin) — `GET/POST /dids`, `PATCH/DELETE /dids/{id}` (`PATCH` edits label and `target`, a forward target of any kind, §11.2; `number` is immutable, since inbound calls are matched by it), `GET/POST /didBlocks`, `PATCH/DELETE /didBlocks/{id}` (`PATCH` edits label, digits and fallback target; `base` is immutable, since the DIDs inside are matched by it); a number is the normalized international form or a provider's verbatim called-party string (§11.3)

**Forward targets** — not a resource of their own: every `target`, `fallbackTarget` and `closedTarget` a DID, block, forwarding rule, OOO rule, schedule, menu or the tenant fallback carries is one of `{ kind: 'user', userId }`, `{ kind: 'ringGroup', ringGroupId }`, `{ kind: 'external', external, ringTimeoutS, record, afterCall, fallback }` (E.164), `{ kind: 'sip', trunkId, user, headers, ringTimeoutS, record, afterCall, fallback }` (§9.4 SIP targets), `{ kind: 'webSocket', protocol, url, sampleRate, record, afterCall, fallback }` (§9.4 WebSocket targets: `protocol` `twilio` or `vonage`, `sampleRate` 8000 for `twilio`, 8000, 16000 or 24000 for `vonage`, 16000 unless given, and returned by every read), `{ kind: 'mailboxUser', userId }`, `{ kind: 'mailboxRingGroup', ringGroupId }`, `{ kind: 'menu', menuId }`, `{ kind: 'decision', decisionId }` (§10.1 step 7 "Decisions"), `{ kind: 'httpRequest', httpRequestId }` (step 7 "HTTP requests"), `{ kind: 'extension', extension, fallback }` (step 7 "Templates") or `{ kind: 'hangup' }`, each naming a live row (404 otherwise). `external`, a `sip` target's `user` and header values and a `webSocket` target's `url` take a template in place of a fixed value, and `extension` is always one (§9.4 "Templates"; 422 for a template that is none, for a name it reads that is neither a placeholder nor a live HTTP request, and for an `extension` without a mustache, a fixed destination being a `user`, `ringGroup`, `menu` or `decision` target). Every kind also takes `announcementAudioId` (default `null`, returned by every read), a live audio asset of kind `announcement` (404 otherwise, 422 for another kind) that plays before the call goes on to the target, or before a `hangup` ends it (§10.1 step 7). `record` (default `false`, refused on every other kind) records the calls the target answers ("Recording semantics", §10.2). `fallback` (default `null`, on `external`, `sip`, `webSocket` and `extension`, refused on every other kind) is where the call goes when the target does not work, any target with a fallback of its own, to any depth, and `ringTimeoutS` (default `null`, 1 to 86400, on `external` and `sip` alone) how long it rings before it does not (§10.1 step 7); every read returns both. `afterCall` (default `null`, on `external`, `sip` and `webSocket`, refused on every other kind) is the target's after-call request (§10.6 "After-call requests"): `{ method, url, headers, body, contentType, secret, recordings }`, the HTTP request block (§10.6 "HTTP requests") with `method` `POST` unless given, the signing `secret`, and `recordings`, a list of `download` and `delete`, empty unless given. Every read returns it, `null` without one, as `{ method, url, headers, body, contentType, secretSet: true, recordings, lastStatus, lastDeliveryAt, failingSince, failedDeliveries, lastError, lastErrorAt }`, a secret header without its value. A write gives a target as a whole, and updates the target its place holds already (§11.2 `forward_targets`): the DID's, the rule's of that condition, the menu key's of those digits, the decision case's at that position. The request stays that target's, so a write keeps its delivery health, and its `secret` and the values of its secret headers wherever the write leaves them out: a target that was read can be written back, changed or not, and the fields only a read sets are ignored. A target that has no request has nothing to keep them from, a new rule, key or case or a target copied to another place among them, and a missing `secret` or secret header value is refused with 422. A write of the target without `afterCall`, or of a kind that takes none, deletes the request. An operation that stores an after-call request answers, and records in its audit entry, the request as a read returns it; one that sets or drops one of its secrets, or deletes it, cannot be undone (§5.8). The published JSON Schema names the target `ForwardTarget`, since a fallback nests it: an MCP tool's input carries it under `$defs`, the OpenAPI document under `components/schemas` (`ForwardTargetInput` for a request). A `sip`, `webSocket`, `decision`, `httpRequest` or `extension` target, and an `external` one with `record`, a template for its number or an `afterCall`, is an admin target, a decision since its cases may hold any of the others: only an `admin` or `owner` sets one, wherever it is set and anywhere in a fallback chain. The check is the shared target writer's (`ops/forwardTargets.ts`), which every operation a `user` may call writes its targets through.

- **Reading.** A `user` reading their own forwarding rules, OOO rules or opening hours, and the answer to writing them, gets a target whose chain holds an admin target anywhere as the marker `{ managed: true, kind }` (`ManagedForwardTarget` in the published schemas), `kind` being the chain's first target's, `external`, `sip`, `webSocket` or `decision`, and nothing else of the chain: no number, trunk, user part, header, URL, the token a bot's URL carries or a decision's id. Targets carry no display name, so the marker has none. Admins and owners read the chain in full.
- **Keeping.** Sent back in the same place, the same forwarding rule's condition, the same OOO rule or the same scope's opening hours, while that place holds such a chain of the same `kind`, the marker keeps the chain as it is, its rows untouched. Anywhere else, under another condition, in a new OOO rule, or after an admin changed the kind, it is refused with 422. A `PATCH` of an OOO rule that leaves `target` out keeps it the same way.
- **Writing.** A `user` whose input holds an admin target is refused with 403, except in a place that holds such a chain, where sending a target with an admin target in full, unchanged or not, is refused with 422 naming the marker to send back instead. A forwarding rule the `PUT` leaves out is removed like any other, and an OOO rule's or schedule's target is replaced by sending another.

A `sip` target's `headers` is a list of `{ name, value }` (§9.4 Header templates), for example `[{ "name": "X-Called", "value": "{{calledExtension}}" }]`, and every read returns it; a write that leaves it out gets `X-Zamfono-Caller: {{callerNumber}}` and `X-Zamfono-Did: {{did}}`, and `[]` sends none. The write is refused with 422 for a name other than `X-`, in any case, followed by 1 to 64 of `A-Z a-z 0-9 -`; a name given twice, compared without case; a value with a control character or one that is no template (§9.4 "Templates"); and headers whose size exceeds 2048 bytes. No count limit applies. The size is the sum over the headers of the name's length, 2 for `: `, and the value's maximum rendered length, its literal text plus each plain placeholder's maximum and 256 for any other mustache, a helper call or an HTTP request's answer, at most 256. On a trunk whose `transport` is `udp`, where an INVITE past about 1300 bytes risks IP fragmentation, headers larger than 150 bytes by that measure, the room beside a baseline INVITE of 1150 bytes (the harness's forwarded INVITE over UDP, 1126 bytes without custom headers, rounded up), are written with the warning `sip target headers may push an INVITE over UDP trunk '<name>' past 1300 bytes`. The warning is evaluated when a target is written alone; a trunk switched to UDP later warns for none of its targets.

**Ring groups** (min. role: admin) — `GET/POST /ringGroups`, `GET/PATCH/DELETE /ringGroups/{id}` (`extension`: on `POST` omitted for the next free extension, a value for that one, `null` for none; on `PATCH` a value gives or moves it, taking the BLF and mailbox keys watching it along, and `null` removes it, the FK cascade dropping those keys as a delete does, both recorded in the audit diff, while a call ringing the group rings on; reads return it as `ext`, `null` for none; members, replaced as a whole when present, strategy, timeouts, greeting/MoH, skip-busy and reject flags, recording flag, mailbox), `GET /ringGroups/{id}/forwarding` (the rules, in the shape the `PUT` takes, `sip` targets with their `headers`), `PUT /ringGroups/{id}/forwarding` (the `unanswered` and `unavailable` rules replaced as a whole, §11.2)

**User groups** (min. role: admin) — `GET/POST /userGroups`, `GET/PATCH/DELETE /userGroups/{id}` (nested members; cycle-checked)

**Audio** (min. role: admin) — `GET/POST /audio` (kinds `greeting`, `moh`, `vmGreeting`, `announcement`), `PATCH /audio/{id}` (label), `DELETE /audio/{id}`. Every column that references an asset names its kind (§11.2); naming an asset of another kind is refused with 422, one that is not live with 404. `POST /audio` and `PUT /users/{id}/voicemailGreeting` answer 507 while the media volume is at its limit (§10.2 "Greetings and audio", §11.6 "Media storage limit").

**Voicemail** (min. role: user) — `GET /voicemails?userId=&ringGroupId=&read=&from=&to=` (`userId` and `ringGroupId`: that user's or ring group's mailbox; own: the personal mailbox plus the mailboxes of ring groups the user belongs to; all for admin), `GET /voicemails/{id}/audio` (the file; over MCP a download link, §10.5), `DELETE`, `PATCH` (`read`: mark read or unread)

**Recordings** (min. role: admin) — `GET /recordings?callId=&userId=&from=&to=`, `GET /recordings/{id}/audio` (the file; over MCP a download link, §10.5), `DELETE`; both also open to the recording link an after-call request carried, for that one recording (§10.6 "After-call requests")

**Call history** (min. role: user (own: caller, callee or answerer) / admin (all)) — `GET /calls?direction=&from=&to=&userId=&ringGroupId=&status=&parentCallId=` (`parentCallId`: the rows whose `parent_call_id` is that call, its transfer, added and park legs, §10.2; for a `user` only those in their own scope, so another's call yields an empty list; history only, as `from`, `to` and `status` are, ignored with `live=true`), `GET /calls/{id}` (one ended call with its `log`, for a `user` with the values of its SIP messages' `X-`, `Authorization` and `Proxy-Authorization` headers and their SDP `a=crypto` lines replaced by `***`, the header names kept, its `qos` rows, §7: each leg's `channelId`, `role`, `jitterMs`, `lossPct`, `rttMs`, `rxPackets` and `txPackets`, §11.2 `call_qos`, and `childCallIds`, the ids of the ended rows whose `parent_call_id` is this call, its direct children only, by `started_at`, for a `user` only those in their own scope)

**Presence log** (min. role: admin) — `GET /presence/log?at=&userId=` (status snapshot at a past timestamp)

The time filters of these reads, `from` and `to` of `GET /audit`, `GET /calls`, `GET /recordings`, `GET /voicemails` and `GET /stats` and `at` of `GET /presence/log`, take an ISO 8601 date-time (seconds optional) with an offset or `Z` as the instant it names, and one without an offset, or a date alone (its midnight), as a local time in the tenant's time zone (§11.4 `timezone`), a local time that a DST change skips or repeats as the earlier of its two possible instants. A range is half-open, `[from, to)`; a date alone as `to` covers that whole day, up to the next local midnight.

**Statistics** (min. role: admin) — `GET /stats?metric=&from=&to=&bucket=&ringGroupId=` — metrics: `answerRate`, `ringToAnswer`, `avgCallLength`, `callVolume`; bucket: `minute`|`hour`|`day`|`week`, aligned to the tenant clock (§11.4 `timezone`): the local hour, local midnight, local Monday midnight (ISO week), so a day across a DST change lasts 23 or 25 hours; a minute is the same in every zone; at most 10080 buckets per request, more is refused with 422; computed on demand from `calls` (no rollup tables at this scale). A call counts in the bucket of its `started_at`. Without `ringGroupId`, each call counts once, as its top-level row (`parent_call_id` NULL), answered when its status is `answered`; with `ringGroupId`, each offer to that group counts, every row with that `ring_group_id`, a transfer into it included, answered when a member took it (`answered_by_user_id` set). `callVolume` is the number of calls or offers, `answerRate` the answered among those that ended answered, missed or busy, `ringToAnswer` the mean seconds from `started_at` to `answered_at` of the answered, and `avgCallLength` the mean seconds from `answered_at` to `ended_at` of the answered, for an offer the member's part

**Phone book** (min. role: user read, admin write) — `GET/POST /contacts`, `GET /contacts?q=` (the contacts whose name, company or numbers match as in `GET /search`, §10.2 "Search"), `GET/PATCH/DELETE /contacts/{id}`; a contact carries `phones: [{ label, number }]`, and a `PATCH` that includes `phones` replaces the set

**Blocklist** (min. role: admin) — `GET/POST /blockedNumbers`, `DELETE /blockedNumbers/{id}` (`number` in E.164, `isPrefix`, `label`); `rejectAnonymous` is a `PATCH /users/{id}` field, self-service

**SIP bans** (min. role: admin) — `GET /sipBans` (`state` = active | ended | all, active unless given; each ban with `address`, `protocol` (`udp`, or `tcp` for TCP and TLS), `step`, `failures`, `createdAt`, `expiresAt`, `null` for a permanent ban, `liftedAt` and `liftedBy`), `DELETE /sipBans/{id}` (`sipBans.lift`: ends an active ban now, on its protocol alone, its row kept as history; not undoable), `GET/POST /sipAllowlist`, `DELETE /sipAllowlist/{id}` (`address`, an IP address or CIDR range of either family, and `label`; a new entry ends the active bans it covers) — §5.6

**Parking** (min. role: admin; `GET /parking/calls` user) — `GET/PUT /parking/slots` (the set of parking-slot extensions, replaced as a whole; a slot that collides with a user's or group's extension is refused by the primary key), `GET /parking/calls` (the calls parked right now, §10.2 "Call parking")

**Menus** (min. role: admin) — `GET/POST /menus`, `GET/PATCH/DELETE /menus/{id}` (name, greeting, timeout, attempts, fallback, dial-by-extension, `extension` as for ring groups but that one omitted on `POST` means none), `GET/PUT /menus/{id}/targets` (the DTMF map, replaced as a whole)

**Decisions** (min. role: admin) — `GET/POST /decisions`, `GET/PATCH/DELETE /decisions/{id}` (`name`, unique among live decisions; `cases`, each `{ when, target }`, replaced as a whole; `default`, the target when no case matches; `extension` as for ring groups but that one omitted on `POST` means none; §10.1 step 7 "Decisions"; `DELETE` answers 409 with the targets outside the decision naming it, §5.9), `POST /decisions/{id}/dryRun` (which case a call would take: `at`, an instant read as the time filters read one, now when left out; `caller`, `{ number }`, `null` for withheld, or `{ userId }`; `direction`, `inbound` or `internal`, left out `inbound` for a number and `internal` for a user, opening hours applying to an inbound call alone; `presence`, a status per user id standing in for their effective status; `values`, an object standing in for what templates read, by placeholder or HTTP request name, on top of what a call that does not exist has, the caller's number, the direction, the language and `at` as its start; it answers each decision evaluated with the case taken, `null` for the default, its target, and each case's conditions as `{ type, matched, value, conditions }`, `value` the input the condition read, the tenant-local weekday and time, the date, the caller, the status; the decision met again as `loop`; the `target` they resolve to, a template in it as written, and as `invalid` the field and rendered value of that target where its template renders no usable value for these values (§10.1 step 7 "Templates"), `null` otherwise; and for a user, ring group or menu the OOO rule in effect (`ooo`), else the opening hours that apply (`hours`, with `open`), §10.1 steps 2-3; evaluated in `core`, where presence and hours live, 503 while it does not answer; nothing is dialled, sent or changed, an HTTP request the decisions lead to being where the run ends)

**Out of Office** (min. role: user (own) / admin) — `GET/POST /users/{id}/ooo`, `GET/POST /ringGroups/{id}/ooo`, `GET/POST /menus/{id}/ooo`, `GET/POST /tenant/ooo`, `PATCH/DELETE /ooo/{id}`

**Opening hours** (min. role: user (own) / admin) — `GET/PUT /users/{id}/hours`, `GET/PUT /ringGroups/{id}/hours`, `GET/PUT /menus/{id}/hours`, `GET/PUT /tenant/hours`, `DELETE` on each

**HTTP requests** (min. role: admin) — `GET/POST /httpRequests`, `GET/PATCH/DELETE /httpRequests/{id}` (`name`, unique among live requests and the name templates read the answer under: a letter, then letters, digits or `_`, and none of the placeholders, the helpers or `cdr`, 422 otherwise; `request`, the HTTP request block of §10.6 "HTTP requests" with `method` `GET` unless given and an optional `secret`, read as `secretSet`, kept by a write that leaves it out and removed by `null`, replaced as a whole; `timeoutS`, 1 to 86400, 5 unless given; `target` and `errorTarget`, forward targets; §10.1 step 7 "HTTP requests"; a write that sets or keeps a secret or a secret header cannot be undone, §5.8; `DELETE` answers 409 with the targets outside the request naming it, §5.9)

**Webhooks** (min. role: admin) — `GET/POST /webhooks`, `PATCH/DELETE /webhooks/{id}` (URL, secret, `headers` as §10.6 "Request headers" has them, event-type filter, active; delivery status: `lastStatus`, `lastDeliveryAt`, `failingSince`, `failedDeliveries`, `lastError`, `lastErrorAt`, §10.6)

**Mail templates** (min. role: admin; `updateFailed` and `breakingUpdate` owner-only to write) — `GET /mailTemplates` (the effective templates in `settings.language`, each marked `builtin` or `tenant`), `GET/PUT/DELETE /mailTemplates/{kind}/{language}` (an override of any other kind never reaches an owner, who gets the shipped mail), `POST /mailTemplates/{kind}/test` (sends the effective template to the caller with sample values, an owner included) — §10.2 "Mail"

**Backups** (min. role: admin) — `GET/POST /backups/targets`, `PATCH/DELETE /backups/targets/{id}`; `GET /backups/runs` (history and status), `POST /backups/runs` (start a run), `GET /backups/runs/{id}`; a target's write-only `secret` is that JSON object, `resticPassword` and the backend credentials its kind takes, `username` and `password` for `sftp`, `ftp`, `ftps` and `webdav`, `accessKeyId` and `secretAccessKey` for `s3`, and nothing else; a run carries `bytesAdded` and `bytesTotal` (§6.5); a change of a target's `kind`, or of its `params` but `forget`, needs its `secret` again (§5.4)

**Settings** (min. role: admin; owners for the columns marked 👑 in §11.4) — `GET/PATCH /settings` — the columns of the singleton row (§11.4) under their wire names; unknown fields rejected, each 🔒 secret read as its `<name>Set`; a change to the tenant's Ringotel profile reaches Ringotel after the write committed, and a refusal is a `warnings` entry of the result, never a failed write (§10.4 "Tenant profile push")

**Live calls** (min. role: user (own scope) / admin) — `GET /calls?live=true` (the calls in progress, each with `callId`, `direction`, `from`, `to`, `state`, `startedAt`, its ring-group context `ringGroupId`, `userIds`, the users the call concerns now: its caller, callee and answerer and every user with a leg ringing or up in it, and `legs`, the parties in it now: each with its `id`, its `role` (`caller`, `callee`, or `added` for a party added to it, §10.2 "Three-way calls"), its `state` (`ringing`, the caller's while the call rings, `up` or `held`) and whichever applies of `userId`, `deviceId`, `trunkId` and `target`, the number or SIP target a trunk leg dials; the id is the core's own, not Asterisk's, and stays the leg's while it is in the call), `POST /calls` (click-to-dial: target, optional `userId` for admins, `deviceId`, one device of that user's to ring alone, and `clir`, §10.2), `POST /calls/{id}/transfer` (a `target`, with `voicemail` for the target's mailbox, or `toCallId`, the consultation, §10.1 "Transfers and pickup"; `legId` the leg that moves, with `toCallId` the held one), `POST /calls/{id}/pickup`, `POST /calls/{id}/hangup` (with `legId` that leg alone, as its phone hanging up would, else the whole call), `POST /calls/{id}/park` (`legId` the party parked; 409 `noFreeSlot` with every slot taken, `notBridged` for an added party's call, §10.2 "Call parking"), `POST /calls/{id}/consult` (`legId` the party held, the target dialled from the other side), `POST /calls/{id}/parties` (a third party, §10.2 "Three-way calls"), `POST /calls/{id}/hold` (`legId` the party held) and `/resume` (in the core, so the phone does not show it, §10.2 "Hold music"; hangup, transfer and park work as usual while held), `POST /calls/{id}/decline` (the actor's own ringing legs, §10.1 steps 4 and 5; 409 when none rings). Without `legId`, transfer, park, consult and hold take the actor's other party, and an actor with no channel in the call must name a leg (422); a leg the call does not hold is 404 `legNotFound`, one still ringing 409 `legNotUp`, an added party's 409 `notBridged`, as its own call is, and with `toCallId` one other than the held party 409 `notHeld`. A `user`'s own scope: the live calls list a call they placed, were called on or answered, or that a leg of theirs rings or is up in right now, and they transfer, park, hang up, consult on, add to, hold or resume only a call they placed, while their own channel is in it, or one they have a leg up in.

**Search** (min. role: user) — `GET /search?q=` (users, ring groups, decisions, menus, contacts; §10.2 "Search")

**Health** (min. role: none (public, unauthenticated — served through the proxy so the §7 external uptime check can reach it)) — `GET /healthz` (`application/health+json`, §6.3 "Health"; 200 for `pass` and `warn`, 503 for `fail`): with `Authorization: Bearer <METRICS_TOKEN>` (§7) the full document with its `checks`, which `system.health` gives admins and owners too; without credentials, with a wrong token and always while the variable is unset, the top-level `status` alone. Its checks: `database:status`, `fail` while the database cannot be opened or read or a migration is pending, `output` `closed` or `migrationPending`, the checks read from tables left out meanwhile; `core:reachable`, `fail` while `core` does not answer within three seconds, else joined by `core`'s own `core:database` and `core:ari`, each `fail` while down; `certificate:sync`, the sync's state (§6.4) as `observedValue` with the last pass as `time`, `pass` for `ok`, `warn` for `unknown`, `pending` and `expiring`, `fail` for `missing`, `failed` and `expired`; `sipBan:helper`, `fail` while the ban helper does not run, its heartbeat in `sip_ban_helper.status` older than 60 seconds or the list it applied not the one `api` last rendered, the heartbeat as `time` (§5.6, §9.1); `trunks:emergency`, `fail` while no trunk carries emergency calls (§9.4 "Emergency trunks"); `mail:relay`, only while a relay is configured, `warn` before the first outcome and while the last check or send failed, `output` the class of the failure, with its `time` (§10.2 "Relay check"); `secrets:keyRotation`, the blobs the current key cannot decrypt as `observedValue`, `warn` while not 0 (§5.4); `config:propagation`, `warn` while a config propagation is owed (§3.1 "Config propagation"); `config:render`, the rows the latest render left out as `observedValue`, `warn` with `output` `skipped` while not 0, naming none of them (§3.1 "Config propagation"); `ringotel:profile` and `ringotel:roster`, `warn` while a tenant profile or roster change has not reached Ringotel (§10.4 "Tenant profile push", "Colleague presence"); `update:automatic`, `warn` from an automatic update's first failed attempt until an update succeeds (§6.3 "Automatic updates"); `media:storage`, only while `MEDIA_STORAGE_MAX` is set, the space the media volume's files take, in bytes, as `observedValue`, `warn` while at or over the limit (§11.6 "Media storage limit"); no version, neither the stack's nor a release's, nothing else of releases, and no configuration values

**API catalog** (min. role: none (public, unauthenticated)) — `GET /.well-known/api-catalog` (RFC 9727): `application/linkset+json` (RFC 9264) with `profile="https://www.rfc-editor.org/info/rfc9727"`, one link context anchored at `https://<FQDN>/api/v1` with `service-desc` → `/api/v1/openapi.json` (`application/vnd.oai.openapi+json`) and `status` → `/healthz` (`application/health+json`), each as an absolute URL on the FQDN

**Icons** (min. role: none (public, unauthenticated)) — `GET /favicon.ico`, `GET /favicon.svg` (black, white under a dark color scheme), `GET /logo.svg` and `GET /logo.png` (192 px) for a light background, `GET /logoDark.svg` and `GET /logoDark.png` for a dark one: static files of `packages/api/static/`, named in the MCP `serverInfo` (§10.5) and linked from the authentication pages (§5.2), and at the paths a client that shows a domain's favicon asks for

**CORS.** Every endpoint that needs no authentication and serves clients on other origins answers any origin with `Access-Control-Allow-Origin: *`, never with credentials: `/healthz`, `/api/v1/openapi.json`, `/.well-known/api-catalog`, the discovery documents under `/.well-known/*`, the icons, `/oauth/register`, `/oauth/token` and `/oauth/revoke`. `api` answers an `OPTIONS` preflight to one of them itself with 204, the endpoint's methods, `Authorization` and `Content-Type` as the allowed headers and a max age of a day. The pages a browser navigates to (`/oauth/authorize`, `/oauth/callback`, the authentication and upload pages), the password-reset endpoints `/auth/resetRequest` and `/auth/reset`, which only the stack's own pages call, and every authenticated or internal path carry none.

**System** (min. role: user) — `GET /system/info` — the version and commit `api` runs and the ones `core` reports (§7 "Version"), each with its process's `startedAt`, and `core`'s `asteriskStartedAt` (§10.4 "After a restart"), `core` as `null` while it does not answer within three seconds, with the latest release, whether `system.update` takes it and the last update's outcome with who asked for it (§6.3 "Updates"), `autoUpdate`: `enabled` (`settings.auto_update`) and `failed`, `{ version, reason, at, attempts }`: the release, reason and time of the last automatic update's failure and the failed attempts on that release, until an update succeeds, else `null` (§6.3 "Automatic updates"), `maintenanceGate`: for `certSync`, `autoUpdate` and, with `HOST_CONTROL`, `reboot` each, the time (`at`) and `reason` the maintenance gate last gave up on it, else `null` (§6.4 "Maintenance gate"), `ringotel.profilePending`, whether a tenant profile change has not reached Ringotel yet (§10.4 "Tenant profile push"), `ringotel.rosterPending`, whether a roster change has not (§10.4 "Colleague presence"), `mail`, the relay's last check or send, `{ ok, at, error }` with, on a failure, its class and the relay's own message, `null` while no relay is configured or before the first outcome (§10.2 "Relay check"), with `HOST_CONTROL` only, `host`: `rebootRequired`, `{ since, packages }` while the host waits for a reboot, else `null`, `rebootScheduled`, `{ at, by }` of the reboot an owner scheduled, else `null`, and `rebootRefused`, why `system.reboot` is refused, or `{ unavailable }` while the host agent's report cannot be read (§6.3 "Host control"), `skippedConfigRows`, the rows the latest config render left out, each `{ type, id, field }`, never the value (§3.1 "Config propagation"), and `stack`: `domain`, the `FQDN`, and `ipv4`, the address SIP and media use (§6.1), `EXTERNAL_IPV4` in the ports mode and `STACK_IPV4` in the macvlan mode; a user gets `api`'s `version` and `stack` alone, since everything else diagnoses the stack, and an error text, a commit or a package name helps an attacker more than a user; admin: `GET /system/health` (`system.health`) — the full health document `/healthz` computes, `status` and `checks` (§10.3 "Health"), which `/healthz` shows only to the bearer of `METRICS_TOKEN`; admin: `POST /system/updateCheck` (`system.checkUpdate`) — asks GitHub for the latest release now, at most once a minute, and answers with `system.info`'s `update`, or 503 with `Retry-After` while GitHub's rate limit is spent (§6.3 "Updates"); owner, with confirmation: `POST /system/update` (`version` optional; `breaking: true` takes a breaking release) — hands the update to the host agent once a backup run finished `ok` within the hour, refused otherwise; not undoable; with `HOST_CONTROL` only, admin: `POST /system/hostCheck` (`system.checkHost`) — has the host agent read the host now and answers with `system.info`'s `host`, the host job following at once (§6.3 "Host control"); with `HOST_CONTROL` only, owner, with confirmation: `POST /system/reboot` (`system.reboot`, `when` `now` or `maintenance`) — reboots the host now or at the next maintenance moment (§6.3 "Host control"); not undoable

**Metrics** (min. role: bearer `METRICS_TOKEN` from `.env`; 404 while unset) — `GET /metrics` (Prometheus, §7); `GET /metrics/litestream` with continuous replication (§6.5)

Versioning: URL prefix `v1`; additive changes only within v1.

Conventions: one casing on the wire, camelCase, for every name a client sees: path segments (`/ringGroups`, `/mailTemplates/missedCall/de`), query parameters (`?ringGroupId=`), JSON fields, enum values (`noAnswer`), event scopes, operation names and mail placeholders. Exceptions are the paths, parameters and fields standards fix (`/oauth/token`, `/.well-known/…`, `/healthz`, `/metrics`; OAuth 2.1's and the discovery metadata's snake_case parameters and fields; RFC 6750's `access_token` query parameter) and the `X-Zamfono-Signature` header.

- Columns are snake_case in the database (§11.1). The operations' zod schemas name the wire fields, and Kysely's `CamelCasePlugin` maps column names, configured with `maintainNestedObjectKeys: true`, since the plugin otherwise recurses into any value that is already an object and rewrites the keys inside JSON columns; JSON columns are therefore parsed in the operations layer, after the row is mapped.
- Enum values are stored camelCase (§11.1), so they need no mapping.
- Storage suffixes do not cross the boundary: `codecs_json` is `codecs` and carries a JSON value, `sso_client_secret_enc` is the write-only `ssoClientSecret`. A unit suffix such as `ringTimeoutS` is meaning, and crosses.
- A secret (every `*_enc` column: the 🔒 settings, a trunk's `password`, a webhook's and a backup target's `secret`) is never returned; a read carries the read-only boolean `<name>Set` instead (`smtpPasswordSet`, `passwordSet`, `secretSet`), saying whether one is stored. A write treats it as a merge patch: omitted keeps it, `null` clears it (422 where the secret is required), a string sets it, whatever the string. A write that changes where a stored secret is sent must carry it too, or answers 422 (§5.4).
- List endpoints page as Google's AIP-158 has it: `?pageSize=` (left out or 0: 50; at most 200, a larger value counts as 200; a negative one is refused with 422), an opaque `?pageToken=` and `?skip=`, the items to skip from the token's position or the start, and return `{ items, nextPageToken, totalSize }`: `nextPageToken` is `null` on the last page, `totalSize` the exact count of the list's items under the request's filters. A token is valid only for the list that handed it out and the request's other parameters it was handed out for; any other is refused with 422. The lists that grow without bound sort as AIP-132 has it, `?orderBy=` a comma-separated list of fields, each ascending unless followed by ` desc`, with ties ordered by id, another field refused with 422: call history by `startedAt` and `endedAt`, the audit log by `createdAt`, recordings by `createdAt` and `durationS`, voicemails by `createdAt`, `durationS` and `caller`, contacts by `displayName` and `createdAt`; left out, each list keeps its own order. Errors are RFC 9457 `application/problem+json`.
- An operation that reads from or acts through `core` (the live calls list, the parked calls, a call action and the own-scope check before it) answers `core`'s refusal with `core`'s status and reason, and any other failure of `core`, `core` not answering included, with 503; `system.info`'s `core: null` and a trunk's `unknown` status are the exceptions their entries name.
- A problem that lists validation issues, a 422 for an invalid input or `audit.undo`'s 409 for a change its operation can no longer take, carries them under `errors` in order from the first, as many as fit as a JSON array into a quarter of the 512 KiB request body limit (§10.2 "Greetings and audio"); `errorsOmitted`, a member present only when issues were left out, counts them. The quarter leaves room for an MCP tool error, which carries the problem as its structured content and again serialised as text (§10.5), so no refusal is larger than a request may be; unbounded, a 512 KiB body could draw some 170,000 issues and 23 MB of JSON.

An **OpenAPI 3.1 document** is generated at build time from the REST route table and the operations' zod schemas (JSON Schema export), once without and once with the operations only host control offers (§6.3 "Host control"), and `api` serves the static file its `HOST_CONTROL` calls for at `/api/v1/openapi.json`, the other's own path answering 404; public like `/healthz`, since it is the same for every stack set up alike and carries no tenant data — the same schemas drive request validation, remote-function validation and the MCP tool definitions (§10.5). Each operation's responses are its `output` (a list's `{ items, nextPageToken, totalSize }` page, a file's bytes in each media type it comes in) and the problem statuses it answers with: its own `problems`, 422, 403 above role `user` or with an own scope, 409 with `confirm`, 401 for a missing token and 400 for a JSON body that is no object. Each operation carries one tag, its area, the first part of its name (`users`, `devices`, `hours`), and the document lists every tag it uses with a line on its area and, where the admin guide has a topic on it, a link to that topic, so a viewer or a generated client groups the operations by area; `info` describes the API (authentication, problems, pages, confirmation, undo, the MCP guide) and names its licence and, as its contact, the public repository's issues, `externalDocs` links the admin guide, the guide's links pointing at the repository's main branch since the document is built before the image learns its release, each parameter carries its field's description, an `{id}` whose field has none naming the path it is an item of ("The id of the `/users` item."), and each option of a `oneOf` or `anyOf` that a property fixed to one value tells apart is titled by the union's name, its schema's in `components` or else the field holding it, and that value (`ForwardTarget: user`, `ForwardTargetInput: user`, `scope: user`), as viewers label an option and code generators name its type. Each resource's schema is named (`User`, `Device`, `OooRule`, `Settings`, …), as are the parts several operations share (`Scope`, `OpeningHours`, `DeviceKey`, `UpdateRun`, `Release`) and those a resource holds (`ContactPhone`, `DecisionCase`, `MenuTarget`, `RingGroupMember`, `TrunkHost`, `HttpHeader`, `SipHeader`, …), a part only a request takes by a name of its own ending in `Input` (`TrunkHostInput`, `HttpHeaderTemplateInput`), which the document keeps as it is, a list's page after its item (`UserPage`), a write's result, the resource with the `warnings` its commit may add, after the resource (`UserWriteResult`), and any other result after its operation (`users.setPresence` → `UsersSetPresenceResult`), and the document lifts each into `components/schemas` and refers to it wherever it appears, so a generated client has one type per resource and a name for every result; a union whose options no fixed value tells apart titles them itself (`OutsideCaller`, `UserCaller`). Where a named schema is a request's or an MCP tool's whole input or output, the published schema writes it out in full at the root, since REST reads a body's fields and an MCP client a tool's `properties` there; the OpenAPI document's responses keep the reference.

### 10.4 Device provisioning (modular)

Provisioning is a pluggable interface with two MVP implementations, `manual` and `ringotel`; a third kind, `yealink`, needs no provider, since its phone fetches its configuration (below):

```ts
interface ProvisioningProvider {
  onDeviceCreated(device, sipCredentials): Promise<{ remoteId } | null>   // the provider's user id, for the audit entry
  onDeviceDeleted(device): Promise<void>
  onCredentialsRotated(device, sipCredentials): Promise<{ remoteId } | null>   // POST /devices/{id}/rotate (§5.2)
  onDeviceBlfChanged?(device, keys): Promise<void>              // PUT /devices/{id}/blf; Ringotel: updateUser options.blfs
  onRosterChanged?(users): Promise<void>                        // any user/extension change; e.g. Ringotel re-renders the branch and per-user blfs lists
  onTenantProfileChanged?(settings): Promise<void>              // codecs, ringotel_max_regs, feature codes, emergency numbers, country: Ringotel updateBranch; language: Ringotel updateOrganization (`params.lang`)
  onPbxRestarted?(): Promise<void>                              // Asterisk restarted; Ringotel: updateBranch with `rereg: true`
  resendActivation?(device): Promise<void>                      // POST /devices/{id}/resendActivation; Ringotel: resetUserPassword
}
```

**`manual`** is always available: a device set up by hand on any SIP softphone or desk phone. A `manual` device has no provider. `POST /users/{id}/devices` answers it once with its **connection settings**, and `GET /devices/{id}/credentials` returns the same set later (audited, §5.2):

- `server` and `domain`: the stack's FQDN;
- `transport` and `port`: for a `tls` device, TLS on 5061 with SDES-SRTP media; for a `plain` device, 5060 over UDP or TCP, whichever `SIP_UDP_ENABLED` and `SIP_TCP_ENABLED` allow (§9.1), accepted only from the device's IP allowlist;
- `username`, which is also the authentication username, and `password`;
- `extension` and `displayName`: the user's extension and name, the caller ID the phone shows;
- `mediaEncryption`: `srtp` for a `tls` device, `none` for a `plain` one;
- `codecs`: `settings.codecs_json` in order;
- `voicemailCode`: the own-voicemail feature code (§9.3);
- `adminPassword`: a `yealink` device's admin password for its phone's web interface (below), `null` for a `manual` one.

No STUN server or outbound proxy is needed: Asterisk handles NAT itself (§9.1). A phone that asks for a STUN server anyway can have the stack's own, `<FQDN>:3478`, unless `STUN_ENABLED` switches it off (§6.1). The admin guide documents tested bring-your-own clients and maps these fields onto each: Groundwire (Acrobits' retail app; one-time purchase, vendor-run push, BLF; the recommended no-subscription mobile option) and MicroSIP (Windows desktop, which needs no push).

**`yealink`** is a Yealink desk phone (T7x/T8x firmware) that fetches its whole configuration from a **provisioning link** entered once on the phone, and fetches it again daily, so later changes reach it without hand edits. It is always `tls`, like a `ringotel` device: a phone that fetches its link over HTTPS against the stack's certificate can register over SIP-TLS against the same one, so `plain` would gain it nothing. `POST /users/{id}/devices` answers it once with its connection settings, as a `manual` device's, and its link, `https://<FQDN>/provision/<token>/`, the token 32 random bytes in base64url of which the device keeps only the SHA-256 (`devices.provisioning_token_hash`). `POST /devices/{id}/provisioningLink` (admin, audited, never undoable, §5.2) answers once with a new link and revokes the one before; the link lives and dies with the device, so a deletion revokes it and its undo restores it. Creation also generates the phone's admin password, 24 random characters (`devices.admin_password_enc`), which the phone's web interface then asks for in place of the factory one; the phone keeps it after the device is deleted, until a factory reset. A new `yealink` device's key list holds its line key and a DND key, `[{kind: "line"}, {kind: "feature", feature: "dndToggle", label: "DND"}]`.

`GET /provision/<token>/<file>` takes no other authentication and renders the file on every request from the data of that moment, so a rotated password, a renamed endpoint (§9.3), a changed key list or tenant profile reach the phone at its next fetch. The phone appends its own file names to the link: a `<file>` ending in `.cfg` gets the configuration, any other, Yealink's `.boot` files included, a 404, as does a token of no live `yealink` device. An answered fetch records its time and client address on the device (`provisioned_at`, `provisioned_from`) rather than an audit entry. The file carries:

- the account from the connection settings above, with the device's label as the account label, SIP over TLS with SRTP compulsory, every codec outside `codecs` disabled (the T7x/T8x line has no Opus, so a tenant's `opus` is left out), and the voicemail key dialling `voicemailCode` with MWI subscribed;
- the phone's own DND and call forwarding disabled, since DND and forwarding live in the core, which lamps, API and forwarding read;
- the phone's call park on in its feature-code mode with the tenant's park code, so its Park soft key and park keys hold the call and dial the code (§10.2);
- the key list (`device_blf_keys`, set through `PUT /devices/{id}/blf`) on the line keys in order from the first: a `blf` entry, an extension or parking slot, as a BLF key labelled as for Ringotel (its owner's name, "Parking 701") that picks up a ringing call through the `pickup` code, a `quickDial` entry as a quick-dial key, a `feature` entry as a key dialling that feature code (`ownVoicemail`, §9.3), for `park` as the phone's own park key, which holds the call and dials the park code as a call of its own, so the slot is read out, or, for `dndToggle`, as a BLF key on the user's DND hint (§9.3 "BLF and presence"), lit while DND is on and toggling it when pressed, a `mailbox` entry, the extension of the user's own mailbox or of a ring group's they belong to, as a BLF key on that mailbox's hint, lit while it holds new messages and opening it when pressed, a `line` entry as the account's line key, which shows its registration and calls, an `empty` entry as a line key left empty, so the entries after it move further along; every other line key is emptied;
- the tenant's time zone (`settings.timezone`, mapped onto the vendor's zone names) and language (`settings.language`), and the device's `ringtone`, a name from the phone's built-in ringtones (NULL = the phone's own choice);
- certificates checked against the phone's trusted roots for the fetch and SIP-TLS alike, SIP requests accepted only from the server, the admin password on both of the phone's web accounts (`admin` and `user`, which otherwise keeps its factory password and the phone warns about it), the stack's STUN server `<FQDN>:3478` (STUN off, with the server cleared, while `STUN_ENABLED` is `false`, §6.1), a daily fetch, and no blinking power LED in power-saving mode.

The phone's network (VLAN, 802.1X, Wi-Fi, static addresses: a wrong value strands it), volumes, firmware and dial plan stay on the phone, since the core routes every call, emergency calls included.

**`ringotel`** drives the Ringotel Admin API: RPC-style `POST https://shell.ringotel.co/api` with a Bearer API key and `{"method": …, "params": …}` bodies. Object mapping:

**Account** (Ringotel Shell) — the operator holds the API key; one account across all customer stacks (key scope below)

**Organization** — one per customer stack, created by `POST /provisioning/ringotel/setup` (§10.3) via `createOrganization`, or adopted by `POST /provisioning/ringotel/adopt` when it already exists (created in the Ringotel Shell, or left behind by a setup whose cleanup failed). The account's API key reaches every customer's organization, so adoption finds the organization only by its id and its domain together, and only while it has no users; it points the named connection, or a new one it creates, at this stack as setup's would be, and writes the organization's `params` as setup does. Required by Ringotel: `name`, a globally unique `domain`, and the `region` (immutable after creation; `3` = Europe/Frankfurt); `packageid` selects the Ringotel plan. Always `hidePassInEmail: true` in the organization's nested `params` object, so onboarding mails carry no plaintext SIP password, and `lang` = `settings.language` there, or `en` where the Shell offers no welcome mail in that language (`ru`)

**Branch** ("connection", the provisioning template) — the stack's Asterisk; one per stack, created by the same setup operation via `createBranch`, with `address` = stack FQDN and SIP-TLS port plus the provision profile below

**User** — at most one Zamfono device of kind `ringotel` per user (`devices_one_ringotel_per_user`), since the Ringotel user already covers every app the person runs and Ringotel keeps extensions unique per organization; `onDeviceCreated` calls `createUser` (parameters under "`createUser` parameters"), an extension change, a change of the person's name or e-mail address, or a password rotation (§5.2) pushes the new values via `updateUser` (§9.3); a device whose Ringotel user is missing when a push needs it gets the user `onDeviceCreated` would give it, recovered within the 24 hours after a deletion as an undo's is (Configuration and lifecycle)

**`createUser` parameters.** `extension` = the user's extension; `username` and `authname` = the SIP username `e<ext>-d<slug>`; `password` = the generated SIP password; display name and e-mail, `''` for a user without one, so Ringotel mails nothing; `status: 1`, since Ringotel sends the onboarding mail only for activated users.

**When a device reaches Ringotel.** An activated user registers against the stack with its SIP credentials before Ringotel accepts it, and Asterisk holds a device only once its write has committed and propagated (§3.1). So `onDeviceCreated`, `onCredentialsRotated` and `onDeviceBlfChanged` run after that propagation, outside the operation's transaction, never inside it. The device's write stands whatever Ringotel answers: a refusal becomes a `warnings` entry of the operation's result naming Ringotel's reason, and `POST /devices/{id}/rotate` pushes the device again (a BLF panel: `PUT /devices/{id}/blf` again). A stack without a Ringotel setup pushes nothing and says so in a `warnings` entry too; setup and adoption provision such a device once they committed and propagated, where a refusal is a `warnings` entry of theirs too and never fails them, so a setup or adoption that rolls back has created no Ringotel user. An undo that restores a `ringotel` device, or its user, pushes it the same way, after the undo propagated. Device pushes run one at a time, each sending the device as the database holds it when its turn comes, so Ringotel ends up with the last committed write whatever order the requests would have reached it in; a device deleted by then is not pushed (`skipped`). Each of these pushes appends an `audit_log` entry of its own (§5.7), operation `ringotel.push` on the device, attributed to the caller of the operation it follows, with `outcome` (`pushed`, `refused`, `skipped`), `trigger` (the operation: `devices.create`, `devices.rotate`, `devices.setBlf`, `audit.undo`, `provisioning.ringotelSetup` or `provisioning.ringotelAdopt`, or `api.start` for the push of every device after a restart that dropped the pushes waiting for an owed propagation, §3.1, attributed to the job) and either `ringotelUserId` or `reason` as its changes, so what Ringotel answered outlives the result and the logs. Ringotel reports some refusals inside an HTTP 200 `result` (`{"error": …, "status": -1}`); those count as refusals as much as a top-level `error`. An operation that calls Ringotel before it commits (setup, adoption, `provisioning.ringotelOptions`, `devices.delete`, and `users.delete` or `users.erase` of a user with a `ringotel` device) makes those calls before its transaction opens, so no write lock waits on Ringotel, and checks again in the transaction what a concurrent write could have changed since (a stack set up meanwhile refuses with 409, and the organization or connection the losing call created is deleted again; a profile or roster changed meanwhile leaves both pending). A deletion's Ringotel call takes the device pushes' turn and keeps it until its write is in the transaction, so no push re-creates the user; a deletion that does not commit pushes the device's stored credentials again, so a device that stays live keeps its Ringotel user. It gives its caller a refusal as a 502 carrying Ringotel's message; every push that runs after the commit makes it a `warnings` entry instead.

**Key scope.** Ringotel scopes API keys to the account, so the key in each stack can manage every customer's organization: a compromised stack (`.env` plus database, or an owner token) reaches every customer's Ringotel organization. Accepted for the MVP; the mitigation is an operator-side provisioning service that holds the key and that the stacks call with a per-stack credential.

**Branch provision profile.** Zamfono owns the keys it sends in the branch's `provision` object: the provider sends all of them at setup and on every `updateBranch` push, so a value of one of them edited in the Ringotel Shell is overwritten at the next push. `updateBranch` merges the keys of `provision` into the stored object, so a key Zamfono does not send keeps whatever the Shell or an earlier push stored. These settings make Ringotel behave as a thin SIP client of the Zamfono core:

- `protocol: sips`, `nosrtp: false`; `codecs`: the tenant's `settings.codecs_json` in order, filtered to what Ringotel supports (`Opus`, `G.711 Alaw`, `G.711 Ulaw`; G.722 is dropped), each with `frame: 20`, re-pushed via `updateBranch` when the setting changes; `dtmfmode: rfc2833`;
- `features: "pbx"`, with the feature objects set so that DND, voicemail and forwarding execute in the core:
  - `dnd.on` / `dnd.off` and `vmail.ext` carry the Zamfono feature codes (§9.3);
  - `vmail.unsolicited: false`, so the app subscribes for MWI as §9.3 describes;
  - the `forwarding` codes stay empty, since forwarding is configured through `PUT /users/{id}/forwarding` (§10.3) and a Ringotel-side forward would bypass the core;
  - `callpark.park`, `callpark.retrieve` and `callpark.subscribe` are empty, Ringotel's "Asterisk" preset, since each is a prefix added to the slot: the app parks by transferring the call to the slot, retrieves by dialling it and subscribes to its hint (§10.2, §9.3); `callpark.slots` lists the parking-slot extensions, so the app shows the slots with their state.
- the call-routing and registration keys, as `docs/ringotel.yaml` documents them after reading them back from a live branch, one Shell control at a time:
  - `internalRouting: 1` ("Route internal calls through PBX only"; Ringotel's default 2 routes them through the PBX only "if possible"), `extst: true` (users' calls to their own extension number) and `extvc: true` (video calls), so every call passes through the PBX, since history, recording and presence depend on the core seeing every call; the legacy `internal` key has no effect beside it and is not sent;
  - `keepCallerName: true` ("Prioritize Caller Name from the PBX"), so the caller-ID name set by the core's contact lookup (§10.2) wins over app-local contacts; `displayname: ""`, the name the app itself sends to the PBX, stays empty, since the core sets the caller-ID;
  - `keepreg: true`, so an app that is closed stays registered for its push; `regexpires: 120`, the registration TTL in seconds (Ringotel's default 3600), so a registration Asterisk lost returns within two minutes even without "After a restart" below; `inboundFormat: ""`, no rewriting of incoming numbers, which the core normalizes already (§9.4).
- `emergency`: one `{title, number}` per number of `settings.emergency_numbers_json` (§11.4), the number as its own title, re-pushed via `updateBranch` when the setting changes, after the change committed (Tenant profile push below); the mobile apps dial these through the phone's cellular dialer (§10.1 "Emergency calls").

An existing branch takes these values at its next push (setup, adoption, a roster or profile change, a re-registration after a restart); a key an earlier release sent and this one leaves out, such as `internal`, keeps its stored value.

**Tenant profile push.** A `PATCH /settings` that changes a column the profile carries (codecs, `ringotel_max_regs`, feature codes, emergency numbers, country, language) stores it and propagates it to Asterisk and `core` first; `onTenantProfileChanged` runs after that, outside the transaction, as a device's push does, so a Ringotel outage never fails the write nor keeps the PBX from the new values. This holds for every profile column alike rather than for the emergency numbers alone, since one `updateBranch` carries the whole profile. While Ringotel is set up, the write also sets `settings.ringotel_profile_pending` in its own transaction, so an `api` that stops before the push still owes it; the push clears it once Ringotel took both its `updateBranch` and its `updateOrganization`. A refusal of either keeps it set, is a `warnings` entry of the result naming Ringotel's reason, and, like every outcome, is appended to `audit_log` as `ringotel.profile` on the settings (§5.7) with `outcome` (`pushed`, `refused`, `skipped`), `trigger` and, unless pushed, `reason`, attributed to the caller (`trigger` `settings.update`, an undo replaying it included). Setup and adoption, which write the connection's profile and the organization's `params` alike, clear the marker as well; a roster change or the re-registration after a restart, whose `updateBranch` carries the branch's profile, the country included, but not the organization's language, leaves it set. Beyond that, `api` tries once more at its start and at each Asterisk start, announced as `asterisk.started` or found unhandled when the internal event stream connects (After a restart), before that start's re-registration or, while a propagation is owed (§3.1), once one has succeeded, as `ringotel.profile` with channel `job` and `trigger` `api.start` or `asterisk.started`; a stack no longer set up with Ringotel drops the marker as `skipped`. A refusal waits for the next such moment: no timer retries, so nothing loops. `GET /system/info` shows the marker as `ringotel.profilePending`, and `/healthz` as its check `ringotel:profile`.

A Ringotel user registers up to `maxregs` times (desktop and mobile). That number is `settings.ringotel_max_regs` (§11.4, default 3, the value the Admin API's examples use): the provider writes it into the branch profile, and the endpoint renderer writes the same value as every `ringotel` device's `max_contacts`, so changing the setting moves both sides in one operation. Endpoints carry `remove_existing=yes`, so a reinstalled or roaming app replaces its own stale contact instead of being refused until that contact expires. A `manual` device is one phone and gets `max_contacts=1` with the same `remove_existing=yes`; PJSIP's own default of 0 would accept no registration at all.

**Colleague presence (BLF).** The provider maintains the branch's `blfs` provision list (`[{number, title}]`), one indicator per user, ring-group, decision and menu extension in the tenant, titled by its owner's name (parking slots show under the branch's `callpark.slots`), pushed via `updateBranch` on every user or extension change, a decision's or menu's rename while it has an extension included; that is what a device shows by default. The roster push (`onRosterChanged`, with the `updateUser` of each user whose extension, SIP username, name or e-mail moved) runs once the change committed and propagated, as a device's push does, so a Ringotel outage never fails a user, ring group, decision, menu or parking slot write and a renamed app registers against an endpoint Asterisk holds. While Ringotel is set up, the write sets `settings.ringotel_roster_pending` in its own transaction; a push Ringotel took clears it, and a refusal keeps it set, is logged and is a `warnings` entry of the result. Every attempt is appended to `audit_log` as `ringotel.roster` on the settings (§5.7) with `outcome` (`pushed`, `refused`, `skipped`), `trigger` and, unless pushed, `reason`, attributed to the caller (`trigger` the operation that changed the roster). `api` pushes the whole roster, every live user's `updateUser` included, once more at its start and at each Asterisk start, after the pending tenant profile (Tenant profile push) and with the same rules: channel `job`, `trigger` `api.start` or `asterisk.started`, a stack no longer set up with Ringotel drops the marker as `skipped`, and no timer retries, so nothing loops. Setup and adoption, which write the whole roster, clear it. `GET /system/info` shows the marker as `ringotel.rosterPending`, and `/healthz` as its check `ringotel:roster`. A user narrows their own device's panel through `PUT /devices/{id}/blf`, an ordered list of extensions and parking slots (`{kind: "blf", ext}` entries) stored in `device_blf_keys` and pushed as the Ringotel user's `options.blfs` via `updateUser`, with each title taken from the extension's owner or reading "Parking 701"; an empty list means the branch default. Whether Ringotel treats the per-user list as a replacement of the branch list or as an addition is not stated in the Admin API description and is settled on a live branch. The apps subscribe to the §9.3 hints and display PBX-truth presence, desk-phone calls and DND included. Ringotel's own in-app presence reflects only calls its cloud handles.

**After a restart.** A new Asterisk holds none of the registrations over TLS or TCP the one before held, the Ringotel apps' among them, whether Asterisk alone restarted, the stack or an update recreated it: it removes them at start, and the `astdb` volume keeps only those over UDP (§9.1). `core` reports when the Asterisk it is connected to started (`asteriskStartedAt` of its internal `GET /internal/version`, read from ARI's `startup_time`, `null` while ARI is down), and announces it on the internal event stream each time its ARI connection opens, as an `asterisk.started` frame for `api` alone that is never relayed to `/events` or webhooks; `api` also reads `/internal/version` each time that stream connects or reconnects, since a start announced while it was down went unheard, and nothing polls. For an Asterisk start it has not handled, while Ringotel is set up, `api` calls `onPbxRestarted` once: the provider sends `updateBranch` with the branch's fields and `rereg: true`, the Shell's "Reset registrations", and Ringotel re-registers every user of the connection. The attempt is appended to `audit_log` as `ringotel.rereg` (channel `job`, entity `settings`, `outcome` `reregistered` or `refused` with `reason`, and `asteriskStartedAt`), and a refusal is logged; it is never retried for the same start, so nothing loops. `settings.ringotel_registered_at` is what remembers across an `api` restart: the re-registration, a refused one included, setup and adoption set it to their time, and a start older than it needs nothing, since the apps registered against that Asterisk afterwards. A normal push never sends `rereg`. The trunks of the stack itself that register over TCP or TLS are registered afresh by `core` for each such start (§9.4 "Provisioning and status").

The Admin API description carries no provision object for caller-ID restriction; the app dials the `#31#` and `*31#` prefixes (§9.3) like any digits.

**Configuration and lifecycle.** The provider is configured in `settings`: `ringotel_api_token_enc`, `ringotel_org_id`, `ringotel_branch_id` (§11.4). The key comes from `RINGOTEL_API_TOKEN` at first boot, which `setup.sh` asks for (§6.3 "First boot"), or from an owner's `settings.update`; the first boot stores it unchecked, so the first call that uses it, normally `POST /provisioning/ringotel/setup` right after the first login, is the one a wrong key fails. End-user onboarding, QR login and mobile push are handled entirely by the Ringotel platform through its activation e-mail and QR code. `onDeviceDeleted` runs `deleteUser`, which frees the extension at Ringotel the moment Zamfono frees it (§5.9); Ringotel keeps an extension unique per organization, so a retained user would block the next holder of that extension. Undo of a `ringotel` device deletion calls `recoverDeletedUser`, which Ringotel accepts for 24 hours after the deletion and which keeps the person's app logins; after that window undo re-runs `createUser`, and the person onboards again through a new activation e-mail. A person who lost or never received that e-mail gets a new one from `POST /devices/{id}/resendActivation` (admin, `confirm`), which calls `resetUserPassword` with `noemail: false`: Ringotel gives the device's user a new app password and mails a new welcome mail, which links to Ringotel's page showing it, so the app signs out on every phone until the person signs in again, and the call cannot be undone. The password Ringotel returns is neither stored, logged nor returned. It answers 422 for a device of another kind, 409 for a user without an e-mail address or a stack without a Ringotel setup, and Ringotel's refusal as a 502; it runs in the device pushes' turn, so a device created a moment ago has its Ringotel user by then, and is audited as a pure action (§5.8).

**Further providers** can be added behind the same interface post-MVP, in this order of preference:

1. Acrobits Cloud Softphone: the same category as Ringotel, with a provisioning API, vendor-run SIPIS push and deep SIP and BLF support. Implementing it second also proves the interface generalizes beyond Ringotel's object model.
2. SessionCloud/SessionTalk: transparent low pricing, explicit Asterisk support, QR credential provisioning, multi-tenant branding; a match for the cost-conscious 5–20-seat segment.
3. Bria: only on concrete customer demand; quote-based enterprise sales and the least API-shaped provisioning.

Linphone and Zoiper are not candidates for mobile, since their push reliability would fall to Zamfono, which §2.3 rules out. Desk-phone vendors beyond Yealink become kinds of their own beside `yealink`, each a renderer of the same provisioning link, one at a time; redirect services and DHCP option 66 stay out.

### 10.5 MCP interface

The `api` service exposes the v1 operations as a Model Context Protocol server over Streamable HTTP at `/mcp`. Any MCP client — Claude Code, Codex, ops tooling, later the tenant UI's assistant (§12) — can administer the stack conversationally. In the MVP, which has no UI, this is the human-friendly admin surface.

**Protocol revision** 2026-07-28, the only one the server speaks: a client opening with a 2025-era `initialize` is refused as speaking an unsupported revision, so a client must be one that speaks 2026-07-28, such as Claude Code from v2.1.274. The server is stateless: there is no `Mcp-Session-Id`, and version, client info and capabilities travel in each request's `_meta`. It implements `server/discover`, every result carries `resultType`, list results carry `ttlMs` and `cacheScope`, and `tools/list` returns tools in a deterministic order so clients can cache and hit prompt caches. Its `serverInfo` is `{ name: "zamfono", title: "Zamfono", version, websiteUrl, icons }`: the version of §7, the repository `https://github.com/zamfono/pbx` as the website, and the logo the stack serves itself (§10.3 "Icons") under `https://<FQDN>`, an SVG and a 192 px PNG each for a light and for a dark background.

**Context budget.** What a client loads at session start is the server `instructions` and the tool list, so both stay small. `instructions`, returned by `server/discover`, is under 512 characters and self-contained: what Zamfono is, that every write is audited and undoable, to call `zamfono.help` before configuring anything, and to take no password or API key in the chat but ask for it with `zamfono.secret` (Secrets). Tool descriptions are one line each.

Everything longer sits behind the read-only tool `zamfono.help(topic)`, which returns the requested section of the admin guide (`docs/guide/*.md` and `docs/guide/recipes/*.md` in the repository): the mental model with entities and the forward-target vocabulary, the routing order, recipes (onboard an employee, vacation rule, diagnose a bad call, undo), a glossary, and guardrails. A tool carries this because every client supports tools, whereas MCP resources are not documented for Codex. The same guide files ship as the reference files of the Claude Code skill (§12).

**Prompts.** The recipes are also published as MCP prompts through `prompts/list`, one per recipe with its parameters, for clients that surface prompts in their UI.

**Tools** derive from the operation registry (§10.3): the operation's `name` is the tool name, its `description` the tool description, its `input` schema exported as JSON Schema the tool input schema, its `output` schema the tool's `outputSchema` (for a file or an upload, the link's `{ url, expiresAt }`), `readOnly` the tool's `readOnlyHint`, and the presence of `confirm` its `destructiveHint`. Tool handlers invoke the operation itself, so RBAC and auditing behave exactly as for REST; a call's arguments are validated against the operation's own input schema before it runs, and an invalid one is refused as a tool execution error in the MCP SDK's words rather than as REST's 422 problem; its issues are bounded as a problem's `errors` are (§10.3, conventions), with the count of those left out last, as `<n> more issues left out`. A request the SDK refuses itself, before any handler runs, as a JSON-RPC error, such as a prompt's arguments that are not strings, whose message lists every issue, or a header and body that disagree, whose message and `data` quote both, has an error larger than a quarter of the request body limit cut down to fit it: its message to its first 21,845 characters, followed by `… <n> more characters left out`, its `data` left out and the message saying so as `(its data left out)`, so this refusal, too, is no larger than a request may be. A response echoes the request's `id`, which may take most of a request, so where such an error, or a tool's refusal of its arguments, would still make the response larger than the request body limit, its message, or the refusal's text, is cut further in the same way until the whole response fits, the `id` kept whole. Coverage: read tools for active calls, call history, trunk and registration status, voicemails and config inspection, and mutating tools for the full configuration surface.

**Audio.** `voicemails.audio` and `recordings.audio` return `{ url, expiresAt }` over MCP, not the file: MCP clients do nothing with audio content. `url` is the operation's REST endpoint with the call's `format`, if any, and an `access_token` query parameter (RFC 6750 §2.3), so it opens without the session's bearer token, in a browser or a player. The token is an HS256 JWT signed with `JWT_SECRET`, its `typ` `download+jwt` setting it apart from an access token, so neither is accepted in place of the other; it names the tool call's user and OAuth client, its `aud` is the endpoint's path, the one file it opens, and it expires five minutes after the call (`expiresAt`). The download acts as that user, with the role they hold at that moment (§5.3), and its response carries `Cache-Control: private`, as RFC 6750 §2.3 asks of a token in the URI.

**Uploads.** `audio.create` and `users.setVoicemailGreeting` take no file over MCP: the tool takes the operation's other fields and returns `{ url, expiresAt }`, an upload link, refused as the operation would be for a role below its own or for invalid fields. A `user` asking for a link to another user's upload is refused with 403 up front, as the operation's own-scope check (§5.3) refuses its run. `url` is `https://<FQDN>/upload/<path>`, where `/api/v1/<path>` is the operation's REST endpoint, with the call's other fields as the query and an `access_token` parameter: a JWT like a download link's, its `typ` `upload+jwt`, its `aud` that REST path, expiring five minutes after the call. A `POST` of the file to the link as multipart form data, field `upload`, runs the operation as the call's user and OAuth client, audited with channel `mcp` like the tool call, and answers as the REST endpoint does. Opened in a browser, the link shows a page in the tenant's language with a file picker that runs the operation the same way, for a person handed the link by a chat assistant; an expired link shows that it has expired. The link authenticates by its token alone, so its `POST` needs no `Origin`, and its responses carry `Cache-Control: private`.

**Secrets.** A password or API key never passes through a chat: assistants rightly refuse one typed there, and a chat keeps it. The tool `zamfono.secret`, which is no operation, takes a `label`, what the person is asked for, and asks the person for it on the stack's own page. It opens an entry for the call's user and OAuth client and answers with `{ ref, entered, url, expiresAt }`: `ref` is `zsr_` followed by the entry's id, 256 random bits in base64url, `entered` whether the person has saved the value, and `url`, left out once they have, is `https://<FQDN>/secret/<id>` with an `access_token` parameter, a JWT like an upload link's, its `typ` `secret+jwt`, its `aud` that path, expiring with the entry. Where the request's capabilities declare URL-mode elicitation, the call first returns an `input_required` result whose `inputRequests` carry the link as a URL-mode `elicitation/create` and whose `requestState` is the entry's id, which acts for the entry's own user and client alone and so needs no signature; the client's second call gets the result on `accept`, and on `decline` or `cancel` the entry is closed and the call refused. The client shows the link and takes the answer itself, so the model sees neither: a result after `accept` carries, after the text block of its value, a second one saying the person was shown the page and either saved the value there, `url` then left out, or has not saved one yet. Opened in a browser, the page shows in the tenant's language the OAuth client's name and the label, and takes the value in a password field; saving it again replaces it. A tool call then carries `ref` in place of the value. Before the operation runs, a reference of the caller's own in a write-only secret field, `password`, `secret` and the members of a `secret` object, `smtpPassword`, `ssoClientSecret`, `ringotelApiToken`, and the `value` of a header with `secret: true`, is replaced by its value; one anywhere else is refused with 422, since its value would reach a reply, as is one unknown, expired, used or another's, and one whose value is not saved yet with 409. A call that succeeds closes the entries it used, so a reference works once. An entry lives in `api`'s memory alone, never in SQLite, and is deleted with its value ten minutes after it opened, which leaves the person time to fetch a key from another system; a restart drops it, and the person enters the value again.

**Confirmation over MCP.** A tool with `confirm` pauses before running and asks the person through elicitation: the call returns an `input_required` result whose `inputRequests` carry one boolean field with the question, the client answers with `inputResponses`, and the tool runs only on an affirmative answer. The client answers the elicitation itself and calls again with the model's own arguments, so the model sees no question: a result run on an affirmative answer carries, after the text block of its value, a second one saying `The person confirmed this in the client's confirmation dialog before it ran.`, its `structuredContent` unchanged, and one run on `confirm: true` in the input, which the model sent itself, carries none. Claude Code offers the capability; Codex advertises it but declines every request at the time of writing. With a client that lacks it, and whenever a client declines the elicitation, the tool mirrors the REST contract: the first call returns the question and `confirmationRequired`, the second must carry `confirm: true` in its input. On such clients the human gate is the client's own permission prompt for tools marked destructive, which is why the hint is set even though it is advisory; the guard there is as strong as a REST call with `confirm: true`, and no stronger.

**Auth** follows the MCP authorization spec on OAuth 2.1. The endpoint publishes protected-resource metadata pointing at the stack's own authorization server (§5.2), so MCP clients connect via Client ID Metadata Documents or dynamic registration plus PKCE, without manual token handling. A server application may present a personal access token instead (§5.2), and acts as its user without an OAuth client. An MCP session acts as the authenticated user with that user's role, and mutating tool calls appear in `audit_log` under that actor with channel `mcp` and the MCP client's OAuth client id and name, so "was that you or your assistant" has an answer.

### 10.6 Realtime events (WebSocket `/events` + webhooks)

Consumers are the future admin frontends, the operator's tooling and integrations. End-user softphones are not consumers; they use SIP-native BLF and MWI. The WebSocket is served by the `api` process on its HTTP port, with `ws` attached to the server in `server.ts` (§10).

**Authentication** happens in the first message: the client sends `{ "type": "auth", "token": "<token>" }` as its first frame, an access token or a personal access token (§5.2), and the server closes a connection that sends anything else first, or nothing within 5 s. A frame over 4 KiB, far more than the auth frame needs, closes the connection with 1009 before it is read. The token never travels in the URL, since Caddy logs every request line and a log shipper forwards it off the host (§7). Once any write operation commits, once a session is revoked (§5.2 "Tokens"), and when the personal access token of an open socket reaches its `expires_at`, the server checks every open socket against its user and credential again: a socket whose user is deleted or holds another role than at the handshake, whose access token's session has ended, or whose personal access token is revoked or expired, is closed with code 4401, and the others see the ring-group mailboxes of their current memberships. A socket otherwise lives until either side closes it, with no re-authentication on it: an access token running out after its 15 minutes does not end a socket it opened while its session lives.

Visibility follows roles: `admin` and `owner` receive every event; a `user` receives events about themselves (own presence, own calls, and voicemails for the mailboxes they may read, §5.3) plus the tenant-scope `ooo` and `hours` events. A call is a user's own while the live calls list it for them (§10.3 "Live calls"): a user whose leg starts ringing it receives its current state, one it stops being the call of while it goes on, their leg having stopped ringing or left, receives `ended`, and nothing of it after; neither event goes to an admin or a webhook. An admin and a webhook instead receive `call.legs` whenever a leg of a live call starts ringing, stops ringing or leaves while the call's own state is unchanged, so its legs over `call.state` and `call.legs` tell them, for every user, when the call started ringing for them, was answered by them and stopped being theirs; a `user` does not receive `call.legs`.

Server-to-client messages, each also carrying the envelope's own `id` and its time `at` (ISO 8601), left out below:

```jsonc
{ "type": "presence",  "userId": "0198a4f2-…", "status": "busy", "peer": "+49…", "ringGroupId": "0198b7c1-…" }
{ "type": "call.state", "callId": "0198c2d4-…", "state": "ringing|up|ended", "peer": "…", "ringGroupId": "0198b7c1-…", "userId": "0198a4f2-…", "legs": [{ "id": "0198c2d5-…", "role": "caller", "state": "up", "trunkId": "0198f0b3-…" }] }   // legs: as §10.3 "Live calls" lists them at the event, [] once ended
{ "type": "call.legs", "callId": "0198c2d4-…", "state": "ringing|up", "peer": "…", "ringGroupId": "0198b7c1-…", "userId": null, "legs": [{ "id": "0198c2d6-…", "role": "callee", "state": "ringing", "userId": "0198a4f2-…", "deviceId": "0198a5e0-…" }] }   // the call's legs changed, its state did not; admins and webhooks only
{ "type": "voicemail.new", "voicemailId": "0198d0aa-…", "mailbox": "ringGroup:0198b7c1-…" }
{ "type": "ooo", "scope": "tenant", "active": true, "startsAt": null, "expiresAt": "2026-08-01T00:00:00Z" }
{ "type": "hours", "scope": "ringGroup:0198b7c1-…", "open": false }          // scope: tenant | user:<id> | ringGroup:<id> | menu:<id>
{ "type": "trunk.status", "trunkId": "0198f0b3-…", "status": "unreachable" }
{ "type": "sipBan.added", "banId": "0199a1c3-…", "address": "203.0.113.7", "protocol": "udp", "expiresAt": "2026-10-05T13:00:00Z" }   // protocol udp or tcp (TCP and TLS); expiresAt null: permanent
{ "type": "history.appended", "callId": "0198c2d4-…" }
{ "type": "backup.started", "targetId": "0198e511-…", "runId": "0198e6c0-…" }
{ "type": "backup.finished", "targetId": "0198e511-…", "runId": "0198e6c0-…", "snapshotId": "…", "bytesAdded": 580000, "bytesTotal": 27000000, "durationS": 42 }
{ "type": "backup.failed", "targetId": "0198e511-…", "runId": "0198e6c0-…", "error": "…" }
```

Subscribers render presence, live call state and OOO status from this stream, without polling; a hold or resume through the API sends the call's `call.state` again, for its legs. A connection that stops reading is dropped once 1 MiB of events waits unsent on it.

**Webhooks.** The same events are delivered as HTTP POSTs to admin-configured endpoints from the `webhooks` table: URL, per-hook secret, custom headers (Request headers below), optional event-type filter, and an `active` flag that is off on creation and switched on with `PATCH` once the receiver is ready. `api` delivers at least once from the `webhook_deliveries` outbox: three attempts with exponential backoff and a 5 s timeout per request. A delivery's row holds the body, its attempt count and when the next attempt is due, and is deleted once the delivery succeeds or its third attempt fails, or when its hook is deleted or switched off, each checked again before every attempt; switching a hook on again brings back none of its dropped deliveries; a delivery still pending when `api` restarts resumes from its row, after what remains of its backoff. Each POST carries the JSON event, an event id for consumer-side deduplication, the hook's custom headers, and an `X-Zamfono-Signature` header holding the HMAC-SHA256 of the body with the hook's secret. One delivery whose three attempts all fail marks the hook `failing` in `GET /webhooks`, and the next delivery that succeeds marks it `ok`; a hook is never auto-disabled. A delivery whose hook secret or secret headers cannot be decrypted (§5.4) fails at once, without a retry, for the reason `secret unreadable — set a new secret`. A delivery connects only to an allowed address (§3.1 "Outbound targets"): never loopback, link-local or the stack's own network, a private network only while `ALLOW_PRIVATE_TARGETS` allows it, checked as the connection is made, and over plain `http://` a private network alone, a name resolving to a public address failing the attempt as `plain HTTP to a public address`; a URL naming a loopback, link-local or unspecified address literal, or `http://` with a public one, is refused with 422 when it is written. It follows no redirect, which could lead where the check did not look: a 3xx answer is a failed attempt like any other that is not 2xx. A failed delivery's reason is its last attempt's: the HTTP status (`HTTP 404`) or the class of error (`timeout`, `DNS lookup failed`, `forbidden address`, `plain HTTP to a public address`, `TLS error <code>`, `connection refused`, …), kept as the hook's `lastError` and `lastErrorAt`; while it is failing, `failingSince` and `failedDeliveries` say since when and how many deliveries failed, `null` and 0 again once one succeeds. `api` logs a warning with the URL, without credentials or query, the reason and the event type when a hook turns `failing`, whenever the reason changes while it stays failing, and once a day while it keeps failing for the same reason, and logs its recovery; `webhooks.last_logged_at` keeps the time across restarts.

**Request headers.** A webhook, an after-call request and a call flow's HTTP request each take `headers`, a list of `{ name, value, secret }` sent with every request, mirroring a `sip` target's custom headers (§9.4 "Header templates") where HTTP forces no difference: names unique without case, a value with a control character refused, each value trimmed and a header that renders empty left out. The differences:

- a name is any HTTP field name, an RFC 9110 token of 1 to 64 characters, not only `X-`, since `Authorization` is the main use; refused with 422 are the fields the request sets itself, `Host`, `Content-Length`, `Content-Type`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `TE`, `Trailer`, `Upgrade` and `Expect`, and `X-Zamfono-Signature`, in any case;
- there is no cap per value, a bearer token often exceeding the 256 bytes a SIP header value is cut to for UDP's sake, and the headers together take at most 8 KiB as written, name, `: ` and value, the common limit of a receiver's header buffer;
- a header with `secret: true` holds a credential: its value is stored encrypted (§5.4), never returned, read back as `{ name, secret: true, secretSet: true }`, and kept by a write that names the header without a `value`, so headers that were read can be written back; a header that is no secret needs its value;
- nothing is sent unless given: there are no default headers;
- an after-call request's and a call flow's values are templates of the call (§9.4 "Templates"). A webhook's are literal text, since an event belongs to no call whose values they could read, and a value with a `{{` is refused with 422 rather than sent as written.

`headers` is replaced as a whole by a write that gives it. A change of headers with a secret one among them, before or after, cannot be undone (§5.8).

**HTTP requests.** An after-call request (below) and a call flow's HTTP request (§10.1 step 7) are configured as the same block: `method`, one of `GET`, `POST`, `PUT`, `PATCH` and `DELETE`, of which `GET` and `DELETE` send no body; `url`, an `http(s)` URL or a template of one whose scheme, host and port are literal (§9.4 "Templates"), under the address rules of §3.1 "Outbound targets", plain `http://` to a private network alone; `headers` as above; an optional `body` template with its `contentType`, `application/json`, `application/x-www-form-urlencoded` or `text/plain`, the two given together or not at all and neither with a method that sends no body (422); and a signing `secret`, write-only and read as `secretSet`. Each value a template substitutes is escaped for where it lands: as a URL component in the URL, by the content type in the body, control characters stripped in a header. A request with a secret carries `X-Zamfono-Signature`, the HMAC-SHA256 of the body it sends, of the empty string where it sends none. The block's validation, its rendering and the one function that sends a request, with the address check, no redirect followed, the timeout and the signature, and that names why one failed, live in `packages/shared`, used by `api` for webhooks and after-call requests and by `core` for a call flow's request.

**After-call requests.** A forward target of kind `external`, `sip` or `webSocket` may name an after-call request, `afterCall` (§10.3 "Forward targets"): an HTTP request sent after each attempt of that target, so that a system of the tenant's can do its work once a forwarded call is over, without reading the routing trace, which is no contract and empty at level `none`. Only an `admin` or `owner` sets one, since it sends the call's record to whatever URL it names; a `user` reads a target that has one as the managed marker.

- An attempt is every time the target is applied: it answered, failed, timed out or was given up for its fallback, a template that rendered no usable value included. Each target of a fallback chain reports its own attempt; so do a ring-group member's followed forward and a party added through an own DID, which never follow their fallback (§10.1 step 7). An external number that is one of the tenant's own DIDs is entered internally and is no attempt.
- The request is sent once the call's history row and every recording of the call are written, not at hangup, since a recording is mixed after the call (§10.2 "Recording semantics"), so the recordings it names exist; one that was not made at the storage limit, or whose mix failed, is absent. `core` notes each attempt on the call as it ends, with the template values of that moment, and posts the call's attempts to `api` then (§3.1 "HTTP requests").
- Delivery is the webhooks': a row of `webhook_deliveries` per attempt, three attempts with backoff and a 5 s timeout, the address check with no redirect followed, the signature under the request's secret, and the request's own `lastStatus`, `lastError`, `failingSince` and `failedDeliveries`, logged as a hook's are. A row holds the call's id and the attempt, not a body: each delivery attempt builds the request anew. A delivery whose request is gone, taken off its target or deleted with it, is dropped with no status; one whose call is no longer in the history, or whose URL template renders no URL, fails at once.
- Without a `body`, the request is a `POST` of the call's record as JSON: the call as `GET /calls/{id}` returns it to an admin, without `log`, which is a diagnostics format and can hold SIP header values; `recordings`, the call's recordings as `{ id, userId, durationS, createdAt }`; and `target`, the attempt: `{ forwardTargetId, kind, external | trunkId and user, outcome, cause, startedAt, endedAt }`, a bot's URL left out since it carries the bot's token. `outcome` is `answered`, `failed`, or `cancelled` for a ring-group member's leg still ringing when the group's ring ended; `cause` is `null` for an answer, else what the trace's `fallback` line names: the far end's final SIP status, or what kept the target from answering, `templateInvalid` among them. With a `body`, the rendered template is sent instead, the record being the placeholder `cdr` beside the call's own (`{{cdr.fromUri}}`, `{{cdr.target.outcome}}`, `{{cdr.recordings.0.downloadUrl}}`), one documented shape for both.
- With `recordings` naming `download`, `delete` or both, each recording of the record also carries `downloadUrl`, `deleteUrl` or both: the recording's REST endpoints (§10.3) with an `access_token` query parameter. The token is an HS256 JWT signed with `JWT_SECRET`, its `typ` `recording+jwt` setting it apart from every other token; it names the forward target, its scope and, as `aud`, that one recording's path, and expires an hour after it was made, time enough for a receiver to fetch and file the audio. It is made for each delivery attempt and stored nowhere, so no credential sits in the outbox and a retry never sends an expired one. A `GET` of `downloadUrl` answers the audio, with `format` as the endpoint takes it; a `DELETE` of `deleteUrl` removes the recording at once and for good, as every recording's deletion is (§5.8), asking no confirmation, the link being its holder's decision already. Both act for no user: the delete is audited as the after-call request of its forward target (§5.7), and the token opens nothing else.

## 11. Data Model (SQLite)

WAL mode, `foreign_keys=ON`, write ownership split per §3.1 (`api` = config tables, `core` = runtime tables; primary-writer rule). Kysely migrations applied by the one-shot `migrate` service (§6.3); schema types generated for both processes from the shared package.

### 11.1 Schema conventions

**Ids.** Every entity table has a `TEXT PRIMARY KEY` holding an app-generated UUIDv7 (RFC 9562), produced by a maintained library such as `uuid`, never by a hand-written implementation. UUIDv7 ids are non-enumerable, globally unique (snapshots, stack migrations and a future multi-tenant consolidation, §12, never collide) and time-ordered, so index inserts stay append-ish and ids sort roughly chronologically. The internal SQLite rowid remains, and the TEXT key is a unique index over it. `calls.id` doubles as the per-call log correlation id (§7). Entity tables carry this surrogate key even where a natural key exists, `dids.number`, `did_blocks.base`, `users.email`, because soft delete (§5.9) lets a deleted row and its live successor hold the same natural key for the length of the undo window; tables without soft delete, `extensions`, `trunk_hosts`, `contact_phones`, `mail_templates` and the link tables, use their natural keys, as does `maintenance_gate`, keyed by its work, and the `settings` and `update_state` singletons are `id = 1`.

**Triggers.** A rule that spans tables and that the operations layer enforces with a listed, undoable refusal (§5.9) gets a `RAISE(ABORT)` trigger as its backstop where the rule is a plain predicate. Today that is the block-membership rule of `did_blocks`, on the soft delete (`UPDATE OF deleted_at`) and on the purge (`DELETE`), and the no-cycle rule of `user_group_groups`, a recursive CTE in the trigger's `WHEN` clause. The operation still refuses first, with the dependents listed; the trigger is what holds if a write bypasses it. Triggers carry no business logic beyond such assertions.

**Column order** serves the reader. Every table lists its primary key first, then what identifies the row (natural key, name, label, kind), then its structural references (owner, scope, parent), then its own configuration grouped by topic, with a reference that belongs to a setting next to that setting (`greeting_audio_id` with the greeting options, `fallback_target_id` with the fallback rule), then secrets (`*_enc`), then the status columns the core writes at runtime, then the timestamps (`created_at`, `updated_at`, `deleted_at`), and finally the table constraints. `settings` marks its groups with comments.

**Column types.** IP addresses and CIDR ranges are `TEXT` and are validated and matched as either family, IPv4 or IPv6, everywhere the application handles them (`devices.allowed_ips_json`, `trunk_hosts.host`, `sip_allowlist.address`, `sip_bans.address`, the rate limiter's client key, §5.5), so enabling IPv6 (§12) is a deployment change and never a migration. Timestamps are `TEXT` in ISO 8601 UTC, in columns suffixed `_at` (plus `since` in `presence_log`). Booleans are `INTEGER` 0 or 1; the `CHECK (col IN (0,1))` constraints are implied and omitted below. Enums are `TEXT` with an inline `CHECK`, their values camelCase (`noAnswer`, `vmGreeting`), the one spelling that the wire and the generated TypeScript types share (§10.3, conventions). `*_enc` columns are `BLOB` holding libsodium secretbox ciphertext with a leading key-generation byte (§5.4). `*_json` columns are `TEXT` holding JSON. A timeout in seconds (a `*_s` column other than a `duration_s` and the SIP ban periods `sip_ban_*_s`, which bound a look-back rather than start a timer, §11.4, and a find-me leg's `delayS`) is at most 86400, a day, so every timer it starts fits; the API refuses a larger one, and the database `CHECK`s it where it is a column.

**References.** Unordered M:N memberships use one link table per member type: `user_group_users`, `user_group_groups`, `outbound_route_users`, `outbound_route_user_groups`. A single-valued reference to one of several tables uses an exclusive arc: one nullable FK column per target type plus a `CHECK` on how many may be set. A ring group's members are one ordered list, so `ring_group_members` is a single table whose rows carry that arc over user and user group: the primary key on group and position is what keeps the order unique, which two per-type tables could only promise. `audit_log` is the one table whose references (`entity_kind`, `entity_id`, `actor_user_id`, `client_id`) carry no FK, because it must keep describing rows, and identifying actors and clients, after their hard purge (§5.10).

**Soft delete** (§5.9). Entity config tables carry `deleted_at`; reads, config rendering and routing skip soft-deleted rows. `UNIQUE` constraints on those tables are partial unique indexes (`WHERE deleted_at IS NULL`), written inline as `UNIQUE` for brevity. Tables without `deleted_at`, and how undo covers them:

- the membership tables: rows survive a member's soft delete untouched, since their `CASCADE` fires only at the hard purge; list edits are restored from the parent operation's audit diff;
- `user_forward_rules`, `ring_group_forward_rules`, `menu_targets`, `device_blf_keys`, `trunk_hosts`, `opening_hours_intervals`, `contact_phones`, `outbound_route_users`, `outbound_route_user_groups`, `outbound_route_numbers`: replaced as a whole by their parent's `PUT` or `PATCH` and restored from the audit diff;
- `forward_targets`: a row is updated in place by its owner's `PUT` or `PATCH` (§11.2), and restored by undo writing the audit diff's earlier target back into it;
- `extensions`: the row is deleted with its owner's soft delete, taking the BLF keys that watched it through the FK; both are recorded in the deleting operation's audit diff and re-inserted by undo (§5.9); parking-slot rows are replaced as a set by `PUT /parking/slots` and restored from the audit diff, and removing one drops its BLF keys through the FK;
- `mail_templates`: a `DELETE` removes the tenant override and the shipped template applies again; undo re-inserts the row from the audit diff;
- `settings`: a singleton, never deleted;
- `update_state`: `api`'s own singleton, never deleted, without undo (§6.3 "Automatic updates");
- `maintenance_gate`: `api`'s own record of the maintenance gate, a row per work, never deleted, without undo (§6.4 "Maintenance gate");
- `tokens`, `oauth_clients`, `personal_access_tokens`, `totp_credentials`, `webauthn_credentials` and `recovery_codes`: security artifacts without undo;
- `sip_bans`: a security artifact without undo; a ban ends at its `expires_at`, never for a permanent one, or by `sipBans.lift` (§5.6);
- `webhook_deliveries`: the webhook outbox, without undo; deleting a hook or switching it off deletes its pending rows (§10.6);
- `audit_log`: append-only.

**FK delete behavior.** Config-to-config references that would orphan routing are `RESTRICT`: a trunk with outbound routes cannot be hard-deleted. References from runtime and history tables to config tables are `SET NULL`, or `CASCADE` where the row is meaningless without its parent, so the hard purge of soft-deleted config rows never fails on historical data.

### 11.2 Schema

```sql
-- ── config tables (primary writer: api) ─────────────────────────────────────

-- users — one row per person; at least one live 'owner' with a password (app-enforced: the last
-- one cannot be demoted or soft-deleted, §5.9, §10.3). A live user has an e-mail, an extension
-- (`extensions`) or both: the API refuses a user with neither, and two triggers refuse the write
-- that would leave one (users_email_or_extension, the e-mail going while no extension row exists;
-- extensions_user_email_or_extension, the extension row going while the e-mail is NULL).
--   email:                  NULL = a phone-only user: role 'user' (CHECK), no login of any kind (§5.2);
--                           removing it clears password_hash and sso_subject and revokes the user's
--                           sessions, personal access tokens and set-password links in the same
--                           transaction
--   password_hash:          Argon2id; NULL = SSO-only; an owner without one cannot log in (§5.2)
--   credential_epoch:       increased by a redeemed password reset, an MFA reset, the soft delete and
--                           whatever else revokes the user's sessions and personal access tokens;
--                           what a sign-in issues before its session carries the value it read and
--                           is refused once it differs (§5.2 "Tokens"); undo never restores it
--   sso_subject:            OIDC `sub` at the tenant's provider, bound on first SSO login and cleared when
--                           the tenant changes provider, issuer or Entra tenant id (§5.2)
--   dnd:                    cross-written by core via the feature codes (§3)
--   notify_missed_calls:    1 = an e-mail per missed inbound call (§10.2, "Mail"); self-service
--   find_me_json:           [{ "number": E.164, "delayS": n }, …] external legs rung with the user's
--                           devices on direct calls (§10.1), never an own DID; NULL = none;
--                           self-service
--   record_calls:           recording opt-in, admin-set (§10.2, "Recording semantics")
--   clir:                   withhold the number on outbound calls (§9.4); NULL = inherit from trunk and
--                           tenant; self-service
--   reject_anonymous:       refuse callers who withhold their number (§10.1, Entry); NULL = the tenant
--                           default; self-service
--   ring_timeout_s:         seconds the user's devices ring before the noAnswer rule (§10.1);
--                           self-service
--   log_level(_expires_at): per-user diagnostics override, auto-expiring (§7)
--   caller_id_did_id:       the number presented on the user's outbound calls (§9.4); set by the API on
--                           the user's first DID when NULL; NULL = the company main number
--   mailbox_audio_id:       personal voicemail greeting, kind 'vmGreeting'
--   mailbox_max_messages:   most voicemails the mailbox holds (§11.5); NULL = no limit
CREATE TABLE users (
  id                   TEXT    PRIMARY KEY,
  name                 TEXT    NOT NULL,
  email                TEXT    COLLATE NOCASE UNIQUE,
  role                 TEXT    NOT NULL DEFAULT 'user' CHECK (role IN ('owner','admin','user')),
  password_hash        TEXT,
  sso_subject          TEXT    UNIQUE,
  credential_epoch     INTEGER NOT NULL DEFAULT 0 CHECK (credential_epoch >= 0),
  ring_timeout_s       INTEGER NOT NULL DEFAULT 25 CHECK (ring_timeout_s BETWEEN 1 AND 86400),
  dnd                  INTEGER NOT NULL DEFAULT 0,
  find_me_json         TEXT,
  caller_id_did_id     TEXT    REFERENCES dids(id) ON DELETE SET NULL,
  clir                 INTEGER CHECK (clir IN (0,1)),
  reject_anonymous     INTEGER CHECK (reject_anonymous IN (0,1)),
  record_calls         INTEGER NOT NULL DEFAULT 0,
  notify_missed_calls  INTEGER NOT NULL DEFAULT 1,
  mailbox_enabled      INTEGER NOT NULL DEFAULT 1,
  mailbox_audio_id     TEXT    REFERENCES audio_assets(id) ON DELETE SET NULL,
  mailbox_max_messages INTEGER DEFAULT 100 CHECK (mailbox_max_messages > 0),
  log_level            TEXT    CHECK (log_level IN ('events','qos','sip')),
  log_level_expires_at TEXT,
  created_at           TEXT    NOT NULL,
  deleted_at           TEXT,
  CHECK (email IS NOT NULL OR role = 'user')
);

-- devices — SIP endpoints; one row per softphone/desk phone of a user. At most one live 'ringotel'
-- device per user (devices_one_ringotel_per_user): it is the user's Ringotel account, which already
-- registers from every app the person runs, and Ringotel keeps extensions unique per organization.
--   label:              free text, e.g. 'Desk phone reception'
--   kind:               the provisioning provider (§10.4)
--   sip_username:       'e<ext>-d<slug>' (§9.3); renamed on extension change
--   transport:          'tls' (any source) or 'plain' (UDP/TCP from allowed_ips_json only,
--                       §9.3); only 'manual' devices may be 'plain', every other kind is 'tls'
--   allowed_ips_json:   JSON array of IPs/CIDRs of either family, rendered as the endpoint's permit
--                       list; required for 'plain', NULL for 'tls'
--   sip_password_enc:   recoverable by design — Asterisk needs the plaintext in pjsip_users.conf;
--                       revealed to admins only through the audited operation (§5.2)
--   ringtone:           a 'yealink' device's ringtone, one of its phone's built-in ones, written into
--                       its provisioning link's file (§10.4); NULL = the phone's own choice
--   provisioning_token_hash: SHA-256 (hex) of the token of a 'yealink' device's provisioning link
--                       (§10.4); set for every 'yealink' device and only for one
--   admin_password_enc: a 'yealink' device's phone admin password, generated with the device
--                       (§10.4); revealed with the SIP credentials (§5.2)
--   provisioned_at, provisioned_from: time and client address of the link's latest answered fetch
--   mwi_all_ring_groups: 1 = the device's message indicator counts every ring group's mailbox its
--                       user belongs to besides the own (§9.3 "MWI"); 0 = only those of
--                       device_mwi_ring_groups; set at creation, 0 for 'yealink', else 1
--   last_registered_at: cross-written by core when a PeerStatusChange event reports the
--                       endpoint Reachable: when the device last became reachable, not its latest
--                       REGISTER refresh, which raises no event (§3)
CREATE TABLE devices (
  id                 TEXT    PRIMARY KEY,
  user_id            TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label              TEXT    NOT NULL,
  kind               TEXT    NOT NULL CHECK (kind IN ('manual','ringotel','yealink')),
  transport          TEXT    NOT NULL DEFAULT 'tls' CHECK (transport IN ('tls','plain')),
  allowed_ips_json   TEXT,
  sip_username       TEXT    NOT NULL UNIQUE,
  sip_password_enc   BLOB    NOT NULL,
  ringtone           TEXT,
  provisioning_token_hash TEXT UNIQUE,
  admin_password_enc BLOB,
  provisioned_at     TEXT,
  provisioned_from   TEXT,
  mwi_all_ring_groups INTEGER NOT NULL DEFAULT 1 CHECK (mwi_all_ring_groups IN (0,1)),
  last_registered_at TEXT,
  created_at         TEXT    NOT NULL,
  deleted_at         TEXT,
  CHECK ((transport = 'plain') = (allowed_ips_json IS NOT NULL)),
  CHECK (kind = 'manual' OR transport = 'tls'),
  CHECK ((kind = 'yealink') = (provisioning_token_hash IS NOT NULL)
         AND (kind = 'yealink') = (admin_password_enc IS NOT NULL)
         AND (kind = 'yealink' OR ringtone IS NULL))
);

-- device_blf_keys — a device's key list (§10.4): a 'ringotel' device's BLF panel, no rows = the
-- branch default, every user and group extension in the tenant; a 'yealink' device's line keys,
-- starting as its line key and a DND key, no rows = none. Replaced as a whole by
-- PUT /devices/{id}/blf. A key is one of six kinds, each in a column of its own: a BLF key
-- watching an extension of any kind, a person's, a group's or a parking slot (ext), and on a
-- 'yealink' device alone a quick-dial key to an outside number (number), a feature key (feature,
-- the §9.3 key of a code dialled alone), a mailbox key (mailbox_ext, the user's own mailbox or a
-- ring group's they belong to), the account's line key (is_line_key, at most one) or an empty
-- key (is_empty), which moves the keys after it further along; the FKs
-- remove a key when its extension row goes, with its owner's soft delete (§5.9) or a slot's
-- removal.
--   position: order of the keys
--   label:    the text on a quick-dial, feature or mailbox key; a BLF key is labelled by its
--             extension's owner, the line key by the phone
CREATE TABLE device_blf_keys (
  device_id   TEXT    NOT NULL REFERENCES devices(id)     ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  ext         TEXT    REFERENCES extensions(ext) ON DELETE CASCADE,
  number      TEXT,
  feature     TEXT    CHECK (feature IN ('dndToggle','ownVoicemail','park')),
  mailbox_ext TEXT    REFERENCES extensions(ext) ON DELETE CASCADE,
  is_line_key INTEGER NOT NULL DEFAULT 0 CHECK (is_line_key IN (0,1)),
  is_empty    INTEGER NOT NULL DEFAULT 0 CHECK (is_empty IN (0,1)),
  label       TEXT,
  PRIMARY KEY (device_id, position),
  UNIQUE (device_id, ext),
  UNIQUE (device_id, mailbox_ext),
  CHECK ((ext IS NOT NULL) + (number IS NOT NULL) + (feature IS NOT NULL)
         + (mailbox_ext IS NOT NULL) + is_line_key + is_empty = 1),
  CHECK ((label IS NOT NULL) = (number IS NOT NULL OR feature IS NOT NULL OR mailbox_ext IS NOT NULL))
);

-- device_mwi_ring_groups — the ring groups whose mailboxes a device's message indicator counts
-- besides its user's own while devices.mwi_all_ring_groups = 0, the only time it has rows (§9.3
-- "MWI"); one the user no longer belongs to counts no more, so membership changes need no cleanup.
CREATE TABLE device_mwi_ring_groups (
  device_id     TEXT NOT NULL REFERENCES devices(id)     ON DELETE CASCADE,
  ring_group_id TEXT NOT NULL REFERENCES ring_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (device_id, ring_group_id)
);

-- trunks — PSTN connectivity (§9.4).
--   priority:                  the tenant's trunk order, 1 = first (§9.4, "Trunk order"); emergency calls
--                              try the emergency trunks in this order (§10.1); a new trunk appends; rewritten
--                              as a whole by PUT /trunks/order
--   emergency:                 1 = the provider carries emergency calls to the company's local emergency
--                              service; only these trunks carry them (§9.4, "Emergency trunks"; §10.1)
--   username, password_enc:    required for auth_mode 'registration' and for inbound_auth; NULL otherwise
--   clir:                      withhold the number on calls over this trunk (§9.4); NULL = inherit the
--                              tenant default; 1 requires a PAI-carrying caller_id_header (CHECK)
--   max_channels:              concurrent calls the provider allows on this trunk; NULL = unlimited (§9.4)
--   inbound_auth:              1 = the provider authenticates its INVITEs with the trunk's credentials;
--                              the endpoint challenges and identifies by auth username (§9.4)
--   register_expiry_s / register_retry_s: registration interval and retry delay
--                              ('registration' only; inbound calls identified by the `line` tag, §9.4)
--   caller_id_header:          header layout (§9.4): 'from' = presented number in From, no PAI;
--                              'pai' = From carries the account identity, presented number in PAI;
--                              'both' = presented number in From and PAI
--   inbound_number_format:     how the provider delivers numbers; normalized to E.164 at the
--                              boundary (§9.4)
--   codecs_json:               ordered JSON array of codec names; NULL = settings.codecs_json (§9.4)
--   srtp:                      1 = SDES-SRTP media; transport 'tls' only (CHECK) (§9.4, "Signaling")
--   tls_verify:                1 = the provider's certificate is checked (§9.4, "Signaling"); applies
--                              while transport is 'tls', kept for a later switch to it otherwise
--   qualify:                   1 = an 'ip' trunk's contact is OPTIONS-probed for its status; 0 = never,
--                              status 'unmonitored' (§9.4, "Provisioning and status"); ignored for
--                              'registration'
--   diversion:                 the Diversion a forwarded leg over this trunk carries (§9.4, "Forwarded
--                              calls"): 'off' = none; 'last' = the newest forward hop; 'all' = every
--                              hop, newest first
--   forwarded_caller_id:       what a forwarded or blind-transferred leg over this trunk presents
--                              (§9.4, "Forwarded calls"): 'own' = its own number; 'original' /
--                              'originalPreferred' = the original caller in From, its own number in
--                              P-Asserted-Identity / P-Preferred-Identity; only with caller_id_header
--                              'from' and diversion 'last' or 'all' (CHECK)
--   log_level(_expires_at):    per-trunk diagnostics override, auto-expiring (§7)
CREATE TABLE trunks (
  id                    TEXT    PRIMARY KEY,
  name                  TEXT    NOT NULL UNIQUE,
  priority              INTEGER NOT NULL UNIQUE CHECK (priority >= 1),
  emergency             INTEGER NOT NULL CHECK (emergency IN (0,1)),
  auth_mode             TEXT    NOT NULL CHECK (auth_mode IN ('registration','ip')),
  username              TEXT,
  password_enc          BLOB,
  inbound_auth          INTEGER NOT NULL DEFAULT 0,
  transport             TEXT    NOT NULL DEFAULT 'udp' CHECK (transport IN ('udp','tcp','tls')),
  srtp                  INTEGER NOT NULL DEFAULT 0 CHECK (srtp IN (0,1) AND (srtp = 0 OR transport = 'tls')),
  tls_verify            INTEGER NOT NULL DEFAULT 1 CHECK (tls_verify IN (0,1)),
  qualify               INTEGER NOT NULL DEFAULT 1 CHECK (qualify IN (0,1)),
  diversion             TEXT    NOT NULL DEFAULT 'off' CHECK (diversion IN ('off','last','all')),
  forwarded_caller_id   TEXT    NOT NULL DEFAULT 'own' CHECK (forwarded_caller_id IN ('own','original','originalPreferred')),
  outbound_proxy        TEXT,
  register_expiry_s     INTEGER CHECK (register_expiry_s BETWEEN 1 AND 86400),
  register_retry_s      INTEGER CHECK (register_retry_s BETWEEN 1 AND 86400),
  inbound_number_format TEXT    NOT NULL DEFAULT 'e164' CHECK (inbound_number_format IN ('e164','national')),
  caller_id_format      TEXT    NOT NULL DEFAULT 'e164' CHECK (caller_id_format IN ('e164','national')),
  caller_id_header      TEXT    NOT NULL DEFAULT 'from' CHECK (caller_id_header IN ('from','pai','both')),
  clir                  INTEGER CHECK (clir IN (0,1)),
  codecs_json           TEXT,
  max_channels          INTEGER CHECK (max_channels > 0),
  log_level             TEXT    CHECK (log_level IN ('events','qos','sip')),
  log_level_expires_at  TEXT,
  created_at            TEXT    NOT NULL,
  deleted_at            TEXT,
  CHECK ((auth_mode = 'registration' OR inbound_auth = 1) = (username IS NOT NULL AND password_enc IS NOT NULL)),
  CHECK (auth_mode = 'registration' OR (register_expiry_s IS NULL AND register_retry_s IS NULL)),
  CHECK (clir IS NOT 1 OR caller_id_header IN ('pai','both')),
  CHECK (forwarded_caller_id = 'own' OR (caller_id_header = 'from' AND diversion IN ('last','all')))
);

-- trunk_hosts — a trunk's ordered host list (§9.4).
--   host:      FQDN or IPv4 address; for direction 'inbound' also an IPv6 address or a CIDR range of
--              either family; an FQDN without a port uses RFC 3263 SRV resolution
--   port:      NULL = transport default / SRV
--   priority:  1 = first; outbound legs attempt 'outbound'/'both' hosts in this order
--   direction: 'both' = dialed and accepted as source; 'outbound' = dialed only; 'inbound' =
--              accepted as source only (provider media gateways)
CREATE TABLE trunk_hosts (
  trunk_id  TEXT    NOT NULL REFERENCES trunks(id) ON DELETE CASCADE,
  priority  INTEGER NOT NULL,
  host      TEXT    NOT NULL,
  port      INTEGER,
  direction TEXT    NOT NULL DEFAULT 'both' CHECK (direction IN ('both','outbound','inbound')),
  PRIMARY KEY (trunk_id, priority)
);

-- outbound_routes — trunk selection (§9.4); the catch-all row created with the first trunk has no
-- children. A route matches a call when its caller list and its number list both pass; an empty
-- list passes everything. Callers are the users and user groups (nested groups flattened) in
-- outbound_route_users and outbound_route_user_groups; a soft-deleted entry matches nobody. A leg
-- the system dials for a DID, a menu, a ring group or a tenant rule carries no user and matches
-- only routes without callers. Numbers are the E.164 entries of outbound_route_numbers.
--   priority:         evaluation order, first match wins
--   caller_id_did_id: caller-ID override for calls over this route; NULL = the caller's own
--                     users.caller_id_did_id, else the company main number (§9.4)
CREATE TABLE outbound_routes (
  id               TEXT    PRIMARY KEY,
  priority         INTEGER NOT NULL UNIQUE,
  trunk_id         TEXT    NOT NULL REFERENCES trunks(id) ON DELETE RESTRICT,
  caller_id_did_id TEXT    REFERENCES dids(id) ON DELETE SET NULL,
  created_at       TEXT    NOT NULL,
  deleted_at       TEXT
);

-- outbound_route_users / outbound_route_user_groups — a route's callers; replaced as a whole by
-- PUT /outboundRoutes.
CREATE TABLE outbound_route_users (
  route_id TEXT NOT NULL REFERENCES outbound_routes(id) ON DELETE CASCADE,
  user_id  TEXT NOT NULL REFERENCES users(id)           ON DELETE CASCADE,
  PRIMARY KEY (route_id, user_id)
);
CREATE TABLE outbound_route_user_groups (
  route_id      TEXT NOT NULL REFERENCES outbound_routes(id) ON DELETE CASCADE,
  user_group_id TEXT NOT NULL REFERENCES user_groups(id)     ON DELETE CASCADE,
  PRIMARY KEY (route_id, user_group_id)
);

-- outbound_route_numbers — the dialed numbers a route carries; replaced as a whole by PUT /outboundRoutes.
--   number:    E.164, '+' and digits (CHECK), as outbound normalization produces it (§10.1)
--   is_prefix: 1 = every number beginning with number; 0 = exactly this number
CREATE TABLE outbound_route_numbers (
  route_id  TEXT    NOT NULL REFERENCES outbound_routes(id) ON DELETE CASCADE,
  number    TEXT    NOT NULL CHECK (number GLOB '+[0-9]*' AND substr(number, 2) NOT GLOB '*[^0-9]*'),
  is_prefix INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (route_id, number)
);

-- did_blocks — number blocks (§11.3).
--   base:   number prefix, e.g. '+49891234'; immutable through the API, the DIDs inside match by it
--   digits: fixed count of digits after the base; NULL = the block spans base followed by any
--           number of digits, including none (§11.3); a block groups DIDs and routes nothing itself
--   fallback_target_id: forward target for numbers in the block that resolve to nothing
--                       (§11.3); NULL = the tenant-wide settings.fallback_target_id
CREATE TABLE did_blocks (
  id                 TEXT    PRIMARY KEY,
  base               TEXT    NOT NULL UNIQUE,
  label              TEXT,
  digits             INTEGER CHECK (digits > 0),
  fallback_target_id TEXT    REFERENCES forward_targets(id) ON DELETE RESTRICT,
  created_at         TEXT    NOT NULL,
  deleted_at         TEXT
);

-- dids — inbound numbers. The target is a forward target of any kind (§11.2, forward_targets), owned
-- by the DID row like a rule's: a user or ring group to ring, a menu, a mailbox for a voicemail-only
-- number, an announcement for an information line, an external number.
--   number:      as the trunk boundary produces it (§9.4): '+' and digits for anything numeric, else the
--                provider's verbatim called-party string (an account name on a registration trunk);
--                no length cap; delivered by whichever trunk the provider uses
CREATE TABLE dids (
  id                   TEXT    PRIMARY KEY,
  number               TEXT    NOT NULL UNIQUE,
  label                TEXT,
  target_id            TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  created_at           TEXT    NOT NULL,
  deleted_at           TEXT
);

-- ring_groups — call distribution groups; the fallback is the group's 'unanswered' forward rule
-- (ring_group_forward_rules), else the implicit default of §10.1: the group's mailbox when enabled,
-- otherwise 480. The mailbox is off by default; a group that should take messages enables it.
--   ring_timeout_s:         'simultaneous': total; 'sequential'/'random': per member
--   ring_total_s:           sequential/random overall cap; NULL = no cap
--   skip_busy:              1 = a member already in a call is not rung by the group (§10.1)
--   allow_reject:           a member's decline skips that member (§10.1); on by default, since a decline is
--                           the member saying "not me", and 0 makes the group ring on regardless
--   record_calls:           record group calls regardless of the answerer's own flag (§10.2)
--   log_level(_expires_at): per-group diagnostics override, auto-expiring (§7)
--   greeting_audio_id:      played to the caller before ringing, kind 'greeting'
--   moh_audio_id:           replaces ringback while ringing, kind 'moh'
--   mailbox_audio_id:       the group mailbox's greeting, kind 'vmGreeting'
--   mailbox_max_messages:   most voicemails the group mailbox holds (§11.5); NULL = no limit
CREATE TABLE ring_groups (
  id                   TEXT    PRIMARY KEY,
  name                 TEXT    NOT NULL UNIQUE,
  strategy             TEXT    NOT NULL CHECK (strategy IN ('simultaneous','sequential','random')),
  ring_timeout_s       INTEGER NOT NULL DEFAULT 20 CHECK (ring_timeout_s BETWEEN 1 AND 86400),
  ring_total_s         INTEGER CHECK (ring_total_s BETWEEN 1 AND 86400),
  skip_busy            INTEGER NOT NULL DEFAULT 1,
  allow_reject         INTEGER NOT NULL DEFAULT 1,
  greeting_audio_id    TEXT    REFERENCES audio_assets(id) ON DELETE SET NULL,
  moh_audio_id         TEXT    REFERENCES audio_assets(id) ON DELETE SET NULL,
  record_calls         INTEGER NOT NULL DEFAULT 0,
  mailbox_enabled      INTEGER NOT NULL DEFAULT 0,
  mailbox_audio_id     TEXT    REFERENCES audio_assets(id) ON DELETE SET NULL,
  mailbox_max_messages INTEGER DEFAULT 100 CHECK (mailbox_max_messages > 0),
  log_level            TEXT    CHECK (log_level IN ('events','qos','sip')),
  log_level_expires_at TEXT,
  created_at           TEXT    NOT NULL,
  deleted_at           TEXT
);

-- ring_group_members — a ring group's ordered member list (§10.1); each row is one user or one user
-- group (CHECK). The primary key keeps positions unique, the two UNIQUEs keep a member from
-- appearing twice. Replaced as a whole by the group's PATCH (§10.3).
--   position: ring order for the sequential strategy; ignored by simultaneous and random
CREATE TABLE ring_group_members (
  group_id      TEXT    NOT NULL REFERENCES ring_groups(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  user_id       TEXT    REFERENCES users(id)       ON DELETE CASCADE,
  user_group_id TEXT    REFERENCES user_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, position),
  UNIQUE (group_id, user_id),
  UNIQUE (group_id, user_group_id),
  CHECK ((user_id IS NOT NULL) + (user_group_id IS NOT NULL) = 1)
);

-- user_groups — organizational grouping: ring-group members and outbound-route callers; no
-- extension, no direct routing.
CREATE TABLE user_groups (
  id         TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL UNIQUE,
  created_at TEXT    NOT NULL,
  deleted_at TEXT
);

-- user_group_users — a user group's direct user members.
CREATE TABLE user_group_users (
  group_id TEXT    NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
  user_id  TEXT    NOT NULL REFERENCES users(id)       ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);

-- user_group_groups — nested user groups; nesting is allowed, cycles are rejected on write, backed by
-- the user_group_groups_no_cycle trigger. Rows are edges with no attributes beyond their keys, so
-- they are inserted and deleted, never updated; user_group_groups_immutable enforces that, which is
-- what lets the cycle check live on INSERT alone.
CREATE TABLE user_group_groups (
  parent_group_id TEXT    NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
  child_group_id  TEXT    NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (parent_group_id, child_group_id)
);

-- extensions — the tenant's numbering space; the PK makes cross-entity conflicts unrepresentable.
-- A live user, ring group, decision or menu has at most one row; a user without one has no devices,
-- is in no ring group and is not dialable; a ring group, decision or menu without one is reached
-- only through DIDs, forwards and menus (forward_targets), and has no hint (§9.3); parking slots
-- (§10.2) are rows of their own kind, so a slot can never collide with a person's extension. The row is
-- deleted with its owner's soft delete, so the extension is free for reuse at once; undo
-- re-inserts it or is refused when the extension has been taken (§5.8, §5.9). Hints (§9.3) and the
-- core's ext lookup render from here.
--   ext:                    fixed tenant-wide length settings.ext_length, seeded once at first boot
--                           from EXT_LENGTH (default 3) and read-only through the API, since every
--                           extension, parking slot and endpoint name depends on it (a change is a
--                           guided renumbering, post-MVP); it lives in the database rather than .env
--                           so a restore can never disagree with the extensions it governs; emergency
--                           numbers (settings.emergency_numbers_json) are never valid extensions
--                           (§10.1); the digits-only/non-empty CHECK is an injection backstop,
--                           since ext is interpolated into generated config
--   user_id, ring_group_id, decision_id, menu_id, is_parking_slot: the owner — exactly one of the
--                           five (CHECK); a slot has no owner row, the flag is the owner; a
--                           decision's or menu's is dialled into its target (§10.1 Outbound step 3)
CREATE TABLE extensions (
  ext             TEXT    PRIMARY KEY,
  user_id         TEXT    UNIQUE REFERENCES users(id)       ON DELETE CASCADE,
  ring_group_id   TEXT    UNIQUE REFERENCES ring_groups(id) ON DELETE CASCADE,
  decision_id     TEXT    UNIQUE REFERENCES decisions(id)   ON DELETE CASCADE,
  menu_id         TEXT    UNIQUE REFERENCES menus(id)       ON DELETE CASCADE,
  is_parking_slot INTEGER NOT NULL DEFAULT 0,
  CHECK ((user_id IS NOT NULL) + (ring_group_id IS NOT NULL) + (decision_id IS NOT NULL) +
         (menu_id IS NOT NULL) + is_parking_slot = 1),
  CHECK (ext NOT GLOB '*[^0-9]*' AND length(ext) >= 1)
);

-- forward_targets — one shared target vocabulary; at most one target is set per row (CHECK), the
-- sip pair and the web_socket columns each counting as one, and a row with none ends the call
-- (kind 'hangup', §10.1 step 7).
-- A row is a value owned by the single column that points at it, one of thirteen: dids.target_id,
-- user_forward_rules.target_id, ring_group_forward_rules.target_id, ooo_rules.target_id,
-- opening_hours.closed_target_id, menus.fallback_target_id, menu_targets.target_id,
-- decisions.default_target_id, decision_cases.target_id, http_requests.target_id,
-- http_requests.error_target_id, did_blocks.fallback_target_id,
-- settings.fallback_target_id; or, as a fallback, by the row its own fallback_of_id names, the
-- first row of its chain owned by one of the thirteen and the chain
-- going with it (CASCADE). The owning operation inserts the row with its owner and deletes it with
-- it; the daily job (§5.9) deletes rows no owner column
-- references, so ownership holds by construction and orphans cannot accumulate. An owner's write
-- updates its target row in place, never replacing it by a new one, because rows reference it by
-- its id and an after-call request hangs off it; a list's rows keep theirs by key (a rule's
-- condition, a menu key's digits, a case's position). RESTRICT keeps a
-- referenced target from vanishing. A user/ring group that other rules forward to cannot be
-- soft-deleted until those rules are retargeted (§5), so the RESTRICT on purge never fires in
-- practice.
--   user_id:               ring the user
--   ring_group_id:         run the group
--   external:              dial out: an E.164 number, or a template rendering one (§9.4
--                          Templates), which holds a '{{' (CHECK)
--   sip_trunk_id / sip_user: dial sip:<sip_user>@<host> over that trunk, bypassing outbound_routes
--                          (§9.4 SIP targets); set together; sip_user a user part or a template
--                          of one (CHECK); the trunk purges once no row names it
--   sip_headers_json:      the sip target's custom headers, a JSON array of { name, value }
--                          (§9.4 Header templates); set exactly on the sip rows (CHECK)
--   mailbox_user_id / mailbox_ring_group_id: deposit in that mailbox
--   announcement_audio_id: on a row of any kind, played to the caller before the call goes where
--                          the row sends it (§10.1 step 7); kind 'announcement'
--   menu_id:               play the menu (§10.1, Target menu)
--   decision_id:           send the call where the decision picks (§10.1 step 7 "Decisions")
--   http_request_id:       send the HTTP request, then the call to its target or its error
--                          target (§10.1 step 7 "HTTP requests")
--   extension:             send the call where the extension this template renders leads (§10.1
--                          step 7 "Templates"); always a template (CHECK)
--   web_socket_protocol / web_socket_url / web_socket_sample_rate: hand the call to a voice bot over a
--                          WebSocket (§9.4 WebSocket targets); set together, twilio at 8000 (CHECK)
--   fallback_of_id:        this row is the fallback of that external, sip, webSocket or extension target,
--                          where the call goes when that one does not work (§10.1 step 7); at
--                          most one per target (UNIQUE); NULL for a chain's first row
--   ring_timeout_s:        how long an external or sip target rings before it does not work
--                          (§10.1 step 7); NULL rings until the far end decides
--   record_calls:          an external, sip or webSocket target records the leg it answers on,
--                          admin-set (§10.2, "Recording semantics"); 0 on every other kind (CHECK)
CREATE TABLE forward_targets (
  id                    TEXT PRIMARY KEY,
  fallback_of_id        TEXT REFERENCES forward_targets(id) ON DELETE CASCADE,
  user_id               TEXT REFERENCES users(id)        ON DELETE RESTRICT,
  ring_group_id         TEXT REFERENCES ring_groups(id)  ON DELETE RESTRICT,
  external              TEXT CHECK (external IS NULL OR instr(external, '{{') > 0 OR (external GLOB '+[0-9]*' AND substr(external, 2) NOT GLOB '*[^0-9]*')),
  sip_trunk_id          TEXT REFERENCES trunks(id)       ON DELETE RESTRICT,
  sip_user              TEXT CHECK (sip_user IS NULL OR instr(sip_user, '{{') > 0 OR (length(sip_user) BETWEEN 1 AND 64 AND sip_user NOT GLOB '*[^A-Za-z0-9._~+-]*')),
  sip_headers_json      TEXT CHECK (sip_headers_json IS NULL OR (json_valid(sip_headers_json) AND json_type(sip_headers_json) = 'array')),
  mailbox_user_id       TEXT REFERENCES users(id)        ON DELETE RESTRICT,
  mailbox_ring_group_id TEXT REFERENCES ring_groups(id)  ON DELETE RESTRICT,
  announcement_audio_id TEXT REFERENCES audio_assets(id) ON DELETE RESTRICT,
  menu_id               TEXT REFERENCES menus(id)        ON DELETE RESTRICT,
  decision_id           TEXT REFERENCES decisions(id)    ON DELETE RESTRICT,
  http_request_id       TEXT REFERENCES http_requests(id) ON DELETE RESTRICT,
  extension             TEXT CHECK (extension IS NULL OR instr(extension, '{{') > 0),
  web_socket_protocol   TEXT CHECK (web_socket_protocol IN ('twilio','vonage')),
  web_socket_url        TEXT CHECK (web_socket_url IS NULL OR ((web_socket_url GLOB 'ws://?*' OR web_socket_url GLOB 'wss://?*') AND length(web_socket_url) <= 2048)),
  web_socket_sample_rate INTEGER CHECK (web_socket_sample_rate IN (8000,16000,24000)),
  ring_timeout_s        INTEGER CHECK (ring_timeout_s IS NULL OR (ring_timeout_s BETWEEN 1 AND 86400 AND (external IS NOT NULL OR sip_trunk_id IS NOT NULL))),
  record_calls          INTEGER NOT NULL DEFAULT 0 CHECK (record_calls IN (0,1) AND (record_calls = 0 OR external IS NOT NULL OR sip_trunk_id IS NOT NULL OR web_socket_url IS NOT NULL)),
  CHECK ((user_id IS NOT NULL) + (ring_group_id IS NOT NULL) + (external IS NOT NULL) +
         (sip_trunk_id IS NOT NULL) + (web_socket_url IS NOT NULL) +
         (mailbox_user_id IS NOT NULL) + (mailbox_ring_group_id IS NOT NULL) +
         (menu_id IS NOT NULL) + (decision_id IS NOT NULL) + (extension IS NOT NULL) +
         (http_request_id IS NOT NULL) <= 1),
  CHECK ((sip_trunk_id IS NULL) = (sip_user IS NULL)),
  CHECK ((sip_trunk_id IS NULL) = (sip_headers_json IS NULL)),
  CHECK ((web_socket_url IS NULL) = (web_socket_protocol IS NULL)
         AND (web_socket_url IS NULL) = (web_socket_sample_rate IS NULL)
         AND (web_socket_protocol IS NOT 'twilio' OR web_socket_sample_rate = 8000))
);
CREATE UNIQUE INDEX forward_targets_fallback_of_id ON forward_targets(fallback_of_id);

-- menus — auto-attendant menus (§10.1, Target menu; §10.2). A menu's OOO rules and opening hours
-- live in ooo_rules / opening_hours under scope_menu_id.
--   audio_id:                the greeting, an audio_assets row of kind 'announcement'
--   timeout_s:               seconds to wait for the first key after the greeting
--   max_attempts:            replays on silence or an unmapped string before the fallback applies
--   fallback_target_id:      forward target after the last attempt; owned by this column
--   allow_extension_dialing: 1 = an unmapped string that is a live user, ring-group, decision or menu
--                            extension routes to it
CREATE TABLE menus (
  id                      TEXT    PRIMARY KEY,
  name                    TEXT    NOT NULL UNIQUE,
  audio_id                TEXT    NOT NULL REFERENCES audio_assets(id) ON DELETE RESTRICT,
  timeout_s               INTEGER NOT NULL DEFAULT 5 CHECK (timeout_s BETWEEN 1 AND 86400),
  max_attempts            INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
  allow_extension_dialing INTEGER NOT NULL DEFAULT 0,
  fallback_target_id      TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  created_at              TEXT    NOT NULL,
  deleted_at              TEXT
);

-- menu_targets — a menu's DTMF map; replaced as a whole by PUT /menus/{id}/targets.
--   digits:    the DTMF string, one or more of 0-9 * #; prefixes of longer strings are resolved
--              by the inter-digit timer (§10.1)
--   target_id: the option's forward target, owned by this row
CREATE TABLE menu_targets (
  menu_id   TEXT    NOT NULL REFERENCES menus(id) ON DELETE CASCADE,
  digits    TEXT    NOT NULL CHECK (digits NOT GLOB '*[^0-9*#]*' AND length(digits) >= 1),
  target_id TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  PRIMARY KEY (menu_id, digits)
);

-- decisions — conditional forwarding (§10.1 step 7 "Decisions"): the first case whose conditions all
-- match is taken, else the default. A decision may own an extension (extensions.decision_id).
--   name:              display text, unique among live decisions, shown in pickers, search, the
--                      Ringotel roster and BLF titles
--   default_target_id: the forward target when no case matches; owned by this column
CREATE TABLE decisions (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL UNIQUE,
  default_target_id TEXT NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  created_at        TEXT NOT NULL,
  deleted_at        TEXT
);

-- decision_cases — a decision's cases in order; replaced as a whole by PATCH /decisions/{id}.
--   position:  0 for the first case
--   target_id: the case's forward target, owned by this row
CREATE TABLE decision_cases (
  id          TEXT    PRIMARY KEY,
  decision_id TEXT    NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  target_id   TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  UNIQUE (decision_id, position)
);

-- decision_conditions — one row per condition, so a condition naming a row has a real foreign key;
-- a case's conditions all must match. An operator's (any, all, not) children name it as parent_id,
-- NULL at the top of a case; every row carries its decision and case, so the decision's own rows
-- are found directly (§5.8). A condition kind that names another row adds a nullable column of its
-- own with a CHECK branch for it.
--   position:   order among its siblings
--   type:       the condition (§10.1 step 7 "Conditions")
--   value_json: a leaf's payload: schedule {intervals}, dates {ranges}, caller {number, isPrefix},
--               presence {status}, template {template, equals}; NULL for an operator and for
--               callerUser
--   user_id:    the user a presence condition reads, required, or a callerUser condition matches,
--               NULL for any user; RESTRICT never fires on a soft delete, so the user's delete is
--               refused while a live decision names them, and a decision's undo while it names a
--               user deleted since (§5.8, §5.9)
CREATE TABLE decision_conditions (
  id          TEXT    PRIMARY KEY,
  decision_id TEXT    NOT NULL REFERENCES decisions(id)           ON DELETE CASCADE,
  case_id     TEXT    NOT NULL REFERENCES decision_cases(id)      ON DELETE CASCADE,
  parent_id   TEXT    REFERENCES decision_conditions(id)          ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  type        TEXT    NOT NULL CHECK (type IN ('schedule','dates','caller','callerUser','presence','template','any','all','not')),
  value_json  TEXT    CHECK (value_json IS NULL OR json_valid(value_json)),
  user_id     TEXT    REFERENCES users(id) ON DELETE RESTRICT,
  CHECK (type NOT IN ('any','all','not') OR value_json IS NULL),
  CHECK (CASE type WHEN 'presence' THEN user_id IS NOT NULL WHEN 'callerUser' THEN 1 ELSE user_id IS NULL END)
);

-- http_requests — the HTTP requests of call flows (§10.1 step 7 "HTTP requests"): sent while a
-- call waits, the JSON answer kept on the call under `name`. The request is the block of §10.6
-- "HTTP requests", as after_call_requests holds it too.
--   name:               unique among live rows (partial unique index); the name templates read
--                       the answer under, one identifier
--   method, url, body, content_type: the request; url and body are templates; body and
--                       content_type set together, never with GET or DELETE (CHECK)
--   headers_json:       [{ name, value }] for a header, [{ name, secret: true }] for a secret one
--   secret_headers_enc: the secret headers' values, one encrypted JSON object by lower-case
--                       name (§5.4); NULL without any
--   secret_enc:         HMAC-SHA256 signing secret; NULL sends the request unsigned
--   timeout_s:          how long the answer may take
--   target_id:          where the call goes after a 2xx JSON answer; owned by this column
--   error_target_id:    where it goes when the request failed; owned by this column
CREATE TABLE http_requests (
  id                 TEXT    PRIMARY KEY,
  name               TEXT    NOT NULL,
  method             TEXT    NOT NULL CHECK (method IN ('GET','POST','PUT','PATCH','DELETE')),
  url                TEXT    NOT NULL,
  headers_json       TEXT    NOT NULL DEFAULT '[]',
  secret_headers_enc BLOB,
  body               TEXT,
  content_type       TEXT    CHECK (content_type IN ('application/json','application/x-www-form-urlencoded','text/plain')),
  secret_enc         BLOB,
  timeout_s          INTEGER NOT NULL DEFAULT 5 CHECK (timeout_s BETWEEN 1 AND 86400),
  target_id          TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  error_target_id    TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  created_at         TEXT    NOT NULL,
  deleted_at         TEXT,
  CHECK ((body IS NULL) = (content_type IS NULL) AND (body IS NULL OR method NOT IN ('GET','DELETE')))
);
CREATE UNIQUE INDEX http_requests_name ON http_requests(name) WHERE deleted_at IS NULL;

-- user_forward_rules — a user's call forwarding, one rule per condition.
--   condition: CFU/CFB/CFNR terminology plus presence-aware conditions; 'offline' = no
--              registered device — without an 'offline' rule, the 'noAnswer' rule applies;
--              any absent rule resolves to the implicit default of §10.1, Target user
--   target_id: the rule's forward target
CREATE TABLE user_forward_rules (
  user_id   TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  condition TEXT    NOT NULL CHECK (condition IN ('unconditional','busy','noAnswer','dnd','offline')),
  target_id TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  PRIMARY KEY (user_id, condition)
);

-- ring_group_forward_rules — a ring group's forwarding, one rule per condition; an absent rule
-- resolves to the implicit default of §10.1. Scheduled absences are not a
-- condition — that is ooo_rules (§10.2), which carries start/expiry; further conditions arrive
-- with the call-center features (§12).
--   condition: 'unanswered' = rang, nobody answered (timeout or all declined); 'unavailable' =
--              no ringable member (every member DND, offline or under an in-effect OOO rule),
--              fires without ringing — without an
--              'unavailable' rule, the 'unanswered' rule applies
--   target_id: the rule's forward target
CREATE TABLE ring_group_forward_rules (
  group_id  TEXT    NOT NULL REFERENCES ring_groups(id) ON DELETE CASCADE,
  condition TEXT    NOT NULL CHECK (condition IN ('unanswered','unavailable')),
  target_id TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  PRIMARY KEY (group_id, condition)
);

-- settings — tenant configuration as one typed row (id = 1); the columns are the definitive
-- registry, meaning and defaults per column in §11.4. Seeded at first boot (§6.3).
--   *_enc:              secretbox ciphertext, write-only on the wire (§5.4)
--   feature_codes_json: { action: dialledPrefix } with the eleven fixed keys of §9.3; codes start with
--                       * or # and none is a prefix of another (checked by the operation)
--   fallback_target_id: tenant-wide fallback forward target (§11.3), owned by this column
CREATE TABLE settings (
  id                         INTEGER PRIMARY KEY CHECK (id = 1),
  -- identity
  company_name               TEXT    NOT NULL,
  main_did_id                TEXT    NOT NULL REFERENCES dids(id) ON DELETE RESTRICT,
  country                    TEXT    NOT NULL,
  timezone                   TEXT,
  language                   TEXT    NOT NULL DEFAULT 'en' CHECK (language IN ('de','en','es','fr','it','pl','ru')),
  prompt_voice               TEXT    NOT NULL DEFAULT 'female' CHECK (prompt_voice IN ('female','male')),
  -- mail relay (§10.2 "Mail"); NULL smtp_host = no mail
  smtp_host                  TEXT,
  smtp_port                  INTEGER NOT NULL DEFAULT 465 CHECK (smtp_port BETWEEN 1 AND 65535),
  smtp_security              TEXT    NOT NULL DEFAULT 'tls' CHECK (smtp_security IN ('tls','starttls')),
  smtp_user                  TEXT,
  smtp_password_enc          BLOB,
  mail_from                  TEXT,
  smtp_check_interval_s      INTEGER DEFAULT 900 CHECK (smtp_check_interval_s BETWEEN 60 AND 86400),
  -- numbering and routing
  ext_length                 INTEGER NOT NULL DEFAULT 3 CHECK (ext_length >= 2),
  emergency_numbers_json     TEXT    NOT NULL,
  feature_codes_json         TEXT    NOT NULL DEFAULT '{"pickup":"*8","dndOn":"*90","dndOff":"*91","dndToggle":"*92","mailbox":"*95","ownVoicemail":"*96","deposit":"*97","addParty":"*5","clirOn":"#31#","clirOff":"*31#","park":"*70"}',
  fallback_target_id         TEXT    REFERENCES forward_targets(id) ON DELETE RESTRICT,
  max_forward_hops           INTEGER NOT NULL DEFAULT 3 CHECK (max_forward_hops >= 1),
  -- call behaviour
  codecs_json                TEXT    NOT NULL DEFAULT '["opus","g722","alaw"]',
  clir                       INTEGER NOT NULL DEFAULT 0,
  reject_anonymous           INTEGER NOT NULL DEFAULT 0,
  hold_moh_audio_id          TEXT    REFERENCES audio_assets(id) ON DELETE SET NULL,
  voicemail_max_s            INTEGER NOT NULL DEFAULT 180 CHECK (voicemail_max_s BETWEEN 1 AND 86400),
  parking_timeout_s          INTEGER NOT NULL DEFAULT 300 CHECK (parking_timeout_s BETWEEN 1 AND 86400),
  -- diagnostics and retention
  call_log_level             TEXT    NOT NULL DEFAULT 'events' CHECK (call_log_level IN ('none','events','qos','sip')),
  recording_retention_days   INTEGER DEFAULT 90 CHECK (recording_retention_days BETWEEN 1 AND 36500),
  soft_delete_retention_days INTEGER DEFAULT 30 CHECK (soft_delete_retention_days BETWEEN 1 AND 36500),
  audit_retention_days       INTEGER CHECK (audit_retention_days BETWEEN 30 AND 36500),
  -- SIP bans (§5.6)
  sip_ban_failures           INTEGER NOT NULL DEFAULT 10 CHECK (sip_ban_failures >= 1),
  sip_ban_window_s           INTEGER NOT NULL DEFAULT 3600 CHECK (sip_ban_window_s BETWEEN 1 AND 3153600000),
  sip_ban_success_exempt_s   INTEGER NOT NULL DEFAULT 86400 CHECK (sip_ban_success_exempt_s BETWEEN 0 AND 3153600000),
  sip_ban_steps_json         TEXT    NOT NULL DEFAULT '[86400,31536000,null]' CHECK (json_type(sip_ban_steps_json) = 'array'),
  sip_ban_lookback_s         INTEGER NOT NULL DEFAULT 2592000 CHECK (sip_ban_lookback_s BETWEEN 1 AND 3153600000),
  -- operations
  backup_cron                TEXT    NOT NULL DEFAULT '0 3 * * *',
  tls_reload_hour            INTEGER CHECK (tls_reload_hour BETWEEN 0 AND 23),
  auto_update                INTEGER NOT NULL DEFAULT 0,
  host_updates               INTEGER CHECK (host_updates IN (0,1)),
  auto_reboot                INTEGER NOT NULL DEFAULT 0 CHECK (auto_reboot IN (0,1)),
  mfa_required_for_all       INTEGER NOT NULL DEFAULT 0 CHECK (mfa_required_for_all IN (0,1)),
  config_propagation_pending INTEGER NOT NULL DEFAULT 0 CHECK (config_propagation_pending IN (0,1)),
  -- single sign-on
  sso_provider               TEXT    CHECK (sso_provider IN ('microsoft','google','oidc')),
  sso_label                  TEXT,
  sso_issuer                 TEXT,
  sso_client_id              TEXT,
  sso_tenant_id              TEXT,
  sso_allowed_domain         TEXT,
  sso_client_secret_enc      BLOB,
  -- Ringotel provisioning
  ringotel_org_id            TEXT,
  ringotel_branch_id         TEXT,
  ringotel_max_regs          INTEGER NOT NULL DEFAULT 3 CHECK (ringotel_max_regs > 0),
  ringotel_api_token_enc     BLOB,
  ringotel_profile_pending   INTEGER NOT NULL DEFAULT 0 CHECK (ringotel_profile_pending IN (0,1)),
  ringotel_roster_pending    INTEGER NOT NULL DEFAULT 0 CHECK (ringotel_roster_pending IN (0,1)),
  ringotel_registered_at     TEXT,
  CHECK (sso_provider IS NULL OR sso_client_id IS NOT NULL),
  CHECK (sso_provider IS NOT 'microsoft' OR sso_tenant_id IS NOT NULL),
  CHECK (sso_provider IS NOT 'oidc' OR (sso_issuer IS NOT NULL AND sso_label IS NOT NULL))
);

-- ooo_rules — out-of-office rules; 0..n per scope, so future absences can be scheduled in
-- advance. All scope columns NULL = tenant-wide. A rule is in effect while active and the
-- tenant clock lies within [starts_at, expires_at); active periods must not overlap within a
-- scope (validated on write — SQLite cannot express range exclusion), so the in-effect rule is
-- unique. The target's in-effect rule wins over the tenant's (§10.1).
--   starts_at:  NULL = immediately
--   expires_at: after starts_at (CHECK); NULL = until deactivated
--   target_id:  the rule's action, as a forward target
CREATE TABLE ooo_rules (
  id                  TEXT    PRIMARY KEY,
  scope_user_id       TEXT    REFERENCES users(id)       ON DELETE CASCADE,
  scope_ring_group_id TEXT    REFERENCES ring_groups(id) ON DELETE CASCADE,
  scope_menu_id       TEXT    REFERENCES menus(id)       ON DELETE CASCADE,
  active              INTEGER NOT NULL DEFAULT 1,
  starts_at           TEXT,
  expires_at          TEXT,
  target_id           TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  created_at          TEXT    NOT NULL,
  deleted_at          TEXT,
  CHECK ((scope_user_id IS NOT NULL) + (scope_ring_group_id IS NOT NULL) + (scope_menu_id IS NOT NULL) <= 1),
  CHECK (starts_at IS NULL OR expires_at IS NULL OR starts_at < expires_at)
);

-- opening_hours — recurring weekly schedule; one per scope, all scope columns NULL = the
-- tenant-wide schedule (singleton via partial unique index, see the index list). While the
-- tenant clock (settings.timezone) is outside every open interval, inbound calls route to the
-- closed target. Precedence per call: an in-effect OOO rule wins over opening hours; the
-- target's own schedule wins over the tenant's. One-off closures and public holidays are
-- ooo_rules.
--   active:           0 = the schedule is kept but not applied, so the scope follows the tenant schedule
--   closed_target_id: the forward target applied while closed
CREATE TABLE opening_hours (
  id                  TEXT    PRIMARY KEY,
  scope_user_id       TEXT    UNIQUE REFERENCES users(id)       ON DELETE CASCADE,
  scope_ring_group_id TEXT    UNIQUE REFERENCES ring_groups(id) ON DELETE CASCADE,
  scope_menu_id       TEXT    UNIQUE REFERENCES menus(id)       ON DELETE CASCADE,
  active              INTEGER NOT NULL DEFAULT 1,
  closed_target_id    TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  created_at          TEXT    NOT NULL,
  deleted_at          TEXT,
  CHECK ((scope_user_id IS NOT NULL) + (scope_ring_group_id IS NOT NULL) + (scope_menu_id IS NOT NULL) <= 1)
);

-- opening_hours_intervals — the open intervals of a schedule; the scope is open while local
-- time falls within any of them. Intervals must not cross midnight — split them into two rows.
--   weekday:   ISO 8601: 1 = Monday … 7 = Sunday
--   opens:     'HH:MM' time of day, local to settings.timezone, inclusive
--   closes:    'HH:MM', exclusive; '24:00' = end of day
CREATE TABLE opening_hours_intervals (
  opening_hours_id TEXT    NOT NULL REFERENCES opening_hours(id) ON DELETE CASCADE,
  weekday          INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  opens            TEXT    NOT NULL,
  closes           TEXT    NOT NULL,
  PRIMARY KEY (opening_hours_id, weekday, opens),
  CHECK (opens < closes)
);

-- audio_assets — uploaded audio (greetings, hold music, voicemail prompts, announcements), plus the
-- bundled hold music seeded at first boot (§6.3).
--   filename:   transcoded file on the media volume (§11.6)
--   deleted_at: the file stays on disk during the undo window (§5)
CREATE TABLE audio_assets (
  id          TEXT    PRIMARY KEY,
  label       TEXT    NOT NULL,
  kind        TEXT    NOT NULL CHECK (kind IN ('greeting','moh','vmGreeting','announcement')),
  filename    TEXT    NOT NULL UNIQUE,
  uploaded_by TEXT    REFERENCES users(id) ON DELETE SET NULL,   -- NULL for seeded assets and purged uploaders
  created_at  TEXT    NOT NULL,
  deleted_at  TEXT
);

-- blocked_numbers — the tenant-wide inbound blocklist (§10.1, Entry); a matching caller is released
-- with 603 before any routing. Withheld callers are handled by reject_anonymous (§10.1).
--   number:    E.164, '+' and digits (CHECK), as the trunk boundary produces it (§9.4)
--   is_prefix: 1 = every caller beginning with number; 0 = exactly this caller
--   label:     why it is blocked, shown in the history entry
CREATE TABLE blocked_numbers (
  id         TEXT    PRIMARY KEY,
  number     TEXT    NOT NULL CHECK (number GLOB '+[0-9]*' AND substr(number, 2) NOT GLOB '*[^0-9]*'),
  is_prefix  INTEGER NOT NULL DEFAULT 0,
  label      TEXT,
  created_by TEXT    REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT    NOT NULL,
  deleted_at TEXT,
  UNIQUE (number, is_prefix)
);

-- sip_allowlist — source addresses never banned for failed SIP attempts (§5.6).
--   address: an IP address or a CIDR range, of either family (§11.1)
--   label:   why it is exempt
CREATE TABLE sip_allowlist (
  id         TEXT    PRIMARY KEY,
  address    TEXT    NOT NULL CHECK (address <> '' AND address NOT GLOB '*[^0-9A-Fa-f.:/]*'),
  label      TEXT,
  created_by TEXT    REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT    NOT NULL,
  deleted_at TEXT,
  UNIQUE (address)
);

-- sip_bans — a row per ban of a source address on one protocol (§5.6), written by api on core's
-- report; kept after the ban ended as the address's history, which escalates its next ban on that
-- protocol, and deleted by the daily job once it ended longer ago than settings.sip_ban_lookback_s.
-- An active ban: lifted_at NULL and expires_at NULL or in the future, one per address and protocol
-- (app-enforced).
--   address:    an IPv4 address, or an IPv6 /64 in CIDR form
--   protocol:   the transport class the ban drops: udp, or tcp for TCP and TLS
--   step:       the position in settings.sip_ban_steps_json the ban took its length from (§5.6)
--   expires_at: NULL for a permanent ban, which ends only when lifted
--   failures:   the failed attempts core counted within the window before it reported the address
--   lifted_by, lifted_at: the admin who ended the ban early (sipBans.lift) or whose allowlist entry
--               covered it, and when; NULL for a ban that ran out
CREATE TABLE sip_bans (
  id         TEXT    PRIMARY KEY,
  address    TEXT    NOT NULL CHECK (address <> '' AND address NOT GLOB '*[^0-9a-f.:/]*'),
  protocol   TEXT    NOT NULL CHECK (protocol IN ('udp','tcp')),
  step       INTEGER NOT NULL CHECK (step >= 1),
  failures   INTEGER NOT NULL CHECK (failures > 0),
  lifted_by  TEXT    REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT    NOT NULL,
  expires_at TEXT,
  lifted_at  TEXT,
  CHECK (expires_at IS NULL OR expires_at > created_at),
  CHECK (lifted_by IS NULL OR lifted_at IS NOT NULL)
);

-- mail_templates — tenant overrides of the shipped mail templates (§10.2, "Mail"); a missing row
-- means the shipped template for that kind and language applies.
--   body_html: NULL = the mail is sent as plain text only
CREATE TABLE mail_templates (
  kind       TEXT    NOT NULL CHECK (kind IN ('voicemail','missedCall','setup','reset','updateFailed','breakingUpdate','mfaChanged')),
  language   TEXT    NOT NULL CHECK (language IN ('de','en','es','fr','it','pl','ru')),
  subject    TEXT    NOT NULL,
  body_text  TEXT    NOT NULL,
  body_html  TEXT,
  updated_at TEXT    NOT NULL,
  PRIMARY KEY (kind, language)
);

-- contacts — the company phone book (§10.2).
CREATE TABLE contacts (
  id           TEXT    PRIMARY KEY,
  display_name TEXT    NOT NULL,
  company      TEXT,
  email        TEXT,
  created_at   TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL,
  deleted_at   TEXT
);

-- contact_phones — a contact's numbers; source of the core's caller-name lookup (§10.2), which
-- joins contacts with deleted_at IS NULL. Rows follow their contact through the hard purge.
--   number: international form (§9.4), written normalized by the contacts operation so an inbound
--           caller matches by equality; the same number may belong to several contacts
--   label:  'work', 'mobile', …, free text, unique per contact
CREATE TABLE contact_phones (
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  number     TEXT NOT NULL,
  label      TEXT NOT NULL,
  PRIMARY KEY (contact_id, number),
  UNIQUE (contact_id, label)
);

-- oauth_clients — every OAuth client a user has logged in with (§5.2); public clients only, PKCE
-- required — hence no secret column. Rows are upserted on the first successful authorization and
-- hard-deleted by the daily job 30 days after their last token expired.
--   client_id: 'metadata': the encrypted metadata blob; 'cimd': the metadata document URL
CREATE TABLE oauth_clients (
  client_id     TEXT    PRIMARY KEY,
  name          TEXT    NOT NULL,
  kind          TEXT    NOT NULL CHECK (kind IN ('metadata','cimd')),
  created_at    TEXT    NOT NULL,
  last_login_at TEXT    NOT NULL
);

-- tokens — refresh and password-reset tokens (§5).
--   token_hash: SHA-256; the raw value is never stored
--   client_id:  set for kind 'refresh' only
--   expires_at: refresh: 30 d rotating; reset: single-use, 7 d for a setup link, 1 h for a reset link (§5.2);
--               the daily job purges a reset row once it expired and a refresh row 30 d after, as
--               its client's last token expiry (`oauth_clients`, §5.2)
--   session_id: set for kind 'refresh' only: the session a login started, kept by every rotation;
--               an access token's `sid` (§5.2)
--   revoked_at: set when a refresh token is rotated or revoked, or a reset token redeemed; the row
--               stays until expires_at so that a replayed token is recognised (§5.2)
CREATE TABLE tokens (
  token_hash TEXT    PRIMARY KEY,
  user_id    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT    NOT NULL CHECK (kind IN ('refresh','reset')),
  client_id  TEXT    REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  session_id TEXT,
  created_at TEXT    NOT NULL,
  expires_at TEXT    NOT NULL,
  revoked_at TEXT,
  CHECK ((kind = 'refresh') = (client_id IS NOT NULL)),
  CHECK ((kind = 'refresh') = (session_id IS NOT NULL))
);

-- personal_access_tokens — bearer tokens for server applications, acting as their user (§5.2).
--   token_hash:   SHA-256 of the `zpat_…` value; the raw value is returned once and never stored
--   created_by:   the user who created it
--   expires_at:   NULL = never
--   last_used_at: written at most once a minute
--   revoked_at:   set on revocation and by the user's soft delete; revoked and expired rows are
--                 purged by the daily job
CREATE TABLE personal_access_tokens (
  id           TEXT    PRIMARY KEY,
  token_hash   TEXT    NOT NULL UNIQUE,
  user_id      TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT    NOT NULL,
  created_by   TEXT    REFERENCES users(id) ON DELETE SET NULL,
  created_at   TEXT    NOT NULL,
  expires_at   TEXT,
  last_used_at TEXT,
  revoked_at   TEXT
);

-- totp_credentials — a user's authenticator app, the second factor of a password login (§5.2).
--   secret_enc: the 160-bit TOTP secret (§5.4)
--   last_step:  the 30-second step of the code last accepted; no step up to it is accepted again
CREATE TABLE totp_credentials (
  id         TEXT    PRIMARY KEY,
  user_id    TEXT    NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  secret_enc BLOB    NOT NULL,
  last_step  INTEGER NOT NULL,
  created_at TEXT    NOT NULL
);

-- webauthn_credentials — a user's passkeys, a second factor of a password login (§5.2).
--   credential_id:   base64url, as the authenticator names it
--   public_key:      the COSE public key
--   sign_count:      the authenticator's signature counter at its last use; one that goes back
--                    is refused
--   transports_json: JSON array of the transports the browser reported; NULL = none reported
--   name:            the user's name for it
CREATE TABLE webauthn_credentials (
  id              TEXT    PRIMARY KEY,
  user_id         TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id   TEXT    NOT NULL UNIQUE,
  public_key      BLOB    NOT NULL,
  sign_count      INTEGER NOT NULL,
  transports_json TEXT,
  name            TEXT    NOT NULL,
  created_at      TEXT    NOT NULL,
  last_used_at    TEXT
);
CREATE INDEX webauthn_credentials_user ON webauthn_credentials(user_id);

-- recovery_codes — a user's single-use recovery codes (§5.2); a code is deleted when it is used,
-- and setting up a new set replaces the old one.
--   code_hash: SHA-256 of the code without its separators; the code is shown once and never stored
CREATE TABLE recovery_codes (
  id         TEXT    PRIMARY KEY,
  user_id    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT    NOT NULL UNIQUE,
  created_at TEXT    NOT NULL
);
CREATE INDEX recovery_codes_user ON recovery_codes(user_id);

-- webhooks — admin-configured event receivers (§10.6).
--   secret_enc:       HMAC-SHA256 signing secret
--   headers_json:     the custom headers of every delivery (§10.6 "Request headers"):
--                     [{ name, value }], or [{ name, secret: true }] for a secret one
--   secret_headers_enc: the secret headers' values, one encrypted JSON object by lower-case
--                     name (§5.4); NULL without any
--   event_types_json: JSON array; NULL = all event types
--   active:           a hook is created inactive and switched on with PATCH once the receiver is
--                     ready; only active hooks receive deliveries
--   last_status:      NULL until the first delivery
--   last_error, last_error_at: the reason the last failed delivery failed, and when
--   failing_since, failed_deliveries: since when the hook is failing and the deliveries failed
--                     since; NULL and 0 while it is not
--   last_logged_at:   when its failure was last logged, for the daily reminder (§10.6)
CREATE TABLE webhooks (
  id                TEXT    PRIMARY KEY,
  url               TEXT    NOT NULL,
  event_types_json  TEXT,
  active            INTEGER NOT NULL DEFAULT 0,
  secret_enc        BLOB    NOT NULL,
  headers_json      TEXT    NOT NULL DEFAULT '[]',
  secret_headers_enc BLOB,
  last_status       TEXT    CHECK (last_status IN ('ok','failing')),
  last_delivery_at  TEXT,
  last_error        TEXT,
  last_error_at     TEXT,
  failing_since     TEXT,
  failed_deliveries INTEGER NOT NULL DEFAULT 0 CHECK (failed_deliveries >= 0),
  last_logged_at    TEXT,
  created_at        TEXT    NOT NULL,
  deleted_at        TEXT
);

-- after_call_requests — the HTTP request a forward target of kind external, sip or webSocket
-- sends after each of its attempts (§10.6 "After-call requests"): the request block as
-- http_requests holds it, and its delivery health as a webhook's.
--   forward_target_id:  the target it belongs to, at most one per target (UNIQUE); a write of
--                       the target updates this row in place, and it goes with the target
--                       (CASCADE)
--   secret_enc:         HMAC-SHA256 signing secret, always set
--   recording_download, recording_delete: whether each recording of the call's record carries a
--                       link to download it, to delete it
CREATE TABLE after_call_requests (
  id                 TEXT    PRIMARY KEY,
  forward_target_id  TEXT    NOT NULL UNIQUE REFERENCES forward_targets(id) ON DELETE CASCADE,
  method             TEXT    NOT NULL CHECK (method IN ('GET','POST','PUT','PATCH','DELETE')),
  url                TEXT    NOT NULL,
  headers_json       TEXT    NOT NULL DEFAULT '[]',
  secret_headers_enc BLOB,
  body               TEXT,
  content_type       TEXT    CHECK (content_type IN ('application/json','application/x-www-form-urlencoded','text/plain')),
  secret_enc         BLOB    NOT NULL,
  recording_download INTEGER NOT NULL DEFAULT 0 CHECK (recording_download IN (0,1)),
  recording_delete   INTEGER NOT NULL DEFAULT 0 CHECK (recording_delete IN (0,1)),
  last_status        TEXT    CHECK (last_status IN ('ok','failing')),
  last_delivery_at   TEXT,
  last_error         TEXT,
  last_error_at      TEXT,
  failing_since      TEXT,
  failed_deliveries  INTEGER NOT NULL DEFAULT 0 CHECK (failed_deliveries >= 0),
  last_logged_at     TEXT,
  CHECK ((body IS NULL) = (content_type IS NULL) AND (body IS NULL OR method NOT IN ('GET','DELETE')))
);

-- webhook_deliveries — the outbox of webhooks and after-call requests (§10.6): one row per hook
-- and event, or per after-call request and attempt, deleted once delivered or given up; it names
-- one of the two (CHECK) and goes with it.
--   body_json:       for a hook, the event as POSTed, the body the signature is computed over;
--                    for an after-call request, the call's id and the attempt its request is
--                    built from on each delivery attempt, never a token
--   attempts:        attempts made so far, of three
--   next_attempt_at: when the next attempt is due, the end of the current backoff
CREATE TABLE webhook_deliveries (
  id              TEXT    PRIMARY KEY,
  webhook_id      TEXT    REFERENCES webhooks(id) ON DELETE CASCADE,
  after_call_request_id TEXT REFERENCES after_call_requests(id) ON DELETE CASCADE,
  body_json       TEXT    NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TEXT    NOT NULL,
  created_at      TEXT    NOT NULL,
  CHECK ((webhook_id IS NULL) <> (after_call_request_id IS NULL))
);

-- backup_targets — restic backup destinations (§6.5); a target's current state is its latest
-- backup_runs row.
--   params_json: endpoint/path/bucket + restic forget policy
--   secret_enc:  the restic repository password and the backend credentials
CREATE TABLE backup_targets (
  id          TEXT    PRIMARY KEY,
  kind        TEXT    NOT NULL CHECK (kind IN ('local','ftp','ftps','sftp','s3','webdav')),
  params_json TEXT    NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  secret_enc  BLOB    NOT NULL,
  created_at  TEXT    NOT NULL,
  deleted_at  TEXT
);

-- backup_runs — one row per backup run (§6.5), written by api; the store behind GET /backups/runs
-- and the source of the backup.* events. Purged by api's daily job after recording_retention_days,
-- except each target's latest ok run (§11.6).
--   status:      'running' until the run ends
--   snapshot_id: the restic snapshot; set on 'ok'
--   bytes_added: restic's data_added, what the run uploaded after deduplication; set on 'ok'
--   bytes_total: restic's total_bytes_processed, the snapshot's full size; set on 'ok'
CREATE TABLE backup_runs (
  id          TEXT    PRIMARY KEY,
  target_id   TEXT    NOT NULL REFERENCES backup_targets(id) ON DELETE CASCADE,
  status      TEXT    NOT NULL CHECK (status IN ('running','ok','failed')),
  snapshot_id TEXT,
  bytes_added INTEGER,
  bytes_total INTEGER,
  error       TEXT,
  started_at  TEXT    NOT NULL,
  finished_at TEXT
);

-- update_state — what api knows about updates beyond the run's own record (§6.3 "Updates",
-- "Automatic updates"); one row (id = 1), created by its migration.
--   run_started_at:      the start time of the last run api started, as its record names it
--   run_release:         while an automatic run's outcome has not been entered, the release its
--                        failure counts on (the version, or on edge the build's commit); else NULL
--   auto_failed_*, auto_failure: the release, time, reason and failed attempts of the last
--                        automatic update's failure, until an update succeeds; NULL and 0 together
--   breaking_version:    the newer breaking release last seen, NULL for none
--   breaking_announced:  the breaking release the owners were last mailed about
--   reboot_requested_*:  the reboot an owner scheduled for the next maintenance moment and who,
--                        until it began (§6.3 "Host control"); NULL for none
--   reboot_required_since: since when the host waits for a reboot, as the host job last read it
CREATE TABLE update_state (
  id                   INTEGER PRIMARY KEY CHECK (id = 1),
  run_started_at       TEXT,
  run_release          TEXT,
  auto_failed_version  TEXT,
  auto_failure         TEXT,
  auto_failed_at       TEXT,
  auto_failed_attempts INTEGER NOT NULL DEFAULT 0,
  breaking_version     TEXT,
  breaking_announced   TEXT,
  reboot_requested_at  TEXT,
  reboot_requested_by  TEXT,
  reboot_required_since TEXT,
  CHECK ((auto_failed_version IS NULL) = (auto_failure IS NULL) AND (auto_failure IS NULL) = (auto_failed_at IS NULL) AND (auto_failed_at IS NULL) = (auto_failed_attempts = 0))
);

-- maintenance_gate — the maintenance gate's last give-up per work it holds back (§6.4
-- "Maintenance gate"); a row from the first time it gave up on that work.
--   gave_up_at, reason:   when it last gave up and what kept the system busy, in words
--   consecutive_give_ups: the moments given up in a row since the work last went through or
--                         stopped being pending; 3 for `autoUpdate` are a failed attempt (§6.3)
CREATE TABLE maintenance_gate (
  work                 TEXT    PRIMARY KEY CHECK (work IN ('certSync','autoUpdate','reboot')),
  gave_up_at           TEXT    NOT NULL,
  reason               TEXT    NOT NULL,
  consecutive_give_ups INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_give_ups >= 0)
);

-- audit_log — append-only (§5) and deliberately FK-less: the log outlives hard-purged rows.
--   actor_user_id:   no FK, so §5 erasure can address a purged user's entries
--   actor_user_name: captured at write time; entries stay readable after the actor is gone
--   channel:         how the call arrived (§10.3, Context); 'job' = a background job, e.g. the
--                    Ringotel re-registration (§10.4), or the host command resetting an owner's
--                    second factors (§5.2), with actor 'system'
--   client_id, client_name: the OAuth client behind the token (§5.2), captured at write time; NULL for
--                    UI sessions, undo and jobs
--   operation:       the operation name (§10.3), e.g. 'users.update'; identical for REST, MCP,
--                    undo and UI callers
--   entity_kind:     'user', 'trunk', 'ringGroup', …
--   changes_json:    [{ "field": …, "from": …, "to": … }]
--   reverts_id:      on an undo entry: the entry it reverted
--   undone_at:       set on the reverted entry by /undo; guards against double-undo
CREATE TABLE audit_log (
  id              TEXT    PRIMARY KEY,
  actor_user_id   TEXT    NOT NULL,
  actor_user_name TEXT    NOT NULL,
  channel         TEXT    NOT NULL CHECK (channel IN ('rest','mcp','ui','undo','job')),
  client_id       TEXT,
  client_name     TEXT,
  operation       TEXT    NOT NULL,
  entity_kind     TEXT    NOT NULL,
  entity_id       TEXT,
  changes_json    TEXT    NOT NULL,
  undoable        INTEGER NOT NULL DEFAULT 1,
  reverts_id      TEXT,
  undone_at       TEXT,
  created_at      TEXT    NOT NULL
);

-- ── runtime tables (primary writer: core) ───────────────────────────────────

-- calls — one row per call, the call history (§10.2).
--   id:            core-generated; doubles as the per-call correlation id in logs (§7)
--   from_uri, to_uri: the calling and called party as the pipeline sees them (§9.4): an internal
--                  extension, the international form for a numeric external number, a provider's
--                  verbatim non-numeric string, or 'anonymous' for a withheld caller
--   caller_user_id: the calling user; NULL for inbound from a trunk
--   callee_user_id: the targeted user; NULL when the target is a ring group or external
--   parent_call_id: the call this leg was transferred out of (§10.1); NULL for the first leg
--   ring_group_id: group context ("Group → answered by X", §10.2)
--   status:        'answered' = a party answered; 'missed' = rang out or was released 480 without a
--                  mailbox; 'busy' = 486/600 from every device, or the channel cap on the last matching
--                  route; 'failed' = no route or every matching route failed (503, §9.4 Route fallthrough),
--                  incomplete number (484), or a trunk/provider failure; 'voicemail' = ended
--                  in a mailbox; 'blocked' = released at Entry by the blocklist or anonymous-call
--                  rejection; 'interrupted' = core-crash cleanup (§10.1)
--   log:           JSON-lines diagnostics per the call's log level (§7), including REST live-call
--                  actions with their actor; written once at call end, capped (CALL_LOG_MAX_BYTES),
--                  cleared by the retention purge (§11.6)
CREATE TABLE calls (
  id                  TEXT    PRIMARY KEY,
  parent_call_id      TEXT    REFERENCES calls(id) ON DELETE SET NULL,
  direction           TEXT    NOT NULL CHECK (direction IN ('inbound','outbound','internal')),
  from_uri            TEXT    NOT NULL,
  to_uri              TEXT    NOT NULL,
  did_id              TEXT    REFERENCES dids(id)        ON DELETE SET NULL,
  caller_user_id      TEXT    REFERENCES users(id)       ON DELETE SET NULL,
  callee_user_id      TEXT    REFERENCES users(id)       ON DELETE SET NULL,
  ring_group_id       TEXT    REFERENCES ring_groups(id) ON DELETE SET NULL,
  answered_by_user_id TEXT    REFERENCES users(id)       ON DELETE SET NULL,
  status              TEXT    NOT NULL CHECK (status IN ('answered','missed','busy','failed','voicemail','blocked','interrupted')),
  started_at          TEXT    NOT NULL,
  answered_at         TEXT,
  ended_at            TEXT,
  log                 TEXT
);

-- call_qos — per-leg RTCP summary, as Asterisk left it on the leg's channel at hangup (§7, level ≥ qos);
--   a figure it left unmeasured, or the row of a leg whose summary never arrived, comes from the
--   leg's RTCP reports mirrored over HEP (§7).
--   channel_id: the leg's Asterisk channel; part of the key because a transfer adds a further
--               callee leg, so 'role' alone would not be unique
--   role:       the leg's side of the call
--   jitter_ms:  interarrival jitter, the worse of the leg's own measurement and the peer's
--               receiver report; NULL when neither measured any
--   loss_pct:   lost packets in percent, the worse direction: missed on receive against expected,
--               once any packet was received, or reported missing by the peer against sent,
--               once the peer sent a receiver report; NULL when neither direction was measured
--   rtt_ms:     the last round trip measured from an RTCP receiver report; NULL while none arrived
--   rx_packets: packets the leg's RTP instance received from the peer (RTPAUDIOQOS rxcount); 0 on a
--               bridged leg no packet reached; NULL when the summary named no count, or for a row
--               from RTCP reports alone, whose peer sender report counts what the peer sent, not
--               what arrived
--   tx_packets: packets the leg's RTP instance sent to the peer (RTPAUDIOQOS txcount); for a row
--               from RTCP reports alone, the count of Asterisk's latest sender report; NULL when
--               neither counted any
CREATE TABLE call_qos (
  call_id    TEXT    NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  channel_id TEXT    NOT NULL,
  role       TEXT    NOT NULL CHECK (role IN ('caller','callee')),
  jitter_ms  REAL,
  loss_pct   REAL,
  rtt_ms     REAL,
  rx_packets INTEGER CHECK (rx_packets >= 0),
  tx_packets INTEGER CHECK (tx_packets >= 0),
  PRIMARY KEY (call_id, channel_id)
);

-- voicemails — the owning mailbox is exactly one of mailbox_user_id / mailbox_ring_group_id
-- (CHECK).
--   caller:   the calling party as the pipeline sees it (§9.4): an internal extension, the
--             international form for a numeric external number, a provider's verbatim
--             non-numeric string, or 'anonymous'
--   filename: media/voicemail/ (§11.6)
--   read:     cross-written by api (PATCH /voicemails, §3)
CREATE TABLE voicemails (
  id                    TEXT    PRIMARY KEY,
  mailbox_user_id       TEXT    REFERENCES users(id)       ON DELETE CASCADE,
  mailbox_ring_group_id TEXT    REFERENCES ring_groups(id) ON DELETE CASCADE,
  caller                TEXT    NOT NULL,
  filename              TEXT    NOT NULL UNIQUE,
  duration_s            INTEGER NOT NULL,
  read                  INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT    NOT NULL,
  CHECK ((mailbox_user_id IS NOT NULL) + (mailbox_ring_group_id IS NOT NULL) = 1)
);

-- recordings — 0..n rows per call: one per recorded participation (§10.2).
--   user_id:  the recorded participant (the L channel, §10.2)
--   filename: mixed stereo file, media/recordings/ (§11.6)
CREATE TABLE recordings (
  id         TEXT    PRIMARY KEY,
  call_id    TEXT    NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  user_id    TEXT    REFERENCES users(id) ON DELETE SET NULL,
  filename   TEXT    NOT NULL UNIQUE,
  duration_s INTEGER NOT NULL,
  created_at TEXT    NOT NULL
);

-- presence_log — every presence transition, for the §10.3 point-in-time snapshot endpoint.
--   peer:          the counterpart while busy, in the vocabulary of calls.from_uri: an extension, an
--                  international number, a verbatim string or 'anonymous'
--   ring_group_id: group context while busy
CREATE TABLE presence_log (
  id            TEXT    PRIMARY KEY,
  user_id       TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status        TEXT    NOT NULL CHECK (status IN ('available','busy','offline','dnd')),
  peer          TEXT,
  ring_group_id TEXT    REFERENCES ring_groups(id) ON DELETE SET NULL,
  since         TEXT    NOT NULL
);

-- ── hot-path indexes (beyond the implicit PK/UNIQUE ones) ───────────────────

CREATE INDEX calls_started         ON calls (started_at);
CREATE INDEX calls_caller          ON calls (caller_user_id, started_at);
CREATE INDEX calls_callee          ON calls (callee_user_id, started_at);
CREATE INDEX calls_answered_by     ON calls (answered_by_user_id, started_at);
CREATE INDEX calls_parent          ON calls (parent_call_id);
CREATE INDEX calls_ring_group      ON calls (ring_group_id, started_at);
CREATE INDEX voicemails_user       ON voicemails (mailbox_user_id, created_at);
CREATE INDEX voicemails_ring_group ON voicemails (mailbox_ring_group_id, created_at);
CREATE INDEX presence_user         ON presence_log (user_id, since);
CREATE INDEX audit_entity          ON audit_log (entity_kind, entity_id, created_at);
CREATE INDEX audit_created         ON audit_log (created_at);
CREATE INDEX audit_actor           ON audit_log (actor_user_id, created_at);
CREATE INDEX tokens_expiry         ON tokens (expires_at);
CREATE INDEX tokens_session        ON tokens (session_id);
CREATE INDEX contact_phones_number ON contact_phones (number);
CREATE INDEX backup_runs_target     ON backup_runs (target_id, started_at);
CREATE INDEX webhook_deliveries_webhook ON webhook_deliveries (webhook_id);

-- device_blf_keys_one_line_key — a key list holds the account's line key once at most (§10.4).
CREATE UNIQUE INDEX device_blf_keys_one_line_key ON device_blf_keys (device_id)
  WHERE is_line_key = 1;

-- devices_one_ringotel_per_user — a Ringotel device is the user's Ringotel account (§10.4).
CREATE UNIQUE INDEX devices_one_ringotel_per_user ON devices (user_id)
  WHERE kind = 'ringotel' AND deleted_at IS NULL;

-- personal_access_tokens_name — a name tells a user's live tokens apart (§5.2); creating a
-- token first revokes the user's expired one of that name, in the same transaction.
CREATE UNIQUE INDEX personal_access_tokens_name ON personal_access_tokens (user_id, name)
  WHERE revoked_at IS NULL;

-- ── integrity triggers (§11.1) ───────────────────────────────────────────────

-- did_blocks_soft_delete_guard / did_blocks_purge_guard — a block with live DIDs inside it (§11.3:
-- number begins with the base and, for a digits block, has the block's digit count) cannot be
-- soft-deleted or purged; the operation refuses first and lists the DIDs (§5.9).
CREATE TRIGGER did_blocks_soft_delete_guard BEFORE UPDATE OF deleted_at ON did_blocks
  WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND EXISTS (
    SELECT 1 FROM dids WHERE deleted_at IS NULL AND number GLOB NEW.base || '*'
      AND (NEW.digits IS NULL OR length(number) = length(NEW.base) + NEW.digits))
BEGIN
  SELECT RAISE(ABORT, 'did_blocks: live DIDs within the block');
END;
CREATE TRIGGER did_blocks_purge_guard BEFORE DELETE ON did_blocks
  WHEN EXISTS (
    SELECT 1 FROM dids WHERE deleted_at IS NULL AND number GLOB OLD.base || '*'
      AND (OLD.digits IS NULL OR length(number) = length(OLD.base) + OLD.digits))
BEGIN
  SELECT RAISE(ABORT, 'did_blocks: live DIDs within the block');
END;

-- user_group_groups_no_cycle — a nesting edge whose child already reaches the parent, or that points a
-- group at itself, would make member expansion (§10.1) loop; a diamond, two paths to one group, is
-- allowed. The operation refuses first with the path listed; the trigger holds otherwise.
CREATE TRIGGER user_group_groups_no_cycle BEFORE INSERT ON user_group_groups
  WHEN NEW.parent_group_id = NEW.child_group_id OR EXISTS (
    WITH RECURSIVE reach(id) AS (
      SELECT NEW.child_group_id
      UNION
      SELECT g.child_group_id FROM user_group_groups g JOIN reach ON g.parent_group_id = reach.id
    )
    SELECT 1 FROM reach WHERE id = NEW.parent_group_id)
BEGIN
  SELECT RAISE(ABORT, 'user_group_groups: cycle');
END;
CREATE TRIGGER user_group_groups_immutable BEFORE UPDATE ON user_group_groups
BEGIN
  SELECT RAISE(ABORT, 'user_group_groups: edges are inserted and deleted, never updated');
END;

-- opening_hours_tenant_single — enforces at most one tenant-wide schedule.
CREATE UNIQUE INDEX opening_hours_tenant_single ON opening_hours ((1))
  WHERE scope_user_id IS NULL AND scope_ring_group_id IS NULL AND scope_menu_id IS NULL AND deleted_at IS NULL;
```

### 11.3 Number blocks

A number block is a base with either a fixed count of digits after it (`digits` set; the UI renders one `x` per digit, for example `+49 89 12347xx`) or, with `digits` NULL, any number of digits after it, including none (the UI renders `*`). A block groups the DIDs within it and gives the numbers in it that nobody assigned a fallback; it routes nothing by itself.

Individual numbers within a block are ordinary `dids` rows; a DID belongs to a block when its number begins with the block's base (and, for a digits block, has the block's digit count), so membership is derived from the number and stored nowhere. Inbound resolution always picks the most precise match, across all DIDs and blocks and regardless of the delivering trunk (§9.4): the longest matching pattern wins, and an exact `dids` row is more precise than any block base.

An inbound number resolves to a `dids` row or to a fallback, never to an extension: the digits behind a block's base are not read as an extension, so a caller cannot reach a person by guessing a suffix. A call that matches a block but no `dids` row goes to the block's own `fallback_target_id` when set, else to the tenant-wide `settings.fallback_target_id` (§11.4). A call for a number outside every DID and block goes to the tenant-wide fallback as well.

Both fallbacks are forward targets (§11, `forward_targets`); a `hangup` with an announcement is the natural choice for mis-dials. While the tenant-wide fallback is NULL, such calls are released with 404. Every fallback decision is logged at level `events`.

A DID's `number` is what the trunk boundary produces (§9.4): the international form, `+` followed by digits, for anything numeric, or the verbatim called-party string a provider sends, such as an account name. There is no length cap, since some providers carry numbers beyond E.164's 15 digits, and no format check beyond non-empty and free of whitespace.

### 11.4 Settings

`settings` is one typed row. Every setting is a column, with its type, range and foreign key enforced by the schema (§11.2). The column list is therefore the definitive registry, and `PATCH /settings` accepts these fields under their wire names (§10.3, conventions: `company_name` is `companyName`, `codecs_json` is `codecs`, `sso_client_secret_enc` is `ssoClientSecret`), except the read-only `ext_length`, `ringotel_org_id` and `ringotel_branch_id`, and `ringotel_profile_pending`, `ringotel_roster_pending`, `ringotel_registered_at` and `config_propagation_pending`, which are state rather than settings and neither read nor written through `/settings`. 🔒 marks an `*_enc` secret, write-only and read as its `<name>Set` (§5.4, §10.3). 👑 marks a column only owners may write; every other column is admin (§10.3).

| Column | Meaning | Default | Ref |
|---|---|---|---|
| `company_name` | company display name | `.env` seed at first boot (§6.3) | §10.3 |
| `main_did_id` | FK → `dids`, a live numeric DID; the company main number, presented when neither route nor caller sets a number (§9.4); its DID cannot be soft-deleted (§5.9) | the `dids` row seeded from `MAIN_DID` at first boot (§6.3) | §9.4 |
| `country` | ISO 3166-1 alpha-2; seeds `emergency_numbers_json` at first boot and supplies the calling code for number normalization | `.env` seed at first boot (§6.3) | §9.4, §10.1 |
| `timezone` | IANA name; the tenant clock for all hour-based features; NULL = stack `TZ`, else UTC | NULL | §6 |
| `language` | `de` \| `en` \| `es` \| `fr` \| `it` \| `pl` \| `ru`, the languages the image ships prompts for (§9.1); the language of the Asterisk prompts (§9.1), the authentication pages (§5.2), the mails and their `date` formatting (§10.2) and the Ringotel welcome mail (§10.4) | `en` | §10.2 |
| `prompt_voice` | `female` \| `male`, the voice of the Asterisk prompts (§9.1) | `female` | §9.1 |
| `smtp_host`, `smtp_port`, `smtp_security`, `smtp_user` 👑 | the mail relay; `smtp_host` NULL = no mail; `smtp_security` `tls` \| `starttls` | `.env` seed at first boot (§6.3), port `465`, security `tls` | §10.2 |
| `smtp_password_enc` 🔒👑 | relay password; a new non-NULL `smtp_host` needs it again while one is stored (§5.4) | `.env` seed at first boot (§6.3) | §10.2 |
| `mail_from` 👑 | sender address of all mails; the relay must be authorized to send for its domain; NULL = no mail configured | `.env` seed at first boot (§6.3), NULL without `SMTP_HOST` | §10.2 |
| `smtp_check_interval_s` 👑 | seconds between background checks of the relay, at least 60, at most 86400; NULL = none besides those at `api` start and after a change of the relay (§10.2 "Relay check") | `900` | §10.2 |
| `ext_length` | fixed extension length, at least 2; seeded once, read-only through the API (a change is a renumbering, §12); stored rather than kept in `.env` so a restore cannot disagree with the extensions | `.env` seed at first boot (§6.3), else `3` | §11 |
| `emergency_numbers_json` 👑 | JSON array of digit strings; always route as external, never valid extensions; also pushed into the Ringotel branch profile | country seed at first boot, `["112"]` for a country without one (§6.3) | §10.1, §10.4 |
| `feature_codes_json` | JSON object `{ action: dialledPrefix }` with the eleven fixed keys `pickup`, `dndOn`, `dndOff`, `dndToggle`, `mailbox`, `ownVoicemail`, `deposit`, `addParty`, `clirOn`, `clirOff`, `park`; every code starts with `*` or `#` and none is a prefix of another | the §9.3 codes | §9.3 |
| `fallback_target_id` | FK → `forward_targets`, owned by this column; tenant-wide target for block numbers without a `dids` row and for numbers outside every block; NULL = release with 404 | NULL | §11.3 |
| `max_forward_hops` | the hop limit: how many forwards to a user or ring group, an own DID counted as one, a call may make before the last target's mailbox applies instead, else 480; at least 1 | `3` | §10.1 |
| `codecs_json` | ordered JSON array of codec names offered to devices and to trunks without their own list; values limited to the codecs the image ships (§9.1) | `["opus","g722","alaw"]` | §9.4 |
| `clir` | tenant default for withholding the caller number; overridden per trunk, per user and per call | `0` | §9.4 |
| `reject_anonymous` | tenant default for refusing callers who withhold their number; overridden per user | `0` | §10.1 |
| `hold_moh_audio_id` | FK → `audio_assets` (kind `moh`); music for parties put on hold; NULL = the static default class | NULL | §10.2 |
| `voicemail_max_s` | maximum length of one voicemail recording in seconds | `180` | §10.2 |
| `parking_timeout_s` | seconds a parked call waits before ringing the parker back; five minutes covers the walk to a colleague's desk that parking exists for | `300` | §10.2 |
| `call_log_level` | tenant diagnostics default; `sip` is rejected while `HEP_ENABLED=false` | `events` | §7 |
| `recording_retention_days` | purge age for recordings, `calls.log`, `call_qos`, `presence_log` and `backup_runs`; at most 36500; NULL = kept forever | `90` | §11.6 |
| `soft_delete_retention_days` | days a soft-deleted row and its files survive before the hard purge; bounds the undo of deletions; NULL = kept forever; at least 1, at most 36500 and at most `audit_retention_days` when that is set (so not NULL then), since the undo reverts the deletion's audit entry: `PATCH /settings` refuses a pair that breaks this with 422 | `30` | §5 |
| `audit_retention_days` 👑 | purge age for audit entries, at most 36500; NULL = kept forever. The floor of 30 keeps even an owner from erasing the trail of a recent change | NULL | §5 |
| `sip_ban_failures` | failed SIP attempts from one source address over one protocol (UDP, or TCP and TLS) within `sip_ban_window_s` that ban it on that protocol; at least 1 | `10` | §5.6 |
| `sip_ban_window_s` | seconds over which `core` counts an address's failed attempts per protocol; at least 1, at most 3153600000 (100 years) | `3600` | §5.6 |
| `sip_ban_success_exempt_s` | seconds after a successful authentication during which its address is never banned on its protocol; 0 = no exemption; at most 3153600000 | `86400` | §5.6 |
| `sip_ban_lookback_s` | seconds after a ban ended within which the address's next ban on its protocol takes the next step, and after which the ended ban's row is deleted; at least 1, at most 3153600000; a one-step list is how escalation is switched off | `2592000` (30 days) | §5.6 |
| `sip_ban_steps_json` | JSON array of ban lengths in seconds, `[]` switching banning off, each at least 60, at most 3153600000 (100 years) and longer than the one before, `null` for permanent, allowed only as the last; the n-th consecutive ban of an address takes the n-th, a new ban only; `PATCH /settings` refuses another list with 422 | `[86400,31536000,null]`: a day, a year, permanent | §5.6 |
| `backup_cron` | cron expression of the restic backup job | `0 3 * * *` | §6.5 |
| `tls_reload_hour` | hour `0`–`23` for certificate swaps when the tenant schedule offers no closed period (priority chain in §6.4) | NULL | §6.4 |
| `auto_update` 👑 | 1 = install newer non-breaking releases on their own, after a backup, through the maintenance gate | `1`, seeded at first boot | §6.3 |
| `host_updates` 👑 | 1 = the host's unattended upgrades, the system's packages and Docker's, at 04:00 host time; with `HOST_CONTROL` only, applied to the host by the host agent; NULL until the host's state was first read | NULL | §6.3 "Host control" |
| `auto_reboot` 👑 | 1 = reboot the host through the maintenance gate once it waits for a reboot; with `HOST_CONTROL` only | `1`, seeded at first boot | §6.3 "Host control" |
| `mfa_required_for_all` 👑 | 1 = every user passes a second factor at a password login, not only owners and admins (§5.2) | `0` | §5 |
| `config_propagation_pending` | 1 while a config propagation failed and none has succeeded since; set and cleared by `api` (§3.1 "Config propagation"); shown by `/healthz`, never part of `/settings` | `0` | §3.1 |
| `sso_provider` 👑 | `microsoft` \| `google` \| `oidc`; NULL = local passwords only | NULL | §5 |
| `sso_label` 👑 | login-button text for `oidc` (required for it, CHECK); the presets bring their own | NULL | §5 |
| `sso_issuer`, `sso_client_id`, `sso_allowed_domain` 👑 | upstream OIDC configuration; the issuer is preset for `microsoft` and `google` and required for `oidc` (CHECK); the client id is required whenever a provider is set (CHECK) | NULL | §5 |
| `sso_tenant_id` 👑 | the customer's Entra tenant id; required for `microsoft` (CHECK) and the authority the preset discovers against, so tokens from any other tenant fail issuer validation (§5.2) | NULL | §5 |
| `sso_client_secret_enc` 🔒👑 | upstream OIDC client secret; a new issuer it is sent to, `sso_issuer` for `oidc` or another provider, needs it again while one is stored (§5.4) | NULL | §5 |
| `ringotel_org_id`, `ringotel_branch_id` | Ringotel provisioning object ids, written by the setup or adopt operation (§10.3), read-only through `PATCH` | NULL | §10.4 |
| `ringotel_max_regs` 👑 | registrations per Ringotel user; written into the branch profile and rendered as `max_contacts` on every `ringotel` endpoint; Ringotel setup and adoption set it to the package's while it is at its default | `3` | §10.4 |
| `ringotel_api_token_enc` 🔒👑 | Ringotel Admin API bearer token | NULL | §10.4 |
| `ringotel_profile_pending` | 1 while a tenant profile change is stored but Ringotel has not taken it; set by `PATCH /settings`, cleared only by a push whose branch and organization Ringotel both took (§10.4); shown by `GET /system/info` and `/healthz`, never part of `/settings` | `0` | §10.4 |
| `ringotel_roster_pending` | 1 while a roster change is stored but Ringotel has not taken it; set by every write that pushes the roster, cleared by a roster push Ringotel took, by setup and by adoption (§10.4 "Colleague presence"); shown by `GET /system/info` and `/healthz`, never part of `/settings` | `0` | §10.4 |
| `ringotel_registered_at` | when the Ringotel apps last registered against this stack: the last re-registration after an Asterisk restart, setup or adoption; an Asterisk that started before it needs no re-registration (§10.4 "After a restart"); never part of `/settings` | NULL | §10.4 |

### 11.5 Voicemail model

Mailboxes belong to users and to ring groups. Every user has one personal mailbox (`users.mailbox_enabled`), the target of DND and no-answer forwarding. A ring group has one mailbox as well, off by default (`ring_groups.mailbox_enabled`), since most groups are answered by people and a message left with "sales" belongs to nobody in particular; enabled, it is the implicit fallback of the group's `unanswered` condition (§10.1). Each mailbox has its own greeting through `mailbox_audio_id` in `audio_assets`, and its own message limit, `mailbox_max_messages`: 100 by default, any positive count, NULL for no limit. A deposit into a mailbox that holds that many voicemails takes no message (§10.2 "Voicemail").

A voicemail belongs to exactly one mailbox, through `voicemails.mailbox_user_id` or `mailbox_ring_group_id`. MWI and the voicemail e-mail go to the user, or to all members of the ring group. DIDs and OOO rules deliver into a mailbox through a forward target of kind mailbox (§11, `forward_targets`); such a target deposits regardless of `mailbox_enabled`, which governs only the implicit defaults of §10.1.

### 11.6 Media & file storage

One named volume, `media/`, is shared between `asterisk`, `core` and `api`:

- `media/prompts/`: transcoded greetings, hold music and voicemail greetings; `api` writes, `core` writes phone-recorded greetings, Asterisk reads;
- `media/voicemail/`: voicemail recordings; Asterisk writes them via ARI record, `api` reads and serves them;
- `media/recordings/`: raw per-leg call recordings and the mixed stereo output.

**Retention.** Voicemails are kept until the user deletes them; a full mailbox takes no new one (§11.5). Recordings are purged after `settings.recording_retention_days` (default 90; NULL keeps them and everything purged with them) by a daily job in `core`; `presence_log` rows, `calls.log` content and `call_qos` rows are purged by the same job on the same schedule, except each user's latest `presence_log` row before the cutoff, which is still their state from then on, and `backup_runs` rows by `api`'s daily job (§5.9), except each target's latest successful run, whose age `/metrics` reports however old it is (§7). A file in `recordings/` or `prompts/` that no `recordings` or `audio_assets` row names (its row never written, or the row gone before the file) is deleted once it is a day old, by `core`'s daily job and `api`'s respectively. Call recording is off by default and enabled per user, per ring group or per external, SIP or WebSocket forward target by an admin (§10.2, "Recording semantics"). Recordings and voicemails are personal data under GDPR; the operator is responsible for consent and announcement, as documented in the admin guide.

**Media storage limit.** `MEDIA_STORAGE_MAX` in `.env` (§6.3 "Environment") bounds the whole media volume, so that on a host running several stacks one tenant cannot fill the disk: a positive number of bytes with an optional `K`, `M`, `G` or `T` (powers of 1024), e.g. `20G`; empty, the default, is no limit. The host operator sets it; no operation changes it. Its usage is the space the files under `media/` take on disk, each file and directory counted by the blocks allocated to it rather than its length, since a small file takes a whole block, measured by walking the directory: by `api` at each of an upload's two checks (§10.2 "Greetings and audio"), with `/metrics` (§7) and with the health check `media:storage` (§10.3 "Health"), which warns while the volume is at or over the limit; by `core` before starting a call recording, taking a voicemail message or recording a greeting by phone, from a walk at most 10 seconds old, since calls start far more often than uploads. At or over the limit the stack takes no new data: uploads answer 507, no new call recording starts, no voicemail message is taken and no greeting is recorded by phone (§10.2 "Voicemail", "Mailbox access", "Call recording"); a recording, message or greeting in progress finishes, so the volume can pass the limit by what those hold. Deleting voicemails or recordings frees their space at once; deleted uploaded audio is only soft-deleted and keeps its files until `api`'s daily purge, once `settings.soft_delete_retention_days` has passed (§5.9).

**Audio formats.** Masters are stored as uploaded. Playback uses 16-bit 8 kHz or 16 kHz WAV for Asterisk, and Opus or MP3 for downloads through `api`.

## 12. Future Work

Nothing in this section is designed by this document, and nothing in this document blocks it.

**AI extension.** Voicemail transcription, call summaries, an AI receptionist, intelligent routing. The ARI-native voicemail and recording design keeps raw audio and metadata accessible to a future worker service. The tenant UI's admin assistant ("Mucki" in the mockups) is a chat frontend with an LLM loop over the MCP interface (§10.5) under the signed-in admin's identity; there is no dedicated AI backend. Spreadsheet user import happens through the LLM calling the user-creation tool per row.

**Call center.** Queues with skill-based routing, overflow and prioritization; whisper, monitor and barge-in; voice bots and speech recognition on top of the menus (§10.2); live dashboards; ring-group statistics; post-call wrap-up.

**Tenant UI**, the next step after the MVP: SvelteKit pages inside the `api` process, calling the operations layer (§10.3) through remote functions and subscribing to `/events`. The support center feature lands here, and so does per-stack theming, for the authentication pages (§5.2) as well.

**Open source.** The single-tenant Compose stack is released as open source. Tooling that operates many stacks is outside this repository and consumes the stack's contract only: `compose.yaml` and its `.env`, the v1 REST API, `/events`, `/healthz` and `/metrics`.

- Stacks are host-pinned by design (local SQLite and media volumes, one public address), so there is no runtime scheduling problem and no cluster orchestrator; moving a stack is a restore onto another host (§6.5).
- Day-one discipline for the repository: no operator-specific values in images or `compose.yaml`. Deployment specifics such as Ringotel credentials, backup buckets, SMTP and IPs live exclusively in `.env` and `settings`.
- License: AGPL-3.0. Hosting competitors may run the stack but must publish their modifications. The publishing company holds the copyright and can dual-license, for example commercial licenses for MSPs. External contributions are accepted under a CLA enforced by a bot on pull requests, keeping the copyright unified so the dual-licensing option survives outside contributions.
- Asterisk (GPLv2) and ffmpeg are separate processes behind ARI and exec boundaries, so the AGPL choice is unconstrained by them. Publishing the container images does carry their GPL source obligations, satisfied by shipping the Dockerfiles (building from pristine upstream sources) and by the license files the Debian packages install under `/usr/share/doc/` in each image.
- The product name and trademark stay outside the code license, under a separate trademark policy in the repository.

**Microsoft 365 contact sync.** Microsoft Graph keeps the company phone book current, so the core's caller-name lookup (§10.2) covers the customer's M365 contacts without manual maintenance. Until it exists, the phone book is maintained through `POST/PATCH /contacts` (§10.3). Prerequisite: an admin frontend for the OAuth2 connect flow. Design sketch:

- an Azure AD app registration (multi-tenant) with delegated permissions and admin consent: the admin signs in once through the OAuth2 code flow, and the sync runs with `Contacts.Read` and `User.Read.All`. The exact contact source (GAL versus organization or shared-mailbox contacts) is settled when the sync is built;
- tokens in `*_enc` columns that stage's migration adds to `settings`;
- a sync job running Microsoft Graph delta queries every 15 minutes, upserting into `contacts` and `contact_phones`, which that stage's migration extends with `source` (`manual` or `m365`) and `m365_id` columns; manual contacts are never overwritten;
- disconnect deletes the tokens and, optionally, the synced contacts.

**Admin skill** for Claude Code and Codex, `skills/zamfono` in the repository and installable as a plugin. Written once the first operations run, so the recipes are verified against a live stack. Contents:

- a thin `SKILL.md` with the `claude mcp add` and `codex mcp` connect lines and a pointer to read the reference files before the first change;
- `reference/*.md`, copied from the same `docs/guide/` files that `zamfono.help` serves (§10.5);
- a tool catalog generated from the operation registry and the REST route table, so it cannot drift; the guide names each step by its operation, the MCP tool, with the REST call beside it.

**Extension renumbering.** A guided change of `settings.ext_length`: every extension, parking slot and endpoint name is rewritten in one operation, the provisioning provider re-pushes every device, `yealink` phones take the new names at their next fetch, and `manual` devices are listed for hand updates. The MVP fixes the length at first boot (§6.3, §11.4).

**Session management.** Listing and revoking a user's refresh tokens and OAuth clients through the API. The MVP revokes on soft delete and on refresh-token replay (§5.2, §5.9).

**Personal parking.** A call parked against the parker's own extension and retrieved from another of their devices, for a handover from desk to mobile. It arrives as one more retrieval rule, the parker's extension as a valid slot, without new tables.

**Dial restrictions.** Per-user dial classes or a tenant-wide blocked-prefix list for premium-rate ranges. The MVP lets every user dial any external number (§10.1).

**Platform.** A multitenant control plane, high availability, an MSP management layer, a web-phone, an open public API program.

**IPv6 and dual-stack.** The application handles addresses of either family (§11.1), so a dual-stack stack is a deployment change. Nothing forces it today: IPv6-only mobile networks reach an IPv4 server through the carrier's NAT64, trunk providers are IPv4 or dual-stack, and Ringotel's published PBX-facing relay addresses are IPv4-only. Switching a stack on:

- an `AAAA` record next to the `A` record; Let's Encrypt validates over IPv6 first when one exists;
- a second set of PJSIP transports bound to the IPv6 address (`transport-tls6`, `transport-udp6`, `transport-tcp6`) and `rtp_ipv6=yes` on the endpoints, rendered by the entrypoint from a `STACK_IPV6` or `EXTERNAL_IPV6` variable;
- the attachment: in the ports mode a dual-stack bridge with `ip6tables` enabled in the Docker daemon, or Podman, which publishes both families by default; in the macvlan mode an IPv6 subnet on the `public` network. Hetzner's IPv6 gateway is the link-local `fe80::1`, which Docker's network creation rejects as outside the subnet, so that mode needs an NDP proxy or a host route in front of the network and is verified on a real host before the option is offered;
- the manual NAT matrix of §8 run once more with IPv6-only and dual-stack clients.
