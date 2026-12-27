# 4. Technology Choices

## Telephony

- **Telephony core:** Asterisk 24 (current LTS).
  - chan_pjsip only, beside chan_audiosocket for a voice bot's media (§9.4 "WebSocket targets"). Upstream removed chan_sip in Asterisk 21.
- **Control protocol:** ARI (WebSocket events + REST), and AMI for outbound registration state (§9.4), device contacts (§9.3) and the security events (§5.6).
  - Stasis app name: `zamfono`.
  - AMI user: `zamfono`, with the `system` and `security` read classes and the `system` write class for `PJSIPShowRegistrationsOutbound`, `PJSIPShowEndpoint` and `PJSIPRegister` (§9.1).
- **ARI client:** a thin custom WebSocket + fetch client (`packages/core/src/ari/`).
- **Codecs:** tenant default `settings.codecs_json`, per-trunk override `trunks.codecs_json` (§9.4, §11.4).
  - Default: Opus, G.722, G.711 A-law. "HD Voice" comes from the default order.
  - The image ships `opus`, `g722`, `amrwb`, `amr`, `alaw`, `ulaw`.

## Application

- **App runtime:** Node.js 26, TypeScript, in two processes: `core` + `api`.
- **Application framework:** SvelteKit on `adapter-node`, for the `api` process: REST catch-all, OAuth pages, MCP endpoint, later the tenant UI via remote functions.
  - A custom server entry adds the first-boot seed, schedulers and the `/events` WebSocket (§10).
- **Input schemas:** zod (Standard Schema, JSON Schema export). One schema per operation drives remote-function validation, REST validation, OpenAPI and MCP tool definitions (§10.3).
- **Database:** SQLite3 via `better-sqlite3`, in WAL mode, with the **Kysely** query builder for type-safe queries.
  - Kysely's `Migrator` applies migrations in the one-shot `migrate` service (§6.3).
- **Realtime events:** WebSocket `/events` on the `api` service, for admin UIs & integrations. Softphones use SIP-native mechanisms instead.
- **E-mail:** nodemailer in `api`, the only mail sender (§3.1).
  - It sends voicemail notifications (compressed audio attached) and user setup & password-reset mails; the mail rules are in §10.2 "Mail".
  - It uses the relay in `settings.smtp_*`, owner-editable, seeded from `SMTP_*` in `.env` at first boot (§6.3).
- **Auth:** an OAuth 2.1 authorization server in `api`, one auth stack for REST, MCP and later UIs (§5).
  - PKCE, discovery metadata, Client ID Metadata Documents with dynamic client registration as fallback.
  - JWT access + rotating refresh tokens; Argon2id local passwords.
  - SSO via upstream OpenID Connect: presets for Microsoft and Google, or any issuer with discovery.
- **AI/agent interface:** an MCP server (Streamable HTTP, protocol revision 2026-07-28) in `api`, with tools derived from the operation schemas (§10.5).

## Deployment

- **Container base:**
  - `asterisk` on Debian 13 (`trixie`) slim, installing from the Zamfono APT repository;
  - `migrate`, `api` and `core` on `node:26-slim`, so `better-sqlite3` and `argon2` use glibc prebuilds;
  - `proxy` on the official Caddy image (§6.3 "Images").
- **Container runtime:** Docker Engine with Compose v2, or Podman ≥ 5 with `podman compose`. The stack is one Compose Specification file; CI brings it up on both runtimes (§6.3, §8).
- **Image registry:** GitHub Container Registry (`ghcr.io`), for the stack's own images, linked to the `zamfono/pbx` repository.
  - `proxy` is among them: Caddy built from its official images with the `caddy-events-exec` plugin (§6.3 "Images").
- **Reverse proxy / TLS:** Caddy, for HTTPS/WSS termination + automatic Let's Encrypt. SIP-TLS uses the same certificate, handed over by a hook on Caddy's certificate event (§6.4).
