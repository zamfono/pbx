# 11. Data Model (SQLite)

- SQLite runs in WAL mode with `foreign_keys=ON`.
- Write ownership is split per §3.1 (primary-writer rule): `api` writes the config tables, `core` the runtime tables.
- The one-shot `migrate` service applies the Kysely migrations (§6.3).
- The schema types are generated for both processes from the shared package.

## 11.1 Schema conventions

### Ids

Every entity table has a `TEXT PRIMARY KEY` holding an app-generated UUIDv7 (RFC 9562). A maintained library such as `uuid` produces it, never a hand-written implementation. UUIDv7 ids are:

- non-enumerable;
- globally unique, so snapshots, stack migrations and a future multi-tenant consolidation (§12) never collide;
- time-ordered, so index inserts stay append-ish and ids sort roughly chronologically.

The internal SQLite rowid remains, and the TEXT key is a unique index over it. `calls.id` doubles as the per-call log correlation id (§7).

Entity tables carry this surrogate key even where a natural key exists: `dids.number`, `did_blocks.base`, `users.email`.

*Why:* soft delete (§5.9) lets a deleted row and its live successor hold the same natural key for the length of the undo window.

Other keys:

- The `settings` and `update_state` singletons are `id = 1`.
- The tables below use a natural key. None of them has soft delete.

| Table | Natural key |
| --- | --- |
| `extensions` | the extension |
| `tokens` | the token's hash |
| `oauth_clients` | the client id |
| `mail_templates` | kind and language |
| `maintenance_gate` | the work |
| `trunk_hosts` | trunk and priority |
| `outbound_route_numbers` | route and number |
| `contact_phones` | contact and number |
| `opening_hours_intervals` | schedule, weekday and opening time |
| `user_forward_rules`, `ring_group_forward_rules` | user or ring group, and condition |
| `menu_targets` | menu and digits |
| `device_blf_keys` | device and position |
| `ring_group_members` | ring group and position |
| the link tables ("References" below) | the two ids they link |
| `call_qos` | call and channel |

### Triggers

A rule gets a `RAISE(ABORT)` trigger as its backstop when it spans tables, the operations layer enforces it with a refusal, and it is a plain predicate. These are:

- the block-membership rule of `did_blocks`, on the soft delete (`UPDATE OF deleted_at`) and on the purge (`DELETE`);
- the no-cycle rule of `user_group_groups`, a recursive CTE in the trigger's `WHEN` clause;
- the rule that a live user has an e-mail or an extension, with one trigger on each of the two tables (§11.2 `users`).

The operation still refuses first. For the first two rules it lists what stands in the way: the live DIDs (§5.9), the path of the cycle. For the third it answers a plain error, 422 on a creation and 409 on a change. The trigger is what holds if a write bypasses it. Triggers carry no business logic beyond such assertions.

### Column order

Column order serves the reader. Every table lists, in this order:

1. its primary key;
2. what identifies the row: natural key, name, label, kind;
3. its structural references: owner, scope, parent;
4. its own configuration, grouped by topic. A reference that belongs to a setting stands next to that setting: `greeting_audio_id` with the greeting options, `fallback_target_id` with the fallback rule;
5. secrets (`*_enc`);
6. the status columns the core writes at runtime;
7. the timestamps (`created_at`, `updated_at`, `deleted_at`);
8. the table constraints.

`settings` marks its groups with comments.

### Column types

| Kind of value | Type | Rule |
| --- | --- | --- |
| IP addresses and CIDR ranges | `TEXT` | Validated and matched as either family, IPv4 or IPv6, everywhere the application handles them: `devices.allowed_ips_json`, `trunk_hosts.host`, `sip_allowlist.address`, `sip_bans.address`, the rate limiter's client key (§5.5). Enabling IPv6 (§12) is therefore a deployment change and never a migration. |
| Timestamps | `TEXT` | ISO 8601 UTC, in columns suffixed `_at` or `_since` (plus `since` in `presence_log`). |
| Booleans | `INTEGER` | 0 or 1. The `CHECK (col IN (0,1))` constraint is implied wherever the SQL below does not spell it out. |
| Enums | `TEXT` | An inline `CHECK`. The values are camelCase (`noAnswer`, `vmGreeting`), the one spelling that the wire and the generated TypeScript types share (§10.3 "Conventions"). |
| `*_enc` columns | `BLOB` | libsodium secretbox ciphertext with a leading key-generation byte (§5.4). |
| `*_json` columns | `TEXT` | JSON. |

A timeout in seconds is at most 86400, a day, so every timer it starts fits. The API refuses a larger one, and the database `CHECK`s it where it is a column. Timeouts are:

- every `*_s` column other than a `duration_s` and the SIP ban periods `sip_ban_*_s`, which bound a look-back rather than start a timer (§11.4);
- a find-me leg's `delayS`.

### References

- **Unordered M:N memberships** use one link table per member type: `user_group_users`, `user_group_groups`, `outbound_route_users`, `outbound_route_user_groups`, `device_mwi_ring_groups`.
- **A single-valued reference to one of several tables** uses an exclusive arc: one nullable FK column per target type plus a `CHECK` on how many may be set.
- **A ring group's members** are one ordered list. `ring_group_members` is therefore a single table whose rows carry that arc over user and user group. The primary key on group and position keeps the order unique, which two per-type tables could only promise.
- **`audit_log`** is the one table whose references (`entity_kind`, `entity_id`, `actor_user_id`, `client_id`) carry no FK. It must keep describing rows, and identifying actors and clients, after their hard purge (§5.10).

### Soft delete

Soft delete is specified in §5.9.

- Entity config tables carry `deleted_at`. Reads, config rendering and routing skip soft-deleted rows.
- `UNIQUE` constraints on those tables are partial unique indexes (`WHERE deleted_at IS NULL`), written inline as `UNIQUE` for brevity.
- The one exception is `devices.provisioning_token_hash`, whose unique index covers deleted rows too. It is the hash of a random token, which no two devices ever share, a deleted one included. The link's lookup skips deleted devices.

Tables without `deleted_at`, and how undo covers them:

| Table | Deletion and undo |
| --- | --- |
| the membership tables | Rows survive a member's soft delete untouched, since their `CASCADE` fires only at the hard purge. List edits are restored from the parent operation's audit diff. |
| `user_forward_rules`, `ring_group_forward_rules`, `menu_targets`, `device_blf_keys`, `trunk_hosts`, `opening_hours_intervals`, `contact_phones`, `outbound_route_users`, `outbound_route_user_groups`, `outbound_route_numbers`, `device_mwi_ring_groups`, `decision_cases`, `decision_conditions` | Replaced as a whole by their parent's `PUT` or `PATCH` and restored from the audit diff. |
| `forward_targets` | A row is updated in place by its owner's `PUT` or `PATCH` (§11.2). Undo restores it by writing the audit diff's earlier target back into it. |
| `after_call_requests` | A row is updated in place by a write of its forward target, and restored with it. It is deleted with the target or by a write that leaves it out. A write that deletes it, or sets or drops one of its secrets, cannot be undone (§5.8). |
| `extensions`, a row with an owner | Deleted with its owner's soft delete, taking the BLF keys that watched it through the FK. Both are recorded in the deleting operation's audit diff and re-inserted by undo (§5.9). |
| `extensions`, the parking-slot rows | Replaced as a set by `PUT /parking/slots` and restored from the audit diff. Removing one drops its BLF keys through the FK. |
| `mail_templates` | A `DELETE` removes the tenant override and the shipped template applies again. Undo re-inserts the row from the audit diff. |
| `settings` | A singleton, never deleted. |
| `update_state` | `api`'s own singleton, never deleted, without undo (§6.3 "Automatic updates"). |
| `maintenance_gate` | `api`'s own record of the maintenance gate, a row per work, never deleted, without undo (§6.4 "Maintenance gate"). |
| `tokens`, `oauth_clients`, `personal_access_tokens`, `totp_credentials`, `webauthn_credentials`, `recovery_codes` | Security artifacts without undo. |
| `sip_bans` | A security artifact without undo. A ban ends at its `expires_at`, never for a permanent one, or by `sipBans.lift` (§5.6). |
| `webhook_deliveries` | The webhook outbox, without undo. Deleting a hook or switching it off deletes its pending rows (§10.6). |
| `backup_runs` | The record of the backup runs, without undo. `api`'s daily job purges it (§11.6). |
| `calls`, `call_qos`, `voicemails`, `recordings`, `presence_log` | The runtime tables, without undo. A deleted voicemail or recording is gone with its file (§5.8). §11.6 has their retention. |
| `audit_log` | Append-only. |

### FK delete behavior

- Config-to-config references that would orphan routing are `RESTRICT`: a trunk with outbound routes cannot be hard-deleted.
- References from runtime and history tables to config tables are `SET NULL`, or `CASCADE` where the row is meaningless without its parent. The hard purge of soft-deleted config rows therefore never fails on historical data.

## 11.2 Schema

Each table has a heading of its own, in the order of this overview. `api` is the primary writer of the config tables, `core` of the runtime tables.

| Group | Tables | Primary writer |
| --- | --- | --- |
| Users and user groups | [`users`](#users), [`user_groups`](#user_groups), [`user_group_users`](#user_group_users), [`user_group_groups`](#user_group_groups) | `api` |
| Authentication | [`tokens`](#tokens), [`oauth_clients`](#oauth_clients), [`personal_access_tokens`](#personal_access_tokens), [`totp_credentials`](#totp_credentials), [`webauthn_credentials`](#webauthn_credentials), [`recovery_codes`](#recovery_codes) | `api` |
| Devices | [`devices`](#devices), [`device_blf_keys`](#device_blf_keys), [`device_mwi_ring_groups`](#device_mwi_ring_groups) | `api` |
| Trunks and outbound routes | [`trunks`](#trunks), [`trunk_hosts`](#trunk_hosts), [`outbound_routes`](#outbound_routes), [`outbound_route_users`](#outbound_route_users), [`outbound_route_user_groups`](#outbound_route_user_groups), [`outbound_route_numbers`](#outbound_route_numbers) | `api` |
| Numbers | [`extensions`](#extensions), [`did_blocks`](#did_blocks), [`dids`](#dids), [`blocked_numbers`](#blocked_numbers) | `api` |
| Ring groups | [`ring_groups`](#ring_groups), [`ring_group_members`](#ring_group_members) | `api` |
| Routing and forward targets | [`forward_targets`](#forward_targets), [`user_forward_rules`](#user_forward_rules), [`ring_group_forward_rules`](#ring_group_forward_rules), [`menus`](#menus), [`menu_targets`](#menu_targets), [`decisions`](#decisions), [`decision_cases`](#decision_cases), [`decision_conditions`](#decision_conditions), [`http_requests`](#http_requests), [`ooo_rules`](#ooo_rules), [`opening_hours`](#opening_hours), [`opening_hours_intervals`](#opening_hours_intervals) | `api` |
| Tenant settings, mail and contacts | [`settings`](#settings), [`mail_templates`](#mail_templates), [`contacts`](#contacts), [`contact_phones`](#contact_phones) | `api` |
| Media | [`audio_assets`](#audio_assets) | `api` |
| Integrations | [`webhooks`](#webhooks), [`after_call_requests`](#after_call_requests), [`webhook_deliveries`](#webhook_deliveries) | `api` |
| SIP bans | [`sip_allowlist`](#sip_allowlist), [`sip_bans`](#sip_bans) | `api` |
| Operations and audit | [`backup_targets`](#backup_targets), [`backup_runs`](#backup_runs), [`update_state`](#update_state), [`maintenance_gate`](#maintenance_gate), [`audit_log`](#audit_log) | `api` |
| Calls and history | [`calls`](#calls), [`call_qos`](#call_qos), [`voicemails`](#voicemails), [`recordings`](#recordings), [`presence_log`](#presence_log) | `core` |

Under each heading stand the table's SQL, with its indexes and triggers, and the meaning of the columns that need one. The plain indexes serve hot paths, beyond the implicit indexes of primary keys and `UNIQUE` constraints. The integrity triggers follow §11.1.

### `users`

One row per person. At least one live user is an `owner` with a password; the application enforces this, so the last one cannot be demoted or soft-deleted (§5.9, §10.3).

```sql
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
CREATE TRIGGER users_email_or_extension BEFORE UPDATE OF email ON users
  WHEN NEW.email IS NULL AND NEW.deleted_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM extensions WHERE user_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'users: a user needs an e-mail or an extension');
END;
```

A live user has an e-mail, an extension (`extensions`) or both. The API refuses a user with neither, and two triggers refuse the write that would leave one:

- `users_email_or_extension`: the e-mail going while no extension row exists;
- `extensions_user_email_or_extension`, on [`extensions`](#extensions): the extension row going while the e-mail is NULL. A soft delete marks the user first, so it may take the extension row along.

Columns:

- `email`: NULL = a phone-only user, with role `user` (CHECK) and no login of any kind (§5.2). Removing the e-mail does the following in the same transaction:
  - clears `password_hash` and `sso_subject`;
  - revokes the user's sessions, personal access tokens and set-password links.
- `password_hash`: Argon2id. NULL = SSO-only; an owner without one cannot log in (§5.2).
- `credential_epoch`: increased by a redeemed password reset, an MFA reset, the soft delete and whatever else revokes the user's sessions and personal access tokens. What a sign-in issues before its session carries the value it read, and is refused once it differs (§5.2 "Tokens"). Undo never restores it.
- `sso_subject`: the OIDC `sub` at the tenant's provider. It is bound on the first SSO login and cleared when the tenant changes provider, issuer or Entra tenant id (§5.2).
- `dnd`: cross-written by `core` via the feature codes (§3).
- `notify_missed_calls`: 1 = an e-mail per missed inbound call (§10.2 "Mail"). Self-service.
- `find_me_json`: `[{ "number": E.164, "delayS": n }, …]`, external legs rung with the user's devices on direct calls (§10.1), never an own DID. NULL = none. Self-service.
- `record_calls`: recording opt-in, admin-set (§10.2 "Recording semantics").
- `clir`: withhold the number on outbound calls (§9.4). NULL = inherit from trunk and tenant. Self-service.
- `reject_anonymous`: refuse callers who withhold their number (§10.1 "Entry"). NULL = the tenant default. Self-service.
- `ring_timeout_s`: seconds the user's devices ring before the `noAnswer` rule (§10.1). Self-service.
- `log_level`, `log_level_expires_at`: per-user diagnostics override, auto-expiring (§7).
- `caller_id_did_id`: the number presented on the user's outbound calls (§9.4). The API sets it on the user's first DID when NULL. NULL = the company main number.
- `mailbox_audio_id`: personal voicemail greeting, kind `vmGreeting`.
- `mailbox_max_messages`: most voicemails the mailbox holds (§11.5). NULL = no limit.

### `user_groups`

Organizational grouping: ring-group members and outbound-route callers. A user group has no extension and no direct routing.

```sql
CREATE TABLE user_groups (
  id         TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL UNIQUE,
  created_at TEXT    NOT NULL,
  deleted_at TEXT
);
```

### `user_group_users`

A user group's direct user members.

```sql
CREATE TABLE user_group_users (
  group_id TEXT    NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
  user_id  TEXT    NOT NULL REFERENCES users(id)       ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);
```

### `user_group_groups`

Nested user groups. Nesting is allowed; cycles are rejected on write, backed by the `user_group_groups_no_cycle` trigger.

```sql
CREATE TABLE user_group_groups (
  parent_group_id TEXT    NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
  child_group_id  TEXT    NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (parent_group_id, child_group_id)
);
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
```

- **No cycles.** A nesting edge whose child already reaches the parent, or that points a group at itself, would make member expansion (§10.1) loop. A diamond, two paths to one group, is allowed. The operation refuses first with the path listed; `user_group_groups_no_cycle` holds otherwise.
- **No updates.** Rows are edges with no attributes beyond their keys, so they are inserted and deleted, never updated. `user_group_groups_immutable` enforces that, which is what lets the cycle check live on `INSERT` alone.

### `tokens`

Refresh and password-reset tokens (§5).

```sql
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
CREATE INDEX tokens_expiry         ON tokens (expires_at);
CREATE INDEX tokens_session        ON tokens (session_id);
```

- `token_hash`: SHA-256. The raw value is never stored.
- `client_id`: set for kind `refresh` only.
- `expires_at`: depends on the kind:

  | Kind | Lifetime (§5.2) | Purged by the daily job |
  | --- | --- | --- |
  | `refresh` | 30 d, rotating | 30 d after it expired, as its client's last token expiry (`oauth_clients`, §5.2) |
  | `reset` | single-use; 7 d for a setup link, 1 h for a reset link | once it expired |

- `session_id`: set for kind `refresh` only. It is the session a login started, kept by every rotation, and an access token's `sid` (§5.2).
- `revoked_at`: set when a refresh token is rotated or revoked, or a reset token redeemed. The row stays, so that a replayed token is recognised (§5.2), until the daily job purges it as `expires_at` says.

### `oauth_clients`

Every OAuth client a user has logged in with (§5.2). They are public clients only, with PKCE required, hence no secret column.

```sql
CREATE TABLE oauth_clients (
  client_id     TEXT    PRIMARY KEY,
  name          TEXT    NOT NULL,
  kind          TEXT    NOT NULL CHECK (kind IN ('metadata','cimd')),
  created_at    TEXT    NOT NULL,
  last_login_at TEXT    NOT NULL
);
```

Rows are upserted on the first successful authorization. The daily job hard-deletes them 30 days after their last token expired.

- `client_id`: for kind `metadata` the encrypted metadata blob, for `cimd` the metadata document URL.

### `personal_access_tokens`

Bearer tokens for server applications, acting as their user (§5.2).

```sql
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
CREATE UNIQUE INDEX personal_access_tokens_name ON personal_access_tokens (user_id, name)
  WHERE revoked_at IS NULL;
```

- `personal_access_tokens_name`: a name tells a user's live tokens apart (§5.2). Creating a token first revokes the user's expired one of that name, in the same transaction.
- `token_hash`: SHA-256 of the `zpat_…` value. The raw value is returned once and never stored.
- `created_by`: the user who created it.
- `expires_at`: NULL = never.
- `last_used_at`: written at most once a minute.
- `revoked_at`: set on revocation and by the user's soft delete. The daily job purges revoked and expired rows.

### `totp_credentials`

A user's authenticator app, the second factor of a password login (§5.2).

```sql
CREATE TABLE totp_credentials (
  id         TEXT    PRIMARY KEY,
  user_id    TEXT    NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  secret_enc BLOB    NOT NULL,
  last_step  INTEGER NOT NULL,
  created_at TEXT    NOT NULL
);
```

- `secret_enc`: the 160-bit TOTP secret (§5.4).
- `last_step`: the 30-second step of the code last accepted. No step up to it is accepted again.

### `webauthn_credentials`

A user's passkeys, a second factor of a password login (§5.2).

```sql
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
```

- `credential_id`: base64url, as the authenticator names it.
- `public_key`: the COSE public key.
- `sign_count`: the authenticator's signature counter at its last use. One that goes back is refused.
- `transports_json`: JSON array of the transports the browser reported. NULL = none reported.
- `name`: the user's name for it.

### `recovery_codes`

A user's single-use recovery codes (§5.2). A code is deleted when it is used, and setting up a new set replaces the old one.

```sql
CREATE TABLE recovery_codes (
  id         TEXT    PRIMARY KEY,
  user_id    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  TEXT    NOT NULL UNIQUE,
  created_at TEXT    NOT NULL
);
CREATE INDEX recovery_codes_user ON recovery_codes(user_id);
```

- `code_hash`: SHA-256 of the code without its separators. The code is shown once and never stored.

### `devices`

SIP endpoints: one row per softphone or desk phone of a user.

```sql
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
  provisioning_token_hash TEXT,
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
CREATE UNIQUE INDEX devices_one_ringotel_per_user ON devices (user_id)
  WHERE kind = 'ringotel' AND deleted_at IS NULL;
CREATE UNIQUE INDEX devices_provisioning_token_hash ON devices (provisioning_token_hash);
```

A user has at most one live `ringotel` device (`devices_one_ringotel_per_user`).

*Why:* it is the user's Ringotel account (§10.4), which already registers from every app the person runs, and Ringotel keeps extensions unique per organization.

Columns:

- `label`: free text, e.g. `Desk phone reception`.
- `kind`: the provisioning provider (§10.4).
- `sip_username`: `e<ext>-d<slug>` (§9.3). Renamed on extension change.
- `transport`: `tls` (any source) or `plain` (UDP/TCP from `allowed_ips_json` only, §9.3). Only `manual` devices may be `plain`; every other kind is `tls`.
- `allowed_ips_json`: JSON array of IPs/CIDRs of either family, rendered as the endpoint's permit list. Required for `plain`, NULL for `tls`.
- `sip_password_enc`: recoverable by design, since Asterisk needs the plaintext in `pjsip_users.conf`. It is revealed to admins only through the audited operation (§5.2).
- `ringtone`: a `yealink` device's ringtone, one of its phone's built-in ones, written into its provisioning link's file (§10.4). NULL = the phone's own choice.
- `provisioning_token_hash`: SHA-256 (hex) of the token of a `yealink` device's provisioning link (§10.4). Set for every `yealink` device and only for one. Unique among all rows, deleted ones included (§11.1 "Soft delete").
- `admin_password_enc`: a `yealink` device's phone admin password, generated with the device (§10.4). Revealed with the SIP credentials (§5.2).
- `provisioned_at`, `provisioned_from`: time and client address of the link's latest answered fetch.
- `mwi_all_ring_groups`: which ring groups' mailboxes the device's message indicator counts besides the user's own (§9.3 "MWI"). Set at creation: 0 for `yealink`, else 1.
  - 1 = those of every ring group its user belongs to;
  - 0 = only those of `device_mwi_ring_groups`.
- `last_registered_at`: when the device last became reachable, not its latest `REGISTER` refresh, which raises no event. Cross-written by `core` when a `PeerStatusChange` event reports the endpoint `Reachable` (§3).

### `device_blf_keys`

A device's key list (§10.4). `PUT /devices/{id}/blf` replaces it as a whole.

```sql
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
CREATE UNIQUE INDEX device_blf_keys_one_line_key ON device_blf_keys (device_id)
  WHERE is_line_key = 1;
```

What the list is depends on the device's kind:

| Device kind | The list | No rows |
| --- | --- | --- |
| `ringotel` | the device's BLF panel | the branch default: every user, ring-group, decision and menu extension in the tenant |
| `yealink` | the device's line keys, starting as its line key and a DND key | none |

A key is one of six kinds, each in a column of its own. All but the BLF key exist on a `yealink` device alone:

| Column | Key |
| --- | --- |
| `ext` | a BLF key watching an extension of any kind: a person's, a group's or a parking slot |
| `number` | a quick-dial key to an outside number |
| `feature` | a feature key, the §9.3 key of a code dialled alone |
| `mailbox_ext` | a mailbox key: the user's own mailbox or a ring group's they belong to |
| `is_line_key` | the account's line key, at most one per list (`device_blf_keys_one_line_key`, §10.4) |
| `is_empty` | an empty key, which moves the keys after it further along |

The FKs remove a key when its extension row goes, with its owner's soft delete (§5.9) or a slot's removal.

Further columns:

- `position`: order of the keys.
- `label`: the text on a quick-dial, feature or mailbox key. A BLF key is labelled by its extension's owner, the line key by the phone.

### `device_mwi_ring_groups`

The ring groups whose mailboxes a device's message indicator counts besides its user's own (§9.3 "MWI"). It has rows only while `devices.mwi_all_ring_groups` = 0.

```sql
CREATE TABLE device_mwi_ring_groups (
  device_id     TEXT NOT NULL REFERENCES devices(id)     ON DELETE CASCADE,
  ring_group_id TEXT NOT NULL REFERENCES ring_groups(id) ON DELETE CASCADE,
  PRIMARY KEY (device_id, ring_group_id)
);
```

A ring group the user no longer belongs to counts no more, so membership changes need no cleanup.

### `trunks`

PSTN connectivity (§9.4).

```sql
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
```

- `priority`: the tenant's trunk order, 1 = first (§9.4 "Trunk order"). Emergency calls try the emergency trunks in this order (§10.1). A new trunk appends. `PUT /trunks/order` rewrites the order as a whole.
- `emergency`: 1 = the provider carries emergency calls to the company's local emergency service. Only these trunks carry them (§9.4 "Emergency trunks"; §10.1).
- `username`, `password_enc`: required for `auth_mode` `registration` and for `inbound_auth`; NULL otherwise.
- `clir`: withhold the number on calls over this trunk (§9.4). NULL = inherit the tenant default. 1 requires a PAI-carrying `caller_id_header` (CHECK).
- `max_channels`: concurrent calls the provider allows on this trunk (§9.4). NULL = unlimited.
- `inbound_auth`: 1 = the provider authenticates its INVITEs with the trunk's credentials. The endpoint challenges and identifies by auth username (§9.4).
- `register_expiry_s`, `register_retry_s`: registration interval and retry delay, for `registration` only. Such a trunk's inbound calls are identified by the `line` tag (§9.4).
- `caller_id_header`: header layout (§9.4):
  - `from` = the presented number in From, no PAI;
  - `pai` = From carries the account identity, the presented number is in PAI;
  - `both` = the presented number in From and PAI.
- `inbound_number_format`: how the provider delivers numbers. They are normalized to E.164 at the boundary (§9.4).
- `codecs_json`: ordered JSON array of codec names. NULL = `settings.codecs_json` (§9.4).
- `srtp`: 1 = SDES-SRTP media, with transport `tls` only (CHECK) (§9.4 "Signaling").
- `tls_verify`: 1 = the provider's certificate is checked (§9.4 "Signaling"). It applies while `transport` is `tls`, and is kept for a later switch to it otherwise.
- `qualify`: 1 = an `ip` trunk's contact is OPTIONS-probed for its status; 0 = never, status `unmonitored` (§9.4 "Provisioning and status"). Ignored for `registration`.
- `diversion`: the `Diversion` a forwarded leg over this trunk carries (§9.4 "Forwarded calls"):
  - `off` = none;
  - `last` = the newest forward hop;
  - `all` = every hop, newest first.
- `forwarded_caller_id`: what a forwarded or blind-transferred leg over this trunk presents (§9.4 "Forwarded calls"):
  - `own` = its own number;
  - `original` = the original caller in From, its own number in `P-Asserted-Identity`;
  - `originalPreferred` = the original caller in From, its own number in `P-Preferred-Identity`.

  `original` and `originalPreferred` are possible only with `caller_id_header` `from` and `diversion` `last` or `all` (CHECK).
- `log_level`, `log_level_expires_at`: per-trunk diagnostics override, auto-expiring (§7).

### `trunk_hosts`

A trunk's ordered host list (§9.4).

```sql
CREATE TABLE trunk_hosts (
  trunk_id  TEXT    NOT NULL REFERENCES trunks(id) ON DELETE CASCADE,
  priority  INTEGER NOT NULL,
  host      TEXT    NOT NULL,
  port      INTEGER,
  direction TEXT    NOT NULL DEFAULT 'both' CHECK (direction IN ('both','outbound','inbound')),
  PRIMARY KEY (trunk_id, priority)
);
```

- `host`: an FQDN or IPv4 address. For direction `inbound` also an IPv6 address or a CIDR range of either family. An FQDN without a port uses RFC 3263 SRV resolution.
- `port`: NULL = transport default / SRV.
- `priority`: 1 = first. Outbound legs attempt the `outbound` and `both` hosts in this order.
- `direction`:
  - `both` = dialed and accepted as source;
  - `outbound` = dialed only;
  - `inbound` = accepted as source only (provider media gateways).

### `outbound_routes`

Trunk selection (§9.4). The catch-all row created with the first trunk has no children.

```sql
CREATE TABLE outbound_routes (
  id               TEXT    PRIMARY KEY,
  priority         INTEGER NOT NULL UNIQUE,
  trunk_id         TEXT    NOT NULL REFERENCES trunks(id) ON DELETE RESTRICT,
  caller_id_did_id TEXT    REFERENCES dids(id) ON DELETE SET NULL,
  created_at       TEXT    NOT NULL,
  deleted_at       TEXT
);
```

A route matches a call when its caller list and its number list both pass. An empty list passes everything.

- **Callers** are the users and user groups (nested groups flattened) in `outbound_route_users` and `outbound_route_user_groups`. A soft-deleted entry matches nobody. A leg the system dials for a DID, a menu, a ring group or a tenant rule carries no user and matches only routes without callers.
- **Numbers** are the E.164 entries of `outbound_route_numbers`.

Columns:

- `priority`: evaluation order, first match wins.
- `caller_id_did_id`: caller-ID override for calls over this route. NULL = the caller's own `users.caller_id_did_id`, else the company main number (§9.4).

### `outbound_route_users`

The users among a route's callers. `PUT /outboundRoutes` replaces them as a whole.

```sql
CREATE TABLE outbound_route_users (
  route_id TEXT NOT NULL REFERENCES outbound_routes(id) ON DELETE CASCADE,
  user_id  TEXT NOT NULL REFERENCES users(id)           ON DELETE CASCADE,
  PRIMARY KEY (route_id, user_id)
);
```

### `outbound_route_user_groups`

The user groups among a route's callers. `PUT /outboundRoutes` replaces them as a whole.

```sql
CREATE TABLE outbound_route_user_groups (
  route_id      TEXT NOT NULL REFERENCES outbound_routes(id) ON DELETE CASCADE,
  user_group_id TEXT NOT NULL REFERENCES user_groups(id)     ON DELETE CASCADE,
  PRIMARY KEY (route_id, user_group_id)
);
```

### `outbound_route_numbers`

The dialed numbers a route carries. `PUT /outboundRoutes` replaces them as a whole.

```sql
CREATE TABLE outbound_route_numbers (
  route_id  TEXT    NOT NULL REFERENCES outbound_routes(id) ON DELETE CASCADE,
  number    TEXT    NOT NULL CHECK (number GLOB '+[0-9]*' AND substr(number, 2) NOT GLOB '*[^0-9]*'),
  is_prefix INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (route_id, number)
);
```

- `number`: E.164, `+` and digits (CHECK), as outbound normalization produces it (§10.1).
- `is_prefix`: 1 = every number beginning with `number`; 0 = exactly this number.

### `extensions`

The tenant's numbering space. The primary key makes cross-entity conflicts unrepresentable. Hints (§9.3) and the core's `ext` lookup render from here.

```sql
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
CREATE TRIGGER extensions_user_email_or_extension BEFORE DELETE ON extensions
  WHEN EXISTS (
    SELECT 1 FROM users WHERE id = OLD.user_id AND email IS NULL AND deleted_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'users: a user needs an e-mail or an extension');
END;
```

Who has an extension:

- A live user, ring group, decision or menu has at most one row.
- A user without one has no devices, is in no ring group and is not dialable.
- A ring group, decision or menu without one is reached only through DIDs, forwards and menus (`forward_targets`), and has no hint (§9.3).
- Parking slots (§10.2) are rows of their own kind, so a slot can never collide with a person's extension.

The row is deleted with its owner's soft delete, so the extension is free for reuse at once. Undo re-inserts it, or is refused when the extension has been taken (§5.8, §5.9).

Columns:

- `ext`: the extension.
  - Its length is `settings.ext_length`, fixed tenant-wide. That is seeded once at first boot from `EXT_LENGTH` (default 3) and is read-only through the API, since every extension, parking slot and endpoint name depends on it. A change is a guided renumbering, post-MVP.
  - The length lives in the database rather than `.env`, so a restore can never disagree with the extensions it governs.
  - Emergency numbers (`settings.emergency_numbers_json`) are never valid extensions (§10.1).
  - The digits-only/non-empty CHECK is an injection backstop, since `ext` is interpolated into generated config.
- `user_id`, `ring_group_id`, `decision_id`, `menu_id`, `is_parking_slot`: the owner, exactly one of the five (CHECK).
  - A slot has no owner row; the flag is the owner.
  - A decision's or menu's extension is dialled into its target (§10.1 "Outbound" step 3).

### `did_blocks`

Number blocks (§11.3). A block groups DIDs and routes nothing itself.

```sql
CREATE TABLE did_blocks (
  id                 TEXT    PRIMARY KEY,
  base               TEXT    NOT NULL UNIQUE,
  label              TEXT,
  digits             INTEGER CHECK (digits > 0),
  fallback_target_id TEXT    REFERENCES forward_targets(id) ON DELETE RESTRICT,
  created_at         TEXT    NOT NULL,
  deleted_at         TEXT
);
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
```

A block with live DIDs inside it cannot be soft-deleted or purged. A DID is inside when its number begins with the base and, for a digits block, has the block's digit count (§11.3). The operation refuses first and lists the DIDs (§5.9); `did_blocks_soft_delete_guard` and `did_blocks_purge_guard` back it.

Columns:

- `base`: number prefix, e.g. `+49891234`. Immutable through the API, since the DIDs inside match by it.
- `digits`: fixed count of digits after the base. NULL = the block spans the base followed by any number of digits, including none (§11.3).
- `fallback_target_id`: forward target for numbers in the block that resolve to nothing (§11.3). NULL = the tenant-wide `settings.fallback_target_id`.

### `dids`

Inbound numbers.

```sql
CREATE TABLE dids (
  id                   TEXT    PRIMARY KEY,
  number               TEXT    NOT NULL UNIQUE,
  label                TEXT,
  target_id            TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  created_at           TEXT    NOT NULL,
  deleted_at           TEXT
);
```

- `number`: as the trunk boundary produces it (§9.4): `+` and digits for anything numeric, else the provider's verbatim called-party string (an account name on a registration trunk). It has no length cap. It is delivered by whichever trunk the provider uses.
- `target_id`: a forward target of any kind (`forward_targets`), owned by the DID row like a rule's. It is a user or ring group to ring, a menu, a mailbox for a voicemail-only number, an announcement for an information line, or an external number.

### `blocked_numbers`

The tenant-wide inbound blocklist (§10.1 "Entry"). A matching caller is released with 603 before any routing. `reject_anonymous` handles withheld callers (§10.1).

```sql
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
```

- `number`: E.164, `+` and digits (CHECK), as the trunk boundary produces it (§9.4).
- `is_prefix`: 1 = every caller beginning with `number`; 0 = exactly this caller.
- `label`: why it is blocked, shown in the history entry.

### `ring_groups`

Call distribution groups.

```sql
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
```

The fallback is the group's `unanswered` forward rule (`ring_group_forward_rules`), else the implicit default of §10.1: the group's mailbox when enabled, otherwise 480. The mailbox is off by default; a group that should take messages enables it.

Columns:

- `ring_timeout_s`: for `simultaneous` the total, for `sequential` and `random` per member.
- `ring_total_s`: overall cap for `sequential` and `random`. NULL = no cap.
- `skip_busy`: 1 = a member already in a call is not rung by the group (§10.1).
- `allow_reject`: a member's decline skips that member (§10.1). It is on by default, since a decline is the member saying "not me". 0 makes the group ring on regardless.
- `record_calls`: record group calls regardless of the answerer's own flag (§10.2).
- `log_level`, `log_level_expires_at`: per-group diagnostics override, auto-expiring (§7).
- `greeting_audio_id`: played to the caller before ringing, kind `greeting`.
- `moh_audio_id`: replaces ringback while ringing, kind `moh`.
- `mailbox_audio_id`: the group mailbox's greeting, kind `vmGreeting`.
- `mailbox_max_messages`: most voicemails the group mailbox holds (§11.5). NULL = no limit.

### `ring_group_members`

A ring group's ordered member list (§10.1). Each row is one user or one user group (CHECK). The group's `PATCH` replaces the list as a whole (§10.3).

```sql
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
```

The primary key keeps positions unique. The two `UNIQUE`s keep a member from appearing twice.

- `position`: ring order for the `sequential` strategy. `simultaneous` and `random` ignore it.

### `forward_targets`

One shared target vocabulary. At most one target is set per row (CHECK), the sip pair and the `web_socket` columns each counting as one. A row with none ends the call (kind `hangup`, §10.1 step 7).

```sql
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
```

**Ownership.** A row is a value owned by the single column that points at it, one of thirteen:

- `dids.target_id`
- `user_forward_rules.target_id`
- `ring_group_forward_rules.target_id`
- `ooo_rules.target_id`
- `opening_hours.closed_target_id`
- `menus.fallback_target_id`
- `menu_targets.target_id`
- `decisions.default_target_id`
- `decision_cases.target_id`
- `http_requests.target_id`
- `http_requests.error_target_id`
- `did_blocks.fallback_target_id`
- `settings.fallback_target_id`

A fallback is owned instead by the row its own `fallback_of_id` names. The first row of its chain is owned by one of the thirteen, and the chain goes with it (CASCADE).

**Life of a row.**

- The owning operation inserts the row with its owner and deletes it with it.
- The daily job (§5.9) deletes rows no owner column references. Ownership therefore holds by construction and orphans cannot accumulate.
- An owner's write updates its target row in place, never replacing it by a new one, because rows reference it by its id and an after-call request hangs off it. A list's rows keep theirs by key: a rule's condition, a menu key's digits, a case's position.
- RESTRICT keeps a referenced target from vanishing. A user or ring group that other rules forward to cannot be soft-deleted until those rules are retargeted (§5), so the RESTRICT on purge never fires in practice.

**Target columns:**

- `user_id`: ring the user.
- `ring_group_id`: run the group.
- `external`: dial out. An E.164 number, or a template rendering one (§9.4 "Templates"), which holds a `{{` (CHECK).
- `sip_trunk_id`, `sip_user`: dial `sip:<sip_user>@<host>` over that trunk, bypassing `outbound_routes` (§9.4 "SIP targets"). They are set together. `sip_user` is a user part or a template of one (CHECK). The trunk purges once no row names it.
- `sip_headers_json`: the sip target's custom headers, a JSON array of `{ name, value }` (§9.4 "Header templates"). Set exactly on the sip rows (CHECK).
- `mailbox_user_id`, `mailbox_ring_group_id`: deposit in that mailbox.
- `menu_id`: play the menu (§10.1 "Target menu").
- `decision_id`: send the call where the decision picks (§10.1 step 7 "Decisions").
- `http_request_id`: send the HTTP request, then the call to its target or its error target (§10.1 step 7 "HTTP requests").
- `extension`: send the call where the extension this template renders leads (§10.1 step 7 "Templates"). Always a template (CHECK).
- `web_socket_protocol`, `web_socket_url`, `web_socket_sample_rate`: hand the call to a voice bot over a WebSocket (§9.4 "WebSocket targets"). They are set together, `twilio` at 8000 (CHECK).

**Columns beside the target:**

- `announcement_audio_id`: on a row of any kind, played to the caller before the call goes where the row sends it (§10.1 step 7). Kind `announcement`.
- `fallback_of_id`: this row is the fallback of that external, sip, webSocket or extension target, where the call goes when that one does not work (§10.1 step 7). At most one per target (UNIQUE). NULL for a chain's first row.
- `ring_timeout_s`: how long an external or sip target rings before it does not work (§10.1 step 7). NULL rings until the far end decides.
- `record_calls`: an external, sip or webSocket target records the leg it answers on. Admin-set (§10.2 "Recording semantics"). 0 on every other kind (CHECK).

### `user_forward_rules`

A user's call forwarding, one rule per condition.

```sql
CREATE TABLE user_forward_rules (
  user_id   TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  condition TEXT    NOT NULL CHECK (condition IN ('unconditional','busy','noAnswer','dnd','offline')),
  target_id TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  PRIMARY KEY (user_id, condition)
);
```

- `condition`: CFU/CFB/CFNR terminology plus presence-aware conditions.
  - `offline` = no registered device. Without an `offline` rule, the `noAnswer` rule applies.
  - Any absent rule resolves to the implicit default of §10.1 "Target user".
- `target_id`: the rule's forward target.

### `ring_group_forward_rules`

A ring group's forwarding, one rule per condition. An absent rule resolves to the implicit default of §10.1.

```sql
CREATE TABLE ring_group_forward_rules (
  group_id  TEXT    NOT NULL REFERENCES ring_groups(id) ON DELETE CASCADE,
  condition TEXT    NOT NULL CHECK (condition IN ('unanswered','unavailable')),
  target_id TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  PRIMARY KEY (group_id, condition)
);
```

- `condition`:
  - `unanswered` = rang, nobody answered (timeout or all declined).
  - `unavailable` = no ringable member, every member being skipped as §10.1 "Target ring group" has it: DND, offline or under an in-effect OOO rule, already in a call while `skip_busy` is set, or with an `unconditional` forward that skips them. It fires without ringing. Without an `unavailable` rule, the `unanswered` rule applies.
- `target_id`: the rule's forward target.

Scheduled absences are not a condition: that is `ooo_rules` (§10.2), which carries start and expiry. Further conditions arrive with the call-center features (§12).

### `menus`

Auto-attendant menus (§10.1 "Target menu"; §10.2). A menu's OOO rules and opening hours live in `ooo_rules` and `opening_hours` under `scope_menu_id`.

```sql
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
```

- `audio_id`: the greeting, an `audio_assets` row of kind `announcement`.
- `timeout_s`: seconds to wait for the first key after the greeting.
- `max_attempts`: replays on silence or an unmapped string before the fallback applies.
- `fallback_target_id`: forward target after the last attempt. Owned by this column.
- `allow_extension_dialing`: 1 = an unmapped string that is a live user, ring-group, decision or menu extension routes to it.

### `menu_targets`

A menu's DTMF map. `PUT /menus/{id}/targets` replaces it as a whole.

```sql
CREATE TABLE menu_targets (
  menu_id   TEXT    NOT NULL REFERENCES menus(id) ON DELETE CASCADE,
  digits    TEXT    NOT NULL CHECK (digits NOT GLOB '*[^0-9*#]*' AND length(digits) >= 1),
  target_id TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  PRIMARY KEY (menu_id, digits)
);
```

- `digits`: the DTMF string, one or more of `0-9 * #`. The inter-digit timer resolves prefixes of longer strings (§10.1).
- `target_id`: the option's forward target, owned by this row.

### `decisions`

Conditional forwarding (§10.1 step 7 "Decisions"): the first case whose conditions all match is taken, else the default. A decision may own an extension (`extensions.decision_id`).

```sql
CREATE TABLE decisions (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL UNIQUE,
  default_target_id TEXT NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  created_at        TEXT NOT NULL,
  deleted_at        TEXT
);
```

- `name`: display text, unique among live decisions. Shown in pickers, search, the Ringotel roster and BLF titles.
- `default_target_id`: the forward target when no case matches. Owned by this column.

### `decision_cases`

A decision's cases in order. `PATCH /decisions/{id}` replaces them as a whole.

```sql
CREATE TABLE decision_cases (
  id          TEXT    PRIMARY KEY,
  decision_id TEXT    NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  target_id   TEXT    NOT NULL REFERENCES forward_targets(id) ON DELETE RESTRICT,
  UNIQUE (decision_id, position)
);
```

- `position`: 0 for the first case.
- `target_id`: the case's forward target, owned by this row.

### `decision_conditions`

The conditions of a decision's cases, one row per condition, so a condition naming a row has a real foreign key. A case's conditions all must match.

```sql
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
```

- An operator's (`any`, `all`, `not`) children name it as `parent_id`, which is NULL at the top of a case.
- Every row carries its decision and case, so the decision's own rows are found directly (§5.8).
- A condition kind that names another row adds a nullable column of its own, with a CHECK branch for it.

Columns:

- `position`: order among its siblings.
- `type`: the condition (§10.1 step 7 "Conditions").
- `value_json`: a leaf's payload. NULL for an operator and for `callerUser`.

  | `type` | Payload |
  | --- | --- |
  | `schedule` | `{intervals}` |
  | `dates` | `{ranges}` |
  | `caller` | `{number, isPrefix}` |
  | `presence` | `{status}` |
  | `template` | `{template, equals}` |

- `user_id`: the user a `presence` condition reads, required; or the user a `callerUser` condition matches, NULL for any user. RESTRICT never fires on a soft delete, so the operations refuse instead (§5.8, §5.9):
  - the user's delete, while a live decision names them;
  - a decision's undo, while it names a user deleted since.

### `http_requests`

The HTTP requests of call flows (§10.1 step 7 "HTTP requests"). One is sent while a call waits, and its JSON answer is kept on the call under `name`. The request is the block of §10.6 "HTTP requests", as `after_call_requests` holds it too.

```sql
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
```

- `name`: the name templates read the answer under, one identifier. Unique among live rows (partial unique index).
- `method`, `url`, `body`, `content_type`: the request. `url` and `body` are templates. `body` and `content_type` are set together, never with `GET` or `DELETE` (CHECK).
- `headers_json`: `[{ name, value }]` for a header, `[{ name, secret: true }]` for a secret one.
- `secret_headers_enc`: the secret headers' values, one encrypted JSON object by lower-case name (§5.4). NULL without any.
- `secret_enc`: HMAC-SHA256 signing secret. NULL sends the request unsigned.
- `timeout_s`: how long the answer may take.
- `target_id`: where the call goes after a 2xx JSON answer. Owned by this column.
- `error_target_id`: where it goes when the request failed. Owned by this column.

### `ooo_rules`

Out-of-office rules, 0..n per scope, so future absences can be scheduled in advance. All scope columns NULL = tenant-wide.

```sql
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
```

- A rule is in effect while it is active and the tenant clock lies within [`starts_at`, `expires_at`).
- Active periods must not overlap within a scope, so the in-effect rule is unique. This is validated on write, since SQLite cannot express range exclusion.
- The target's in-effect rule wins over the tenant's (§10.1).

Columns:

- `starts_at`: NULL = immediately.
- `expires_at`: after `starts_at` (CHECK). NULL = until deactivated.
- `target_id`: the rule's action, as a forward target.

### `opening_hours`

Recurring weekly schedules, one per scope. All scope columns NULL = the tenant-wide schedule, of which there is at most one (`opening_hours_tenant_single`, a partial unique index).

```sql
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
CREATE UNIQUE INDEX opening_hours_tenant_single ON opening_hours ((1))
  WHERE scope_user_id IS NULL AND scope_ring_group_id IS NULL AND scope_menu_id IS NULL AND deleted_at IS NULL;
```

- While the tenant clock (`settings.timezone`) is outside every open interval, inbound calls route to the closed target.
- Precedence per call: an in-effect OOO rule wins over opening hours, and the target's own schedule wins over the tenant's.
- One-off closures and public holidays are `ooo_rules`.

Columns:

- `active`: 0 = the schedule is kept but not applied, so the scope follows the tenant schedule.
- `closed_target_id`: the forward target applied while closed.

### `opening_hours_intervals`

The open intervals of a schedule. The scope is open while local time falls within any of them.

```sql
CREATE TABLE opening_hours_intervals (
  opening_hours_id TEXT    NOT NULL REFERENCES opening_hours(id) ON DELETE CASCADE,
  weekday          INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  opens            TEXT    NOT NULL,
  closes           TEXT    NOT NULL,
  PRIMARY KEY (opening_hours_id, weekday, opens),
  CHECK (opens < closes)
);
```

Intervals must not cross midnight: split them into two rows.

- `weekday`: ISO 8601: 1 = Monday … 7 = Sunday.
- `opens`: `HH:MM` time of day, local to `settings.timezone`, inclusive.
- `closes`: `HH:MM`, exclusive. `24:00` = end of day.

### `settings`

Tenant configuration as one typed row (`id = 1`). The columns are the definitive registry; §11.4 has the meaning and default of each. The row is seeded at first boot (§6.3).

```sql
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
```

- `*_enc`: secretbox ciphertext, write-only on the wire (§5.4).
- `feature_codes_json`: `{ action: dialledPrefix }` with the eleven fixed keys of §9.3. Codes start with `*` or `#`, and none is a prefix of another (checked by the operation).
- `fallback_target_id`: tenant-wide fallback forward target (§11.3), owned by this column.

### `mail_templates`

Tenant overrides of the shipped mail templates (§10.2 "Mail"). A missing row means the shipped template for that kind and language applies.

```sql
CREATE TABLE mail_templates (
  kind       TEXT    NOT NULL CHECK (kind IN ('voicemail','missedCall','setup','reset','updateFailed','breakingUpdate','mfaChanged')),
  language   TEXT    NOT NULL CHECK (language IN ('de','en','es','fr','it','pl','ru')),
  subject    TEXT    NOT NULL,
  body_text  TEXT    NOT NULL,
  body_html  TEXT,
  updated_at TEXT    NOT NULL,
  PRIMARY KEY (kind, language)
);
```

- `body_html`: NULL = the mail is sent as plain text only.

### `contacts`

The company phone book (§10.2).

```sql
CREATE TABLE contacts (
  id           TEXT    PRIMARY KEY,
  display_name TEXT    NOT NULL,
  company      TEXT,
  email        TEXT,
  created_at   TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL,
  deleted_at   TEXT
);
```

### `contact_phones`

A contact's numbers, the source of the core's caller-name lookup (§10.2), which joins contacts with `deleted_at IS NULL`. Rows follow their contact through the hard purge.

```sql
CREATE TABLE contact_phones (
  contact_id TEXT NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  number     TEXT NOT NULL,
  label      TEXT NOT NULL,
  PRIMARY KEY (contact_id, number),
  UNIQUE (contact_id, label)
);
CREATE INDEX contact_phones_number ON contact_phones (number);
```

- `number`: international form (§9.4). The contacts operation writes it normalized, so an inbound caller matches by equality. The same number may belong to several contacts.
- `label`: `work`, `mobile`, …: free text, unique per contact.

### `audio_assets`

Uploaded audio (greetings, hold music, voicemail prompts, announcements), plus the bundled hold music seeded at first boot (§6.3).

```sql
CREATE TABLE audio_assets (
  id          TEXT    PRIMARY KEY,
  label       TEXT    NOT NULL,
  kind        TEXT    NOT NULL CHECK (kind IN ('greeting','moh','vmGreeting','announcement')),
  filename    TEXT    NOT NULL UNIQUE,
  uploaded_by TEXT    REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT    NOT NULL,
  deleted_at  TEXT
);
```

- `filename`: transcoded file on the media volume (§11.6).
- `uploaded_by`: NULL for seeded assets and purged uploaders.
- `deleted_at`: the file stays on disk during the undo window (§5).

### `webhooks`

Admin-configured event receivers (§10.6).

```sql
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
```

- `secret_enc`: HMAC-SHA256 signing secret.
- `headers_json`: the custom headers of every delivery (§10.6 "Request headers"): `[{ name, value }]`, or `[{ name, secret: true }]` for a secret one.
- `secret_headers_enc`: the secret headers' values, one encrypted JSON object by lower-case name (§5.4). NULL without any.
- `event_types_json`: JSON array. NULL = all event types.
- `active`: a hook is created inactive and switched on with `PATCH` once the receiver is ready. Only active hooks receive deliveries.
- `last_status`: NULL until the first delivery.
- `last_error`, `last_error_at`: the reason the last failed delivery failed, and when.
- `failing_since`, `failed_deliveries`: since when the hook is failing, and the deliveries failed since. NULL and 0 while it is not.
- `last_logged_at`: when its failure was last logged, for the daily reminder (§10.6).

### `after_call_requests`

The HTTP request a forward target of kind external, sip or webSocket sends after each of its attempts (§10.6 "After-call requests"). A row holds the request block as `http_requests` holds it, and its delivery health as a webhook's.

```sql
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
```

- `forward_target_id`: the target it belongs to, at most one per target (UNIQUE). A write of the target updates this row in place, and it goes with the target (CASCADE).
- `secret_enc`: HMAC-SHA256 signing secret, always set.
- `recording_download`, `recording_delete`: whether each recording of the call's record carries a link to download it, to delete it.

### `webhook_deliveries`

The outbox of webhooks and after-call requests (§10.6): one row per hook and event, or per after-call request and attempt. A row is deleted once delivered or given up. It names one of the two (CHECK) and goes with it.

```sql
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
CREATE INDEX webhook_deliveries_webhook ON webhook_deliveries (webhook_id);
```

- `body_json`:
  - for a hook, the event as POSTed, the body the signature is computed over;
  - for an after-call request, the call's id and the attempt its request is built from on each delivery attempt, never a token.
- `attempts`: attempts made so far, of three.
- `next_attempt_at`: when the next attempt is due, the end of the current backoff.

### `sip_allowlist`

Source addresses never banned for failed SIP attempts (§5.6).

```sql
CREATE TABLE sip_allowlist (
  id         TEXT    PRIMARY KEY,
  address    TEXT    NOT NULL CHECK (address <> '' AND address NOT GLOB '*[^0-9A-Fa-f.:/]*'),
  label      TEXT,
  created_by TEXT    REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT    NOT NULL,
  deleted_at TEXT,
  UNIQUE (address)
);
```

- `address`: an IP address or a CIDR range, of either family (§11.1).
- `label`: why it is exempt.

### `sip_bans`

A row per ban of a source address on one protocol (§5.6). `api` writes it on `core`'s report.

```sql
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
```

- A ban is active while `lifted_at` is NULL and `expires_at` is NULL or in the future. There is at most one active ban per address and protocol (app-enforced).
- The row is kept after the ban ended as the address's history, which escalates its next ban on that protocol. The daily job deletes it once the ban ended longer ago than `settings.sip_ban_lookback_s`.

Columns:

- `address`: an IPv4 address, or an IPv6 /64 in CIDR form.
- `protocol`: the transport class the ban drops: `udp`, or `tcp` for TCP and TLS.
- `step`: the position in `settings.sip_ban_steps_json` the ban took its length from (§5.6).
- `expires_at`: NULL for a permanent ban, which ends only when lifted.
- `failures`: the failed attempts `core` counted within the window before it reported the address.
- `lifted_by`, `lifted_at`: the admin who ended the ban early (`sipBans.lift`) or whose allowlist entry covered it, and when. NULL for a ban that ran out.

### `backup_targets`

restic backup destinations (§6.5). A target's current state is its latest `backup_runs` row.

```sql
CREATE TABLE backup_targets (
  id          TEXT    PRIMARY KEY,
  kind        TEXT    NOT NULL CHECK (kind IN ('local','ftp','ftps','sftp','s3','webdav')),
  params_json TEXT    NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  secret_enc  BLOB    NOT NULL,
  created_at  TEXT    NOT NULL,
  deleted_at  TEXT
);
```

- `params_json`: endpoint/path/bucket + restic forget policy.
- `secret_enc`: the restic repository password and the backend credentials.

### `backup_runs`

One row per backup run (§6.5), written by `api`. It is the store behind `GET /backups/runs` and the source of the `backup.*` events.

```sql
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
CREATE INDEX backup_runs_target     ON backup_runs (target_id, started_at);
```

`api`'s daily job purges the rows after `recording_retention_days`, except each target's latest `ok` run (§11.6).

- `status`: `running` until the run ends.
- `snapshot_id`: the restic snapshot. Set on `ok`.
- `bytes_added`: restic's `data_added`, what the run uploaded after deduplication. Set on `ok`.
- `bytes_total`: restic's `total_bytes_processed`, the snapshot's full size. Set on `ok`.

### `update_state`

What `api` knows about updates beyond the run's own record (§6.3 "Updates", "Automatic updates"). It is one row (`id = 1`), created by its migration.

```sql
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
```

- `run_started_at`: the start time of the last run `api` started, as its record names it.
- `run_release`: while an automatic run's outcome has not been entered, the release its failure counts on (the version, or on edge the build's commit). Else NULL.
- `auto_failed_version`, `auto_failed_at`, `auto_failure`, `auto_failed_attempts`: the release, time, reason and failed attempts of the last automatic update's failure, until an update succeeds. NULL and 0 together.
- `breaking_version`: the newer breaking release last seen. NULL for none.
- `breaking_announced`: the breaking release the owners were last mailed about.
- `reboot_requested_at`, `reboot_requested_by`: the reboot an owner scheduled for the next maintenance moment and who, until it began (§6.3 "Host control"). NULL for none.
- `reboot_required_since`: since when the host waits for a reboot, as the host job last read it.

### `maintenance_gate`

The maintenance gate's last give-up per work it holds back (§6.4 "Maintenance gate"). A work has a row from the first time the gate gave up on it.

```sql
CREATE TABLE maintenance_gate (
  work                 TEXT    PRIMARY KEY CHECK (work IN ('certSync','autoUpdate','reboot')),
  gave_up_at           TEXT    NOT NULL,
  reason               TEXT    NOT NULL,
  consecutive_give_ups INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_give_ups >= 0)
);
```

- `gave_up_at`, `reason`: when it last gave up, and what kept the system busy, in words.
- `consecutive_give_ups`: the moments given up in a row since the work last went through or stopped being pending. 3 for `autoUpdate` are a failed attempt (§6.3).

### `audit_log`

The audit log, append-only (§5) and deliberately FK-less: the log outlives hard-purged rows.

```sql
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
CREATE INDEX audit_entity          ON audit_log (entity_kind, entity_id, created_at);
CREATE INDEX audit_created         ON audit_log (created_at);
CREATE INDEX audit_actor           ON audit_log (actor_user_id, created_at);
```

- `actor_user_id`: no FK, so §5 erasure can address a purged user's entries.
- `actor_user_name`: captured at write time, so entries stay readable after the actor is gone.
- `channel`: how the call arrived (§10.3 "Operations layer", `Context`). `job` = a background job, e.g. the Ringotel re-registration (§10.4), or the host command resetting an owner's second factors (§5.2), with actor `system`.
- `client_id`, `client_name`: the OAuth client behind the token (§5.2), captured at write time. NULL for UI sessions, undo and jobs.
- `operation`: the operation name (§10.3), e.g. `users.update`. Identical for REST, MCP, undo and UI callers.
- `entity_kind`: `user`, `trunk`, `ringGroup`, …
- `changes_json`: `[{ "field": …, "from": …, "to": … }]`.
- `reverts_id`: on an undo entry, the entry it reverted.
- `undone_at`: set on the reverted entry by `/undo`. Guards against double-undo.

### `calls`

One row per call, the call history (§10.2).

```sql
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
CREATE INDEX calls_started         ON calls (started_at);
CREATE INDEX calls_caller          ON calls (caller_user_id, started_at);
CREATE INDEX calls_callee          ON calls (callee_user_id, started_at);
CREATE INDEX calls_answered_by     ON calls (answered_by_user_id, started_at);
CREATE INDEX calls_parent          ON calls (parent_call_id);
CREATE INDEX calls_ring_group      ON calls (ring_group_id, started_at);
```

- `id`: generated by `core`. It doubles as the per-call correlation id in logs (§7).
- `from_uri`, `to_uri`: the calling and called party as the pipeline sees them (§9.4), one of:
  - an internal extension;
  - the international form for a numeric external number;
  - a provider's verbatim non-numeric string;
  - `anonymous` for a withheld caller.
- `caller_user_id`: the calling user. NULL for inbound from a trunk.
- `callee_user_id`: the targeted user. NULL when the target is a ring group or external.
- `parent_call_id`: the call this leg was transferred out of (§10.1). NULL for the first leg.
- `ring_group_id`: group context ("Group → answered by X", §10.2).
- `status`:

  | Status | Meaning |
  | --- | --- |
  | `answered` | a party answered, or a `hangup` target's announcement played to its end (§10.1 "Announcement and hangup") |
  | `missed` | rang out, or was released 480 without a mailbox |
  | `busy` | 486/600 from every device, or the channel cap on the last matching route |
  | `failed` | no route or every matching route failed (503, §9.4 "Route fallthrough"), incomplete number (484), or a trunk/provider failure |
  | `voicemail` | ended in a mailbox |
  | `blocked` | released at Entry by the blocklist or anonymous-call rejection |
  | `interrupted` | core-crash cleanup (§10.1) |

- `answered_at`: when the call became `answered`; for a `hangup` target, when its announcement ended. An announcement before any other target leaves it NULL (§10.1 "Announcement and hangup").
- `log`: JSON-lines diagnostics per the call's log level (§7), including REST live-call actions with their actor. Written once at call end, capped (`CALL_LOG_MAX_BYTES`), cleared by the retention purge (§11.6).

### `call_qos`

Per-leg RTCP summary, as Asterisk left it on the leg's channel at hangup (§7, level ≥ `qos`). Two things come from the leg's RTCP reports mirrored over HEP instead (§7): a figure the summary left unmeasured, and the row of a leg whose summary never arrived.

```sql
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
```

- `channel_id`: the leg's Asterisk channel. It is part of the key because a transfer adds a further callee leg, so `role` alone would not be unique.
- `role`: the leg's side of the call.
- `jitter_ms`: interarrival jitter, the worse of the leg's own measurement and the peer's receiver report. NULL when neither measured any.
- `loss_pct`: lost packets in percent, the worse of two directions. NULL when neither direction was measured.
  - receive: missed against expected, once any packet was received;
  - send: reported missing by the peer against sent, once the peer sent a receiver report.
- `rtt_ms`: the last round trip measured from an RTCP receiver report. NULL while none arrived.
- `rx_packets`: packets the leg's RTP instance received from the peer (`RTPAUDIOQOS` `rxcount`).
  - 0 on a bridged leg no packet reached.
  - NULL when the summary named no count.
  - NULL for a row from RTCP reports alone, whose peer sender report counts what the peer sent, not what arrived.
- `tx_packets`: packets the leg's RTP instance sent to the peer (`RTPAUDIOQOS` `txcount`). For a row from RTCP reports alone, the count of Asterisk's latest sender report. NULL when neither counted any.

### `voicemails`

Voicemail messages (§11.5). The owning mailbox is exactly one of `mailbox_user_id` and `mailbox_ring_group_id` (CHECK).

```sql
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
CREATE INDEX voicemails_user       ON voicemails (mailbox_user_id, created_at);
CREATE INDEX voicemails_ring_group ON voicemails (mailbox_ring_group_id, created_at);
```

- `caller`: the calling party as the pipeline sees it (§9.4): an internal extension, the international form for a numeric external number, a provider's verbatim non-numeric string, or `anonymous`.
- `filename`: in `media/voicemail/` (§11.6).
- `read`: cross-written by `api` (`PATCH /voicemails`, §3).

### `recordings`

Call recordings, 0..n rows per call: one per recorded participation (§10.2).

```sql
CREATE TABLE recordings (
  id         TEXT    PRIMARY KEY,
  call_id    TEXT    NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  user_id    TEXT    REFERENCES users(id) ON DELETE SET NULL,
  filename   TEXT    NOT NULL UNIQUE,
  duration_s INTEGER NOT NULL,
  created_at TEXT    NOT NULL
);
```

- `user_id`: the recorded participant (the L channel, §10.2).
- `filename`: mixed stereo file, in `media/recordings/` (§11.6).

### `presence_log`

Every presence transition, for the §10.3 point-in-time snapshot endpoint.

```sql
CREATE TABLE presence_log (
  id            TEXT    PRIMARY KEY,
  user_id       TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status        TEXT    NOT NULL CHECK (status IN ('available','busy','offline','dnd')),
  peer          TEXT,
  ring_group_id TEXT    REFERENCES ring_groups(id) ON DELETE SET NULL,
  since         TEXT    NOT NULL
);
CREATE INDEX presence_user         ON presence_log (user_id, since);
```

- `peer`: the counterpart while busy, in the vocabulary of `calls.from_uri`: an extension, an international number, a verbatim string or `anonymous`.
- `ring_group_id`: group context while busy.

## 11.3 Number blocks

A number block is a base with digits after it. Two kinds exist:

| Kind | `digits` | Digits after the base | Shown in the UI |
| --- | --- | --- | --- |
| digits block | set | a fixed count | one `x` per digit, for example `+49 89 12347xx` |
| open-ended block | NULL | any number, including none | `*` |

A block groups the DIDs within it and gives the numbers in it that nobody assigned a fallback. It routes nothing by itself.

### Membership

Individual numbers within a block are ordinary `dids` rows. A DID belongs to a block when its number begins with the block's base and, for a digits block, has the block's digit count. Membership is therefore derived from the number and stored nowhere.

### Inbound resolution

Inbound resolution always picks the most precise match, across all DIDs and blocks and regardless of the delivering trunk (§9.4). The longest matching pattern wins, and an exact `dids` row is more precise than any block base.

| The called number matches | The call goes to |
| --- | --- |
| a `dids` row | that DID |
| a block but no `dids` row | the block's own `fallback_target_id` when set, else the tenant-wide `settings.fallback_target_id` (§11.4) |
| no DID and no block | the tenant-wide fallback |

- An inbound number resolves to a `dids` row or to a fallback, never to an extension. The digits behind a block's base are not read as an extension, so a caller cannot reach a person by guessing a suffix.
- Both fallbacks are forward targets (§11.2 `forward_targets`). A `hangup` with an announcement is the natural choice for mis-dials.
- While the tenant-wide fallback is NULL, a call that would go to it is released with 404.
- Every fallback decision is logged at level `events`.

### Number format

A DID's `number` is what the trunk boundary produces (§9.4), one of:

- the international form, `+` followed by digits, for anything numeric;
- the verbatim called-party string a provider sends, such as an account name.

There is no length cap, since some providers carry numbers beyond E.164's 15 digits. There is no format check beyond non-empty and free of whitespace.

## 11.4 Settings

`settings` is one typed row. Every setting is a column, and the schema enforces its type, range and foreign key (§11.2). The column list is therefore the definitive registry.

`PATCH /settings` accepts these fields under their wire names (§10.3 "Conventions"): `company_name` is `companyName`, `codecs_json` is `codecs`, `sso_client_secret_enc` is `ssoClientSecret`. Exceptions:

- `ext_length`, `ringotel_org_id` and `ringotel_branch_id` are read-only.
- `ringotel_profile_pending`, `ringotel_roster_pending`, `ringotel_registered_at` and `config_propagation_pending` are state rather than settings. They are neither read nor written through `/settings`.

Marks in the tables:

- 🔒 marks an `*_enc` secret, write-only and read as its `<name>Set` (§5.4, §10.3).
- 👑 marks a column only owners may write. Every other column is admin (§10.3).

"Stack `.env`" as a default means the `.env` seed at first boot (§6.3).

### Identity

| Setting | Type | Default | Set by | Meaning | Ref |
| --- | --- | --- | --- | --- | --- |
| `company_name` | text | stack `.env` | admin | Company display name. | §10.3 |
| `main_did_id` | FK → `dids` | the `dids` row seeded from `MAIN_DID` at first boot (§6.3) | admin | The company main number, a live numeric DID. Presented when neither route nor caller sets a number (§9.4). Its DID cannot be soft-deleted (§5.9). | §9.4 |
| `country` | text, ISO 3166-1 alpha-2 | stack `.env` | admin | Seeds `emergency_numbers_json` at first boot and supplies the calling code for number normalization. | §9.4, §10.1 |
| `timezone` | text | NULL | admin | IANA name; the tenant clock for all hour-based features; NULL = stack `TZ`, else UTC. | §6 |
| `language` | `de` \| `en` \| `es` \| `fr` \| `it` \| `pl` \| `ru` | `en` | admin | One of the languages the image ships prompts for (§9.1). It is the language of the Asterisk prompts (§9.1), the authentication pages (§5.2), the mails and their `date` formatting (§10.2) and the Ringotel welcome mail (§10.4). | §10.2 |
| `prompt_voice` | `female` \| `male` | `female` | admin | The voice of the Asterisk prompts (§9.1). | §9.1 |

### Mail relay

| Setting | Type | Default | Set by | Meaning | Ref |
| --- | --- | --- | --- | --- | --- |
| `smtp_host` | text | stack `.env` | owner 👑 | The mail relay's host. NULL = no mail. | §10.2 |
| `smtp_port` | integer, 1–65535 | stack `.env`, `465` | owner 👑 | The mail relay's port. | §10.2 |
| `smtp_security` | `tls` \| `starttls` | stack `.env`, `tls` | owner 👑 | The mail relay's transport security. | §10.2 |
| `smtp_user` | text | stack `.env` | owner 👑 | The mail relay's user. | §10.2 |
| `smtp_password_enc` 🔒 | secret | stack `.env` | owner 👑 | Relay password. A new non-NULL `smtp_host` needs it again while one is stored (§5.4). | §10.2 |
| `mail_from` | text | stack `.env`, NULL without `SMTP_HOST` | owner 👑 | Sender address of all mails. The relay must be authorized to send for its domain. NULL = no mail configured. | §10.2 |
| `smtp_check_interval_s` | integer, 60–86400 | `900` | owner 👑 | Seconds between background checks of the relay. NULL = none besides those at `api` start and after a change of the relay (§10.2 "Relay check"). | §10.2 |

### Numbering and routing

| Setting | Type | Default | Set by | Meaning | Ref |
| --- | --- | --- | --- | --- | --- |
| `ext_length` | integer, at least 2 | stack `.env`, else `3` | read-only through the API, seeded once | Fixed extension length. A change is a renumbering (§12). Stored rather than kept in `.env` so a restore cannot disagree with the extensions. | §11 |
| `emergency_numbers_json` | JSON array of digit strings | country seed at first boot, `["112"]` for a country without one (§6.3) | owner 👑 | Emergency numbers. They always route as external and are never valid extensions. Also pushed into the Ringotel branch profile. | §10.1, §10.4 |
| `feature_codes_json` | JSON object `{ action: dialledPrefix }` | the §9.3 codes | admin | The eleven fixed keys are `pickup`, `dndOn`, `dndOff`, `dndToggle`, `mailbox`, `ownVoicemail`, `deposit`, `addParty`, `clirOn`, `clirOff`, `park`. Every code starts with `*` or `#`, and none is a prefix of another. | §9.3 |
| `fallback_target_id` | FK → `forward_targets` | NULL | admin | Tenant-wide target for block numbers without a `dids` row and for numbers outside every block. Owned by this column. NULL = release with 404. | §11.3 |
| `max_forward_hops` | integer, at least 1 | `3` | admin | The hop limit: how many forwards to a user or ring group, an own DID counted as one, a call may make before the last target's mailbox applies instead, else 480. | §10.1 |

### Call behaviour

| Setting | Type | Default | Set by | Meaning | Ref |
| --- | --- | --- | --- | --- | --- |
| `codecs_json` | ordered JSON array of codec names | `["opus","g722","alaw"]` | admin | Offered to devices and to trunks without their own list. Values are limited to the codecs the image ships (§9.1). | §9.4 |
| `clir` | 0 or 1 | `0` | admin | Tenant default for withholding the caller number. Overridden per trunk, per user and per call. | §9.4 |
| `reject_anonymous` | 0 or 1 | `0` | admin | Tenant default for refusing callers who withhold their number. Overridden per user. | §10.1 |
| `hold_moh_audio_id` | FK → `audio_assets` (kind `moh`) | NULL | admin | Music for parties put on hold. NULL = the static default class. | §10.2 |
| `voicemail_max_s` | integer, 1–86400 | `180` | admin | Maximum length of one voicemail recording in seconds. | §10.2 |
| `parking_timeout_s` | integer, 1–86400 | `300` | admin | Seconds a parked call waits before ringing the parker back. Five minutes covers the walk to a colleague's desk that parking exists for. | §10.2 |

### Diagnostics and retention

| Setting | Type | Default | Set by | Meaning | Ref |
| --- | --- | --- | --- | --- | --- |
| `call_log_level` | `none` \| `events` \| `qos` \| `sip` | `events` | admin | Tenant diagnostics default. `sip` is rejected while `HEP_ENABLED=false`. | §7 |
| `recording_retention_days` | integer, 1–36500 | `90` | admin | Purge age for recordings, `calls.log`, `call_qos`, `presence_log` and `backup_runs`. NULL = kept forever. | §11.6 |
| `soft_delete_retention_days` | integer, 1–36500 | `30` | admin | Days a soft-deleted row and its files survive before the hard purge. Bounds the undo of deletions. NULL = kept forever. | §5 |
| `audit_retention_days` | integer, 30–36500 | NULL | owner 👑 | Purge age for audit entries. NULL = kept forever. The floor of 30 keeps even an owner from erasing the trail of a recent change. | §5 |

When `audit_retention_days` is set, `soft_delete_retention_days` is at most that value, and so not NULL. `PATCH /settings` refuses a pair that breaks this with 422.

*Why:* the undo reverts the deletion's audit entry.

### SIP bans

A protocol here is UDP, or TCP and TLS together.

| Setting | Type | Default | Set by | Meaning | Ref |
| --- | --- | --- | --- | --- | --- |
| `sip_ban_failures` | integer, at least 1 | `10` | admin | Failed SIP attempts from one source address over one protocol within `sip_ban_window_s` that ban it on that protocol. | §5.6 |
| `sip_ban_window_s` | integer, 1–3153600000 (100 years) | `3600` | admin | Seconds over which `core` counts an address's failed attempts per protocol. | §5.6 |
| `sip_ban_success_exempt_s` | integer, 0–3153600000 | `86400` | admin | Seconds after a successful authentication during which its address is never banned on its protocol. 0 = no exemption. | §5.6 |
| `sip_ban_lookback_s` | integer, 1–3153600000 | `2592000` (30 days) | admin | Seconds after a ban ended within which the address's next ban on its protocol takes the next step, and after which the ended ban's row is deleted. | §5.6 |
| `sip_ban_steps_json` | JSON array of ban lengths in seconds | `[86400,31536000,null]`: a day, a year, permanent | admin | The n-th consecutive ban of an address takes the n-th length. A change applies to a new ban only. | §5.6 |

`PATCH /settings` refuses with 422 a `sip_ban_steps_json` that breaks one of these rules:

- Each length is at least 60 and at most 3153600000 (100 years).
- Each length is longer than the one before.
- `null` stands for permanent and is allowed only as the last.

`[]` switches banning off. A one-step list is how escalation is switched off.

### Operations

| Setting | Type | Default | Set by | Meaning | Ref |
| --- | --- | --- | --- | --- | --- |
| `backup_cron` | text | `0 3 * * *` | admin | cron expression of the restic backup job. | §6.5 |
| `tls_reload_hour` | integer, `0`–`23` | NULL | admin | Hour for certificate swaps when the tenant schedule offers no closed period (priority chain in §6.4). | §6.4 |
| `auto_update` | 0 or 1 | `1`, seeded at first boot | owner 👑 | 1 = install newer non-breaking releases on their own, after a backup, through the maintenance gate. | §6.3 |
| `host_updates` | 0 or 1 | NULL | owner 👑 | 1 = the host's unattended upgrades, the system's packages and Docker's, at 04:00 host time. With `HOST_CONTROL` only; the host agent applies it to the host. NULL until the host's state was first read. | §6.3 "Host control" |
| `auto_reboot` | 0 or 1 | `1`, seeded at first boot | owner 👑 | 1 = reboot the host through the maintenance gate once it waits for a reboot. With `HOST_CONTROL` only. | §6.3 "Host control" |
| `mfa_required_for_all` | 0 or 1 | `0` | owner 👑 | 1 = every user passes a second factor at a password login, not only owners and admins (§5.2). | §5 |
| `config_propagation_pending` | 0 or 1 | `0` | state, set and cleared by `api` | 1 while a config propagation failed and none has succeeded since (§3.1 "Config propagation"). Shown by `/healthz`, never part of `/settings`. | §3.1 |

### Single sign-on

| Setting | Type | Default | Set by | Meaning | Ref |
| --- | --- | --- | --- | --- | --- |
| `sso_provider` | `microsoft` \| `google` \| `oidc` | NULL | owner 👑 | The login provider. NULL = local passwords only. | §5 |
| `sso_label` | text | NULL | owner 👑 | Login-button text for `oidc`, required for it (CHECK). The presets bring their own. | §5 |
| `sso_issuer` | text | NULL | owner 👑 | Upstream OIDC configuration: the issuer. Preset for `microsoft` and `google`, required for `oidc` (CHECK). | §5 |
| `sso_client_id` | text | NULL | owner 👑 | Upstream OIDC configuration: the client id. Required whenever a provider is set (CHECK). | §5 |
| `sso_allowed_domain` | text | NULL | owner 👑 | Upstream OIDC configuration: the allowed domain. | §5 |
| `sso_tenant_id` | text | NULL | owner 👑 | The customer's Entra tenant id, required for `microsoft` (CHECK). It is the authority the preset discovers against, so tokens from any other tenant fail issuer validation (§5.2). | §5 |
| `sso_client_secret_enc` 🔒 | secret | NULL | owner 👑 | Upstream OIDC client secret. A new issuer it is sent to, `sso_issuer` for `oidc` or another provider, needs it again while one is stored (§5.4). | §5 |

### Ringotel provisioning

| Setting | Type | Default | Set by | Meaning | Ref |
| --- | --- | --- | --- | --- | --- |
| `ringotel_org_id`, `ringotel_branch_id` | text | NULL | read-only through `PATCH`, written by the setup or adopt operation (§10.3) | Ringotel provisioning object ids. | §10.4 |
| `ringotel_max_regs` | integer, at least 1 | `3` | owner 👑 | Registrations per Ringotel user. Written into the branch profile and rendered as `max_contacts` on every `ringotel` endpoint. Ringotel setup and adoption set it to the package's while it is at its default. | §10.4 |
| `ringotel_api_token_enc` 🔒 | secret | NULL | owner 👑 | Ringotel Admin API bearer token. | §10.4 |
| `ringotel_profile_pending` | 0 or 1 | `0` | state | 1 while a tenant profile change is stored but Ringotel has not taken it. | §10.4 |
| `ringotel_roster_pending` | 0 or 1 | `0` | state | 1 while a roster change is stored but Ringotel has not taken it. | §10.4 "Colleague presence" |
| `ringotel_registered_at` | timestamp | NULL | state | When the Ringotel apps last registered against this stack: the last re-registration after an Asterisk restart, setup or adoption. An Asterisk that started before it needs no re-registration. Never part of `/settings`. | §10.4 "After a restart" |

The two pending flags are shown by `GET /system/info` and `/healthz` and are never part of `/settings`:

| Flag | Set by | Cleared by |
| --- | --- | --- |
| `ringotel_profile_pending` | `PATCH /settings` | only a push whose branch and organization Ringotel both took, and setup and adoption, which write both (§10.4 "Tenant profile push") |
| `ringotel_roster_pending` | every write that pushes the roster | a roster push Ringotel took, setup and adoption (§10.4 "Colleague presence") |

## 11.5 Voicemail model

Mailboxes belong to users and to ring groups:

| Owner | Mailbox | Role |
| --- | --- | --- |
| user | one personal mailbox (`users.mailbox_enabled`) | the target of DND and no-answer forwarding |
| ring group | one mailbox, off by default (`ring_groups.mailbox_enabled`) | enabled, the implicit fallback of the group's `unanswered` condition (§10.1) |

*Why off by default:* most groups are answered by people, and a message left with "sales" belongs to nobody in particular.

Each mailbox has:

- its own greeting, through `mailbox_audio_id` in `audio_assets`;
- its own message limit, `mailbox_max_messages`: 100 by default, any positive count, NULL for no limit. A deposit into a mailbox that holds that many voicemails takes no message (§10.2 "Voicemail").

A voicemail belongs to exactly one mailbox, through `voicemails.mailbox_user_id` or `mailbox_ring_group_id`. MWI and the voicemail e-mail go to the user, or to all members of the ring group.

DIDs and OOO rules deliver into a mailbox through a forward target of kind mailbox (§11.2 `forward_targets`). Such a target deposits regardless of `mailbox_enabled`, which governs only the implicit defaults of §10.1.

## 11.6 Media & file storage

One named volume, `media/`, is shared between `asterisk`, `core` and `api`:

| Directory | Holds | Access |
| --- | --- | --- |
| `media/prompts/` | transcoded greetings, hold music and voicemail greetings | `api` writes, `core` writes phone-recorded greetings, Asterisk reads |
| `media/voicemail/` | voicemail recordings | Asterisk writes them via ARI record, `api` reads and serves them |
| `media/recordings/` | raw per-leg call recordings and the mixed stereo output | |

### Retention

Voicemails are kept until the user deletes them. A full mailbox takes no new one (§11.5).

Two daily jobs purge the following after `settings.recording_retention_days` (default 90; NULL keeps recordings and everything purged with them):

| Purged | By | Except |
| --- | --- | --- |
| recordings | `core`'s daily job | |
| `calls.log` content | `core`'s daily job | |
| `call_qos` rows | `core`'s daily job | |
| `presence_log` rows | `core`'s daily job | each user's latest row before the cutoff, which is still their state from then on |
| `backup_runs` rows | `api`'s daily job (§5.9) | each target's latest successful run, whose age `/metrics` reports however old it is (§7) |

Orphaned files: a file in `recordings/` or `prompts/` that no `recordings` or `audio_assets` row names is deleted once it is a day old. Its row was never written, or went before the file did. `core`'s daily job deletes them in `recordings/`, `api`'s in `prompts/`.

Call recording is off by default. An admin enables it per user, per ring group or per external, SIP or WebSocket forward target (§10.2 "Recording semantics").

Recordings and voicemails are personal data under GDPR. The operator is responsible for consent and announcement, as documented in the admin guide.

### Media storage limit

`MEDIA_STORAGE_MAX` in `.env` (§6.3 "Environment") bounds the whole media volume, so that on a host running several stacks one tenant cannot fill the disk.

- Its value is a positive number of bytes with an optional `K`, `M`, `G` or `T` (powers of 1024), e.g. `20G`. Empty, the default, is no limit.
- The host operator sets it; no operation changes it.

**Usage** is the space the files under `media/` take on disk. Each file and directory is counted by the blocks allocated to it rather than its length, since a small file takes a whole block. It is measured by walking the directory:

- `api` measures it:
  - at each of an upload's two checks (§10.2 "Greetings and audio");
  - with `/metrics` (§7);
  - with the health check `media:storage` (§10.3 "Health"), which warns while the volume is at or over the limit.
- `core` measures it before starting a call recording, taking a voicemail message or recording a greeting by phone. It uses a walk at most 10 seconds old, since calls start far more often than uploads.

**At or over the limit** the stack takes no new data (§10.2 "Voicemail", "Mailbox access", "Call recording"):

- uploads answer 507;
- no new call recording starts;
- no voicemail message is taken;
- no greeting is recorded by phone.

A recording, message or greeting in progress finishes, so the volume can pass the limit by what those hold.

**Freeing space.** Deleting voicemails or recordings frees their space at once. Deleted uploaded audio is only soft-deleted and keeps its files until `api`'s daily purge, once `settings.soft_delete_retention_days` has passed (§5.9).

### Audio formats

- Masters are stored as uploaded.
- Playback uses 16-bit 8 kHz or 16 kHz WAV for Asterisk, and Opus or MP3 for downloads through `api`.
