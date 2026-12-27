# 12. Future Work

Nothing in this section is designed by this document, and nothing in this document blocks it.

## AI extension

Voicemail transcription, call summaries, an AI receptionist, intelligent routing. The ARI-native voicemail and recording design keeps raw audio and metadata accessible to a future worker service.

The tenant UI's admin assistant ("Mucki" in the mockups) is a chat frontend with an LLM loop over the MCP interface (§10.5) under the signed-in admin's identity; there is no dedicated AI backend. Spreadsheet user import happens through the LLM calling the user-creation tool per row.

## Call center

- Queues with skill-based routing, overflow and prioritization;
- whisper, monitor and barge-in;
- voice bots and speech recognition on top of the menus (§10.2);
- live dashboards;
- ring-group statistics;
- post-call wrap-up.

## Tenant UI

The next step after the MVP: SvelteKit pages inside the `api` process, calling the operations layer (§10.3) through remote functions and subscribing to `/events`. The support center feature lands here, and so does per-stack theming, for the authentication pages (§5.2) as well.

## Open source

The single-tenant Compose stack is released as open source. Tooling that operates many stacks is outside this repository and consumes the stack's contract only: `compose.yaml` and its `.env`, the v1 REST API, `/events`, `/healthz` and `/metrics`.

- **Host-pinned stacks.** Stacks are host-pinned by design (local SQLite and media volumes, one public address), so there is no runtime scheduling problem and no cluster orchestrator. Moving a stack is a restore onto another host (§6.5).
- **Day-one discipline** for the repository: no operator-specific values in images or `compose.yaml`. Deployment specifics such as Ringotel credentials, backup buckets, SMTP and IPs live exclusively in `.env` and `settings`.
- **License: AGPL-3.0.** Hosting competitors may run the stack but must publish their modifications. The publishing company holds the copyright and can dual-license, for example commercial licenses for MSPs.
- **Contributions.** External contributions are accepted under a CLA enforced by a bot on pull requests. This keeps the copyright unified, so the dual-licensing option survives outside contributions.
- **GPL components.** Asterisk (GPLv2) and ffmpeg are separate processes behind ARI and exec boundaries, so the AGPL choice is unconstrained by them. Publishing the container images does carry their GPL source obligations. They are satisfied by shipping the Dockerfiles (building from pristine upstream sources) and by the license files the Debian packages install under `/usr/share/doc/` in each image.
- **Trademark.** The product name and trademark stay outside the code license, under a separate trademark policy in the repository.

## Microsoft 365 contact sync

Microsoft Graph keeps the company phone book current, so the core's caller-name lookup (§10.2) covers the customer's M365 contacts without manual maintenance. Until it exists, the phone book is maintained through `POST/PATCH /contacts` (§10.3).

Prerequisite: an admin frontend for the OAuth2 connect flow. Design sketch:

- **App registration.** An Azure AD app registration (multi-tenant) with delegated permissions and admin consent: the admin signs in once through the OAuth2 code flow, and the sync runs with `Contacts.Read` and `User.Read.All`. The exact contact source (GAL versus organization or shared-mailbox contacts) is settled when the sync is built.
- **Tokens** live in `*_enc` columns that stage's migration adds to `settings`.
- **Sync job.** A job runs Microsoft Graph delta queries every 15 minutes, upserting into `contacts` and `contact_phones`. That stage's migration extends these with `source` (`manual` or `m365`) and `m365_id` columns. Manual contacts are never overwritten.
- **Disconnect** deletes the tokens and, optionally, the synced contacts.

## Admin skill

A plugin that installs the admin skill (§10.5 "Admin skill") in Claude Code and Codex.

## Extension renumbering

A guided change of `settings.ext_length`:

- every extension, parking slot and endpoint name is rewritten in one operation;
- the provisioning provider re-pushes every device;
- `yealink` phones take the new names at their next fetch;
- `manual` devices are listed for hand updates.

The MVP fixes the length at first boot (§6.3, §11.4).

## Session management

Listing and revoking a user's refresh tokens and OAuth clients through the API. The MVP revokes as §5.2 "Tokens" says, on the soft delete (§5.9) and on a refresh-token replay among others.

## Personal parking

A call parked against the parker's own extension and retrieved from another of their devices, for a handover from desk to mobile. It arrives as one more retrieval rule, the parker's extension as a valid slot, without new tables.

## Dial restrictions

Per-user dial classes or a tenant-wide blocked-prefix list for premium-rate ranges. The MVP lets every user dial any external number (§10.1).

## Platform

A multitenant control plane, high availability, an MSP management layer, a web-phone, an open public API program.

## IPv6 and dual-stack

The application handles addresses of either family (§11.1), so a dual-stack stack is a deployment change. Nothing forces it today:

- IPv6-only mobile networks reach an IPv4 server through the carrier's NAT64;
- trunk providers are IPv4 or dual-stack;
- Ringotel's published PBX-facing relay addresses are IPv4-only.

Switching a stack on takes:

- **DNS:** an `AAAA` record next to the `A` record. Let's Encrypt validates over IPv6 first when one exists.
- **Transports:** a second set of PJSIP transports bound to the IPv6 address (`transport-tls6`, `transport-udp6`, `transport-tcp6`) and `rtp_ipv6=yes` on the endpoints, rendered by the entrypoint from a `STACK_IPV6` or `EXTERNAL_IPV6` variable.
- **The attachment:**
  - In the ports mode: a dual-stack bridge with `ip6tables` enabled in the Docker daemon, or Podman, which publishes both families by default.
  - In the macvlan mode: an IPv6 subnet on the `public` network. Hetzner's IPv6 gateway is the link-local `fe80::1`, which Docker's network creation rejects as outside the subnet. That mode therefore needs an NDP proxy or a host route in front of the network, and is verified on a real host before the option is offered.
- **Testing:** the manual NAT matrix of §8 run once more with IPv6-only and dual-stack clients.
