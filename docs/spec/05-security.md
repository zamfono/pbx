# 5. Security

## 5.1 Transport

- HTTPS and WSS only, terminated by the reverse proxy: TLS 1.2 or newer, HSTS.
- No page may be shown in a frame: every response carries `Content-Security-Policy: frame-ancestors 'none'`.
- SIP over TLS with SRTP for clients: TLS 1.2 or newer.
- Trunks follow the provider's requirements (§9.4).

## 5.2 Authentication

`api` is an OAuth 2.1 authorization server, and it issues every token, for REST and MCP alike: through OAuth, or as a personal access token.

- It publishes discovery metadata (RFC 8414 and RFC 9728).
- It implements the authorization-code grant with PKCE.
- It serves `/oauth/token` and `/oauth/revoke`.
- Its authorization responses carry `iss` (RFC 9207).

Authorization codes and their PKCE challenges live in `api`'s memory for 60 seconds, single-use. An `api` restart voids the codes in flight, and the client starts the flow again.

### Client registration

There are two mechanisms, in the priority order MCP clients apply:

1. **Client ID Metadata Documents.** The `client_id` is an HTTPS URL to the client's JSON metadata. Support is advertised with `client_id_metadata_document_supported: true`. The server:
   - fetches the document within 5 seconds and 64 KiB, without following a redirect, and only from an address §3.1 "Outbound targets" allows, private networks never;
   - checks that the document's `client_id` equals the URL;
   - reads a document without `application_type` as `web`;
   - validates the redirect URI against the document;
   - caches the document per its HTTP cache headers, for at most 24 hours and at most 1000 documents at a time, the oldest dropped first.
2. **Dynamic client registration** (RFC 7591) at `/oauth/register`, for clients without a metadata document.
   - `application_type`, the OpenID Connect registration field, is required: `native` for CLIs and desktop apps, `web` otherwise.
   - Registration is stateless. The endpoint validates the request and returns a `client_id` that is the metadata itself, encrypted with the stack's secretbox key (§5.4) and base64url-encoded. Nothing is written, so the anonymous endpoint cannot fill the database.

Both a registration request and a metadata document follow the same rule, limits included:

- `client_name` has at most 100 characters;
- there are at most 5 redirect URIs of at most 512 characters each;
- each redirect URI is an absolute `https` or `http` URI, or for `native` a private-use scheme named by a reverse domain name (RFC 8252 §7.1).

Registered clients are public clients: PKCE, no secret.

**Redirect URI matching.** A redirect URI matches a registered one exactly, with one exception. An `http` URI on a loopback host, `127.0.0.1`, `[::1]` or `localhost`, carries any port when a registered URI names the same host, path and query (RFC 8252 §7.3), whatever the client's `application_type`.

**Invalid requests.** An authorization request that fails validation shows the error page on this origin and never redirects to the client, since nobody has acted on it yet (RFC 9700 §4.11.2). The OAuth error response at the redirect URI answers only a consent step the person denied or that could not complete.

### Client rows

At `/oauth/authorize` the server decrypts a metadata `client_id` or fetches the document behind a URL `client_id`, and validates the redirect URI from that.

On the first successful authorization it upserts the client's `oauth_clients` row (id, name, kind). A row thus exists exactly for clients a real user has logged in with, and the foreign key from `tokens` holds for every kind.

The daily job deletes a row once no `tokens` row references it and its last token expired more than 30 days ago.

### Integrations

- An interactive or MCP client, or a script a person can log in for, is an OAuth client like any other. It registers through one of the two mechanisms, a person logs in once and approves it, and it continues headlessly on its refresh token.
- A server application that cannot do a login uses a personal access token instead.

Either acts, and is audited, as its user, so an integration gets its own dedicated user.

### Login and SSO

The login page authenticates with a local password (Argon2id) or with SSO through an upstream OpenID Connect provider. UIs, including the future tenant UI, authenticate through the code flow like any other client and never render their own credential form.

One code flow with discovery serves every provider. Each of its requests to the provider, discovery, token and key set, has the bounds of a metadata document's fetch: 5 seconds and a body of at most 64 KiB.

*Why:* a person waits on it, and the largest body a provider sends, Microsoft's key set, is about 13 KB.

`settings.sso_provider` selects the provider:

| Value | Issuer and button | Claim quirks |
| --- | --- | --- |
| `microsoft` (preset) | fixed by the preset; discovers against the customer's tenant, `https://login.microsoftonline.com/<sso_tenant_id>/v2.0` | the address may arrive in `preferred_username` instead of `email` |
| `google` (preset) | fixed by the preset | `hd` carries the workspace domain |
| `oidc` (any other issuer: Nextcloud, Keycloak, Authentik or an IT partner's service) | the admin enters `sso_issuer`, and `sso_label` for the button | |

- With `microsoft` the issuer carries the tenant id, so ordinary issuer validation rejects a token from any other tenant.
- For the presets, one multi-tenant app registration on the operator's side serves every stack.

### SSO rules

**Binding.**

- The first SSO login matches the verified e-mail against an existing user, then binds the account by OIDC `sub` (`users.sso_subject`).
- A bound user is matched by `sub` alone: a token whose `sub` is unknown but whose e-mail belongs to a bound user is refused and logged.
- A change of `settings.sso_provider`, `settings.sso_issuer` or `settings.sso_tenant_id` clears every binding in the same transaction, since a `sub` is meaningful only within the issuer that minted it. The next login re-binds by e-mail.
- An e-mail that matches no active user is refused. Accounts are created by admins, never by SSO.

**Which e-mail counts.** An e-mail counts only when the issuer vouches for it:

- For `google` and `oidc`, `email_verified` must be true.
- For `microsoft`, the pinned tenant vouches for every address, since the `email` and `preferred_username` claims are set by that tenant's own administrators, who already control its accounts.

**Allowed domain.** With `settings.sso_allowed_domain` set, an SSO login whose e-mail domain differs is refused before the user lookup. For `google` so is one whose `hd` differs, so a private Google account on a company address is refused. NULL accepts any domain the provider vouches for.

**Owners.**

- An e-mail match never binds an owner, whatever the provider: an unbound owner's SSO login is refused and logged, and the error page tells them to sign in with their password. An owner already bound by `sub` signs in by SSO as any bound user does.

  *Why:* a tenant's administrators are the customer's IT, at most the stack's admins, while the stack's owners are the hosting provider, so a tenant account carrying an owner's address must not yield the owner.
- Every owner who can log in has a local password, as break-glass against identity-provider outages.
- An owner without one, created by an owner or promoted from SSO-only, cannot log in at all until they set it through their set-password link: no password login, SSO login, refresh-token rotation or personal access token. The SSO callback shows them the error page saying so.
- Promoting an SSO-only user to owner revokes their sessions and personal access tokens in the same transaction and returns that link, as `POST /users/{id}/resetPassword` does.

**Users without a password or an e-mail.**

- Users may be SSO-only (`password_hash NULL`).
- A user without an e-mail (§11.2) has no login of any kind: no set-password link, password, SSO login or personal access token.

**Configuration.**

- The `sso_*` settings are owner-only (§11.4): whoever controls the issuer decides who logs in as whom, since the first login after a provider change binds by e-mail.
- Each stack's `https://<fqdn>/oauth/callback` must be listed on the shared app registration. The registration is part of onboarding a stack. Microsoft allows 256 redirect URIs on a work-and-school-accounts registration. Google's console enforces a cap its documentation does not state, around 100 as observed.

### Two-factor authentication

**Who.** Owners and admins must have a second factor, and every user once `settings.mfa_required_for_all` is set. Every password login of a user who has a second factor, or who must have one, passes a second step on the login page, between the password and the consent step. An owner's break-glass login is no exception. SSO logins skip the step, since the identity provider's own MFA applies. There is no remember-device.

**Methods.** The second step takes one of:

| Method | Rules | Stored as |
| --- | --- | --- |
| A code from an authenticator app (TOTP, RFC 6238) | HMAC-SHA-1, 6 digits, 30-second steps, one step either side; a step already accepted is never accepted again | the app's secret, encrypted (§5.4) |
| A passkey (WebAuthn) | the stack's FQDN as relying party at `https://<FQDN>`, user verification preferred, no attestation; a user may hold several, each named; each passkey challenge is answered once at most, and a counter that goes back is refused | credential id, public key, signature counter and transports |
| One of the user's recovery codes | ten single-use codes of 80 random bits | each code's SHA-256 hash |

**Between the two steps** a login lives in `api`'s memory for 5 minutes, single-use, reached only through the random id of an HttpOnly cookie. An `api` restart voids it. Each code or passkey submitted counts against the account lock and the per-address login limit as a password attempt does (§5.5).

**Setup at the login.** A user who must have a second factor and has none sets it up in that same login, before consent, with no way to skip it. They choose one of:

- an authenticator app: the page shows the `otpauth://totp/<issuer>:<email>` URI as a QR code, the issuer being `settings.company_name`, and its 160-bit secret as base32 text. The app counts once one code from it is accepted;
- a passkey, through the browser's own prompt.

Setting up the first method issues the ten recovery codes. They are shown once with copy and download, and an "I have saved them" confirmation comes before the login continues.

**The security page.** No operation creates a method; only the person sets one up, at the login or on the security page (`/auth/security`).

- The page opens only after a fresh sign-in on it, password and second factor (or SSO for an SSO user), counted like a login (§5.5).
- It then stays open for 10 minutes, on a session of its own in `api`'s memory behind an HttpOnly cookie, never an OAuth token.
- It stays open only while its user may log in as a token requires (an e-mail, and for an owner a password) and has had no password or MFA reset since the sign-in ("Tokens").
- There the person adds and removes passkeys, sets up, replaces or removes the authenticator app and generates new recovery codes, shown once.
- A user who must have a second factor cannot remove the last one. Removing the last method of one who need not removes the recovery codes too.

**Reset.** `POST /users/{id}/resetMfa` removes a user's methods and codes. As a redeemed password reset does, it also ends their sessions, their sign-ins in flight and the personal access tokens they hold ("Tokens", §10.3). A user who must have a second factor sets one up again at the next login.

An owner whom no other owner can reset is reset on the host with `docker compose exec api node reset-mfa.mjs <email>`, which the audit log records under the system's actor.

**Notice.** A method set up, removed or reset is mailed to the user (`mfaChanged`, §10.2 "Mail").

### Authentication pages

The authentication pages are six SvelteKit pages inside `api`, server-rendered in `settings.language`, in one design that carries `settings.company_name` as its title. With the upload and secret pages an MCP link opens (§10.5) they are the browser-served surface of the MVP.

| Page | Purpose |
| --- | --- |
| Login and consent (`/oauth/authorize`) | E-mail and password form, SSO buttons when a provider is configured, the second step (§5.2 "Two-factor authentication"), a consent step naming the requesting client |
| Set password (`/auth/setPassword`) | Target of the setup and reset mail links (§10.2 "Mail"); the person types a new password |
| Forgot password | Form posting the reset request; linked from the login page |
| SSO callback and error page | OIDC return handler; a plain error page for a rejected redirect URI, an SSO e-mail matching no user, an expired link, an owner yet to set a password, an owner SSO would bind by e-mail |
| Post-login landing | For a sign-in without client redirect: one line confirming the login, with the command to connect an MCP client (§10.5) and a link to the security page |
| Security (`/auth/security`) | Behind a fresh sign-in on the page: the person's own passkeys, authenticator app and recovery codes ("Two-factor authentication") |

The first-boot owner needs none of them: their password hash is seeded (§6.3). Every later user sets their password through the mail link, or through the link an admin hands over (§10.2).

### Tokens

The kinds of token, each described below:

| Token | Form | Valid for |
| --- | --- | --- |
| Access token | JWT, signed HS256 with `JWT_SECRET` from `.env` | 15 minutes, while its session lives |
| Refresh token | random, stored hashed | 30 days; rotates on use |
| Set-password link | single-use token of kind `reset` | 7 days for a setup link, 1 hour for a reset link |
| Personal access token | `zpat_` and 256 random bits, stored as its SHA-256 hash | until its optional expiry or its revocation |
| Session token | `zcs_` and 256 random bits, held in `core`'s memory alone | until the bot's leg leaves the call |

**Access tokens.** The authorization server is the only party that verifies them, so there is no JWKS and no asymmetric key pair.

Rotating `JWT_SECRET` is changing the value and redeploying. Only access tokens younger than 15 minutes are invalidated: every client meets a 401, refreshes and continues. Nobody signs in again, because refresh tokens are not JWTs.

**Refresh tokens** are revocable. Rotation and revocation set `tokens.revoked_at`, and the row stays until it expires. Presenting a revoked refresh token is therefore recognised and revokes every token of that user and client, per OAuth 2.1.

**Sessions.** A login starts a session (`tokens.session_id`): its first refresh token and every rotation of it. A rotation revokes the old token and issues its successor in one transaction. An access token carries its session as the `sid` claim.

- A session lives while it holds a refresh token neither revoked nor expired.
- It ends when its tokens are revoked: through `/oauth/revoke`, a replay, or anything that increases its user's `credential_epoch` ("Credential epoch" below).
- Every request an access token authenticates checks that its session still lives. One whose session has ended meets a 401 like an expired token, so a sign-out takes effect at once on REST and MCP.

**Headless access** uses a refresh token from one interactive login. The device-code grant (RFC 8628) is a noted extension if that proves cumbersome.

**Set-password links** are valid for:

- 7 days for a setup link from `POST /users` or `POST /users/{id}/resetPassword`, since a new employee may open the invitation days later and an admin hands such a link on;
- 1 hour for a reset link from the forgot-password form, since it is requested and used at once.

Redeeming one revokes, in the same transaction as the new password, every other live set-password token of that user, the user's sessions and the personal access tokens they hold. Issuing one revokes nothing.

**Credential epoch.** What a sign-in issues before its session starts is bound to the user's `credential_epoch`. Each of these carries an epoch and is refused once the user's epoch has moved on:

| Carrier | Epoch read |
| --- | --- |
| the security page's session, a login between its two steps, the consent step's sealed cookie, an authorization code | at the sign-in's password step (or SSO callback) |
| an MCP file link (§10.5) | by the request that minted it |

The epoch increases in the transaction of everything that ends a user's sessions and personal access tokens:

- a redeemed password reset;
- an MFA reset (`resetMfa` or `reset-mfa.mjs`);
- the soft delete;
- promoting a user without a password to owner;
- removing a user's e-mail.

Nothing issued before such a change mints a session or opens a link after it, not even a consent cookie replayed within its 300 s.

Where the check lets a durable credential through, the check and its write are one transaction, which takes the write lock before it reads. The durable credentials are:

- a session from the token exchange;
- a second factor or recovery codes stored at the sign-in or on the security page;
- a personal access token created by a request. The request's epoch is its access token's, or one read in the same statement as the personal access token it presented, which the change revoked.

A change committing between check and write is thus either seen by the check or takes the credential back with the user's others.

### Personal access tokens

A personal access token is an opaque bearer token: `zpat_` followed by 256 random bits in base64url.

**Creation.** `POST /users/{id}/personalAccessTokens` creates one for one user. The user may call it for themselves, and an `admin` or `owner` for any user; an owner's token only an owner creates. The create response returns the token once.

**Storage.** It is stored as its SHA-256 hash, with:

- a name unique among the user's live tokens;
- who created it;
- an optional expiry, NULL never expiring.

**Use.** It is accepted wherever an access token is, on REST, MCP and `/events`. It acts exactly as its user, with the role they hold at the request (§5.3), without scopes. Its last use is recorded at most once a minute.

**Listing.** An `admin` or `owner` lists every user's tokens through `GET /personalAccessTokens`, an admin's list without owners' tokens.

**Revocation.** Each of these takes effect at once:

- `POST /personalAccessTokens/{id}/revoke`, by the same callers as the token's creation;
- everything that increases its user's `credential_epoch` ("Tokens"), the soft delete (§5.9), a redeemed password reset and an MFA reset among them. Each revokes every token the user holds.

The tokens a user created for others stay, so an admin whose forgotten password is reset keeps the integrations they set up. The audit log names who created each token (`personalAccessTokens.create`), for an incident to follow up.

The daily job deletes a revoked or expired token.

### Session tokens

A voice bot a `webSocket` target hands a call to (§9.4 "WebSocket targets") gets a session token in its stream's metadata: `zcs_` followed by 256 random bits in base64url.

- `core` mints it for that bot's leg and holds it in its memory alone.
- It is looked up by its SHA-256 through `GET /internal/callSessions/{sha256}`, which answers the call and the bot's leg, or 404.
- It is accepted on REST alone, as a bearer token.
- It acts as the bot on its own live call: `calls.hangup`, `calls.transfer`, `calls.hold`, `calls.resume` and `calls.park` with that call's id, the bot's leg id as the actor `core` records. Any other call or operation is refused with 403.
- An action that takes the actor's own other party names the leg instead (§10.3 "Live calls").
- It stops working when the bot's leg leaves the call, however it leaves, so a leaked token is worthless once the call is over.

### SIP credentials

- The response that creates a `manual` device returns the SIP credentials. For a provisioned device they are pushed to the provider.
- Afterwards an `admin` or `owner` can reveal a device's credentials with `GET /devices/{id}/credentials`; for a `yealink` device it carries the phone's admin password too (§10.4). The call is audited as `devices.revealCredentials`, so who looked at a password and when is always answerable.
- `POST /devices/{id}/rotate`, for a credential suspected leaked, generates a new password, re-pushes it for provisioned devices and returns it.
- Trunk passwords, webhook secrets and the `*_enc` settings are write-only: they are re-entered from the provider's side, never read back.

## 5.3 Authorization

Every operation (§10.3) performs its own RBAC check, so REST, MCP, undo and UI calls share one enforcement point. Roles are ordered `owner` > `admin` > `user`.

- A request acts with the role its user holds in `users` at that moment, not the one its access token was issued with.
- A token whose user is soft-deleted or holds none of the three roles is refused, on REST, MCP and `/events` alike.

What a role may read:

- A user reads only their own voicemails (including the mailboxes of ring groups they belong to), their own history and their own devices.
- Recordings are readable by `admin` and `owner` only, including recordings of a user's own calls.

## 5.4 Secrets

### Encryption at rest

All stored secrets are encrypted at rest with libsodium's XChaCha20-Poly1305 IETF AEAD (`crypto_aead_xchacha20poly1305_ietf`) under `SECRETBOX_KEY` from `.env`:

- SIP passwords and every `*_enc` column in `devices`, `trunks`, `webhooks`, `after_call_requests`, `http_requests`, `backup_targets`, `totp_credentials` and `settings`;
- the dynamic OAuth client ids (§5.2).

Every blob is `version(1 byte) || nonce(24) || ciphertext`. The version byte is a generation counter that names the key the blob was written with.

Every blob is bound to its purpose, the AEAD's additional data: a stored secret's `<table>.<column>`, a sealed cookie's name, the client ids' own label. A blob made for one purpose never decrypts as another.

### Key rotation

Key rotation is a redeploy, never a command. `.env` holds `SECRETBOX_KEY` (generation N) and, during a rotation, `SECRETBOX_KEY_PREVIOUS` (generation N−1).

- A read decrypts with the key its version byte names; a byte matching neither is refused.
- `api` refuses to start when both keys carry the same generation.
- At boot, before it serves a request, `api` sweeps every `*_enc` column and re-encrypts each blob still on the previous generation under the current key. It then logs `key rotation: {n} re-encrypted, {m} remaining`.
- `m` counts the blobs the current key cannot decrypt. A non-zero `m` after the sweep is a secret nobody can read. `/healthz` reports the same count as `secrets:keyRotation`.

The procedure:

1. move the old value to `SECRETBOX_KEY_PREVIOUS` and generate the new key into `SECRETBOX_KEY` as `<N+1>:<base64 of 32 random bytes>`, one generation above the old one;
2. `docker compose up -d`;
3. confirm the log line reports 0 remaining;
4. remove `SECRETBOX_KEY_PREVIOUS`, and keep the retired key outside the stack, like `.env`, for as long as snapshots made under it are retained (§6.5).

Dynamic client ids are encrypted but not stored, so a client whose id was issued under a retired key registers again. That is the one visible effect.

### Where secrets go

ARI and AMI credentials exist only on the internal Docker network; neither port is published.

The one stored secret `api` hands to `core` decrypted is that of a call flow's HTTP request, which `core` sends. `api` hands the request's signing secret and its secret headers' values to `core` over the internal API, under `INTERNAL_TOKEN`, each time `core` sends it (§3.1 "HTTP requests"), as a trunk's password reaches Asterisk in its rendered configuration.

Every stored secret but the credentials `GET /devices/{id}/credentials` reveals (§5.2 "SIP credentials") is write-only through the API: a read says only whether it is set (§10.3 "Conventions").

Nor can a write send a stored secret somewhere new. While one is stored, a change of where it is sent must carry the secret again and is refused with 422 without it:

- a backup target's kind or location (§6.5);
- an outbound host or outbound proxy a trunk's password would newly reach (§9.4);
- a new `smtp_host` or SSO issuer (§11.4).

A cosmetic or behavioural field changes without it.

*Why:* a stored secret may be the hosting provider's (an owner's storage account, a SIP wholesale account), and the stack must not hand it to a host an admin names.

## 5.5 Rate limiting

An in-memory limiter in the server hooks covers the login, token, password-reset and client-registration endpoints, the provisioning link and the fetch of a client's metadata document. It keeps two kinds of counter:

- a volume limit per client address;
- a lockout per account after repeated failed logins. It catches a distributed attack on one account, and keeps one colleague's typos from locking out an office behind a single NAT address.

The limits are constants of the implementation:

| Endpoint | Key | Limit | When exceeded |
| --- | --- | --- | --- |
| Login (`/oauth/authorize` password form) | account | 5 failed attempts within 15 minutes | account locked for 15 minutes |
| Login | client address | 60 attempts per minute | 429 |
| Token endpoint | client address | 60 requests per minute | 429 |
| Forgot-password request (`POST /auth/resetRequest`) | account | 3 per hour | accepted silently, no further mail |
| Forgot-password request | client address | 30 per hour | 429 |
| Client registration (`/oauth/register`) | client address | 60 per minute | 429 (a CPU guard only; the endpoint writes nothing) |
| Provisioning link (`GET /provision/*`, §10.4) | client address | 300 per minute | 429 (a CPU guard only, sized for an office's phones starting at once; the token's 256 random bits make guessing infeasible) |
| Client metadata document fetch (`client_id` URL at `/oauth/authorize`, §5.2) | client address | 240 fetches the cache cannot answer per minute | 429 (a brake on the server fetching URLs for anyone) |

Lockouts and limit hits are logged with the account or address, and an active lock is visible to admins on the user record.

### Account lock

The lock is a fixed window.

- A code at the second step of a login (§5.2 "Two-factor authentication") counts as an attempt too, and a correct password's attempt stays counted until the second step has passed.
- Attempts made while locked neither count nor extend it, so nobody can keep an account locked by hammering the form. That protects the owners' break-glass accounts too.
- A successful login resets the account's counter.
- The login form answers a locked account exactly as it answers a wrong password, so the lock reveals nothing about the account's existence.
- Counters and locks live in `api`'s memory, so an `api` restart clears them. The limits are a brake, the passwords' strength is the guarantee.

### Per-address limits

The limits are sized for an office behind one NAT address on the day everyone signs in and sets up their MCP client. A client registers once per installation and stores its `client_id`, so registration traffic is rare after that.

### Forgot password

- The endpoint answers identically whether the address exists or not.
- Exceeding the per-account limit drops the mail without telling the caller.
- Redeeming a set-password link (`POST /auth/reset`) and the setup links created by `POST /users` are outside these limits, so a new user setting their first password never touches the request endpoint.

### Token endpoint

The limit is generous because legitimate clients refresh every 15 minutes and MCP clients may hold several sessions. The 30-day random tokens already make bulk guessing infeasible.

### Client metadata documents

Anyone can name any HTTPS URL as `client_id` at `/oauth/authorize` and have the server fetch it. Each fetch the document cache cannot answer therefore counts against the address the request came from, whichever step of a sign-in resolves the client: the page, the login or SSO submission, the SSO callback or the consent.

A sign-in resolves its client at most four times, so the limit is the login's 60 a minute times four. A client whose document allows caching is fetched once and then never counts, however often its people sign in.

### Bearer tokens

A bearer token presented to the API, MCP or `/events`, an access token or a personal access token (§5.2), is outside these limits. A wrong one answers 401, and an access token's signature, like a personal access token's 256 random bits, makes guessing infeasible.

### Client address

Every request reaches `api` from Caddy's address on the `internal` network. The client address is therefore taken from `X-Forwarded-For`, which Caddy sets on every proxied request.

- `api` runs with `ADDRESS_HEADER=X-Forwarded-For` and `XFF_DEPTH=1` (§6.3): exactly one proxy hop is trusted, and that hop is the only path to `api` from outside.
- `core` reaches `api`'s `/internal/*` endpoints directly (§3.1), without the header. `getClientAddress()` throws while the header is absent, so the limiter resolves the address only on the endpoints it covers.
- The per-address key is the IPv4 address, or the /64 of an IPv6 address, since one subscriber controls a whole /64 and per-address counting would be bypassed by rotating within it.

## 5.6 SIP hardening

- No `anonymous` endpoint is defined, so a request that matches no endpoint is rejected before any dialplan runs.
- Requests and responses name `Zamfono` in `User-Agent` and `Server`, never the Asterisk release.
- Endpoints are bound to auth and identified by auth username (`identify_by=auth_username`).
- Trunks are identified by source address, by the registered contact's `line` tag for registration trunks, or by digest authentication where `inbound_auth` is set (§9.4).
- An `inbound_auth` trunk with `inbound` or `both` hosts accepts its credential only from them. One without accepts it from any address, so its provider credential is open to online guessing, slowed only by the ban below. This remains a risk the operator takes by listing no host.
- Plaintext registration is restricted per device by IP allowlist (§9.3). A TLS device's credentials remain technically usable over UDP/TCP. This is accepted: guessing a 24-character random password is infeasible, and a leaked credential works over TLS too.

SIP brute force is made infeasible by the passwords, and its sources are banned. Asterisk raises a security event for every failed authentication and unidentified request and bans nothing itself. PJSIP's `unidentified_request_count` rates only requests that match no endpoint, never a failed challenge.

### Counting

`core` reads the security events over its AMI connection (§9.1) and counts the failed attempts per source address and protocol.

- The protocol is the transport class of the event's `RemoteAddress` (`IPV4/UDP/203.0.113.7/5060`): `udp`, or `tcp` for TCP and TLS alike.
- An event naming no transport or another one is not counted, since no drop rule covers it.
- An IPv6 source counts as its /64, as in §5.5.

| Security event | Meaning | Counted |
| --- | --- | --- |
| `InvalidAccountID` | no endpoint matched | yes, except for an account name that is one of the stack's own endpoints: a live device's SIP username or a live `inbound_auth` trunk's username |
| `ChallengeResponseFailed`, `InvalidPassword` | a wrong credential | yes |
| `FailedACL` | a device's address allowlist (§9.3) | yes |
| `ChallengeSent`, `SuccessfulAuth` | | never |

*Why the stack's own endpoint names are excepted:* endpoints are identified by `auth_username` (above), so every device's first request, which carries no credentials, raises `InvalidAccountID` under its own name. So does a device or trunk registering before Asterisk has loaded its endpoint, as a batch of new phones does while their reload is under way. A propagation refreshes `core`'s config cache before it reloads PJSIP (§3.1), so the name is known by then.

**Forged frames.** Asterisk writes a field's value unescaped, so an account name with an escaped CR/LF, legal in a SIP From user, splits the event into AMI frames of the sender's making. `core` therefore takes only frames Asterisk could have written, as fail2ban's filter anchored to the whole log line does. It drops:

- a frame that repeats a key;
- an unsolicited frame that does not open with `Event` then `Privilege`;
- a security event lacking any of `EventTV`, `Severity`, `Service`, `EventVersion`, `AccountID`, `SessionID`, `LocalAddress` and `RemoteAddress`;
- a `Registry` event (§9.4) lacking any of `ChannelType`, `Username`, `Domain` and `Status`.

The `ActionID`s of `core`'s actions are random, so no such frame answers one.

**Threshold.** `settings.sip_ban_failures` failures over one protocol within `sip_ban_window_s` (§11.4), by default 10 within an hour, ban the address on that protocol. Failures over UDP and over TCP never add up. `core` reads these settings, like every other, from its config cache, which each config propagation refreshes (§3.1).

**Exemptions.** An address is exempt, and never banned, when:

- it authenticated successfully (`SuccessfulAuth`) over the same protocol within the last `sip_ban_success_exempt_s`, by default 24 hours, as far as `core` saw since it started. 0 exempts nothing. A success over TLS exempts the address's `tcp` failures, not its `udp` ones.

  *Why:* a softphone vendor's servers reach the stack for many accounts and raise `InvalidAccountID` for some beside their successes, and the working phones of an office behind one NAT address keep it reachable when one phone has a stale password;
- it is a host of a trunk (`trunk_hosts`) of any direction, since an `outbound` host's responses arrive on the SIP ports too. A host is an address, a CIDR range, or an FQDN as its A and AAAA records resolve when the threshold is reached. A provider that sends from SRV targets resolving elsewhere goes on the allowlist;
- it is in a device's `allowed_ips_json` or in the allowlist (`sip_allowlist`);
- it is the stack's own: a loopback address, `STACK_IPV4` or `EXTERNAL_IPV4`, or an address in `core`'s subnet of the `internal` network, which holds that network's gateway.

### Bans

A ban is per address and protocol. `core` reports the address, the protocol and the failures counted to `api`'s internal `/internal/sipBan` (§3.1). `api` then:

- writes the `sip_bans` row and its audit entry, `sipBans.ban` with channel `job` and actor `system`, in one transaction;
- renders the ban list onto the `asterisk-config` volume (§9.1);
- emits `sipBan.added` (§10.6);
- logs a warning naming the address and protocol.

A report for an address with an active ban on that protocol changes nothing.

**Escalation.** Bans escalate through the steps of `settings.sip_ban_steps_json` (§11.4), by default a day, a year, then permanent:

| The address's previous ban on the same protocol | Step the new ban takes |
| --- | --- |
| ended within the last `sip_ban_lookback_s`, by default 30 days | the step after that ban's; past the end of the list, the last step again |
| otherwise | the first step |

- A changed list applies to new bans only; an active ban keeps its `expires_at`.
- An empty list switches banning off: `api`, the one place that reads it, ignores `core`'s reports and renders an empty ban list. The rows of active bans stay, so switching it on again renders those not yet expired.

**Ending a ban early.**

- An admin ends a ban early, a permanent one included, with `sipBans.lift` (`DELETE /sipBans/{id}`), which leaves the address's ban on the other protocol in place.
- A new allowlist entry ends every active ban it covers, on either protocol.

**History.** A ban's row stays as its address's history until `api`'s daily job (§5.9) deletes it once it ended longer ago than `sip_ban_lookback_s`, so the history always holds what the escalation looks at. A permanent ban's row stays while it is active.

### Enforcement

Enforcement is an nftables table in the stack's network namespace, which `netns` holds (§6.1, §9.1), never the host's firewall. It drops a banned source's packets of the banned protocol to the SIP ports 5060–5062, silently, before Asterisk sees or logs them, and counts them per protocol (§7 "Metrics").

- A ban over UDP leaves TCP and TLS open; one over TCP, which carries TLS too, leaves UDP open. A real attacker banned over UDP can switch to TCP and is banned there after another `sip_ban_failures`, which against the passwords costs nothing.
- The ports Caddy serves in the same namespace (§6.1), 80 and 443, stay open, since the HTTP side has its own limiter (§5.5) and an admin behind a banned address must still reach the API to lift the ban.
- RTP carries no credential and stays open too.

The heartbeat of the ban helper that applies the sets (§9.1) is the `asterisk` container's healthcheck. Once the helper stops writing it, the container reads unhealthy and `/healthz`'s check `sipBan:helper` fails (§10.3), since enforcement stops with it.

### Residual risks

- A UDP request needs no round trip, so a sender able to forge source addresses can get any address that is not exempt banned over UDP with `sip_ban_failures` forged requests.
  - Every counted event can be produced from a first packet: `InvalidAccountID` for an unknown user, `ChallengeResponseFailed` whatever the nonce, `FailedACL` for a known device username. Stock Asterisk gives `core` no proof over AMI that the challenge reached the source.
  - The ban per protocol keeps such a ban off TCP and TLS, which need a handshake.
  - An address whose UDP must never be blocked, a device's or an office's, belongs on the allowlist or in the device's `allowed_ips_json`.
- Every attempt is logged until its source reaches the threshold.
- A permanent ban of an address that later passes to a legitimate user holds until an admin lifts it.
- A guess spread over many addresses, each below the threshold, is never banned.
- `core` counts from nothing at each start, its memory of successes too.
- An attempt whose account name holds a CR/LF is dropped, so not counted; it names no account that exists.
- Where the runtime hides the source address, as rootless Podman with slirp4netns does, every request appears from the `internal` network's gateway, which is never banned, so no ban happens. `core` logs that once per start, at the first threshold the gateway reaches.

## 5.7 Audit log

Every operation (§10.3) that changes configuration, destroys data or reveals a secret writes an `audit_log` entry, which holds:

- the actor (id and name captured at write time);
- the channel the call arrived on (`rest`, `mcp`, `ui`, `undo`, `job`);
- for token-based calls, the OAuth client's id and name;
- the operation name and the entity;
- a field-level diff (`changes_json`: `[{field, from, to}]`).

Outside the audited scope:

- read-flag changes (`voicemails.read`);
- DND (`users.dnd`), presence state that a user toggles many times a day, through `PUT /users/{id}/presence` and through the `*90`/`*91` feature codes alike; its transitions are in `presence_log`;
- the live-call actions (§10.3 "Live calls"), which are recorded with the acting user in the call's own history entry (`calls.log`, §7);
- the personal voicemail greeting, recorded on `*96` and set or removed through `PUT`/`DELETE /users/{id}/voicemailGreeting` alike.

### Outcome entries

Seven operations record what an effect outside Zamfono answered rather than a change:

| Operation | Records |
| --- | --- |
| `ringotel.push` | a device's Ringotel push that ran after its operation committed |
| `ringotel.profile` | the tenant profile's push (§10.4 "Tenant profile push") |
| `ringotel.roster` | the roster's push (§10.4 "Colleague presence") |
| `ringotel.rereg` | the re-registration after an Asterisk restart (§10.4) |
| `system.autoUpdate` | an automatic update's attempt and outcome (§6.3 "Automatic updates") |
| `system.maintenanceGate` | the maintenance gate giving up on a moment (§6.4 "Maintenance gate") |
| `system.hostReboot` | a reboot of the host the gate let through (§6.3 "Host control") |

Their entries are written outside any transaction and are never undoable. Like a pure action's, they never block an undo of the entity's earlier entries (§5.8).

### Actors without a user

- A job's entries carry the actor id `system`, named `Zamfono`.
- A recording deleted through the link an after-call request carried (§10.6 "After-call requests") acts for no user. Its entry's actor is the forward target: `actor_user_id` is the target's id and `actor_user_name` is `after-call request of forward target <id>`, on channel `rest` with no client.

### Reading and retention

`GET /audit` exposes the log read-only to `admin`, filterable by entity kind and id, actor, channel, client, operation, time range and state (live, undone, all).

Audit rows are deleted only by the retention job (`settings.audit_retention_days`, NULL = kept forever). The API offers no delete.

## 5.8 Undo

`POST /audit/{id}/undo` reverts exactly one entry. Undo is per entity, which is why the call takes an id: the latest change to a ring group can be reverted after other entities were edited, and with several admins the globally newest entry is usually someone else's.

### What an undo does

- It appends its own entry: operation `audit.undo`, channel `undo`, the same entity, the reverse diff, `reverts_id` pointing at the reverted entry, `undoable=0`.
- It stamps the reverted entry with `undone_at`.
- Field changes are reverted by writing the `from` values back through the normal operations, and a creation by deleting its row.
- Such a replay obeys the undoing actor's role, scope and owner-only rules as a direct call does (§10.3), without asking confirmation: an admin cannot undo an owner's creation, since an owner's soft delete is owner-only.

History stays one chronological, append-only sequence. An undo is a revert, never a branch.

### When an entry is undoable

An entry is undoable while all of the following hold:

- **No later live change exists for its entity.** Entries that are themselves undone, and undo entries, do not count. Several consecutive changes to one entity are therefore peeled back by repeated calls, and a new change closes the door on everything before it. A refused undo answers with a conflict naming the later live entries.
- **For a deletion: its row has not been hard-purged yet** (`settings.soft_delete_retention_days`). Field changes have no time limit, since their `from` values live in the diff.
- **For a deletion: the revived row points at no row deleted since.**
  - This covers what the row itself points at, and what its forward targets or those of the rules it owns point at: a menu's greeting, a DID's target user, a forwarding rule's ring group, a decision's case target. For a decision it also covers a user its conditions name.
  - The undo is refused with a 409 naming each such row, as the delete of that row would have been refused while this one was live (§5.9). The admin undoes that deletion first.
  - A column recording who created a row is no such reference.
- **The reverted state violates no uniqueness rule.**
  - A deleted user's extension and e-mail, a deleted DID's number, a deleted group's name are free for reuse at once (§5.9). If a newer live row has taken one of them, the undo is refused with a 409 naming that row, and the admin changes the newer row first.
  - The same applies to reverting a field change that would recreate a duplicate.
- **`undoable` is 1.** The operation sets `undoable=0` where reversal is impossible, as listed next.

### What can never be undone

- Secret-bearing changes. Secret values are masked in `changes_json`, so there is no `from` to restore. They are:
  - trunk, webhook and backup credentials, SIP passwords (`devices.rotate` too) and user passwords, the `*_enc` settings;
  - a write of headers with a secret one among them (§10.6 "Request headers");
  - a write of a target's after-call request that sets its secret or a secret header's value, leaves out or makes plain a secret header it had, or deletes the request, whose secrets are then gone. A write that leaves every stored secret as it is can be undone, as the target keeps its request in place.
- Pure actions with no prior state: manual backup runs, sent e-mails, a trunk's re-registration, a device's activation e-mail sent again (`devices.resendActivation`), a stack update (`system.update`) and a host reboot (`system.reboot`).
- Creating or revoking a personal access token (§5.2): a credential is revoked, never revived.
- A new provisioning link for a `yealink` device (`devices.provisioningLink`, §10.4).
- Resetting a user's second factors (`users.resetMfa`): second factors are security artifacts without undo (§11.1).
- Setting up or adopting a Ringotel account (`provisioning.ringotelSetup`, `provisioning.ringotelAdopt`, §10.4).
- Lifting a SIP ban (`sipBans.lift`, §10.3 "SIP bans").
- Erasing a user (`users.erase`, §5.10).
- Hard deletes of runtime rows, voicemails and recordings, whose files are gone, and the deletion of a personal voicemail greeting, which the audit log does not record (§5.7).
- Undo entries themselves.

## 5.9 Soft delete

Config tables carry a `deleted_at` column. `DELETE` sets it; reads, config rendering and routing skip soft-deleted rows; undo clears it. The row's id and every row referencing it survive the round-trip.

### What blocks a delete

A soft delete is refused with a conflict while routing still depends on the row:

| Row | Blocked by |
| --- | --- |
| Any | forward targets pointing at it or its mailbox from rules owned by other entities: DIDs, other users' forward rules, other groups' fallbacks, menu options and menu fallbacks, OOO rules and opening-hours schedules of other scopes, block fallbacks and the tenant fallback |
| Trunk | the outbound routes using it, and the rules, numbers and fallbacks whose `sip` forward target dials over it |
| DID | the users and outbound routes presenting it as caller-ID and the tenant main number (`settings.main_did_id`, §9.4), since a number the tenant no longer holds must not be presented |
| Block | live DIDs whose number lies within it, that is, begins with its base (and, for a digits block, has the block's digit count); membership is derived from the number, never stored |
| Menu | the DIDs and forward targets pointing at it from other menus, rules and schedules |
| Decision | the DIDs and forward targets pointing at it from other decisions, menus, rules and schedules (§10.1 step 7 "Decisions") |
| HTTP request | the same: the targets pointing at it from decisions, menus, rules, schedules, numbers and other HTTP requests (§10.1 step 7 "HTTP requests"). A template that reads its answer is no reference, and renders that value empty afterwards |
| User | besides the targets above, the live decisions whose `presence` or `callerUser` conditions name them |
| Audio asset | the greetings, MoH classes, announcements and menus using it |
| Owner | being the last owner with a password (§5.2) |

The response lists those references, a forward target's fallback (§10.1 step 7) by whatever holds the first target of its chain. The admin retargets them first, each as its own audited and undoable change, or promotes another owner first.

Ring-group memberships and route caller lists never block a delete; the member is skipped while soft-deleted (§11.1).

### What goes with the entity

An entity's own rules and their forward targets travel with it: they are deleted with the entity and restored by undo, and never count as blocking references.

- A ring group's rules may point at the group's own mailbox, and a user's rules at their own.
- A decision's cases and default may point at the decision itself, as an HTTP request's two targets at the request.
- A decision's conditions travel with it too.
- A forward target's after-call request (§10.6) is the target's own row and goes with the target. A write of the target updates both in place (§11.2 `forward_targets`). The request is deleted with its target or by a write of the target that leaves it out (§10.3 "Forward targets").

**A user.** Soft-deleting a user also:

- soft-deletes their devices, so the rendered configuration drops the endpoints and their registrations end;
- revokes their tokens, set-password links included, and their personal access tokens, and increases their `credential_epoch` (§5.2 "Tokens"), so no session and no sign-in in flight survives;
- deletes their second factors and recovery codes (§5.2).

Undo restores the devices. Tokens stay revoked and the person signs in again, setting up a second factor again where one is required.

**Extensions.** Soft-deleting a user, ring group, decision or menu also deletes its `extensions` row and, through the FK, the BLF keys of other devices watching it, both recorded in the audit diff. The extension is thus free for a new owner at once. Endpoint names carry a random per-device slug (§9.3), so a new owner's devices never collide with the old ones. Undo re-inserts the row, or is refused if the extension has been taken (§5.8).

**Personal voicemail greetings.** A personal voicemail greeting that a new one replaces or a clear removes is not soft-deleted: its `audio_assets` row and files are deleted at once, unless another live row still uses it (§10.2 "Mailbox access"). Greetings are outside the audit log (§5.7), so nothing could restore it. Should the soft delete of a user or ring group that named it be undone, the mailbox comes back with the language default prompt.

### Hard purge

A daily job in `api`, the primary writer of config tables:

- hard-deletes rows and their audio files once `settings.soft_delete_retention_days` has passed;
- deletes `forward_targets` rows that no owner column references any more, with their fallback chains (§11.2). This is the backstop for their ownership by construction: a write updates its target in place and leaves none behind, so what the job finds are the targets of owners that are gone.

It purges in dependency order, so no `RESTRICT` fires (§11.1):

- an entity's soft-deleted rules and schedules before the entity;
- decisions before the users their conditions name;
- orphaned `forward_targets` before the users, ring groups, menus, decisions and audio assets those targets reference.

A trunk that a soft-deleted entity's `sip` target still dials over stays until that target is purged.

## 5.10 GDPR

- Data export and deletion per user are achievable through the existing endpoints.
- Recording announcement and consent are the operator's responsibility and are documented in the admin guide.
- Audit entries keep the actor's name (`audit_log.actor_user_name`) after the user's deletion, retained under legitimate interest as an accountability record.

A full-erasure request is served by `POST /users/{id}/erase`, owners only; it accepts ids whose user row is already hard-purged. It:

- soft-deletes the user if still present;
- anonymizes `actor_user_name` in the user's entries;
- scrubs the user's personal field values from `changes_json` where they are the entity;
- marks the scrubbed entries `undoable=0`.

`actor_user_id` remains as a pseudonymous key. The erase call is itself audited, content-masked, `undoable=0`.
