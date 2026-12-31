# Changelog

What changes for the people who run a Zamfono stack, release by release. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow
[Semantic Versioning](https://semver.org/) as `RELEASING.md` applies it. Each release's section is also its GitHub release's
description, and ships in its bundle next to `compose.yaml`.

**Upgrade notes** say what to do beyond deploy/README.md step 8's usual upgrade; a release
without them needs nothing else. The specification's own change log (`docs/spec-changes.md`) records
why the specified behaviour changed; the commit history, how.

## [Unreleased]

## [0.11.10] - 2026-12-31

### Changed

- `api` and `core` take the current releases of their dependencies, among them nodemailer 11.1.0,
  @modelcontextprotocol/server 2.6.0, @sveltejs/kit 3.7.0, svelte 5.63.0 and kysely 0.29.10.
- An MCP request the SDK itself refuses as invalid, such as a prompt's arguments that are not
  strings, now lists at most ten issues per argument list and at most 8,192 characters of them.

### Fixed

- An owner who sets the sender address (`mailFrom`) to anything but a plain address, such as
  `no-reply@example.com`, gets 422 instead of a saved sender that every mail then fails on. A
  display name belongs in the company name, which mails already show as the sender's name.

### Security

- `api` and `core` take ws 8.23.4, past its advisories GHSA-8862-65x6-997w (denial of service
  through decompression that goes on after the payload limit) and GHSA-25qv-j4h4-x525 (denial of
  service through frame parsing that blocks the event loop). Anyone who could open `api`'s
  `/events` WebSocket could reach the second before signing in.

## [0.11.9] - 2026-12-29

### Changed

- The stack's services check their health every 5 seconds instead of every 30, so a stack comes
  up, and an update finishes, about a minute sooner. A service that fails its check is still
  given 90 seconds after its start before it counts as unhealthy.

## [0.11.8] - 2026-12-29

### Changed

- The MCP tool list holds only the tools the signed-in user's role may use: a `user` sees about
  50 tools instead of all 156, and an admin no owner-only ones. A tool above the user's role is
  now unknown to them instead of answering 403.
- MCP tool descriptions also name the everyday words for Zamfono's terms, such as IVR, hunt group,
  vacation or API key, so assistants that look tools up by search find them.

### Fixed

- A call leaves the live call view, and the "call ended" event goes out, as soon as the call
  ends. At call log level `sip` this came about two seconds late, after the log's SIP tail.

## [0.11.7] - 2026-12-27

### Fixed

- The API description and the MCP tools now say that deleting or erasing a user can fail with
  502 when Ringotel refuses to delete the user's app accounts, as deleting a device already did.
- At call log level `sip`, a call's end time in the call history is the moment it ended, not
  about two seconds later, so these calls' durations and the statistics' average call length
  are no longer too long.
- Removing a forward target that has an after-call request, such as a forwarding rule, a menu
  option or a fallback, is no longer offered for undo. Its secrets are deleted with it, so the
  undo could only fail.

## [0.11.6] - 2026-12-21

### Fixed

- Over MCP, a delete or another confirmed change that the person confirmed in the assistant's own
  dialog now says so in its result. The assistant never sees that dialog, so it took the success
  for a confirmation that had been skipped, and Claude told people so.
- After a person has entered a secret on the page Claude's app showed them, `zamfono.secret` tells
  the assistant so, and whether the value was saved, so it no longer hands them the same link
  again.
- The buttons of the sign-in, upload and secret pages no longer sit right against the field above
  them.

## [0.11.5] - 2026-12-21

### Added

- Over MCP, a password or API key no longer has to be typed into the chat, which assistants such as
  Claude refuse to take: the new tool `zamfono.secret` has the person enter it on a page of the
  stack, linked from the chat, and the assistant passes the reference it gets, `zsr_…`, in place
  of the value: the Ringotel API token, the SMTP password, the SSO client secret, a trunk's
  password, a backup target's credentials, and the secrets and secret headers of webhooks, HTTP
  requests and after-call requests. A reference works once, for the same user and assistant, and
  `api` keeps the value in memory for at most ten minutes.

## [0.11.4] - 2026-12-16

### Changed

- `api` and `core` take the current releases of their dependencies, among them
  @modelcontextprotocol/server 2.5.0, @sveltejs/kit 3.5.2, nodemailer 10.6.5 and ws 8.23.2, past
  three advisories against ws that let a client exhaust the memory of `api` or `core` or crash
  them: GHSA-37g9-w4hg-h9qr, GHSA-rx28-c24h-x234 and GHSA-w7p6-25gg-jppr.
- The images build on the current Debian 13, Node.js 26 and Caddy 2.11.9 base images.

## [0.11.3] - 2026-12-16

### Added

- `devices.resendActivation` (`POST /api/v1/devices/{id}/resendActivation`, admin) sends the
  owner of a Ringotel device a new welcome mail, for a person whose activation e-mail was lost.
  Ringotel gives them a new app password with it, so the app signs out on their phones until
  they sign in again; the call asks for confirmation and cannot be undone.

## [0.11.2] - 2026-12-04

### Changed

- The Asterisk image installs Asterisk 24.0.0, Asterisk's new long-term-support release, in
  place of 22.10.1, supported upstream until October 2030. The stack's configuration is
  unchanged.
- The OpenAPI document titles each option of a union by the union's name and the value that tells
  it apart, such as `ForwardTarget: user`, so API viewers list the twelve target kinds by name
  rather than as `#0` to `#11`, and generated clients name their types `ForwardTargetUser`,
  `ForwardTargetInputUser` and so on rather than `ForwardTargetOneOf3`.
- The OpenAPI document names each resource's schema (`User`, `Device`, `OooRule`, `Settings`, …)
  and the parts several operations share or a resource holds (`Scope`, `OpeningHours`,
  `DeviceKey`, `ContactPhone`, `TrunkHostInput`, …), a list's page (`UserPage`), a write's result (`UserWriteResult`)
  and every other result (`SystemInfoResult`), and refers to them wherever they appear, so a
  generated client has one `User` type rather than one per operation and no type named after a
  route and a status code, such as `UsersList200ResponseItemsInner`.

### Fixed

- A Ringotel reply that is not JSON, such as an HTML error page from a proxy or during an outage,
  is reported as a Ringotel failure (502) naming the HTTP status, where it surfaced as a bare
  internal error.

## [0.11.1] - 2026-11-20

### Changed

- The OpenAPI document (`/api/v1/openapi.json`) groups its operations by area, a tag each
  (`users`, `devices`, `hours`, …) with a line on what the area holds and a link to its admin
  guide topic, describes the API and each parameter where viewers show it, names the forward
  target's schema `ForwardTarget` where it showed an anonymous `__schema0`, and lists the feature
  codes of `settings` as properties, so API viewers and clients generated from it show them
  grouped and typed.

## [0.11.0] - 2026-11-20

### Upgrade notes

- This release is breaking: install it with `./update.sh` on the host, or with `system.update`
  and `breaking: true`. The forward-target kind `announcement` is gone (below). Targets already
  stored keep working and read back as `hangup` with their announcement; a script or client that
  writes `{ "kind": "announcement", "audioId": … }` is refused with 422 until it sends
  `{ "kind": "hangup", "announcementAudioId": … }`, and one that reads targets finds
  `announcementAudioId` on every kind.
- Plain `http://` webhooks and `ws://` voice-bot targets now reach only a receiver on a private
  network (`10.x`, `172.16–31.x`, `192.168.x`, `100.64–127.x`, `fc00::/7`). One whose host is on
  the public internet stops working with this release: a webhook's deliveries fail with
  `plain HTTP to a public address` and the hook turns `failing`, and a `ws://` target counts as
  not reachable, its fallback taking the call where it has one. Before upgrading, list them with
  `webhooks.list` and by reading your `webSocket` targets, and switch each public receiver to
  `https://` or `wss://` (`webhooks.update`, or the rule that holds the target). Receivers on the
  LAN or a VPN need nothing.

### Added

- Every forward target takes an optional `announcementAudioId`, an audio asset of kind
  `announcement` that plays to the caller before the call goes on to the target: a welcome before
  a ring group or a user, "we are closed, please leave a message" before a mailbox, a notice
  before a call is forwarded to an external number. The caller is answered for it, so their call
  is charged from the announcement on.
- The forward-target kind `hangup` ends the call: after its announcement, or without one
  unanswered with 480, for a rule that should neither ring anyone nor fall to a mailbox.
- `setup.sh` offers to start the stack once it has written `.env`, in a terminal only, through the
  Podman boot unit where it installed one. It shows what its checks of DNS and ports warned about
  first and checks again on request; while the stack's name does not resolve to its address alone,
  Enter answers Later.
- Decisions: a forward target of the new kind `decision` sends a call to the first of its cases
  whose conditions all match, else to its default target, a switch for calls. Conditions read the
  time (weekly intervals and date ranges, one-off or every year), the caller (a number or prefix,
  a withheld number, any or one colleague) and a colleague's status (away, closed, busy, dnd,
  offline, available), combined with `any`, `all` and `not`. `/api/v1/decisions` and the MCP
  tools `decisions.*` manage them, admins only, with undo; `decisions.dryRun` shows which case a
  call would take and what out-of-office or opening hours then make of it. The call trace names
  each decision and the case it took. See the guide's `decisions` topic.
- Decisions and menus can have an extension of their own (`extension`, none unless given), so
  they can be dialled, transferred to, put on a BLF key or in the Ringotel app's colleague list,
  and found in search.
- Templates: a forward target can be built from the call. An `external` target's number, a `sip`
  target's `user` and a `webSocket` target's URL take `{{placeholders}}` such as `{{did}}` and
  `{{callerNumber}}`, with the helpers `slice`, `length`, `replace`, `stripPrefix` and `digits`:
  `"+431234567{{slice did -2}}"`. The new target kind `extension` sends a call to the extension
  its template renders, so one rule forwards a block of numbers to the extensions in their last
  digits. A decision takes the condition `template`, true when a template renders exactly the
  text given, which lets one decision serve several numbers. A value that renders nothing usable
  makes the target count as not working: the call takes its fallback, else ends unanswered, and
  the call trace says what was rendered. Admins only. See the guide's `templates` topic.
- HTTP requests in a call flow: the new target kind `httpRequest` asks an outside system while
  the caller hears ringing, a CRM or an availability service, and the call goes on by the answer.
  The JSON it answers is read in templates under the request's name (`{{crm.data.tier}}`), in a
  decision's `template` condition or in a target; a request that fails, times out or answers
  something else sends the call to its error target. `/api/v1/httpRequests` and the MCP tools
  `httpRequests.*` manage them, admins only. See the guide's `http-requests` topic.
- After-call requests: an `external`, `sip` or `webSocket` target can send an HTTP request after
  each of its attempts, once the call is over and its recordings are written (`afterCall`): the
  call's record as JSON, or a body of your own, signed like a webhook and delivered with the same
  retries and failure status. On request each recording comes with a link to download it and one
  to delete it, valid for an hour. A target read and written back keeps its request, with its
  secret and delivery status. See the guide's `after-call-request` topic.
- Webhooks take custom `headers`, such as `Authorization: Bearer …`, sent with every delivery
  beside the signature. A header marked `secret` is stored encrypted and never read back.

### Changed

- **Breaking:** the forward-target kind `announcement` is removed in favour of the two additions
  above: `{ "kind": "hangup", "announcementAudioId": … }` is what it was.
- `api` and `core` take the current releases of their dependencies: @simplewebauthn/server
  14.1.0, jose 6.2.16, nodemailer 10.4.0 and ws 8.22.2.
- Search (`GET /api/v1/search`) also finds decisions and menus, by name and extension; a user
  finds only those with an extension.
- A user whose own forwarding, out-of-office rule or opening hours an admin pointed at a decision
  reads it as `{ "managed": true, "kind": "decision" }` and keeps it by sending that back, as for
  the other admin-only targets.
- **Breaking:** plain `http://` and `ws://` connect only to private networks (upgrade notes). A
  write of such a URL with a public address is refused with 422; `https://` and `wss://` are
  unchanged.
- A `sip` target's header values are templates like every other: they may use the helpers and an
  HTTP request's answer. Existing headers render as before.
- Every read of an `external`, `sip` or `webSocket` target returns `afterCall`, `null` without
  one, and every read of a webhook returns `headers`.
- `decisions.dryRun` takes `values` for what templates read and answers `invalid` for a target
  whose template renders nothing usable.

## [0.10.2] - 2026-11-16

### Changed

- `setup.sh` asks whether to allow private targets as yes or no instead of as text, fits the host
  checklist's lines into its dialog, and suggests the host name from the address's reverse DNS
  (PTR) record when asked in a terminal. The extension length and the mail relay's security are
  chosen from a menu, the time zone from a menu of regions and then of their zones, the host's
  preselected. The relay's security is asked before its port, which defaults to 587 for
  `starttls`, also when `SMTP_SECURITY=starttls` comes from the environment without `SMTP_PORT`.

## [0.10.1] - 2026-11-14

### Fixed

- `stun`, `proxy` and `api` run without `no-new-privileges`, as `asterisk` already did; their
  images hold no setuid or setgid file instead. Under Podman with crun on Ubuntu,
  `no-new-privileges` stacks crun's AppArmor profile onto the container's, which refused the
  signals with which the Go runtime of Caddy, restic and rclone preempts a goroutine and with which
  glibc applies coturn's change of groups to all its threads, each refusal logged by the kernel.
  `netns`, `migrate` and `core` keep it.

## [0.10.0] - 2026-11-14

### Upgrade notes

This release is breaking, as its security fixes refuse some set-ups that worked before (below), so
automatic updates do not install it: an owner installs it through `system.update` with
`breaking: true`, which needs a backup run finished `ok` within the last hour, or with `./update.sh`
on the host, which asks first. A stack set up by `setup.sh` and updated by `update.sh`, by hand or
through the API, needs nothing beyond the update itself. This release's `api` and `core` require an `INTERNAL_TOKEN` in `.env`,
which the previous release's `update.sh` only lists as a new setting; this release's own scripts
add it, and a `METRICS_TOKEN`, where `.env` has none, never printing either (Security). From 0.9.x
with the host agent, the update adds them itself, as the previous release's `update.sh` calls this
release's `setup/agent.sh` before it recreates the stack. From 0.8.x, or without the host agent,
run `./update.sh` twice, the two runs 0.9.0's and 0.9.1's notes ask for. The first, the previous
release's, stops on Docker with the stack not reporting healthy for want of `INTERNAL_TOKEN`; on
Podman the boot unit it restarts starts the stack through this release's `setup/compose.sh`,
which adds the tokens, so it completes. The second, this release's, adds them where still
missing and finishes the update; from 0.8.x it also offers the host agent and `HOST_CONTROL` and
removes 0.8.x's `updater` container. Nothing more is needed: 0.9.0's `chown -R root: /srv/zamfono
&& chmod -R go-w /srv/zamfono` is not, as `setup.sh` made the files root's, and run after the
second run it takes the group's write permission from the host agent's request directory, so
`system.checkHost` fails until the agent's next run, within ten minutes; a `CONTAINER_SOCKET` line
left in `.env` is harmless. The update lists `ALLOW_PRIVATE_TARGETS`, `MEDIA_STORAGE_MAX` and
`RINGOTEL_API_TOKEN` as new settings, unset; unset, they keep the stack as it was. Leave
`RINGOTEL_API_TOKEN` unset on an existing stack, since only a first start reads it, and set the key
through `settings.update` instead.

Only where it applies, in the stack directory, as root:

- On a host shared by several customers' stacks, add `ALLOW_PRIVATE_TARGETS=false` to each
  stack's `.env` and run `./setup/compose.sh up -d`, so no customer's admin reaches your network
  through a webhook, voice bot or backup target (Security).
- A webhook receiver, voice bot or backup server on the Docker host itself, named by the stack
  network's gateway address or by `localhost`, is no longer connected to: name it by the host's
  LAN address instead.
- A `local` backup target whose `path` is not `/backups` or below it fails its runs from this
  release on (Security). To keep it on another disk, mount the disk into `api` at
  `/backups/<name>` in `compose.local.yaml` and move the target there.
- A monitor that reads the checks of `/healthz`, not just its `status`, now sends
  `Authorization: Bearer <METRICS_TOKEN>` (Security).
- A REST or MCP client acting as a user: `system.info` answers such a caller with the version and
  `stack` alone, and a forward target an admin set reads as `{ "managed": true, "kind": … }`,
  which the client sends back to keep it (Changed, Security).
- A webhook receiver that answered with a redirect gets nothing at the redirect's target: a 3xx
  counts as a failed delivery (Security).
- A stack whose `.env` follows a release line or `latest` still runs an older release's images
  after its updates so far, and after the update to this release too, as that update runs the
  previous release's `update.sh` (Fixed). Once on this release, pull and recreate it by hand,
  which runs every migration it missed: `./setup/compose.sh pull && ./setup/compose.sh up -d`; on
  Podman, `./setup/compose.sh pull`, then `systemctl restart zamfono.service`, or
  `./setup/compose.sh down && ./setup/compose.sh up -d` without the boot unit. Updates from this
  release on take the new images.
- A test stack that follows `edge` keeps its files on update: replace `compose.yaml` with main's
  and add `INTERNAL_TOKEN` to `.env` (`openssl rand -hex 32`); until then `api` and `core` do not
  start.
- `podman-compose` does not work as the Compose provider at present: the 1.3.0 that Debian 13
  ships turns the services' healthchecks into shell commands that fail, so `api` and `core` never
  report healthy. Use `docker-compose-plugin`, as `deploy/README.md` step 2 says.

### Added

- `setup.sh` asks for the Ringotel Admin API key (`RINGOTEL_API_TOKEN`, optional; empty for no
  Ringotel), never showing it, and the stack's first start stores it encrypted, unchecked, so the
  owner connects Ringotel right after the first login without setting the key first. Later starts
  ignore it; the key stays in `.env`, like `SMTP_PASSWORD`. On an existing stack, see the upgrade
  notes.
- `MEDIA_STORAGE_MAX` in `.env` limits the media volume, so that on a host running several stacks
  one customer cannot fill the disk: bytes with an optional `K`, `M`, `G` or `T`, e.g. `20G`.
  Empty, the default, is no limit; a malformed value stops `api` and `core` at start. It counts
  the space the volume's files take on disk, not their lengths. At or over
  the limit, uploads (`POST /audio`, `PUT /users/{id}/voicemailGreeting`, upload links) answer
  507, and an upload that would take the volume over it is refused with 507 after transcoding,
  its files deleted. No new call recording starts: the call goes on unrecorded, logged and
  counted in `zamfono_recordings_refused_total`. No voicemail message is taken: the caller hears
  that the mailbox is full, and the call is missed. No greeting is recorded on the phone: the
  caller hears that the mailbox is full, and the greeting stays. A recording, message or greeting
  in progress finishes. `/metrics` reports `zamfono_media_bytes` and, with a limit, `zamfono_media_limit_bytes`; the
  full `/healthz` warns with `media:storage` while the volume is at or over it. Deleting voicemail
  or recordings frees space at once; deleted uploaded audio keeps its files until the purge,
  `settings.soft_delete_retention_days` later. `setup.sh` asks for the limit.
- `GET /api/v1/personalAccessTokens` (`personalAccessTokens.listAll`, on MCP too) lists every
  user's personal access tokens in one paginated call, never their values, each with its user's
  id, name and e-mail, for an admin or owner; an admin's list leaves out owners' tokens.

### Changed

- `setup.sh` generates a random 256-bit `METRICS_TOKEN`, which turns `/metrics` and the full
  `/healthz` on behind it, and prints it once. `update.sh` gives a stack whose `.env` has none, or
  an empty one, a generated token, written only to `.env`, and never replaces one that is set;
  so does the update to this release (Upgrade notes).
- The operator's own Compose overlay, for continuous replication, a backup disk or anything else
  added to the stack, is `compose.local.yaml`; `update.sh`, the Podman boot unit and
  `setup/compose.sh` no longer read `compose.dr.yaml`.
- `proxy` runs Caddy 2.11.9, and `api` and `core` take the current releases of their
  dependencies, among them zod 4.6.7 and nodemailer 10.3.1, past the advisories against zod 4.6.5
  (GHSA-mrhx-c7xc-m3w5) and nodemailer's address parser up to 10.1.3.
- SIP bans are per protocol, `udp` or `tcp` (TCP and TLS together): failures over UDP ban an
  address over UDP only, and failures over TCP or TLS only over those, each protocol counted,
  escalated, exempted after a successful login and lifted on its own. `sipBans.list` and the
  `sipBan.added` webhook name the `protocol`, and `/metrics`' `zamfono_sip_bans_active` and
  `zamfono_sip_ban_dropped_*_total` carry a `protocol` label, one series per protocol where there
  was one. A ban in force at the upgrade becomes two, one per protocol, so it keeps blocking both;
  lifting it takes two `sipBans.lift`.
- A trunk's `outbound` hosts are never banned either, as its `inbound` and `both` hosts were not:
  a provider's responses arrive on the SIP ports too.
- The shipped subjects of the setup, password-reset, two-factor and update mails name the stack,
  as the company name and FQDN, or the FQDN alone while no company name is set, so mails from
  several stacks can be told apart.
- Only owners write and remove the `updateFailed` and `breakingUpdate` mail templates, which go
  to owners alone; an admin gets 403.
- A user reading their own forwarding (`users.getForwarding`), out-of-office rules (`ooo.list`)
  or opening hours (`hours.get`), and the answers to writing them, gets a target an admin set
  (`sip`, `webSocket`, or `external` with `record`, anywhere in its fallback chain) as
  `{ "managed": true, "kind": "webSocket" }` (`ManagedForwardTarget` in the OpenAPI document and
  the MCP tool schemas), never its URL, token, trunk, user part or headers; admins and owners read
  it in full as before. Sent back unchanged in the same place (the same forwarding condition, OOO
  rule or schedule), the marker keeps the admin's target as it is, and an `ooo.update` that leaves
  `target` out keeps it too, which a user was refused before. A REST or MCP client that writes
  back what it read keeps working; one that rebuilds such a target from its fields gets 422, whose
  message names the marker to send instead.

### Fixed

- A stack whose `.env` follows a release line (`ZAMFONO_VERSION=0.9`, or `0`, or `latest`) now
  runs the new release's images after `update.sh`. It pulled and checked the new release's images
  but went on running the old local `:0.9` ones, so its `VERSION` named the new release while the
  old one ran, and the new release's migrations never ran. `update.sh` now tags the images it
  checked with `.env`'s tag before the stack is recreated.
- Installing the host agent on a running stack, with `setup/agent.sh install` or by the
  `update.sh` run that offers it, no longer leaves "could not recreate api" in the agent's
  journal: its timer ran the agent at once, before the install had recreated `api` on the new
  request tmpfs, and both recreated it. The install now recreates `api` first and starts the
  agent's units after; `api` ends up bound to the tmpfs as before.
- The shipped mails' last line no longer starts with a stray `·` while no company name is set:
  it names the FQDN alone.
- `update.sh` on Podman no longer waits forever for the boot unit's restart, whose `up -d` waits
  for a service that may never report healthy: it gives up after three minutes, as it does for
  the healthchecks, stops the unit's start still running then, so it does not act on the stack
  after the run, and says the stack did not come up healthy. The boot unit at boot is unchanged.
- On Podman with `podman-compose` as the provider, stopping the boot unit, or its start failing,
  no longer leaves containers running that Podman can neither stop nor remove ("conmon exited
  prematurely") and that log nothing: the unit's stop killed each container's `conmon` with it.
  `setup/compose.sh` now starts them so that `conmon` outlives the unit, as it always did with
  `docker-compose-plugin`. This affected `update.sh` whenever the boot unit's restart did not
  finish within three minutes: the rerun said it finished the update while those containers ran on
  without `conmon` until the next one.
- An `update.sh` run that installs the host agent no longer fails now and then with "removal of
  container … is already in progress": the agent's first run removed 0.8.x's `updater` container
  while `update.sh` was removing it too. The agent now leaves the stack's containers alone while
  an update runs, and an update started while the agent acts on them refuses to run. A rerun that finishes a stopped update takes the stack `down` first, on Docker
  too, so a container such a failure left under a temporary name no longer holds it up, and its
  error no longer says "within 3 minutes" where the start failed at once.

### Security

- An SSO login no longer binds to an owner by e-mail, for any provider: the customer's identity
  provider administrator could create an account with an owner's address and, on its first SSO
  login, take the owner's account over without the owner's second factor. Such a login is now
  refused and logged, and the error page tells the owner to sign in with their password. An owner
  whose SSO login is already bound keeps signing in by SSO until a change of provider, issuer or
  tenant clears the binding; admins and users bind by e-mail as before.
- An admin's mail template could send an owner's one-time set-password link to another host,
  which could then set the owner's password and, for an owner without a second factor, enrol its
  own: when an owner was created or promoted, when an owner reset another owner's password, or
  through the forgot-password form. A mail to an owner now always uses the shipped template of
  every kind an admin can edit (voicemail, missed call, setup, reset, two-factor notice); a
  template test still sends the tenant's own, as a preview.
- A personal access token survived a password reset and a two-factor reset of its user, so one
  minted with a stolen session kept working without expiry. Redeeming a password reset link,
  `users.resetMfa` and `reset-mfa.mjs` now revoke every token the user holds. Tokens they created
  for others stay, so resetting an admin's forgotten password keeps the integrations they set up;
  the audit log names who created each token.
- A sign-in that passed shortly before a password reset, a two-factor reset or the user's deletion
  could still finish afterwards: the security page's 10-minute session, which could still set up
  an authenticator; a login waiting for its second factor; a consent step, which also replayed for
  more codes until it expired; an authorization code; and an MCP file link. Each now carries a
  counter kept with the user, which those three changes increase, and is refused once it differs.
- Deleting a user now revokes their set-password links too, so a link issued before the deletion
  no longer works after an undo.
- An admin could soft-delete an owner created as owner by undoing that creation, which no API
  call can take back: an undo replayed the owner's deletion without the owner-only rule a direct
  delete obeys. Every operation an undo replays now obeys the role, scope and owner-only rules of
  whoever undoes, as a direct call does, so that undo answers 403 for an admin.
- An admin could have the stack send a backup target's stored password to a host of their own,
  by changing the target's host, URL or kind and leaving out its secret, and a trunk's digest
  responses by changing its hosts or outbound proxy. A change of where a stored secret is sent now
  needs the secret again, 422 without it: a backup target's kind or any field of its `params` but
  `forget`; a trunk's new outbound or `both` host, or a new outbound proxy, while a password is
  stored; a new `smtpHost` while a relay password is stored; and a new SSO issuer while a client
  secret is stored. Renaming, `enabled`, `forget` and every other field change without it.
- A user who took part in a call no longer reads its SIP messages' secrets in `GET /calls/{id}`'s
  `log`: the values of `X-` headers (such as an API key set on a `sip` target), `Authorization`
  and `Proxy-Authorization` headers (a trunk's digest response) and the SDP `a=crypto` lines (the
  SRTP keys) read `***` for a user; admins and owners still see the full log.
- A user read the admin-set forward targets of their own forwarding, out-of-office rules and
  opening hours in full, a voice bot's URL with the token the bot checks, and a SIP target's
  header values, so the user could talk to the bot as the stack does. A user now reads them as a
  marker without those values (see Changed).
- `system.info` no longer shows a user the stack's commits, the last update's error, the mail
  relay's error, the configuration rows left out or the host's pending packages and reboot. It
  answers a user only the stack's version (`api.version`) and its address (`stack`); everything
  else it reports is for admins and owners.
- `/healthz` told anyone which protection or job was down, such as a stopped SIP ban helper or a
  failed automatic update. Without credentials it now answers only the overall `status`, with the
  HTTP status as before (200 for `pass` and `warn`, 503 for `fail`), so an uptime check keeps
  working. With `Authorization: Bearer <METRICS_TOKEN>` it answers every check as before; owners
  and admins read them with the new `system.health` (`GET /api/v1/system/health`).
- Code running in the `asterisk`, `stun` or `proxy` container, which share a network namespace on
  the stack's `internal` network, could call `api`'s and `core`'s process-to-process `/internal/*`
  endpoints, among them having `api` mail any user's voicemail or missed-call notice with a caller
  name of its choosing from the stack's own sender. Every such request now carries the stack's
  `INTERNAL_TOKEN` and is refused with 401 without it; `api` and `core` refuse to start without
  it. `setup.sh` generates it, and `update.sh` and the host agent's `setup/agent.sh` add it to an
  existing stack's `.env`, the update to this release included, none of them printing it (Upgrade
  notes).
- Caddy's admin endpoint, on `localhost:2019` in the network namespace the proxy shares with
  Asterisk and the STUN server, is off: code running in either could load a Caddy configuration of
  its own there without a credential, intercepting the web traffic with the stack's TLS key, and
  read Caddy's metrics past `METRICS_TOKEN`. A change of the Caddyfile takes a restart of `proxy`,
  as before.
- Every container drops every Linux capability, and every one but `asterisk` runs with
  `no-new-privileges`; the asterisk image has no setuid or setgid file instead, since under Podman
  with crun on Ubuntu `no-new-privileges` stacks crun's AppArmor profile onto the container's, which
  keeps Asterisk from waking its AMI session and so `core` from reading trunk registrations and
  failed SIP attempts as they happen. Only `asterisk` adds capabilities back, for its root
  entrypoint and SIP ban helper (`NET_ADMIN`, `CHOWN`, `DAC_OVERRIDE`, `SETUID`, `SETGID`), and
  Asterisk itself now starts with none: it used to keep `NET_ADMIN`, enough to change the ban list's
  packet filter. `proxy` binds 80 and 443 through `netns`'s `net.ipv4.ip_unprivileged_port_start`,
  no longer through a file capability on Caddy. `netns`, `stun`, `migrate`, `core` and `proxy` run
  with a read-only root filesystem.
- `api` no longer mounts `caddy-data`, which holds the ACME account key and Caddy's private keys:
  it reads the certificate copy from a volume of its own, `cert-copy`, which `proxy` fills on its
  first start after the upgrade.
- Root in the `asterisk` container no longer writes through a link in `/etc/asterisk/gen`, the
  volume `api` and Asterisk write as uid 1000: the entrypoint writes the placeholder certificate
  and files there as `asterisk`, and the ban helper writes its status as `asterisk` too, through a
  file of its own renamed over it.
- An admin could point a webhook, a voice bot (`webSocket` target) or a backup target at the
  stack's own services (`core:3000/internal/*`, `api`, Asterisk's ARI), at `127.0.0.1`, at the
  cloud metadata address `169.254.169.254` or at the provider's network, and read what answered
  from a webhook's `lastError`. These connections now go only to allowed addresses, checked as
  each connects: never loopback, link-local or the stack's own network, and private networks
  (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) only while the new `ALLOW_PRIVATE_TARGETS`
  in `.env` is not `false`. It defaults to `true`, for an on-premises install whose receivers sit
  on the LAN; set it to `false` on a host shared by several customers. `setup.sh` asks for it. A
  refused address shows as a webhook's `lastError` `forbidden address`, a voice bot's call trace
  cause `forbiddenAddress` (its fallback takes the call) or a backup run's error
  `forbidden address`; a URL or host that is a loopback, link-local or unspecified address is
  refused with 422 when it is saved. A webhook delivery no longer follows a redirect: a 3xx
  answer is a failed attempt.
- A `local` backup target's `path` reached restic as its repository whatever it said, so an admin
  could name another restic backend or a directory of the stack's own state. It must now be
  `/backups` or a path below it, without `..`, on every write and in each run; a target elsewhere
  fails its runs. restic and rclone no longer inherit `api`'s environment, its encryption key and
  JWT secret among it.
- A webhook switched off kept receiving the events queued for it and their retries, also after an
  `api` restart, so switching it off did not stop a receiver that had to be stopped at once.
  Switching a hook off now drops its pending deliveries, as deleting it does, and switching it on
  again brings none of them back.
- `/oauth/authorize` fetched any client metadata document URL for anyone, without a limit. A fetch
  the cache cannot answer now counts against the client address, 240 a minute, which leaves room
  for four fetches per sign-in at the login's 60 sign-ins a minute; a client whose document may be
  cached never counts.
- The SSO provider's discovery, token and key-set requests waited up to five minutes and read a
  body of any size; each now has 5 seconds and 64 KiB.
- Anyone could make `api` hold 50 MB in memory per request, without a token, through the upload
  page's form, which `api` read whole before it checked the link inside it; many such requests at
  once could take `api`, or the host, down. A submission of that form is now refused before its
  body is read unless it was sent from a page whose link is valid, and the page then shows that
  the link has expired. `proxy` no longer lets a body over 512 KiB through for another form posted
  to an upload link under a name ending in `/upload`.
- Any user could fill the media volume with their voicemail greeting: ffmpeg read an upload in
  whatever format it found and wrote its output without a limit, so an hour of FLAC in 656 KB
  became 115 MB of WAV, and a day in 17 MB 2.76 GB, kept after being replaced and copied by every
  backup run. An upload's audio is now at most one hour, read only as its declared WAV or MP3, and
  a longer or unreadable upload is refused with 422; at most one transcode per CPU runs at a time,
  the others waiting. A voicemail greeting that a new one replaces or a removal clears, through
  the API or on `*96`, is deleted at once, row and files, unless another mailbox still uses it.
- A validation refusal could be far larger than the request that drew it: a 512 KiB body of
  invalid array elements drew a 422 of some 23 MB listing every issue, over REST and MCP alike. A
  problem's `errors` now stop at a quarter of the request limit, and `errorsOmitted` counts the
  issues left out; the MCP SDK's own refusal of invalid tool arguments is bounded the same way.
  The SDK's refusals of a request before any tool or prompt runs, such as 30,000 prompt arguments
  that are not strings, which drew 6.9 MB from a 320 KB request, are cut to a quarter of the
  limit too, their message saying how many characters it left out. A refusal is cut further where
  the request's `id`, which every response repeats, would make it larger than the limit.
- A SIP request from anywhere could have any address banned, or keep its own sender from being
  banned, with an escaped CR/LF in its From user, which Asterisk writes unescaped into the AMI
  security event `core` counts. `core` now drops every AMI frame Asterisk could not have written:
  one that repeats a key, an event that does not open with `Event` then `Privilege`, and a
  security or `Registry` event missing one of its fields. Such a request is no longer counted as
  a failed attempt; it names no account that exists.
- A sender forging source addresses can no longer get an address banned from TCP and TLS: UDP
  needs no handshake, so ten forged UDP requests banned their source from all SIP transports,
  trunks of outbound-only providers included. Such a forgery can still ban an address over UDP;
  put every address whose UDP must not be blocked, such as an office's, on the allowlist
  (`sipAllowlist.create`).
- Every base image is pinned by digest as well as tag, kept current by Dependabot, and the
  Asterisk repository's keyring package is checked against its SHA-256 before it is installed.
- A release's bundle, tag and images could be replaced after publication, and `update.sh` would
  have installed them: it checked the bundle only against `SHA256SUMS` from the same release. From
  this release on, published releases are immutable on GitHub and their `v*` tags cannot be moved
  or deleted, and the bundle carries `DIGESTS`, each image's digest for the release, which
  `SHA256SUMS` covers. `update.sh` checks every release image it pulled against it before it
  changes anything, and `setup.sh` in a release's bundle pulls the images and checks them before
  it writes `.env`; an image whose tag was moved stops either, changing nothing. A stack that
  follows `edge` is not checked, as `edge` has no bundle. The check runs from the update after
  this release on, as each update runs the `update.sh` of the release it starts from.

## [0.9.1] - 2026-11-12

### Upgrade notes

- From 0.8.x: follow 0.9.0's upgrade notes as well, which `update.sh` shows with these: update with
  `./update.sh` on the host in a terminal, then run it once more. That second run offers the host
  agent and `HOST_CONTROL`, and removes the `updater` container of 0.8.x, which holds the
  container runtime's socket; the agent's first run removes its image.
- Only for a stack without the host agent (`ZAMFONO_AGENT=false`, or no systemd): run
  `./update.sh` on the host once more after this update. That run removes the `updater` container
  the previous release left running, which on a stack installed through the API from a release
  before 0.9.0 still holds the container runtime's socket, and lets `api` read `.update`.
- Only for a test stack that follows `edge`: its update keeps its files, so replace
  `compose.yaml` and `setup/` with main's and run `setup/agent.sh refresh` as root; until then
  updates through the API are unavailable.

### Changed

- The stack runs no `updater` service any more: `api` itself asks GitHub for new releases, judges
  an update by the release policy and leaves the host agent its requests, reading the agent's
  reports in the stack directory's `.update`, which it mounts read-only in root's group. Nothing
  to do on a host with the host agent, which `setup.sh` installs: an update from 0.9.0, by
  `system.update`, the automatic update or `update.sh`, refreshes the agent, whose first run,
  within ten minutes, removes the old `updater` container and its image; until then `system.info`
  says updates through the API are unavailable. The `updater` image is still published, idle,
  because the `update.sh` of 0.9.0 and earlier pulls it.
- `UPDATER_TOKEN` now only turns updates through the API on, while set, or off, while empty: its
  value is no longer a secret anything checks. Host control needs `HOST_CONTROL=true` alone.
- `update.sh` removes the containers of a service the stack's files no longer name.

### Fixed

- With `HOST_CONTROL=true`, `/api/v1/openapi.json` now lists `system.reboot` and
  `system.checkHost`: the build writes the document with and without them, and `api` serves the
  one its `.env` calls for.

## [0.9.0] - 2026-11-12

### Upgrade notes

- This release is breaking: install it with `update.sh` on the host, as root, then run
  `./update.sh` once more in a terminal. That second run offers to install the host agent, through
  which updates from the API now go instead of the container runtime's socket, and asks whether to
  set `HOST_CONTROL` (below); `setup/agent.sh install docker` (or `podman`) installs the agent
  without asking. Until it is installed, `system.info` says the updater is unavailable; from then
  on `update.sh` keeps it up to date. Should an owner have installed this release through the API
  anyway, the updater of the release before keeps running, with the runtime's socket, until that
  second run on the host replaces it.
- The stack directory and its scripts must belong to root and be writable by no one else
  (`chown -R root: /srv/zamfono && chmod -R go-w /srv/zamfono`). `CONTAINER_SOCKET` is gone;
  remove it from `.env`.
- `HOST_CONTROL` is new: `update.sh` asks once in a terminal, defaulting to yes for one stack per
  host (mode A) and no where stacks share one (mode B). Answer no wherever stacks of others share
  the host.

### Added

- `setup.sh` offers to keep the host up to date on its own: a ticked checkbox, or
  `UNATTENDED_UPGRADES=true`, installs `unattended-upgrades` for the system's packages and Docker's
  repository, every night at 04:00 host time, never rebooting.
- Owners can look after the host the stack runs on where the host operator allows it with
  `HOST_CONTROL=true` in `.env` (`setup.sh` asks; ticked for one stack per host, unticked where
  stacks share one): `settings.hostUpdates` switches the host's unattended upgrades,
  `system.info` shows when the host waits for a reboot, as does `/metrics`'
  `zamfono_host_reboot_required`, `system.checkHost` reads the host now instead of within ten
  minutes, and `system.reboot` reboots it now or at the next quiet moment. With `settings.autoReboot`, on for a new stack, the stack reboots a waiting host at a
  quiet moment on its own. Without `HOST_CONTROL` nothing of this is shown or offered.

### Security

- No container holds the container runtime's socket any more, which made the `updater` service root
  on the host. It now only leaves requests for a host agent, `setup/agent.sh`, which systemd runs
  as root and which takes nothing but a known request with every value checked: an update to a
  published release, and with `HOST_CONTROL` a reboot or the host's upgrades switched. The
  `updater` runs without capabilities and mounts the stack directory read-only, but for its request
  directory, a 1 MB tmpfs of its own on which nothing runs.

### Changed

- A new stack installs newer non-breaking releases on its own: its first boot turns `autoUpdate`
  on. An existing stack keeps its setting.
- Every MCP tool now publishes an output schema, `system.update`, `system.checkUpdate` and
  `devices.revealCredentials` included, so an MCP client can check every answer; the OpenAPI
  document describes each shape of a write's result with its `warnings`.

## [0.8.6] - 2026-11-09

### Added

- Polish (`pl`) is a tenant language: `settings.language` and the mail templates take it, the
  sign-in pages and the shipped mails are in Polish, Yealink phones show Polish, and the Ringotel
  welcome mail is sent in Polish. Its voice prompts are a new generated set with whole-sentence
  menus and counts read in correct Polish grammar.
- The voice prompts can be female or male in every language: `settings.promptVoice`, female
  unless set.

### Changed

- Every language's voice prompts are new: one voice per language and gender instead of a mix of
  recordings, mailbox menus that say each option as a whole sentence, and message counts read in
  each language's own grammar. A caller whose call fails on every route now hears "please try
  again later" in every language; Spanish and Russian callers heard a tone instead.

### Fixed

- A Russian-language stack sets its Ringotel welcome mails to English, since Ringotel offers no
  Russian ones, instead of a language Ringotel does not list.

## [0.8.5] - 2026-11-05

### Added

- A forward target to an external number, a SIP target or a voice bot (`webSocket`) takes a
  `fallback`: where the call goes when the target does not work, any target, which may have a
  fallback of its own. Busy, a refusal, no route or trunk, every host failing, a bot that cannot
  be reached and the ring timeout all count; the caller hanging up does not. Where a call ended
  with 503 or the far end's refusal, it now goes to the fallback when one is set. Every read
  returns `fallback`, `null` without one.
- An external or SIP forward target takes `ringTimeoutS`, 1 to 86400 seconds: how long it rings,
  across every route and host, before it counts as not working, which beats a mobile's own
  voicemail answering. `null`, the default, rings until the far end decides as before. A
  ring-group member's forward rings for it too, but never follows a fallback; nor does a
  three-way call's added party.
- A user may set both on their own forward to an external number; a SIP, voice-bot or recording
  target anywhere in the chain stays admin-only.
- The hop limit is a setting: `maxForwardHops` in `PATCH /api/v1/settings` (MCP
  `settings.update`), 3 by default, at least 1.
- The OpenAPI document names the forward target `ForwardTarget` (`ForwardTargetInput` in a
  request) under `components/schemas`, and MCP tool inputs carry it under `$defs`, since a
  fallback nests it.

## [0.8.4] - 2026-11-04

### Added

- A ring group's extension is optional. `POST /api/v1/ringGroups` (MCP `ringGroups.create`)
  takes `extension`: left out, the group gets the next free extension as before; a value gives
  it that one; `null` gives it none, for a group reached only through numbers, forwards and
  menus. `PATCH /api/v1/ringGroups/{id}` gives, moves or removes it; removing it removes the BLF
  and mailbox keys watching it, which undo restores. Reads return `ext` `null` for such a group.
  It has no BLF lamp or mailbox key, and a forwarded call's `REDIRECTING` names its DID, else
  the main number.

## [0.8.3] - 2026-10-30

### Fixed

- A voice bot's blind transfer to an external number, with its session token, and any other
  transfer by a leg with no user, such as a `sip` target's, sends the `Diversion` the trunk's
  `diversion` asks for, naming whoever forwarded the call to the bot, else the DID the caller
  dialled, reason `deflection`. A trunk with `forwardedCallerId` `original` or
  `originalPreferred` now presents the original caller on such a transfer, where it presented the
  company's number.

## [0.8.2] - 2026-10-30

### Changed

- `update.sh`, and with it `system.update` and the automatic update, removes the images of
  earlier releases once the updated stack is healthy, which until now piled up at a few GB
  per release until the disk was full. Only Zamfono's own images that no container uses are
  removed. It also refuses an update, changing nothing, with less than 3 GB free on the stack
  directory's filesystem, where a full disk used to fail the update half way, leaving the stack
  without `api` and `core`.

## [0.8.1] - 2026-10-29

### Added

- `GET /api/v1/users/me` (MCP `users.me`) returns the user the caller acts as, and
  `GET /api/v1/personalAccessTokens/current` (MCP `personalAccessTokens.current`) the personal
  access token it authenticated with, so a script can check that its token works, whose it is and
  when it expires.

## [0.8.0] - 2026-10-29

### Upgrade notes

- A client of a list endpoint pages with `pageSize`, `pageToken` and `skip` instead of `limit`
  and `cursor`, and reads the next page's token from `nextPageToken` instead of `nextCursor`;
  `limit` and `cursor` are refused with 422. MCP clients pick the new names up from the tools.

### Added

- An owner can install a breaking release from the API or an MCP client: `system.update` with
  `breaking: true`, once its upgrade notes were read. The automatic update still never installs
  one. This takes effect from 0.8.0 on: 0.8.0 itself, a breaking release, is installed with
  `update.sh` on the host.
- Call history, the audit log, recordings, voicemails and the phone book sort by `orderBy`
  (`startedAt desc`, `durationS`, …). Recordings filter by `callId`, `userId`, `from` and `to`;
  voicemails by `userId`, `ringGroupId`, `read`, `from` and `to`; the phone book by `q`, matched
  as the search bar matches contacts.

### Changed

- **Breaking:** every list pages with `pageSize`, `pageToken` and `skip` and answers
  `{ items, nextPageToken, totalSize }`, as Google's AIP-158 has it, where it took `limit` and
  `cursor` and answered `{ items, nextCursor }`. A page size above 200 now counts as 200 instead
  of being refused, and a page token only works with the same filters it was handed out with.
- `setup.sh` asks which of SIP over UDP, SIP over TCP and STUN to keep on with one checklist,
  instead of a `true` or `false` answer for each, and for the RTP range in one field
  (`10000-10200`). Its question whether to change the ports at all now defaults to keeping them.
- `setup.sh`'s dialogs use no blue, which many terminal themes show so light that the text on it
  was hard to read: the terminal's own colours around a dialog, black on light grey in it. A
  `NEWT_COLORS` of your own still applies.

## [0.7.5] - 2026-10-29

### Added

- `setup.sh` offers to change the ports the stack answers on: SIP over UDP and over TCP on 5060,
  the STUN server on 3478/udp, and the RTP range. It refuses a range that takes in 3478 or 5060.
- `STUN_ENABLED=false` in `.env` switches the STUN server off, as `SIP_UDP_ENABLED` and
  `SIP_TCP_ENABLED` do the plain SIP transports. Provisioned Yealink phones then get STUN off.

### Fixed

- Parking a call from the Ringotel app hung up the caller: the app put the park code before the
  slot and transferred the call to `*70701`, which matches no code. The app is now set up with no
  park, retrieve or subscription prefix, so it transfers the call to the slot itself, which parks
  it there. The apps take it with the re-registration after the update restarts Asterisk.

## [0.7.4] - 2026-10-22

### Changed

- A phone that retrieves a parked call, or picks up a call with `*8<ext>`, shows the caller,
  with the phone book's name for them, instead of the slot or the code it dialled: the PBX names
  them in its answer (`P-Asserted-Identity`), for phones that read the other party from that
  header. A withheld caller stays withheld.

### Fixed

- A Park key on a `yealink` device hung up the caller instead of parking them: the phone sent
  the call to `*70` as a blind transfer, which was refused because the caller is no user. The
  key is now the phone's own park key, which holds the call and dials `*70`, so the phone hears
  the slot number again, and the phone shows a Park soft key during calls. The phones take it at
  their next configuration fetch.
- A blind transfer to the park code, as a softphone's or another phone's park key may send, now
  parks the caller on the lowest free slot, with the user who transferred as the parker.
- A parking slot's BLF key pressed during a call hung up the caller: the phone transfers the call
  to the slot, which found nothing to retrieve. A blind transfer to a free slot now parks the
  caller there. One to a taken slot, or to `*70` with every slot taken, rings the user who
  transferred back at once instead of dropping the caller.

## [0.7.3] - 2026-10-21

### Fixed

- A call to one's own extension rang the phone it was placed from too, as call waiting, which
  then logged it as a missed call. So did any call to a user still placing another: a phone
  that is dialling now counts as busy.
- A phone that stopped ringing because another device answered, the user's own, a ring-group
  member's or a pickup's, logged a missed call. The CANCEL now says "Call completed elsewhere".

## [0.7.2] - 2026-10-21

### Added

- An empty key for a `yealink` device's key list, `{"kind": "empty"}`, so keys can skip line
  keys: `PUT /devices/{id}/blf` with two keys, three empty ones and a third puts the third on
  line key 6.

### Fixed

- A provisioned Yealink phone no longer warns "User default pwd is in use": the provisioning file
  now sets the generated admin password on the phone's `user` web login too, which kept its
  factory password. A phone picks it up on its next fetch.

## [0.7.1] - 2026-10-21

### Fixed

- Dialling a DND code (`*90`, `*91`, `*92`) no longer shows as a failed or declined call on the
  phone; the code answers, sets DND and hangs up.

## [0.7.0] - 2026-10-21

### Upgrade notes

- Mode A: allow 3478/udp inbound in the provider's firewall and the host's, as deploy/README.md
  step 3 now lists it.
- An update through the API, by hand or automatic, leaves the new `stun` service unstarted, since
  the running release's `update.sh` does not know it yet: run `docker compose up -d` once
  afterwards, or leave it to the next update. An update with `update.sh` on the host starts it.
- A client of `PUT /devices/{id}/blf` sends each key as an object, a BLF key as
  `{"kind": "blf", "ext": "205"}`; a bare extension such as `"205"` is refused, and
  `GET /devices/{id}/blf` answers in the same shape.

### Added

- A DND toggle feature code, `*92` (`dndToggle`), next to `*90`/`*91`. A stack whose codes
  already use `*92` gets the first free one of `*93`, `*94`, `*98`, `*99`, `#92`, `#93`, `#94`.
- A STUN server on 3478/udp, so a phone that wants one can use the stack's own, `<FQDN>:3478`,
  rather than a third party's. It answers STUN alone, with no TURN relay.
- Yealink desk phones as a device kind of their own, `yealink`: creating one returns a
  provisioning link that the phone fetches its whole configuration from, and again every night,
  so a rotated password, a changed key list or new codecs reach it without hand edits, and sets a
  random admin password for the phone's web interface, revealed with the device's credentials.
  `POST /devices/{id}/provisioningLink` replaces a leaked link. See the help topic
  `yealink-desk-phones`.
- `PUT /devices/{id}/blf` sets a `yealink` device's line keys, with quick-dial keys to outside
  numbers, feature keys for a DND toggle with a lamp, voicemail and park, mailbox keys with a lamp
  for the user's own or a ring group's mailbox, and the account's line key;
  `PATCH /devices/{id}` takes its `ringtone`.
- A device's message indicator can leave ring-group mailboxes out: `mwiRingGroups` on
  `POST /users/{id}/devices` and `PATCH /devices/{id}` names the groups it counts besides the
  user's own mailbox, `null` (every group, as before and the default for existing devices) or
  `[]` (own mailbox only, the default for new `yealink` devices).

### Changed

- `GET/PUT /devices/{id}/blf`: every key is an object with a `kind`; a BLF key is
  `{"kind": "blf", "ext": "205"}` where it was the bare extension `"205"`, which is no longer
  accepted.

## [0.6.4] - 2026-10-20

### Fixed

- Opus calls conceal lost packets again, with Opus's own packet-loss concealment and forward
  error correction, which 0.6.3's Asterisk had lost along with the translator patch it left out.
  The Asterisk image now installs Zamfono's Asterisk 22.10.1 package with a fixed version of that
  patch (`+zamfono13.3`), which keeps the audio of a far end that switches its RTP source.

## [0.6.3] - 2026-10-20

### Fixed

- A call that Asterisk transcodes could lose one side's audio for the rest of the call when that
  far end switched its RTP source and the new stream's sequence numbers started a little below
  the old one's, as a carrier's media gateway can between early media and the answer. A caller a
  voice bot transferred to a mobile number, for example, heard nothing from them. Nothing was
  logged. The cause was a Debian patch to Asterisk's translator; the Asterisk image now installs
  Zamfono's Asterisk 22.10.1 package built without it (`+zamfono13.2`).

## [0.6.2] - 2026-10-20

### Added

- At diagnostics level `qos`, a call's log holds a media timeline for each leg: about every 2 s,
  and at once on each bridge join or leave, transfer and call close, a `media` line with the
  packets sent and received since the previous one, the far end's and Asterisk's own RTP
  address, both SSRCs, the SRTP and hold state, the native, read and write formats, and the
  bridge with its technology. `calls.get` returns it in `log`, so a call without audio can be
  diagnosed without Asterisk's CLI.

### Changed

- A transfer's onward call, an attended transfer's consultation and an added party are logged at
  least at the diagnostics level of the call they come from, so an override set for a user, trunk
  or ring group keeps covering the conversation after a transfer.

## [0.6.1] - 2026-10-20

### Changed

- A number's label can be changed after it was created: `dids.update` (`PATCH /api/v1/dids/{id}`)
  takes `label` as well as `target`, each optional, and `audit.undo` restores either. The number
  itself stays fixed.

## [0.6.0] - 2026-10-16

### Added

- The images are published for ARM (`linux/arm64`) as well as `linux/amd64`, so a stack runs on
  an ARM host; each tag names both, and the runtime pulls the host's own. CI tests both.
- Calls can be handed to a voice bot over a WebSocket: a new forward target, `webSocket`, speaks
  Twilio Media Streams (base64 μ-law at 8 kHz) or the Vonage Voice API WebSocket (16-bit PCM at 8,
  16 or 24 kHz), wherever a target goes. The bot gets the caller, the number dialled and a session
  token with which it hangs up, transfers, holds or parks its own call through the API while it
  is connected. Admin-only, like a `sip` target. See the `forward-to-voice-bot` recipe.
- `deploy/README.md` gives a starting `compose.dr.yaml` and `litestream.yml` for continuous
  replication ("Continuous replication"); the restore guide's Litestream step reads the bucket from
  that `litestream.yml`.

### Changed

- The MCP server speaks MCP protocol revision 2026-07-28 only and now runs on the official MCP
  TypeScript SDK (`@modelcontextprotocol/server`). A client that opens with the older
  2025-11-25 handshake is refused; Claude Code connects from v2.1.274, Cursor not until it
  supports 2026-07-28. A tool call with invalid arguments is now refused in the SDK's words
  rather than as the REST API's 422 problem.

### Upgrade notes

- Update Claude Code to v2.1.274 or later before connecting it to the upgraded stack's MCP
  server.

## [0.5.0] - 2026-10-15

### Fixed

- Mode B (several stacks on one host, `compose.macvlan.yaml`): a stack whose directory name sorts before `public`, such as `/srv/acme`, sent its replies to phones, trunks and Let's Encrypt out through the host's address instead of its own, so calls and certificates failed; on Podman every stack did. `public` now always carries the stack's default route.
- Mode B with many stacks: every stack's SIP ban helper could spin at full speed once the kernel's inotify limit ran out, saturating the host's CPU while it was idle. It now falls back to looking at the ban list every 2 seconds and logs that once.
- A stack could hold at most about 90 concurrent calls: beyond that Asterisk ran out of open files and refused further calls with 503. It may now hold 65536, which no RTP range reaches. Stacks on the default RTP range (about 50 calls) were not affected.
- Phones added together behind one office address could ban that address for a day when they registered before the stack had loaded them (more likely on a busy host): such early registrations of the stack's own devices and trunks no longer count as failed SIP attempts.

### Upgrade notes

- Mode B on Docker needs Docker Engine 28 and Compose 2.33 or newer: `compose.macvlan.yaml` now sets `gw_priority`, which older versions do not accept.
- Mode B on Podman: replace Debian's `docker-compose` (2.26, which does not accept the file) with `docker-compose-plugin` from Docker's repository: `apt-get remove docker-compose`, then install the plugin as deploy/README.md step 2 shows; then create the `public` network again with `-o metric=50` (step 3): stop the host's stacks, `podman network rm public`, create it as step 3 now shows, and start them.
- Mode B with more than a few stacks: raise the kernel's inotify limit (deploy/README.md step 3).

## [0.4.2] - 2026-10-14

### Added

- `call.legs` event for webhooks and admin `/events` sockets: the call's legs whenever one starts ringing, stops ringing or leaves while the call's state stays, such as a ring-group member's phone. Webhooks with an event-type filter receive it only once `call.legs` is added to the filter.
- Click-to-dial (`POST /calls`, `calls.originate`) takes an optional `deviceId`: only that phone of the user's rings.

## [0.4.1] - 2026-10-08

### Added

- Trunk option `forwardedCallerId` ("CLIP no screening"): forwarded and blind-transferred calls show the original caller, with the company's number in `P-Asserted-Identity` or `P-Preferred-Identity`.

### Changed

- A number routed to an external number or SIP target, and a blind transfer (reason `deflection`), carry `Diversion` under the trunk's `diversion` policy.

## [0.4.0] - 2026-10-07

### Upgrade notes

- Owners and admins set up an authenticator app or passkey at their next password sign-in; a script that signs in by password as one needs the second step. Personal access tokens and existing sessions are unaffected.
- API and MCP clients: a user's `email` and `extension` can now be `null`, and so can `setupLink` in the `POST /users` response.

### Added

- Two-factor sign-in: owners and admins (optionally everyone) confirm a password login with an authenticator code or a recovery code; `users.resetMfa` and `reset-mfa.mjs` reset it.
- Passkeys as a second factor, set up and used through the browser's own prompt.
- `/auth/security`: each person manages their own passkeys, authenticator app and recovery codes after a fresh sign-in.
- `*5` to an own DID whose external forward target records is recorded too.
- `*5` and `calls.addParty` to an own DID that forwards to a SIP target dial that target.

### Changed

- A user needs an e-mail, an extension or both: a user without an extension has no devices or ring groups, one without an e-mail is a phone-only user who cannot log in.
- An owner can create an owner, and promote an SSO-only user to owner; either gets a set-password link and cannot log in until they have set it.
- Trunk calls name the stack's FQDN, not its IP address, as the host in `From`, `P-Asserted-Identity` and `Diversion` (except on `pai` trunks).
- A trunk username takes only SIP URI user characters; a trunk whose stored username has any other is left out of the config and shows in `config:render`.

### Fixed

- Calls, OPTIONS probes and MWI notifications to devices name the stack's FQDN in `From`, not the container's address.
- `*5` to an own DID that forwards to another own DID's number follows it internally instead of dialling it over a trunk.
- OPTIONS probes to a trunk with caller-ID header `from` name the stack's public address in `From`, not the container's.
- A recording forward target's leg stays recorded after it is transferred onward.
- A ring-group member forwarding to an own DID that forwards to another own DID is rung at the last one's target.

## [0.3.2] - 2026-10-06

### Added

- `/metrics` counts the packets and bytes the SIP ban dropped.
- `system.checkUpdate` asks GitHub for the latest release now instead of within the hour.
- An external or SIP forward target can record every call it answers (`"record": true`, admin-set).

### Changed

- `/auth/resetRequest` and `/auth/reset` send no CORS headers: only the stack's own pages call them.
- A forward target refuses fields its kind does not take with 422 instead of ignoring them.

### Fixed

- The updater stops on SIGTERM, so a restart of it no longer waits 10 seconds for a kill.
- Registration trunks over TCP or TLS register afresh after every Asterisk restart or update.
- Trunk INVITEs name the stack's public address in `From`, not the container's, in the ports mode.
- Trunk passwords may contain `[` and `]`.
- A configuration row Asterisk cannot take is left out, and logged, instead of blocking every config change; `/healthz` warns `config:render`.

## [0.3.1] - 2026-10-05

### Added

- `GET /calls?parentCallId=` lists a call's transfer, added and park legs; `GET /calls/{id}` names them in `childCallIds`.
- `trunks.reregister` re-registers a registration trunk on demand, and trunk reads carry
  `registeredAt`, when its last REGISTER succeeded.

### Fixed

- A user's unconditional forward to an external number or SIP target is recorded when the
  user's recording is on.
- The call history names that user as the answerer of such a forwarded call.
- A restart of `asterisk` alone no longer leaves HTTPS dead: the new `netns` service holds the
  stack's address and ports, and `asterisk` and `proxy` join it.
- Asterisk no longer crashes on a configuration change while a TLS trunk connects.
- Asterisk no longer logs an error about a missing `pjsip_wizard.conf` on every PJSIP reload.
- The OpenAPI document and the MCP tools list every placeholder a mail template and a `sip`
  forward target's header may use.
- The help topics (`zamfono.help`) and the admin skill name REST calls with their `/api/v1` prefix.
- `/healthz` reports `database:status` `closed` when the database cannot be opened or read,
  instead of answering 500.
- A click-to-dial lists the user's ringing phone as the caller's leg, under one id throughout.
- A transferred call's SIP log holds the BYE that releases the transferrer, and its answer.

## [0.3.0] - 2026-10-05

### Upgrade notes

- **A breaking release: run `./update.sh` on the host.** Automatic updates and `system.update`
  do not install it. `update.sh` brings the new `compose.yaml`, and `migrate` applies the two
  new migrations.
- **Uptime checks:** `/healthz` now answers `application/health+json` and 503 whenever a check
  fails, a stack without an emergency trunk included. Point the check at the HTTP status, or at
  `status`/`checks`; the old body fields are gone.
- **Integrations:** `calls.park` no longer takes `userId`. A token whose user is not in the call
  names the leg with `legId` (from `GET /calls?live=true`) to transfer, park, consult on or hold.
- **`asterisk` now needs `NET_ADMIN`** for the SIP bans' packet filter in its own network
  namespace; `compose.yaml` grants it. Asterisk does not start where the runtime cannot grant it.

### Added

- Sources of repeated failed SIP attempts are banned by nftables, a day, a year, then for good;
  the thresholds and steps are settings, bans and an allowlist are at `/sipBans` and `/sipAllowlist`.
- `/.well-known/api-catalog` links the API's OpenAPI document and `/healthz`, and every public
  endpoint, the OpenAPI document among them, is open to browsers on any origin (CORS).
- A configured mail relay is checked in the background (`smtpCheckIntervalS`, 900 s by default);
  `/healthz` warns `mail:relay` while it fails, `/system/info` says why.
- Live calls list their `legs`, also on `call.state`; transfer, park, consult, hold and hangup take
  a `legId`, so an admin transfers any call, one a number forwards to a SIP target included.

### Changed

- **Breaking:** `/healthz` answers `application/health+json` and 503 on any failing check; point
  uptime checks at its HTTP status or its `status`/`checks`, the old body fields are gone.
- **Breaking:** `calls.park` no longer takes `userId`, and an admin not in a call names the leg
  (`legId`) to transfer, park, consult on or hold, 422 otherwise.

### Fixed

- Asterisk no longer fills the disk with uncapped `full` and `messages` log files; its log is the
  container log alone, without colour codes.
- A fresh stack no longer reports its certificate sync `failed` until the next hourly pass; a
  reload `core` does not take yet reads `pending` and is retried.

## [0.2.1] - 2026-10-05

The first 0.2 release; its `v0.2.0` tag was never published.

### Upgrade notes

- **0.2.1 is a fresh start: install it anew** (deploy/README.md) on a new stack directory and
  data volumes. There is no upgrade from 0.1.x or earlier: nothing of an older release's
  database, files, tokens or client state carries over, and its `update.sh` and the updater do
  not install 0.2.1. The database schema starts again from a single migration; `migrate` fails
  on a 0.1.x database.

### Added

- Mailbox message limit: `mailboxMaxMessages` on users and ring groups, 100 by default, `null`
  for none; a full mailbox tells the caller and takes no message.
- Personal access tokens (`zpat_…`) for server applications that cannot sign in through OAuth:
  `personalAccessTokens.create`, `list` and `revoke`; recipe `server-application-access`.
- Call control over the API and MCP, as a phone does it: `calls.consult` with attended
  `calls.transfer`, `calls.addParty`, `calls.hold` and `calls.resume`, `calls.decline`,
  `calls.park` with `parking.list`, transfer to voicemail, per-call `clir`, and the mailbox
  greeting (`users.setVoicemailGreeting`, `users.clearVoicemailGreeting`).
- Automatic updates, off by default (`settings.update` `{ "autoUpdate": true }`, needs
  `UPDATER_TOKEN`): a newer non-breaking release installs itself at a maintenance moment after a
  backup; failures show in `/healthz`, `/metrics`, `system.info`, the audit log and a mail to
  the owners, and a breaking release is announced. `update.sh --current` prints the release.
- The OpenAPI document and the MCP tools describe every input field and every response; MCP
  tools carry an `outputSchema`.
- Help topics `call-control`, `click-to-dial`, `tested-softphones`, `numbers`, `webhooks`,
  `mail-templates`, `parking`, `user-groups`, `directory` and `call-data`.
- More to watch: webhook `lastError` and `failingSince`; `ringotel.roster` audit entries; a
  configuration change that has not reached Asterisk warns, is retried and shows in `/healthz`
  and `/metrics`; `api` and `core` log failures that left no trace.
- `recordingRetentionDays` and `softDeleteRetentionDays` take `null` to keep forever; every
  retention is at most 36500 days.
- Monitoring: deploy/README.md says what an uptime check and a scrape should watch;
  `/healthz` `certificateSync` also reads `failed` and `expiring` (under 14 days).

### Changed

- **Breaking:** `api` refuses its first boot without `BOOTSTRAP_OWNER_PASSWORD_HASH`, an
  Argon2id hash (quote it), and `setup.sh` always asks for the owner's password. `api` refuses to
  start without `FQDN`, `JWT_SECRET` or `SECRETBOX_KEY`, `proxy` without `FQDN`, and `api`, `core`
  and Compose without `EXTERNAL_IPV4` (ports mode) or `STACK_IPV4` (macvlan mode).
- **Breaking:** only owners create admins and soft-delete owners; an admin gets 403.
- **Breaking:** ring, menu, parking, voicemail, find-me and registration timeouts are at most
  86400 seconds (a day).
- The mode's overlay is linked as `compose.override.yaml`, so commands are a plain
  `docker compose up -d`; `setup/compose.sh` adds the replication overlay `compose.dr.yaml`.
  `BACKUP_PASSWORD` creates the default `local` backup target at first boot only.
- **Breaking:** `ZAMFONO_VERSION` follows one rule (`.env.example`): a release (`0.3.1`), a line
  (`0.3`, `1`), empty, `latest` or `edge`; anything else is refused, and pull-request images use
  `ZAMFONO_PR`. `update.sh --check` exits 0 (update), 10 (breaking), 11 (not newer) or 12 (none).
- **Breaking:** secrets are write-only: settings, trunks, webhooks and backup targets carry
  `<name>Set` flags (`smtpPasswordSet`, `passwordSet`, `secretSet`, …) instead of a masked value;
  `null` clears a secret, and any string, `"***"` included, is stored. A backup target's `secret`
  is an object holding the credentials its kind takes.
- **Breaking:** a trunk's `inboundNumberFormat` `e164` takes only `+` numbers; `national` and
  dialling follow `settings.country`'s rules (its prefixes, US ten-digit dialling, Italy's `0`).
- **Breaking:** a trunk's `outboundProxy` is a `sip:`/`sips:` URI, used with `;lr` where it lacks it.
- An `inboundAuth` trunk with inbound hosts accepts its credential only from them.
- **Breaking, API:** `callerIdDidId` (not `calleridDidId`); `/auth/setPassword`; `calls.pickup`
  without `userId`; a `manual` device returns `connectionSettings`; `settings.update` refuses
  unknown `featureCodes` keys and a `softDeleteRetentionDays` beyond `auditRetentionDays`; MCP
  `voicemails.audio` and `recordings.audio` return a download link, `audio.create` and
  `users.setVoicemailGreeting` an upload link.
- **Breaking, lists and times:** every list pages with `limit` up to 200 and its own opaque
  `cursor`, search hits name fields as their resources do; `from`/`to` are a half-open range in
  the tenant's time zone, and `stats.query` buckets follow it and count each call once.
- Only an owner resets an owner's password or changes their e-mail. A user sees and controls
  only the live calls they are in; an `/events` socket closes with 4401 when its login is revoked
  or its user's role changes.
- A renewed certificate and an automatic update wait until no call, voicemail or recording is in
  progress; `core` winds its calls down when stopped; webhook deliveries survive a restart.
- `GET /api/v1/openapi.json` is served without a token.
- Signing out, revoking a token or resetting a password ends that session's API and MCP access
  at once, not after its access token's 15 minutes.
- Audio uploads (hold music, greetings) take files up to 50 MB; a larger one answers 413.
- The access log drops `token`, `access_token` and `code` query parameters; SIP answers name
  `Zamfono`, not the Asterisk release, and a SIP `MESSAGE` is refused.

### Removed

- `update.sh` no longer fills in missing `.env` settings or the `compose.override.yaml` link;
  `setup.sh` writes them.

### Fixed

- 0.2.1 includes the fixes of a full review of the stack; the commit history has the details.

## [0.1.0] - 2026-09-30

### Added

- Users set their own call forwarding: `users.setForwarding` (`PUT /users/{id}/forwarding`) is
  self-service on a user's own account, refused with 403 for anyone else's, and audited under the
  user's name; admins still set anyone's. They read them with the new `users.getForwarding`
  (`GET /users/{id}/forwarding`), on the same terms, in the shape the `PUT` takes, so a client
  reads, edits and sends them back. A user may forward to anything they can already use
  elsewhere, but not to a new `sip` target: a rule an admin set to one is kept as it is if the
  user sends it back unchanged under the same condition, refused if they change it or move it to
  another condition, and removed if they leave it out, since the call replaces the rules as a
  whole. An external forward is dialled as the user's own call, so a number their outbound routes
  do not carry is stored but refused when a call is forwarded.
- A trunk setting `diversion` (`trunks.create`, `trunks.update`, `POST /trunks`,
  `PATCH /trunks/{id}`) decides whether a call the stack forwards out over the trunk, to an
  external number or a `sip` target, tells the far end who forwarded it: `off`, the default and
  what every existing trunk gets, sends nothing, as before; `last` sends one `Diversion` entry,
  the user or ring group whose rule forwarded the call last; `all` one entry per forward, newest
  first. Each entry names the forwarding user's own number, a ring group's own DID, or else the
  company's main number, never an internal extension, with the reason (`unconditional`,
  `user-busy`, `no-answer`, `unavailable`, `do-not-disturb`, `away` for out-of-office,
  `time-of-day` for closed hours). Some carriers show the original caller's number on a
  forwarded call only when a `Diversion` names one of the company's numbers; an AI agent behind
  a `sip` target learns from it who forwarded the call and why.
- A trunk setting `qualify` (`trunks.create`, `trunks.update`, `POST /trunks`,
  `PATCH /trunks/{id}`), on unless given: with it off, the stack stops sending an `ip` trunk's
  provider the OPTIONS request it checks reachability with every 60 seconds, for an endpoint that
  never answers one, such as possibly OpenAI's Realtime SIP endpoint, and so showed `unreachable`
  and had every call to it skipped. Such a trunk reports the new status `unmonitored`
  (`trunks.get`, `GET /trunks`, the `trunk.status` event), is always tried, and fails over only
  when a call over it fails; `zamfono_trunk_registered` in `/metrics` has no line for it.
  `qualify` has no effect on a `registration` trunk, whose status is its registration's. Existing
  trunks keep `qualify` on.
- A call's QoS rows (`calls.get`, `GET /calls/{id}`, at diagnostics level `qos`) count each
  leg's RTP packets, `rxPackets` received from its far end and `txPackets` sent to it. An answered
  leg with `rxPackets: 0` received no audio at all from that side, typically a phone behind NAT
  or a firewall, or one announcing a wrong address in its SDP; before, it read as "nothing
  measured", the same as a phone that sends no RTCP. The recipe `diagnose-bad-call` explains what
  to check. Calls recorded before the upgrade have no counts (`null`).
- A forward target of a new kind, `sip`, `{ "kind": "sip", "trunkId": "…", "user": "proj_…" }`,
  sends a call to a SIP address rather than a phone number: the stack dials `user` at the trunk's
  own hosts, such as OpenAI's Realtime SIP endpoint at `sip.api.openai.com`, with no outbound route
  involved. It works wherever a target does (DIDs, forwarding and out-of-office rules, opening
  hours, ring-group fallbacks, menus, the tenant fallback), and a ring-group member's unconditional
  forward to one rings as the member's leg. Only admins and owners set one; a user editing their own
  out-of-office rule or opening hours is refused for it. A trunk a `sip` target dials over cannot be
  deleted until the target is changed: `trunks.delete` (`DELETE /trunks/{id}`) answers 409 listing
  where it is used. A `sip` target also names the SIP headers its call carries,
  `"headers": [{ "name": "X-Called", "value": "{{calledExtension}}" }]`: each name starts with `X-`,
  and each value is text with `{{placeholder}}`s for the original caller and their name, the company
  number dialled, the user or ring group the call was for, who forwarded it last and why, the number
  of forwards, the call's id, direction, language and start time. A header whose value comes out
  empty, such as the caller's number when they withheld it, is left out. Without `headers` a target
  sends `X-Zamfono-Caller: {{callerNumber}}` and `X-Zamfono-Did: {{did}}`; `[]` sends none. A value
  with an unknown placeholder, a name given twice or headers larger than 2048 bytes are refused, and
  headers that could make the call's INVITE too large for a UDP trunk are accepted with a warning.
  The recipe `forward-to-ai-agent` walks through the OpenAI setup.
- The stack serves the Zamfono logo as its favicon (`/favicon.ico`, `/favicon.svg`) and in a
  light and a dark variant (`/logo.svg`, `/logo.png`, `/logoDark.svg`, `/logoDark.png`), and the
  MCP server names itself with it: MCP clients that show a server's icon, title or website now show
  Zamfono's.
- `system.info` (`GET /system/info`) shows the stack's domain and the public IPv4 address its
  phones, trunks and audio use, as `stack.domain` and `stack.ipv4`: the `FQDN` and the
  `EXTERNAL_IPV4` or `STACK_IPV4` of `.env`, whichever the stack's network mode sets. Nothing in
  `.env` changes; an update brings the new `compose.yaml` that hands the address to `api`.
- Two trunk settings for providers reached over TLS (`trunks.create`, `trunks.update`,
  `POST /trunks`, `PATCH /trunks/{id}`): `tlsVerify` checks the provider's certificate against
  the public certificate authorities and its name against the host dialled, and a connection
  that fails the check is closed; `srtp` encrypts the trunk's media (SDES-SRTP), which some
  providers require. Both apply to a trunk whose `transport` is `tls`; `srtp` is refused on any
  other. A new trunk has `tlsVerify` on and `srtp` off. Existing TLS trunks keep working
  unchanged: they get `tlsVerify` off, as nothing checked their certificate before, and can be
  switched on once the provider presents a publicly trusted one. Trunks with `tlsVerify` off
  connect from a second TLS listener on port 5062, which only makes outgoing connections: in the
  ports mode it is not published, and in the macvlan mode, where Asterisk has an address of its
  own, a host firewall need not open it.

### Changed

- A backup run shows two sizes instead of one: `bytesTotal`, the full size of its snapshot, and
  `bytesAdded`, what it uploaded after restic's deduplication. The run's `bytes` field is gone
  from `backups.runs.list` and `backups.runs.get` (`GET /backups/runs`, `GET /backups/runs/{id}`)
  and from the `backup.finished` event on `/events` and webhooks; it held what is now
  `bytesAdded`, which is why a run far smaller than the one before it looked incomplete. Runs from
  before the upgrade keep that value as `bytesAdded`, with no `bytesTotal`.
- `call_qos` also draws on the RTCP reports Asterisk mirrors to `core`: a leg's packet loss or
  round trip that Asterisk's own summary at hangup left unmeasured is taken from them, and a leg
  whose hangup event was lost, while the connection to Asterisk was down, still gets its row. This
  works at every diagnostics level while `HEP_ENABLED` is on, the default; with it off, the rows are
  as before.

### Fixed

- A change to the apps' language that Ringotel refused was dropped once any later Ringotel change
  (a user or extension change, or the re-registration after a restart) went through: those carry
  the connection's profile but not the organization's language, and still marked the profile as
  delivered, so `system.info` and `/healthz` no longer showed it pending and it was never sent
  again. The profile now stays pending until Ringotel has taken all of it, and the stack sends it
  again when `api` starts, when Asterisk restarts or with the next change to the apps' profile.
- A call's `sip`-level log listed Asterisk's RTCP reports, JSON lines such as
  `{"ssrc":…,"type":200,…}`, as if they were SIP messages, close to half the lines of a call
  with audio. The log now holds the call's SIP messages only.
- A call answered at the very moment its ring time ran out could go to voicemail (or the
  `noAnswer` forward) while the answering phone stayed connected to nothing, until the caller hung
  up. The same could happen when a phone answered just as another of the user's phones declined,
  or just before its own ringing was confirmed on a busy host. The phone that answers first now
  always gets the call, and a phone answering after the ring has already moved on is hung up. A
  click-to-dial could also send its target straight to voicemail, without ringing it, when one of
  the user's own phones was slow to be reached after another had answered. A ring group's batch
  timing out as a member answered had the same fault, the caller moving on to the next members or
  the fallback, and a member answering after its batch had timed out could still take the call.
- An external leg (a find-me number, or a ring group member forwarded to an external number) that
  answered at the moment its 8-second wait for a first response from the provider ran out could
  be hung up although it had answered.

### Upgrade notes

- **Anything that reads a backup run's `bytes`**, such as a monitoring script, an MCP client's
  prompt or a webhook receiver for `backup.finished`, has to read `bytesAdded` instead for the
  same value, or `bytesTotal` for the snapshot's size: `bytes` is no longer sent. This makes the
  release a breaking one, so `update.sh` shows these notes and asks first, and `system.update`
  does not install it.

## [0.0.7] - 2026-09-30

### Fixed

- Changing the emergency numbers, or any setting the Ringotel apps' profile carries (codecs,
  feature codes, registrations per user, country, language), failed while Ringotel was
  unreachable, and the PBX did not get the new numbers either. The change is now stored and in
  force on the PBX at once; Ringotel gets it afterwards, and if Ringotel refuses, the result warns,
  the audit log records it, `system.info` and `/healthz` show the profile as pending, and the stack
  sends it again with the next Ringotel change, when `api` starts or when Asterisk restarts.
- A phone rang for at most 30 seconds, however long the user's ring timeout or the ring group's
  timeouts were set, and an outbound call the far end had not answered within 30 seconds was cut
  off. Rings now last as long as they are set to, and an outbound call rings until it is answered
  or refused.
- A user's second and further phones, and a ring group's members, started ringing one after the
  other, each up to a few seconds after the one before. They now all ring at once.
- A leg with one-way audio, whose far end sent nothing back, read a packet loss of 0 % in
  `call_qos`, a perfect line. Its loss now reads as not measured.
- Editing a running out-of-office rule's end or start, or a rule that follows another back to
  back, sent no `ooo` event, so the live status kept the old end time. It now updates at once.
- The `ooo` and `hours` events, and the live OOO and opening-hours status they drive, came up to
  a minute after a rule started or expired or the opening hours opened or closed, and after the
  rules were changed. They now go out at the moment itself, and at once after a change.
- Internal calls between Ringotel apps did not always pass through the PBX, so they could be
  missing from the call history, recordings and presence: the connection kept Ringotel's default,
  "through PBX if possible", since the setting Zamfono sent has no effect. The connection now
  routes every call through the PBX, calls to one's own extension and video calls included, and
  the caller name the PBX sends wins over the app's contacts.
- After an Asterisk restart, a stack restart or an update, the Ringotel apps stayed unreachable
  until their next registration, up to an hour. The stack now has Ringotel re-register every app
  the moment Asterisk is back, and the apps re-register every two minutes anyway.
- What Ringotel answered to a device's push, and the re-registration after a restart, was only in
  the call's result and the container log, which an update discards. Each is now an audit entry
  (`ringotel.push` on the device, `ringotel.rereg`), and a `ringotel` device created or rotated
  before Ringotel is set up now says so in a `warnings` entry instead of nothing. Setup and
  adoption, which provision such a device, add its `ringotel.push` entry too; a device Ringotel
  refuses there is a `warnings` entry of theirs rather than failing the whole setup.
- The call log's `sip` level recorded no SIP message at all: Asterisk refused its collector
  address `core:9060`, since it takes a numeric address only, and mirrored nothing. It now sends
  to the address `core` has, and follows it when `core` is recreated.
- Every device registration was lost whenever the containers were recreated, as an update does,
  and a phone stayed unreachable until it registered again. Registrations over UDP now survive;
  those over TLS or TCP, the Ringotel apps' among them, end with any Asterisk restart, which
  prunes them at start: such devices register again, and the apps are told to at once.
- The `qos` level's `call_qos` rows had no jitter or loss and a round trip of 0, and only the
  caller's leg had one: the core read fields Asterisk does not send, and read the leg that hung up
  after its channel had gone. Each bridged leg now has a row with jitter and round trip in
  milliseconds and loss in percent, a mailbox-answered caller's included, taken from the summary
  Asterisk records on the leg as it hangs up, whichever side hangs up first, so nothing is polled
  while the call runs; what was not measured (a round trip without RTCP, a leg no audio reached)
  is empty rather than 0.
- At the call log's `sip` level, a leg refused at once (a trunk answering 403 within
  milliseconds) recorded none of its SIP messages. Each leg the PBX places now joins the call's
  capture before its INVITE leaves, the user's own phones a click-to-dial or an API pickup rings
  included.
- A pickup over the API (`POST /calls/{id}/pickup`) that went wrong left no trace of why: which
  of the picker's phones rang, declined or could not be reached was written nowhere. The picked-up
  call's own history now carries those lines, as `pickupRing` entries naming each step.
- A ring group change that left its members alone (its strategy, ring timeout, mailbox or
  diagnostics level) did not reach call routing until some other change reloaded the
  configuration; raising a group to `qos` or `sip` had no effect on its calls.
- `lastRegisteredAt` on a device is documented as what it is: when the device last became
  reachable, not its latest registration refresh, which Asterisk reports no event for.
- `/metrics` waited for as long as `core` took to answer its health check, so a hung `core` hung
  the scrape too. It now gives up after three seconds, as `/healthz` does.
- `system.info` waited as long as a hung `core` took to report its version. It now gives up after
  three seconds and shows `core` as `null`.
- `update.sh` on Podman without the boot unit, with `podman-compose` as the provider of
  `podman compose`, stopped after installing the new files and left the old containers running:
  `podman-compose` has no `rm` for removing `proxy`. Without the unit, `update.sh` now takes the
  stack `down` before `up -d` on Podman. A rerun, which said "Already on" the new release, now
  finishes an update that stopped before its stack reported healthy.
- Undoing the deletion of a `ringotel` device, or of its user, pushed the device to Ringotel
  inside the undo, before Asterisk held it again, so Ringotel could refuse the app's registration
  and a refusal failed the undo. The push now follows the undo as a device creation's does: a
  refusal is a `warnings` entry, and the outcome a `ringotel.push` audit entry (trigger
  `audit.undo`).

### Added

- The Ringotel mobile apps dial the tenant's emergency numbers through the phone's own cellular
  network, reaching the emergency centre where the person is, with the phone's location, even
  without mobile data. Such a call bypasses the PBX: it has no call-history entry and uses no
  emergency trunk. Desktop apps and desk phones still dial them through the PBX's emergency
  trunks. The numbers follow `emergencyNumbers` in `settings.update`.
- `system.info` shows when `api` and `core` started (`startedAt`) and when Asterisk did
  (`core.asteriskStartedAt`), so a restart is visible.
- The call log's routing trace says more: why the user step decided as it did (DND, offline with
  the number of registered phones, a forward) and why a call reached voicemail, the opening hours
  also when none apply, the answering channel with its device or trunk, the codecs both sides
  negotiated, the caller ID each outbound attempt presented, and who ended the call (caller,
  callee or the system) with the cause, and a leg Asterisk could not place (`placementFailed`),
  which counts as one that ended at once. The `diagnose-bad-call` recipe lists the lines.

### Changed

- Asterisk keeps its astdb, which holds the device registrations, on a new `astdb` volume.
- `deploy/README.md` says where container logs survive an upgrade (Podman's journal) and how to
  keep them on Docker ("Logs").
- A backup started by hand (`POST /backups/runs`) begins at once, instead of up to five seconds
  later, and `api` stops as soon as the stack is stopped or updated, instead of after Docker's
  ten-second grace period.
- `update.sh` reports an update done once every service is healthy, `core` included, not only
  `api`; it waits up to three minutes, as before. With `podman-compose` as the provider of
  `podman compose`, which cannot wait on healthchecks, it checks `api` and `core` itself.

### Upgrade notes

- **Ringotel connections change at their next push**: the first user, extension, ring-group,
  parking or profile change after the upgrade, or the upgrade's own restart (which re-registers
  the apps), rewrites the connection's settings; a device change does not. Internal calls then
  always go through the PBX, the PBX's caller name wins over the app's contacts, apps stay
  registered while closed and re-register every two minutes, and the mobile apps dial emergency
  numbers over the cellular network. Settings changed by hand in the Ringotel Shell for these are
  overwritten.
- The `astdb` volume is created by the upgrade's own `up -d`; nothing to do. It starts empty, so
  phones registered over UDP register again after this one upgrade; those over TLS or TCP do so
  after every restart anyway, the Ringotel apps at once.

## [0.0.6] - 2026-09-29

### Fixed

- Calls over a registration trunk whose provider addresses the INVITE to the account name and
  names the dialled number only in `To` (mucpbx among them) were refused with 404. The dialled
  number is now taken from `To` when the Request-URI's is no number, and the routing trace says
  so (`calledFrom: to`).
- The call log's `sip` level recorded nothing for a call refused at once. Such a call now records
  its INVITE, its final response and the ACK, and at the default `events` level the trace names a
  number that matched no DID before the 404.
- A backup to a new target failed on its first run: nothing created the target's restic
  repository. The first run now creates it.
- The Ringotel connection now carries the tenant's country, which the apps use to match callers'
  numbers to contacts, and follows a change of it.
- A `ringotel` device reached Ringotel before Asterisk knew it: Ringotel's test registration
  failed, it created no user and sent no activation e-mail, and `devices.create` still reported
  success. The device now reaches Ringotel once Asterisk holds it, the same for a rotated
  password, and a device Ringotel refuses carries a `warnings` entry naming Ringotel's reason;
  `devices.rotate` pushes it again.
- Every Ringotel refusal reaches the caller with Ringotel's own message instead of an internal
  error, and `provisioning.ringotelSetup` answers a domain the account already has with the
  `provisioning.ringotelAdopt` call that takes it over.
- Ringotel setup and adoption set the registrations per user (`ringotelMaxRegs`) to what the
  package allows, 6 for Pro, while it is still at its default of 3.

### Added

- A `ringotel-setup` help topic (`zamfono.help`): connecting the stack to Ringotel, from the API
  key through setup or adoption to the first device.
- Backups from the first night on: a stack with `BACKUP_PASSWORD` in `.env` creates a `local`
  backup target on the new `backups` volume when it has never had one, and `setup.sh` generates
  the password. It is on the same host, so it covers a broken database or a bad upgrade, not a
  lost host; add a target elsewhere for that.
- `update.sh` in the bundle updates a stack in one command: it downloads the release, checks it
  against `SHA256SUMS`, installs it without touching `.env`, adds the new settings it can
  generate, and recreates the stack the right way for Docker or Podman. A breaking release shows
  its notes and asks first.
- `system.update` (`POST /system/update`) updates from an MCP client or the API: the new `updater`
  service, reachable only inside the stack, runs `update.sh` to a newer, non-breaking release once
  a backup finished within the hour. `system.info` now shows the latest release and how the last
  update went.
- The admin skill's tool list names each tool's REST endpoints, and the guide names each step by
  its MCP tool first, with the REST call beside it (`users.create` (`POST /users`)), so an MCP
  client no longer has to work out which tool a REST call is.

### Changed

- The `api` and `core` images are smaller: they no longer carry the development tooling
  (about 150 MB each), and they share their ffmpeg layer, so a stack pulls it once instead of
  twice.

### Upgrade notes

- **Update with `update.sh`**, which this release introduces. Take it from the bundle once, then
  run it; it adds `BACKUP_PASSWORD`, `UPDATER_TOKEN` and `CONTAINER_SOCKET` to `.env`:

  ```bash
  curl -fsSL https://github.com/zamfono/pbx/releases/download/v0.0.6/zamfono-deploy.tar.gz \
    | tar xz --strip-components=1 zamfono/update.sh zamfono/setup
  ./update.sh 0.0.6
  ```

  Keep the new `BACKUP_PASSWORD` with your copy of `.env`: it opens the local backups.

- **By hand instead:** add `BACKUP_PASSWORD` and `UPDATER_TOKEN` (`openssl rand -hex 24` each) and
  `CONTAINER_SOCKET` (`/var/run/docker.sock`, or `/run/podman/podman.sock` on Podman) to `.env`
  before `up -d`.

## [0.0.5] - 2026-09-29

### Added

- `provisioning.ringotelAdopt` (`POST /provisioning/ringotel/adopt`): takes over a Ringotel
  organization that already exists, created in the Ringotel Shell or left behind by a failed
  setup, instead of creating one. It finds the organization only by its id and its domain
  together, and only while it has no users, so it cannot take over another customer's
  organization; it points the named connection, or a new one, at the stack.
- `provisioning.ringotelOptions` (`GET /provisioning/ringotel/options`): the regions and
  packages the Ringotel account offers, read live.
- `system.info` (`GET /system/info`): the version and commit `api` and `core` each run, for any
  signed-in user, and so for any MCP client.

### Changed

- `provisioning.ringotelSetup` refuses a region or package the account does not offer before it
  creates anything, and names the ones it does.
- The release bundle holds this `CHANGELOG.md`, and each release's description is its section
  here.

## [0.0.4] - 2026-09-29

### Fixed

- Signing in from a browser ended on "Something went wrong while signing in" after
  **Approve**, so connecting Claude as a custom connector failed. The consent cookie now reaches
  the endpoint the page submits the approval to.
- Upgrading a Podman stack failed with "has dependent containers which must be removed before
  it". The boot unit `setup.sh` installs now stops the stack with `down`, so
  `systemctl restart` after a pull recreates it; `down` keeps every volume.

### Upgrade notes

- **Podman with a boot unit from 0.0.3 or earlier:** switch the unit to `down` once, then
  upgrade through it:

  ```bash
  sed -i 's/ stop$/ down/' /etc/systemd/system/zamfono.service && systemctl daemon-reload
  podman compose -f compose.yaml -f compose.ports.yaml pull
  systemctl restart zamfono.service
  ```

## [0.0.3] - 2026-09-29

### Fixed

- MCP clients whose client metadata document has no `application_type`, claude.ai's among
  them, were refused at sign-in as an unknown client; they now count as web clients.
- `setup.sh`'s DNS check read `/etc/hosts`, so a server named after its FQDN seemed to resolve
  to `127.0.1.1`, and it reported an AAAA record for every name that resolved at all.

### Changed

- After installing the Podman boot unit, `setup.sh` prints the `systemctl` commands to start,
  stop and inspect the stack through it.
- deploy/README.md checks a download by its checksum on the server, and its provenance where
  GitHub CLI 2.49 or newer is signed in; Debian 13's own `gh` is too old for that.

### Upgrade notes

- **Podman:** `up -d` after a pull fails with "has dependent containers" (fixed in 0.0.4). Run
  `podman compose -f compose.yaml -f compose.ports.yaml down` first, then `up -d`.

## [0.0.2] - 2026-09-29

### Added

- A release bundle per version: `zamfono-deploy.tar.gz` (and `.zip`) holds the operator files
  of `deploy/`, with `compose.yaml` pinned to that release's images, plus `SHA256SUMS` and a
  signed build-provenance attestation.
- deploy/README.md: from a blank host to a running stack, for one IP or one IP per stack, on
  Docker or Podman, firewall rules included.
- `setup.sh`: writes a first `.env`, asking for what only the operator knows, generating every
  secret and hashing the owner's password, and never overwrites an `.env` that holds values.

### Upgrade notes

- A stack that copied `deploy/` from the repository can switch to the bundle: unpack it over the
  stack directory, which keeps `.env`, and leave `ZAMFONO_VERSION` empty so the stack follows
  the bundle's own release.

## [0.0.1] - 2026-09-28

### Changed

- Emergency calls go out only over trunks flagged `emergency`, still in trunk order. With none
  flagged they fail with 503, a write that leaves none flagged warns, and `/healthz` reports it.
- Trunks send the provider only the presented number, never the extension a call was bridged
  to.

### Upgrade notes

- The upgrade flags every existing trunk `emergency`, as each carried emergency calls before.
  Unflag any that should not, such as a trunk in another country than the company.
- `POST /trunks` now requires `emergency`; an integration that creates trunks must send it.

## [0.0.0] - 2026-09-25

The first tagged version, before any deployment.

[Unreleased]: https://github.com/zamfono/pbx/compare/v0.11.10...HEAD
[0.11.10]: https://github.com/zamfono/pbx/compare/v0.11.9...v0.11.10
[0.11.9]: https://github.com/zamfono/pbx/compare/v0.11.8...v0.11.9
[0.11.8]: https://github.com/zamfono/pbx/compare/v0.11.7...v0.11.8
[0.11.7]: https://github.com/zamfono/pbx/compare/v0.11.6...v0.11.7
[0.11.6]: https://github.com/zamfono/pbx/compare/v0.11.5...v0.11.6
[0.11.5]: https://github.com/zamfono/pbx/compare/v0.11.4...v0.11.5
[0.11.4]: https://github.com/zamfono/pbx/compare/v0.11.3...v0.11.4
[0.11.3]: https://github.com/zamfono/pbx/compare/v0.11.2...v0.11.3
[0.11.2]: https://github.com/zamfono/pbx/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/zamfono/pbx/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/zamfono/pbx/compare/v0.10.2...v0.11.0
[0.10.2]: https://github.com/zamfono/pbx/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/zamfono/pbx/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/zamfono/pbx/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/zamfono/pbx/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/zamfono/pbx/compare/v0.8.6...v0.9.0
[0.8.6]: https://github.com/zamfono/pbx/compare/v0.8.5...v0.8.6
[0.8.5]: https://github.com/zamfono/pbx/compare/v0.8.4...v0.8.5
[0.8.4]: https://github.com/zamfono/pbx/compare/v0.8.3...v0.8.4
[0.8.3]: https://github.com/zamfono/pbx/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/zamfono/pbx/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/zamfono/pbx/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/zamfono/pbx/compare/v0.7.5...v0.8.0
[0.7.5]: https://github.com/zamfono/pbx/compare/v0.7.4...v0.7.5
[0.7.4]: https://github.com/zamfono/pbx/compare/v0.7.3...v0.7.4
[0.7.3]: https://github.com/zamfono/pbx/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/zamfono/pbx/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/zamfono/pbx/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/zamfono/pbx/compare/v0.6.4...v0.7.0
[0.6.4]: https://github.com/zamfono/pbx/compare/v0.6.3...v0.6.4
[0.6.3]: https://github.com/zamfono/pbx/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/zamfono/pbx/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/zamfono/pbx/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/zamfono/pbx/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/zamfono/pbx/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/zamfono/pbx/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/zamfono/pbx/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/zamfono/pbx/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/zamfono/pbx/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/zamfono/pbx/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/zamfono/pbx/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/zamfono/pbx/compare/v0.1.0...v0.2.1
[0.1.0]: https://github.com/zamfono/pbx/compare/v0.0.7...v0.1.0
[0.0.7]: https://github.com/zamfono/pbx/compare/v0.0.6...v0.0.7
[0.0.6]: https://github.com/zamfono/pbx/compare/v0.0.5...v0.0.6
[0.0.5]: https://github.com/zamfono/pbx/compare/v0.0.4...v0.0.5
[0.0.4]: https://github.com/zamfono/pbx/compare/v0.0.3...v0.0.4
[0.0.3]: https://github.com/zamfono/pbx/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/zamfono/pbx/compare/v0.0.1...v0.0.2
[0.0.1]: https://github.com/zamfono/pbx/compare/v0.0.0...v0.0.1
[0.0.0]: https://github.com/zamfono/pbx/releases/tag/v0.0.0
