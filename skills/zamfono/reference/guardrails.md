# Guardrails

Zamfono is built so that a mistake, human or assistant, is cheap to make right. This is what
enforces that.

## Every write is audited

Every operation that changes configuration, destroys data or reveals a secret writes an `audit_log`
entry: who did it, on which channel (`rest`, `mcp`, `ui`, `undo`, `job`), what changed, field by
field. `audit.list` (`GET /api/v1/audit`) lists it, filterable by entity, actor, channel, operation
and time range (`from`, `to`; a time without an offset is the tenant's local time). Secret values
(passwords, API tokens, `*_enc` settings) are masked in the diff.

## Most changes are undoable

`audit.undo` (`POST /api/v1/audit/{id}/undo`) reverts one entry by writing its recorded values back.
It is refused, naming the conflicting row, when a later live change to the same entity exists, when
the change would recreate a duplicate (a reused extension, e-mail or DID number), when a revived row
would point at a row deleted since (undo that deletion first), or when the entry itself is not
undoable — a secret-bearing change, a one-shot action such as a manual backup run or a sent e-mail,
creating or revoking a personal access token, or a hard delete whose file is already gone. Only an
owner undoes the deletion of an admin or an owner, or an owner's creation; an admin gets 403, as an
undo obeys the role rules of the call it replays. The entries of the six operations that record what
an effect outside Zamfono answered (`ringotel.push`, `ringotel.profile`, `ringotel.roster`,
`ringotel.rereg`, `system.autoUpdate`, `system.maintenanceGate`) are never undoable and never block
an undo. See the `undo` recipe for the full walk-through.

## Deletes are soft, then confirmed, then purged

`DELETE` on a config entity sets `deletedAt` rather than removing the row; the row stays reachable
for undo until `settings.softDeleteRetentionDays` passes. Every `DELETE`, plus `users.erase`,
`devices.rotate` and `devices.resendActivation`, additionally requires an explicit confirmation: the first call without
`confirm: true` answers 409 with the question to ask a human ("Delete Anna Huber (extension
101)? …"); the retry with `confirm: true` performs it. Over MCP, a capable client (Claude Code)
asks this through elicitation instead of a second tool call; a client that lacks it, or declines,
falls back to the same two-call REST contract, at which point the client's own permission prompt
for a destructive tool is the human gate. An assistant does not see the question its client
showed: a result that ran on the person's answer says so in a text block of its own, `The person
confirmed this in the client's confirmation dialog before it ran.`, so a success without a second
call is a confirmation given, not one skipped.

A soft delete is itself refused, listing the blocking references, while another live row still
points at it — a DID targeting the user, another group's fallback, the tenant main number. Retarget
those first, or promote another owner; there is always at least one live `owner` with a password,
who cannot be demoted or soft-deleted.

## Role checks are the same everywhere

Every operation enforces its own `minRole` (`owner` > `admin` > `user`) once, so REST, MCP, undo and
the tenant UI share one answer for who may do what. A `user` reads and edits only their own scope —
their voicemails, their history, their devices, a handful of self-service settings (`clir`,
`rejectAnonymous`, `ringTimeoutS`, `notifyMissedCalls`, `findMe`, their own OOO and hours, their own
call forwarding, their own voicemail greeting). Of the calls in progress (`calls.list` with
`live: true`, the `call.state` events) a `user` sees one they placed, were called on or answered, or
that one of their phones rings or is connected in right now, and ends, transfers, holds or adds to
(`calls.hangup`, `calls.transfer`, `calls.consult`, `calls.hold`, `calls.addParty`) only one they
placed, while their own phone is in it, or are connected in (`call-control`), as they park one
(`calls.park`); every user sees the parked calls (`parking.list`), which only an admin ends.
Recordings are `admin`/`owner` only, including of a user's own calls.

A `sip`, `webSocket`, `decision`, `httpRequest` or `extension` target, and an `external` one
with `"record": true`, a template in its number or an `afterCall` request, is admin-only
everywhere, as a fallback too: a user's own forwarding, OOO rule or hours that names a new one
anywhere in its fallback chain is refused with 403. A user may give their own forward to an
external number a `ringTimeoutS` and a `fallback` of any other kind.

Where an admin set such a target in a user's own forwarding, OOO rules or hours, the user reads
it with `users.getForwarding` (`GET /api/v1/users/{id}/forwarding`), `ooo.list` or `hours.get` as
a marker, such as `{ "managed": true, "kind": "webSocket" }`, never its URL, token, trunk or
headers; an admin reads it in full. Acting as the user, read the rules, edit them and send them back with the
marker in place. `users.setForwarding` (`PUT /api/v1/users/{id}/forwarding`) replaces the rules as
a whole: it keeps the admin's target where the marker comes back unchanged under the same
condition, refuses the marker under another condition with 422, and removes the rule when it is
left out. `ooo.update` and `hours.set` keep the target the same way when the marker comes back in
the same rule or schedule, and so does an `ooo.update` that leaves `target` out. Sending the
admin's target in full instead, rebuilt from its fields or changed, is refused with 422, naming
the marker to send.

## Secrets stay out of the chat

A password or API key is never typed into a chat with an assistant. Over MCP, `zamfono.secret`
with a `label`, such as `Ringotel Admin API token`, opens a page on the stack where the person
enters it, and answers with a reference, `zsr_…`, `entered`, whether the person has saved the
value, and, until they have, the page's link. A client that offers URL-mode elicitation shows the
person the link itself, and the result then says the person was shown the page, so it needs no
handing on unless no value was saved. Once the person has saved the value, pass
the reference in place of the value in the secret field it is for: `ringotelApiToken`,
`smtpPassword`, `ssoClientSecret`, a trunk's `password`, a backup target's `secret`, the `secret`
of a webhook, an HTTP request or an after-call request, or the `value` of a header marked
`secret`. A reference anywhere else is refused, since its value would show in a reply; one whose
value is not saved yet is refused with 409, so ask the person first. It works for the user and
client that asked for it, by one successful call, and for ten minutes; after that, or once the
call succeeded, call `zamfono.secret` again.

## Rate limits protect logins, not the API

Login, token, password-reset and client-registration endpoints carry per-account and
per-address limits; the rest of the API is not throttled beyond that. An account under repeated
failed logins locks for 15 minutes, without revealing whether the account exists.
