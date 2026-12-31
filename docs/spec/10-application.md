# 10. Node.js Application

The application is a monorepo with two application packages, a shared library and the `db` package. They are npm workspaces of the root, which one install and one lockfile cover.

It runs as two long-running processes and a one-shot migration container:

- `core` and `api` run for the life of the stack.
- `migrate` is a third container that runs to completion before them.

```
packages/
├── core/                # container 1: ARI call handling
│   └── src/
│       ├── main.ts      # boot: env, openDb, ARI and AMI connect, internal server; stops on SIGTERM
│       ├── ari/         # thin ARI client (WebSocket events + REST)
│       ├── ami/         # AMI client: outbound registration state (§9.4), security events (§5.6)
│       ├── routing/     # pure decision functions; no ARI, no database
│       ├── calls/       # the Call aggregate and the ARI-driven flows
│       ├── presence.ts  # registrations + call state → device state (BLF), presence_log, events
│       ├── cdr.ts       # call history writer
│       ├── hep.ts       # HEP listener (§7); off when HEP_ENABLED=false
│       ├── callLog.ts   # capped per-call log buffer (§7)
│       ├── sweep.ts     # emits OOO and opening-hours transitions as they happen (§10.2)
│       ├── sipBan/      # failed SIP attempts per source address and protocol (§5.6)
│       ├── internal/    # internal HTTP+WS server for `api` (actions, state, events, reload)
│       └── testing/     # test doubles, outside the build
├── api/                 # container 2: SvelteKit (adapter-node) — operations, REST, OAuth, MCP, /events
│   ├── static/              # the logo and favicons, served as they are (§10.3 "Icons")
│   └── src/
│       ├── server.ts            # entry; stops on SIGTERM
│       ├── hooks.server.ts      # init, token → actor resolution, rate limits (§5)
│       ├── lib/server/          # `#lib/server`: everything the browser must never receive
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
│       │   └── jobs/            # background jobs (§5.9, §6.4, §6.5, §10.4)
│       ├── lib/i18n/            # the authentication pages' dictionaries (§5.2), which their browser code shares
│       └── routes/
│           ├── api/v1/[...path]/+server.ts   # REST catch-all → lib/server/rest.ts
│           ├── oauth/, .well-known/          # authorization server + login/consent page (§5)
│           ├── mcp/+server.ts                # Streamable HTTP endpoint (§10.5)
│           └── internal/mail, healthz, readyz, metrics
└── shared/              # what `core` and `api` share
db/                      # container 3, one-shot: the migrate entry point and migrations (§6.3 "Migrations")
├── migrate.ts           # applies migrations/ to the file DB_FILE names
├── config.ts            # kysely-ctl's, for creating a migration
└── migrations/
```

Details of single entries, in `core`:

- `routing/` decides schedules, entry, the user step, ring groups, menus, dialed strings and trunks.
- `calls/` holds these flows: pipeline, inbound, outbound, ring groups, menus, voicemail, features, recording, actions, transfers and resync.
- `hep.ts` listens for the SIP messages and RTCP reports Asterisk mirrors.
- `sipBan/` holds the count of failed attempts, its exemptions and the reports to `api`.
- `testing/` holds the in-process ARI and AMI fakes (`ari/`, `ami/`) and test rigs.

In `api`:

- `server.ts` sets up the http server, CORS of the public endpoints (§10.3), the SvelteKit handler and the `/events` WebSocket.
- `hooks.server.ts` runs the first-boot seed and every background job at init (`lib/server/jobs/background.ts`).
- SvelteKit refuses to bundle `lib/server/` for the browser.
- `jobs/` holds purge, retention, backups, certificate sync, key rotation and Ringotel re-registration.

Elsewhere:

- `shared/` holds:
  - the db access (Kysely + better-sqlite3) and the generated row types;
  - the wire contracts;
  - the time and opening-hours math;
  - the background jobs' repeat schedule;
  - the MWI mailbox keys;
  - the Asterisk object names `api` renders and `core` addresses.
- The image of `db/` is `images/migrate/Dockerfile`.

## 10.1 Core (ARI) — call handling model

### Boot and restart

On boot the core connects to the ARI WebSocket, registers the Stasis application `zamfono` and resyncs its state.

After a crash, live calls keep their media flowing in their Asterisk bridges. An orderly stop ends them first (§3.1 "Independence"). The restarted core adopts the orphaned channels only for cleanup:

- It marks their `calls` rows `interrupted`.
- It hangs up the bridges when a party leaves.
- It hangs up:
  - parked calls whose parker it no longer knows;
  - the bridges holding a voice bot's media leg (§9.4 "WebSocket targets");
  - every channel in no bridge: a held party, a menu caller, a voicemail depositor.
- It turns every ring-group and parking-slot lamp to `NOT_INUSE`.
- It deletes voicemail files without a `voicemails` row.

The ARI connection can also reopen under a running core, because Asterisk restarted or because only the WebSocket dropped. The core then does the following:

- It ends each channel of its calls, parking slots and trunks that Asterisk no longer holds, as if the channel's `ChannelDestroyed` had arrived.
- It ends a call left with none of its channels as `interrupted`.
- Behind an Asterisk that started anew, it also turns the lamps to `NOT_INUSE` as at boot.

Live state is not reconstructed, so transfer and recording control for those calls is lost. That is accepted for the MVP.

### Call aggregate

Every call is a Call aggregate in memory: caller channel, callee channels, bridge, timers, routing cursor. SQLite holds only durable outcomes (history, voicemail, recordings, presence transitions), never live state.

Timers, the hop counter and busy handling live entirely in the core.

### Routing pipeline

Every call that targets a user or a ring group runs the same pipeline. It makes no difference whether the call arrives inbound from a trunk, comes internally from a colleague, or re-enters through a forward.

The steps, each described under its name below:

1. **Entry**
2. **Out of office**
3. **Opening hours**
4. **Target user**
5. **Target ring group**
6. **Target menu**
7. **Forward targets**, with its parts "Announcement and hangup", "Fallback and ring timeout", "Decisions", "Conditions", "Templates", "HTTP requests" and "Loops"

#### Entry

**Step 1.** Resolve the target and screen the caller.

**Blocklist.** A caller on the tenant blocklist is released with 603 and recorded as `blocked` in the history. An entry of the blocklist (`blocked_numbers`, §11.2) is a number or every number under a prefix.

**Target of an internal call.** The dialed extension is the target.

**Target of an inbound call.** The DID resolves to its forward target (`dids.target_id`). A number without a `dids` row resolves to the block or tenant fallback (§11.3). Forward targets (step 7) applies the result:

| Kind of the target | Outcome |
| --- | --- |
| user or ring group | enters the pipeline without counting a hop |
| menu | plays |
| mailbox or `hangup` | ends the pipeline |
| external number or SIP target | dials out |
| WebSocket target | hands the call to its bot |
| decision or `extension` target | leads to one of the above |
| HTTP request | leads to one of the above too, but a user or ring group behind it counts a hop, and an external number, SIP target or WebSocket target behind it is no forward hop of the called number (step 7 "HTTP requests") |

**Withheld number.** A withheld caller number is then checked:

- for a target user, against the user's `reject_anonymous` (NULL = `settings.reject_anonymous`);
- for a ring group or menu target, against the tenant default.

A rejected caller goes to the target's mailbox when it has one enabled, else is released with 603.

**Forwards.** A forward to a user or ring group re-enters here with the hop counter increased (step 7).

#### Out of office

**Step 2.** Take the in-effect `ooo_rules` row for the target (user, ring-group or menu scope), else the tenant-wide one. If one exists, apply its forward target (§11 `forward_targets`) and end. This is a forward hop of reason `away` (§9.4 "Forwarded calls").

This step runs for internal calls too. An OOO rule states that the person or group is absent, and a colleague reaches their mailbox like any other caller.

Each scope's OOO rule and opening hours, the tenant's included, are evaluated at most once per call. A rule whose target leads back into its own scope is therefore not applied twice.

#### Opening hours

**Step 3.** This step applies to inbound calls only, forwarded ones included. Internal calls skip it, forwarded or not, since hours describe when the company is reachable from outside.

Take the target's `opening_hours` schedule, else the tenant-wide one. If the tenant clock (`settings.timezone`) falls outside every open interval, apply the schedule's closed target and end. This is a forward hop of reason `time_of_day`.

#### Target user

**Step 4.** Check these conditions in this order:

| Condition | Outcome |
| --- | --- |
| the user has an `unconditional` rule | apply its target, end |
| the user is on DND | apply the `dnd` rule |
| no registered device and no find-me entry | apply the `offline` rule |
| otherwise | ring |

**Ringing.** The core rings all registered devices in parallel. A user already in a call is still rung on their other devices, as call waiting.

**Find-me legs** (`users.find_me_json`) ring alongside:

- Each entry is an outbound leg to an external number through the normal outbound resolution.
- The leg starts `delayS` seconds after ringing begins. Delay 0 rings with the devices, and later delays stage the search.
- An entry that is one of the tenant's own DIDs is refused with 422 when the list is saved, and the error says to add the user behind it instead. Such an entry is never rung.
- The external party who answers hears a short prompt and presses `1` to accept. A leg not accepted within 5 s is dropped, which keeps a mobile carrier's mailbox from taking the call.
- Find-me applies to direct calls only. A ring group rings a member's devices.

**Result of the ringing.**

| What happens | Outcome |
| --- | --- |
| a leg's answer is accepted | the first accepted answer wins |
| every device answers 486 or 600 | apply the `busy` rule |
| nobody answers within `users.ring_timeout_s`, counted from the start | apply the `noAnswer` rule |
| every leg has ended without an answer before that timeout | apply the `noAnswer` rule |

**Answered elsewhere.** When a leg wins, every other leg is hung up as answered elsewhere. Its CANCEL carries RFC 3326's `Reason: SIP;cause=200;text="Call completed elsewhere"`, so the phone logs no missed call. The same applies to every still-ringing leg of a ring group's win and of a pickup.

**Rules and their defaults.** Every rule applied is a forward hop of its condition (§9.4 "Forwarded calls"). An absent rule resolves to an implicit default: the user's own mailbox when `mailbox_enabled`, otherwise a rejection.

| Absent rule | Default with `mailbox_enabled` | Default without |
| --- | --- | --- |
| `dnd` | the user's own mailbox | 486 busy |
| `busy` | the user's own mailbox | 486 busy |
| `noAnswer` | the user's own mailbox | 480 temporarily unavailable |
| `offline` | the `noAnswer` rule if there is one, else the user's own mailbox | the `noAnswer` rule if there is one, else 480 temporarily unavailable |

#### Target ring group

**Step 5.** Expand the members: users and user groups, nested user groups flattened and deduplicated. Then decide who is ringable.

**Skipped members.**

- Members who are DND, offline or under an in-effect OOO rule are skipped.
- Members already in a call are skipped while the group's `skip_busy` is set (the default). With it cleared they are rung on their other devices as call waiting, and skipped if no other device of theirs is registered.

**A member's `unconditional` forward** is followed or skips the member, by its target:

| Target of the member's forward | Outcome |
| --- | --- |
| an external number | rung as the member's leg |
| a SIP target | rung as the member's leg, over its trunk as step 7 dials it |
| a user with a registered device | rung as the member's leg |
| a user with no registered device | rings nothing |
| a decision or an `extension` target | resolved, member by member, to the target it picks or leads to (step 7 "Decisions", "Templates") |
| a decision met again, or a template that renders no usable value | the member is skipped, as one past the hop limit is |
| a mailbox, a menu, a ring group, a WebSocket target, an HTTP request or `hangup` | the member is skipped |

*Why:* this way a group never drops its caller into one member's voicemail or hands it to a bot.

A followed forward's leg follows these rules:

- It carries the member's forward as its last hop (§9.4 "Forwarded calls").
- It rings for the target's ring timeout at most.
- A leg that does not work drops out without its fallback (step 7).
- The forward's announcement (step 7) is not played.

**No ringable member.** If no member is ringable, the `unavailable` rule fires immediately without ringing. Absent that rule, the `unanswered` rule fires.

**Ringing.** Otherwise the group greeting plays to the caller, if configured, and the strategy runs:

| Strategy | Ringing |
| --- | --- |
| `simultaneous` | rings everyone for `ring_timeout_s` |
| `sequential` | rings one member at a time for `ring_timeout_s` each, capped by `ring_total_s` |
| `random` | as `sequential`, over a shuffled order |

**Declines.**

- With `allow_reject` (the default), a member's SIP decline stops ringing all their devices. `sequential` moves on. If everyone declined, the fallback fires early.
- With `allow_reject` cleared, a decline is ignored and the member keeps ringing until the timeout. This is for groups where nobody may opt out of a call.
- `calls.decline` (§10.3) declines a user's own ringing legs as their phones' SIP 603 would, here and in step 4 alike.

**Fallback.** The fallback is the group's `unanswered` forward rule, of any target kind. It is a forward hop like a user's rule. Absent that rule, the implicit default mirrors the user's: the group's own mailbox when `mailbox_enabled`, otherwise 480 temporarily unavailable.

#### Target menu

**Step 6.** Play the menu's greeting and collect DTMF.

**Collecting keys.** Keys are collected while the string typed so far is a prefix of a longer mapped string. The string resolves:

- as soon as it matches a mapping that no longer string extends, so a single-digit menu never waits; or
- when 2 s pass without a further key.

**Applying the string.**

| Typed | Outcome |
| --- | --- |
| a mapped string | applies its forward target (step 7), without counting a hop |
| an unmatched string that is a live user, ring-group, decision or menu extension, with the menu's `allow_extension_dialing` set | routes to that extension; parking slots are excluded |
| any other unmatched string, or silence for `menus.timeout_s` | plays the language default prompt, then the greeting again |

After `menus.max_attempts` the menu's `fallback_target_id` applies.

**Back through a decision.** A matched string, or one routed to an extension, clears the decisions met so far (step 7 "Loops"). A caller can therefore navigate back through a decision by key press without bound.

**Menus without a key in between.** Menus reached without a key in between, through fallbacks or through OOO and closed targets that are menus, count toward the same attempts limit. Two menus falling back to each other therefore end in a hangup with a trace line.

Nothing about a menu is recorded. The routing trace lists the path pressed.

#### Forward targets

**Step 7.** Some targets are resolved before anything is applied:

- A decision target is resolved to the target its conditions pick. That target is then applied as if the rule had named it ("Decisions" below).
- An `extension` target is resolved likewise, to the target its extension leads to ("Templates" below).
- A target's templated fields are rendered for the call ("Templates" below).

The target is then applied by its kind:

| Kind | What happens | Counts a hop |
| --- | --- | --- |
| user, ring group | re-enters at Entry | yes |
| menu | re-enters at Entry | no |
| external number | dialed through `outbound_routes` (§9.4); does not re-enter | no |
| external number that is one of the tenant's own DIDs | its DID's target is entered instead ("Own DIDs" below) | yes, whatever that target's kind |
| SIP target | dialed over its own trunk, bypassing `outbound_routes` (§9.4 "SIP targets"); does not re-enter | no |
| WebSocket target | hands the call to its bot (§9.4 "WebSocket targets"); does not re-enter | no |
| HTTP request | sends its request and applies the request's target or its error target ("HTTP requests" below) | no |
| mailbox, `hangup` | ends the pipeline | — |

Where a user or ring group is reached in one of these ways, it counts no hop:

- as a DID's own target on an inbound or a dialled call, or as a block's or the tenant's fallback on an inbound call (step 1), since that is the call's first hop;
- by a menu's matched string, or an extension typed in the menu (step 6).

Behind an HTTP request it counts a hop there too ("HTTP requests" below).

A menu's fallback counts by its kind, as in the table.

**Whose call it is.** An external number is dialed as the forwarding user's call, or without a caller when a DID, menu, ring group or tenant rule forwards. A SIP target is dialed under the same caller rule.

**Own DIDs.** An external number that is one of the tenant's own DIDs never leaves through a trunk ("Outbound" step 5). Elsewhere:

- A ring-group member's forward to one is followed to that DID's target (step 5). DIDs forwarding to each other are followed to the last one's target, each a hop. A member whose chain passes the hop limit is not rung.
- A find-me entry naming one is never rung (step 4).

**Forward hops.** Some targets are applied as a forward hop, which is recorded for the forwarded leg's `Diversion` (§9.4 "Forwarded calls"). It is separate from the hop counter. Where a decision or an `extension` target stands in between, the kind it resolves to decides:

| Whose target | Forward hop |
| --- | --- |
| an OOO rule's | yes |
| a closed schedule's | yes |
| a user's rule's | yes |
| a group's rule's | yes |
| a DID's, block's or tenant fallback's own, when it is an external number, a SIP target or a WebSocket target | yes |
| a DID's, block's or tenant fallback's own, of any other kind | no |
| a menu's option or fallback | no |

**Hop limit.** Past `settings.max_forward_hops` hops (§11.4, 3 unless set) the call goes to the last target's mailbox, or is released with 480 if it has none. This bounds every loop through a user, a ring group or an own DID, a fallback's included. A loop through decisions alone is bounded as "Loops" below has it.

##### Announcement and hangup

A target of any kind may name an announcement, an audio asset of kind `announcement`.

**When it plays.** The announcement plays to the caller as the target is applied. That is once the hop limit let the call through, and before anything the target itself does or checks.

- The caller is answered first, since the core sends the caller no early media for it.
- The call goes on to the target once the audio has played to its end. It ends there when the caller hangs up meanwhile.
- A fallback's announcement plays when the call falls back to it.
- An own DID's target's announcement plays when the call enters that target.

**What the answer means.** The answer is the caller's leg's alone. It is nobody's participation, and it sets no `answered_at` unless the target is `hangup` (below). The target decides how the call ends. A target that then refuses the call hangs up a caller already answered.

**When it does not play.** No announcement plays for:

- a ring-group member's followed forward (step 5);
- a three-way call's added leg (§10.2 "Three-way calls");
- a call with no caller channel.

**Hangup.** A `hangup` target ends the call:

| `hangup` target | How the call ends |
| --- | --- |
| with an announcement, its own or that of a decision or `extension` target it was resolved from | after the announcement, as `answered`, the announcement having answered it. `answered_at` is the moment the announcement ended |
| without one | released with 480 as `missed`, as an absent rule without a mailbox ends it (step 4) |

##### Fallback and ring timeout

An external, SIP, WebSocket or `extension` target may name a `fallback`. The fallback is any target, itself with a fallback of its own, to any depth.

**Applying the fallback.** When the target does not work, the call goes to its fallback as if the rule had named that one:

- A user or ring group counts a hop and re-enters.
- A mailbox or `hangup` ends the pipeline.
- An external or SIP fallback is dialed as the same forwarding user's call, standing in for them as the target would have. It is recorded as its own `record` says (§10.2 "Effective flag").

Falling back is no forward hop of its own. The hop that reached the target stays the last, and its `Diversion` is the one the fallback's leg sends.

**When a target does not work.** A target does not work when its attempt ends without an answer for any reason but the caller hanging up:

| Target | Reasons |
| --- | --- |
| external number | no matching route; every matching route failed (§9.4 "Route fallthrough"); any final response from 300 to 699, busy included; its ring timeout; `templateInvalid` |
| SIP target | `trunkMissing`; `noOutboundHost`; the trunk's pre-checks; every host failed; any final response from 300 to 699, busy included; its ring timeout; `templateInvalid` |
| WebSocket target | `connectFailed`; `forbiddenAddress`; `mediaFailed`; `templateInvalid` |
| `extension` target | `templateInvalid` |

`templateInvalid` is a template that rendered no value of its field ("Templates" below). A bot that closes its socket once it answered hangs up as any far end does.

**Trace.** The call trace notes the fallback taken, at level `events`, as `fallback`. The line carries:

- the kind it falls back from;
- the cause: the far end's final status, else what kept the target from answering;
- the kind it goes to.

**Without a fallback** the call ends with:

| Case | Outcome |
| --- | --- |
| an unusable SIP target, or a bot that cannot be reached | 503 |
| a dial | the route outcome of §9.4 "Outbound routing" |
| the ring timeout ran out | 480 |
| a template that rendered no usable value | 480 |

**Ring timeout.** An external or SIP target's `ringTimeoutS` (1 to 86400) bounds how long it rings. `null` means none, and the far end decides. The time counts from the start of the target's attempt, across every route and host it is tried on. When it runs out, the attempt is cancelled and the call goes to the fallback.

**Where they do not apply.**

- An external number that is one of the tenant's own DIDs enters that DID's target instead. Neither its fallback nor its ring timeout applies.
- A ring-group member's followed forward (step 5) rings for its target's ring timeout at most and never follows its fallback.
- A three-way call's added leg (§10.2 "Three-way calls") never follows its fallback either.

In the last two cases, a leg that does not work just ends.

##### Decisions

A decision (`decisions`, §11.2) picks one of several targets. It has an ordered list of cases and a default target. Each case is a list of conditions (`when`) and a target. The first case whose conditions all match is taken, else the default.

Every condition reads only:

- the time;
- the party on the caller channel;
- the status of the users it names;
- the call's template values.

A condition is instant and has no side effect. Its result depends on nothing else: not on how the call reached the decision, nor on what its target will do.

**Resolving.** Wherever a target is applied, the decision is resolved in one place, in this order:

1. The loop check ("Loops" below).
2. The decision is evaluated, and a decision it picks likewise. Each evaluation is a trace line at level `events` naming the decision and the case taken (`decisionCase`, from 0) or `default` (§7).
3. The target it resolves to is applied exactly as if the rule had named it:
   - The hop limit checks that target's kind.
   - The announcements play in this order: the decision target's own, each nested decision's, the resolved target's.
   - Its hop and its `Diversion` entry are recorded, and its kind runs.

So no announcement plays for a call the hop limit sends to a mailbox or 480. A DID whose target is a decision forwarding to an external number keeps the DID's `Diversion` entry, as the same DID forwarding there directly has it.

**Contexts that only resolve.** Some contexts only resolve and never play:

- a ring-group member's followed forward (step 5);
- `*5`, a consultation and an added party (§10.2 "Three-way calls");
- the dry run (§10.3 "Decisions").

They resolve with steps 1 to 3 of the list above and no announcement. Each chain has a loop set of its own. An own DID it passes through counts a hop and clears the set.

| What the chain meets | Ring-group member | Party of a `*5`, consultation or added party |
| --- | --- | --- |
| a loop, or a template that renders no usable value | is not rung | is refused with 480, as past the hop limit |
| an HTTP request; the chain ends there and sends none | is skipped | is refused as for a menu |

After a loop or an unusable value, the call goes on.

**OOO and opening hours behind a decision.** OOO and opening hours, the tenant's included, stay as they are and apply behind a decision where they are set. They can therefore override its outcome. Example: a decision sends a call to a group at 18:00, because its own schedule says open until 20:00. The tenant closes at 17:00 and the group has no schedule of its own. The call reaches the tenant's closed target.

*Why:* a decision describes where a number goes, hours and OOO when a person or group is reachable.

##### Conditions

Each condition is typed by `type`. A case takes one or more, which must all match. Every condition applies to internal and external callers alike, unlike opening hours (step 3).

| `type` | Fields | Matches when |
| --- | --- | --- |
| `schedule` | `intervals` | the time lies in one of the weekly intervals |
| `dates` | `ranges` | the date lies in one of the date ranges |
| `caller` | `number`, `isPrefix` | the caller is none of the tenant's users and has this number |
| `callerUser` | `userId` | one of the tenant's users is the party on the caller channel |
| `presence` | `userId`, `status` | the user's effective status is one of `status` |
| `template` | `template`, `equals` | the template renders for the call exactly the text `equals` |
| `any`, `all` | `conditions`, one or more | combine the conditions they hold |
| `not` | `condition` | combines the condition it holds |

**`schedule`.** The intervals have the opening-hours shape (`weekday`, `opens`, `closes`, none across midnight). They are matched in the tenant time zone, with DST edges as opening hours treat them.

**`dates`.** A range is `{ from, to }`, both ends inclusive, in the tenant time zone. It takes one of two forms:

- one-off: `YYYY-MM-DD`, `from` no later than `to`;
- yearly: `MM-DD`, which may wrap the year end (`12-24` to `01-06`). `02-29` matches in leap years only.

A range mixing the forms, or naming a day no calendar has, is refused with 422.

**`caller`.** The caller's number is `calls.from`.

- It equals `number` (E.164), or begins with it with `isPrefix`. It is matched as the blocklist matches (step 1).
- `number` `null` matches a withheld caller, and needs `isPrefix` false.

**`callerUser`.** Where `userId` is not `null`, the party must be the user it names.

**`presence`.** The effective status is the first that applies of:

1. `away`: the user's own OOO rule is in effect;
2. `closed`: outside the user's own opening hours, whoever calls;
3. the presence core publishes (§10.2 "Presence and BLF"):
   - `busy`: any call state but idle, ringing included;
   - `dnd`;
   - `offline`: no registered device;
   - `available`.

A decision and `/events` therefore never disagree on the published presence. The tenant's OOO and hours are the tenant's and do not count. `offline` ignores find-me entries, which the user step rings anyway (step 4).

**`template`.** The rendered template (§9.4 "Templates") is compared case-sensitively and whole.

- There is no other operator. A prefix, a suffix, a length or a part comes from the helpers, and several values from `any`. So a decision stays a list of conditions and no expression language.
- It serves several numbers with one decision (`{{slice did -2}}`) and routes on an HTTP request's answer (`{{crm.data.tier}}`).
- A value that is missing renders empty and equals only `""`.

**`any`, `all` and `not`** nest at most 32 levels deep. The bound only keeps validation and evaluation off the stack's limit.

**The time.** Time conditions read the time of the evaluation.

**The caller.** The caller is the party on the caller channel, not the call's direction: the user that channel is (`presentCallerUserId`), else its number.

| Situation | The caller |
| --- | --- |
| a user blind-transfers a customer to a decision | the customer is the onward call's caller, matched by `caller` |
| `*5`, a consultation, an added party | resolve for the user who dials them, matched by `callerUser` |
| an added party or a consultation over the API | resolves for the user on the channel the action goes through, else by `caller` on the running call's number |
| a decision reached after an attended transfer | reads the number the call kept, the transferrer's extension ("Transfers and pickup" below) |

##### Templates

These fields may be templates:

- an `external` target's number;
- a `sip` target's user part and headers;
- a `webSocket` target's URL.

**The `extension` target.** A target of kind `extension` is itself a template. Its template renders an extension, and the call goes where that extension leads: a user, a ring group, a menu or a decision. It goes there exactly as if the rule had named that target, a user or ring group counting a hop. A parking slot and an extension nobody owns lead nowhere.

*Why:* this keeps "stays internal" a kind of its own. An `external` target takes no extension and leaves through `outbound_routes` like any number, which stay the one place that says who may call where.

**When and with what.** A target's templates are rendered where its decisions are resolved, with the call's values at that moment (§9.4 "Templates"): the placeholders after the forward hops taken so far, and the answers of the HTTP requests the call passed.

**What must come out.** What a template rendered is checked:

| Field | Must be |
| --- | --- |
| a number | E.164 |
| an extension | the digits of a live extension |
| a user part | 1 to 64 characters of its set and its escapes |
| a URL | a `ws(s)://` URL of at most 2048 characters |

A value that is none of these counts as the target not working. The call goes to the target's fallback, else it is released with 480 as `missed`. In both cases a trace line `templateInvalid` at level `events` names the target's kind, the field and the rendered value.

Nothing of this is checked on write beyond the template itself, since the values are the call's.

##### HTTP requests

An HTTP request (`http_requests`, §11.2) asks an outside system while the call waits, and the call goes on by the answer. It has a request (§10.6 "HTTP requests"), a timeout, a target and an error target.

*Why:* it is a node of its own and no condition, since it is slow, can fail and produces data.

**Order.** Applied as a target, it runs in this order:

1. Its announcement plays, if any, as for every target.
2. The loop check runs ("Loops" below).
3. The request is sent, once. The caller is indicated ringing meanwhile and is not answered for it.

There is no retry, since the caller waits.

**Success.** The answer is a success when its status is `2xx` and its body is JSON of at most 64 KiB, the limit of a client metadata document (§5.2). It is kept on the call, in memory only, under the request's name. The templates of everything the call meets afterwards read it there. The call then goes to the request's target.

**Error.** Any other outcome sends the call to the error target, with nothing kept:

- a status that is not 2xx;
- a body that is no JSON or too large;
- the timeout (`timeout_s`, 5 unless set);
- a failed connection;
- a refused address (§3.1 "Outbound targets");
- a URL template that rendered no URL;
- secrets `api` could not hand over.

**Hops.** The request counts no hop. Either target is applied as a fallback is, even when the request is a DID's or a menu option's own target:

- a user or ring group counts a hop;
- no forward hop is recorded for it;
- the forwarding user stays the same.

**Trace.** The trace line `httpRequest`, at level `events`, carries:

- the request's id;
- the method;
- the URL without its query, which can carry a token;
- the status or the class of error;
- the duration.

It never carries a header or a body.

The dry run and the contexts that only resolve ("Decisions" above) send no request.

##### Loops

A call keeps the set of decisions evaluated and HTTP requests sent since the last clearing event. One met again in that set ends the call as at the hop limit: the last target's mailbox, else 480. A trace line `decisionLoop` names it.

The set is cleared:

- when the hop counter rises: a user or ring group entered through a forward, an own DID entered;
- when an OOO rule, a closed schedule, a user's rule or a group's rule forwards, whatever its target's kind;
- when a menu key matches an option or an extension (step 6).

Nothing else clears it. What bounds each loop:

| Loop | Bounded by |
| --- | --- |
| decisions and HTTP requests leading to each other | the set |
| a menu's fallback leading back | the set |
| a way back through an external, SIP or WebSocket target | the set |
| a loop through users, groups or own DIDs | the hop limit, as without the decision |

Each scope's OOO and hours run at most once per call (step 2). Nothing is checked on write.

### Outbound

The dialed string is resolved in this order:

1. **A feature code** (§9.3).
   - The CLIR prefixes are stripped and remembered, and resolution continues with the remaining digits.
   - `*97<ext>` ends the pipeline in that extension's mailbox, like a DID whose target is a mailbox.
2. **An emergency number** ("Emergency calls" below). It is always external and never a valid extension.
   - The list lives in `settings.emergency_numbers_json` and is owner-editable.
   - It is seeded per country at first boot (DE: 112, 110; `112` alone for a country without a shipped list, §6.3).
   - Emergency numbers and extensions are kept disjoint from both sides. Assigning an extension that the list holds is refused with 422. So is adopting an emergency number that a live extension holds.
3. **An internal extension.**
   - One owned by a user or ring group enters the pipeline at Entry.
   - One owned by a decision or a menu is entered as its target, without a caller and without a hop, as a menu option is (step 7).
   - A parking slot retrieves the call parked there, or plays a short error tone when the slot is empty.
   - A digit string of extension length or shorter that no row owns is refused with 404.
4. **Normalization.** Anything longer than an extension is normalized to E.164 with the rules of `inbound_number_format = 'national'` (§9.4).
   - A leading `+` is international. Anything else is read as dialled in `settings.country`.
   - Digits that are no valid number dialled that way are refused with 484 address incomplete.
   - The following steps, route patterns and the call history see only the E.164 form.
5. **A `dids` row.** The company's own numbers are routed to their target internally and never leave through a trunk.
6. **Otherwise an external number.** Every authenticated user may dial any external number. The core:
   - selects trunk and caller-ID through `outbound_routes` (§9.4);
   - originates the second leg, with host failover for `ip` trunks and over the registrar's flow for `registration` trunks;
   - falls through to the next matching route when the trunk could not carry the call (§9.4 "Route fallthrough");
   - bridges.

**While an attempt is out,** the caller's channel indicates ringing from the far end's first alert. A far end answering 183 is bridged with the caller at once, so its early media reaches them. An emergency call and an external or SIP forward target are dialled the same way.

### Emergency calls

Emergency calls bypass outbound routing: no route, caller list, CLIR level or channel cap applies.

**Trunks.** They try the tenant's emergency trunks, those with `trunks.emergency` set, in `trunks.priority` order (§9.4 "Trunk order"). They skip `unreachable` trunks. After any attempt that is not answered, one that ended in a final response such as busy included, they go on to the next. Only the caller hanging up ends the dialling early. A call that no emergency trunk answers fails with 503. The failure writes an `ERROR` log line only while no live emergency trunk exists, that is, while every one is `unreachable` or there is none.

A trunk without the flag never carries an emergency call.

*Why:* a provider outside the company's country cannot route its emergency numbers to the company's local emergency centre. A US trunk has no use for `112`, and a German number has no E911 record.

**Caller number and trace.** Emergency calls present the caller's own number, never anonymous. Their routing trace is kept at level `events` whatever the tenant default.

**Where they arrive.** They reach the emergency service responsible for the address the provider has registered for the presented number, which is the company's address. A softphone in a home office dialling 112 is answered by the office's local emergency centre. The admin guide carries this warning for remote workers.

**Ringotel mobile app.** The one exception is the Ringotel mobile app.

- It receives the tenant's emergency numbers in its branch profile (§10.4) and dials them through the phone's own cellular dialer.
- The dialer reaches the emergency service where the person is, with the phone's own location (AML), without data or the PBX.
- Such a call bypasses Zamfono entirely. It has no history entry, uses no emergency trunk and leaves no trace.

Ringotel's desktop apps and every other device dial emergency numbers through the PBX as above.

**Changing the numbers.** A change to the emergency numbers is stored and in force on the PBX once `PATCH /settings` commits, whether or not Ringotel is reachable. It reaches the apps' profile afterwards. A push Ringotel refuses is kept pending and sent again (§10.4 "Tenant profile push"), so an outage never loses it.

### Transfers and pickup

The softphone sends SIP `REFER`. Asterisk executes it and the core follows the ARI events.

Each row keeps its own `answered_by_user_id`. Recordings follow the participation rule (§10.2) per row. History renders the chain through `parent_call_id`.

**Blind transfer.** `BridgeBlindTransfer` closes the transferrer's participation.

- Asterisk swaps a Local channel pair in for the transferrer (the event's `replace_channel`). It sends the pair's other half into `from-users`, where it enters Stasis as a new StasisStart.
- The core routes it through the pipeline as a new `calls` row with `parent_call_id` set to the original call.
- The Local pair links the two and stands in for the transferee's line. Either end hanging up ends the other.
- A transfer to an external number is routed as the transferrer's call (§9.4).
- A `REFER` from the trunk side re-enters `from-trunk` instead, as an inbound call to the number it names, without `parent_call_id`.

**Attended transfer.** `BridgeAttendedTransfer` merges the two bridges. Where Asterisk cannot merge two bridges the core controls, it links them through a Local channel pair swapped in for the transferrer's two channels. The core then moves the transferee into the consultation's bridge and ends the pair, so the conversation is one bridge of two parties again.

The core closes the transferrer's participations in both calls. The consultation call continues as the conversation and receives `parent_call_id` set to the original call.

**Over the API** (§10.3 "Live calls"):

- `calls.transfer` with a target is the blind transfer. Its `legId` names the leg that moves to the target, which lets an admin who is not in the call transfer it. The other side is released as the transferrer is. A call a DID forwards to a SIP target, with no user in it, is transferred this way like any other.
- `calls.consult` puts the other party on hold in the core (§10.2 "Hold music"). It dials the target from the actor as a three-way call's added leg (§10.2 "Three-way calls"), in the bridge the actor is in.
- `calls.transfer` with `toCallId` then joins the held party to the consultation in the actor's place. The rows, `parent_call_id`, trace and recording rule are the same as for the attended transfer above.
- The consulted party leaving, or the consultation being hung up, leaves the actor with the party still held, to resume. The actor's own channel leaving ends both.

**Pickup.** `*8<ext>` (§9.3) finds the ringing call for that extension, answers the picker's channel into its bridge and stops the original ring. The `calls` row records the picker as `answered_by_user_id`.

**Voicemail.** `POST /calls/{id}/transfer` with `voicemail: true` transfers the other party to `*97<target>`, the mailbox of the user or ring group owning that extension, without ringing (§9.3). An extension nobody owns is refused with 422.

## 10.2 Feature implementation notes

### Auto-attendant menus

A menu (`menus`, §11.2) is a greeting plus a map of DTMF strings to forward targets (`menu_targets`).

Because the targets are the shared vocabulary, a menu option can:

- ring a user;
- run a group;
- open another menu;
- deposit in a mailbox;
- play an announcement and hang up;
- dial out.

A menu is usable wherever a target is: as a DID's target, as a closed-hours or OOO target, as a group fallback or a user's forward.

A menu carries its own OOO rules and opening hours like a user or group. So a support line offers "press 5 for technical assistance" while open and, through its closed target, another menu offering "press 15 to leave a message for the tech team" after hours.

Menu playback and collection are §10.1 "Target menu".

A menu may have an extension of its own, as a decision may (§10.1 step 7 "Decisions"). It is then dialled, transferred to and reached by another menu's extension dialling like a ring group. It has a presence hint and no mailbox (§9.3).

### Ring groups

The core places each member device as it places every leg, at every diagnostics level (§7 "Levels"): the channel is created, and then dialled once it is in the app.

- `simultaneous` places them all at once.
- `sequential` places them one by one with a per-member timeout.
- `random` does the same over a shuffled order.

The first answer wins and the other legs are hung up.

**What the caller hears.** The group greeting plays to the caller before ringing. The group's hold music replaces ringback while members ring. A group with neither leaves the caller unanswered, hearing ringback, until a member answers.

### Out of office

`ooo_rules` holds any number of rules per scope (user, ring group, menu, tenant), so future absences can be scheduled in advance. Active periods must not overlap within a scope, which is validated on write. The target's in-effect rule wins over the tenant's.

Each rule has:

- an optional scheduled start;
- an expiry, after the start; NULL means until deactivated;
- a forward target (§11 `forward_targets`) of any kind ("Call forwarding" below), such as a mailbox, an external number, an announcement and hangup, a menu, a user or another group.

Start and expiry are evaluated on each call. A sweep in `core` emits the transition events at the start and expiry themselves and writes nothing (§3.1).

### Opening hours

`opening_hours` and `opening_hours_intervals` (§11) hold recurring weekly open intervals, one schedule per user, ring group, menu or tenant scope. Outside every interval, inbound calls route to the schedule's closed target.

**Times** are in the tenant time zone (`settings.timezone`). An interval edge at a local time that a DST change skips or repeats lies at the earlier of its two possible instants.

**Precedence:** an in-effect OOO rule, then the target's own schedule, then the tenant schedule.

The OOO sweep also emits open and close transitions on `/events`, at the interval edges themselves.

One-off closures are OOO rules. Public-holiday calendars are future work.

### Voicemail

The core takes a message over ARI:

1. It answers.
2. It checks whether the mailbox may take a message. If not, it plays the `vm-mailboxfull` prompt instead, takes no message and hangs up (below).
3. It plays the mailbox greeting, or the language default prompt (`settings.language`) when none is set.
4. It records with `POST /channels/{id}/record`, capped at `settings.voicemail_max_s`, with a 5 s silence stop and `#` to end.
5. The file lands on the media volume, with a row in `voicemails`.
6. MWI is updated through the ARI mailboxes API, the e-mail notification with the audio attached follows the rules in "Mail", and a `voicemail.new` event is emitted.

**No message taken.** Two cases take no message:

| Case | `voicemailFailed`'s `reason` |
| --- | --- |
| the mailbox already holds its `mailbox_max_messages` (§11.5) | `mailboxFull` |
| the media volume is at or over `MEDIA_STORAGE_MAX` (§11.6 "Media storage limit"), whatever the mailbox | `mediaFull` |

The call is then missed, and its `missedCall` mail goes as for any missed call. The call's log names the cause as `voicemailFailed`'s `reason`.

A message being recorded when the media volume reaches its limit is finished.

**The silence threshold** is a constant.

*Why:* it has to outlast a caller's pause for thought, 2 to 3 seconds, and stay short enough that a dropped line does not record long stretches of dead air. That leaves no room for a per-tenant choice.

### Mailbox access

Mailbox access (`*96`, `*95<ext>`) is a small DTMF menu in the core: play new and old messages, delete, and record a greeting. The identity is the device's owner, and there is no PIN, so a shared desk phone belongs to one user.

**Setting a greeting.**

- A recorded greeting is stored as an `audio_assets` row of kind `vmGreeting` uploaded by that user. It is set as the mailbox's `mailbox_audio_id`, replacing the previous one. The REST API and the phone therefore share one greeting.
- `PUT /users/{id}/voicemailGreeting` stores an upload the same way, transcoded as `POST /audio` transcodes one.
- `DELETE` returns the mailbox to the language default prompt.

**Removing the old one.** A replaced or removed greeting is deleted at once, unless another live row still uses it (§5.9). Its row goes in the same transaction, its files once that has committed. Greetings are outside the audit log (§5.7), so nothing could undo it.

**Media volume full.** While the media volume is at or over `MEDIA_STORAGE_MAX` (§11.6 "Media storage limit"), recording a greeting records nothing and keeps the current one. After the instructions the caller hears the `vm-mailboxfull` prompt and is back at the menu. The call's log has `mailboxGreeting` with the `reason` `mediaFull`. A greeting being recorded when the volume reaches the limit is finished.

### Greetings and audio

Audio is uploaded via REST as WAV or MP3 and transcoded with ffmpeg to 16-bit signed linear WAV for Asterisk playback. It is referenced by `sound:` URIs from the media volume.

**Limits.**

| What | Limit | Beyond it |
| --- | --- | --- |
| an upload's body | 50 MB, about 50 minutes of MP3 at 128 kbit/s (`api`'s `BODY_SIZE_LIMIT`) | 413 |
| every other request body | 512 KiB | 413 |
| an upload's audio | one hour, whatever codec a WAV carries | 422, nothing of it is kept |
| one ffmpeg run | two minutes | the run is killed and the upload refused |
| ffmpeg runs transcoding at a time | one per CPU (`os.availableParallelism()`) | further uploads wait their turn |

**Body limits.** `proxy` (§6.3) refuses a body over 512 KiB as it streams to `api`. `api` holds the REST, MCP and OAuth bodies it reads itself to the same limit: by their `Content-Length` before they are read, and by the bytes received for one sent in chunks.

**Upload links.** An upload link (§10.5) checks its token before it reads the body, through its page's `upload` remote form too:

- `api`'s server hook refuses a submission of that form, with or without JavaScript, before reading its body, unless the URL of the page it was sent from carries a valid upload link. The page then shows the link as expired.
- The form checks the link in its body again.

**Transcoding.** ffmpeg reads an upload only as its declared type, WAV or MP3, probing no other format. It stops a second past the hour and writes at most that second's output, 16 kHz mono 16-bit linear at 32,000 bytes a second plus the WAV header. An upload that is no readable file of its declared type is refused with 422 like one that is too long, and nothing of it is kept.

**Media storage limit.** With `MEDIA_STORAGE_MAX` set (§11.6 "Media storage limit"), an upload is checked twice in its ffmpeg turn. This holds for `POST /audio`, `PUT /users/{id}/voicemailGreeting` and an upload link (§10.5).

1. While the media volume is at or over the limit, the upload is refused with 507 before ffmpeg runs.
2. After ffmpeg, the volume counts with the upload's new master and playback WAV (and hold music's per-class copy). When it is over the limit, those files are deleted and the upload is refused with 507.

Concurrent uploads therefore overshoot the limit by at most the ones transcoding at once.

### Hold music

There is one MoH class per `moh` asset, plus Asterisk's built-in `default` class. `api` renders `musiconhold.conf` and reloads it like the PJSIP files (§9.1). The files live on the media volume.

**What a held party hears.** It is `settings.hold_moh_audio_id`, else the static default class. This applies to:

- a party put on hold by a softphone (re-INVITE with `sendonly`);
- a party held through `calls.hold` or `calls.consult` (§10.3). The core takes them out of the bridge while the phone shows nothing of it. A hold or resume from the phone stays independent of it.

Ring groups choose their ringing music separately (`ring_groups.moh_audio_id`).

**Bundled music** is the opsound set that Asterisk itself ships:

- It is installed in the image from Debian's `asterisk-moh-opsound-wav` and `asterisk-moh-opsound-g722` packages, 8 kHz and 16 kHz, so wideband calls get wideband music.
- It is seeded at first boot (§6.3) as five `audio_assets` rows, so a ring group or the hold default can name one track like any upload.
- The built-in `default` class plays all five in a shuffle. It is what a NULL `hold_moh_audio_id` falls back to.
- It is licensed CC BY-SA 3.0 and attributed in the admin guide.
- The artists are not registered with a collecting society, which is what makes the bundled music free of GEMA and AKM fees.

Music a tenant uploads is the tenant's own licensing matter. The admin guide says so next to the upload.

### Call forwarding

Forwarding rules are per user, one per condition, in `user_forward_rules`. The user themselves or an admin sets them (§10.3 "Users").

- The conditions are `unconditional`, `busy`, `noAnswer`, `dnd` and `offline`: the classic CFU, CFB and CFNR plus presence-aware conditions.
- All draw on the shared target vocabulary `forward_targets`: user, ring group, external number, SIP target (§9.4 "SIP targets"), WebSocket target (§9.4 "WebSocket targets"), mailbox, menu, decision (§10.1 step 7 "Decisions"), HTTP request (§10.1 step 7 "HTTP requests"), `extension` target (§10.1 step 7 "Templates"), hangup. Each may have an announcement first (§10.1 step 7).
- Ring-group fallbacks and OOO actions use the same targets (§11).

### Presence and BLF

Device registration events and the core's call state combine into per-user presence: available, busy, offline, dnd. The registration events are ARI `PeerStatusChange`: Asterisk keeps a device's endpoint reachable while any of its contacts is.

Presence is published two ways:

- SIP-native for softphones (`Stasis:` device state and hints, §9.3);
- on `/events` for admins and integrations.

Transfer and pickup for softphones use native SIP transfer and the `*8` feature code. They are also available as REST actions (`POST /calls/{id}/transfer`, `/pickup`) proxied to the core.

Every presence transition is appended to `presence_log`, with the call counterpart and group context while busy. Past status can therefore be reconstructed per timestamp.

### Call recording

Recording is off by default. It is enabled per:

- user (`users.record_calls`);
- ring group (`ring_groups.record_calls`);
- external, SIP or WebSocket forward target (`forward_targets.record_calls`).

All three are admin-set. A call yields one recording per recorded participation. The full semantics are in "Recording semantics".

**Technique.** Two snoop channels sit on the recorded user's leg. After the call, ffmpeg mixes them into one stereo file (left the recorded user, right what they heard). The file is stored on the media volume with a row in `recordings`.

**Media volume full.** While the media volume is at or over `MEDIA_STORAGE_MAX`, no new participation starts recording (§11.6 "Media storage limit"):

- The call goes on unrecorded.
- `core` logs a warning per participation refused and counts it in `/metrics` (§7).
- A recording already in progress finishes.

Download is RBAC-guarded. Files are purged per the retention policy (§11.6).

### Call history

The core writes one `calls` row per call. A transfer leg, a leg added to a call ("Three-way calls") and a parked party's call onward ("Call parking") each get a row of their own, linked by `parent_call_id`. There is no Asterisk CDR engine.

Rows carry caller and callee user, ring group and answering user where applicable, so consumers can render "group, answered by X" versus a direct call.

A call answered on the trunk leg of a user's `unconditional` forward to an external number or a SIP target is answered by that user ("Effective flag"). This includes a ring-group member's followed forward.

The REST filter covers direction, date, user, ring group and answered or missed.

### Phone book

The `contacts` table is the company-wide phone book, managed via REST, with one `contact_phones` row per number and label.

Numbers are stored in the international form of §9.4, which the contacts operation produces on write. The core's caller-name lookup is therefore one indexed equality on `contact_phones.number` against the normalized caller. The contact's display name is set as caller-ID name on the legs pushed to the softphones.

### Search

`GET /search?q=` is the type-ahead behind the search bar: one query, one call, matches across kinds.

Each hit is `{ kind, id, label, matched }`, so a client renders one mixed list and links each item to its resource:

- `kind` is one of `user`, `ringGroup`, `decision`, `menu`, `contact`.
- `label` is the display text ("Anna Huber · 101", "Huber GmbH · +43 1 …").
- `matched` is the field that hit, by its name in the resource.

What is matched, and who receives it:

| Kind | Fields matched | `matched` | A `user` receives |
| --- | --- | --- | --- |
| `user` | name, e-mail, extension | `name`, `email`, `extension` | names and extensions; an e-mail address is matched only for `admin` |
| `ringGroup` | name, extension | `name`, `ext` | names and extensions |
| `decision`, `menu` | name, extension | `name`, `ext` | only those with an extension |
| `contact` | display name, company, phone numbers | `displayName`, `company`, `phones` | contacts |

*Why:* phone numbers are matched so that a pasted number finds the customer. A `user` receives extensions since colleagues' extensions are what everyone dials. A decision or menu without an extension gives a `user` nothing to dial.

Case-insensitive `LIKE` over the live rows suffices at this scale. SQLite FTS5 is the upgrade path.

### Call parking

**Slots** are the `extensions` rows with `is_parking_slot` set (§11.2). Nine are seeded at first boot in the `7` block of the tenant's extension length (§6.3). They are replaced as a set through `PUT /parking/slots`. Slots are tenant-wide (§9.3 for the hint per slot).

**Parking a call.**

| How | Slot | Who learns the slot |
| --- | --- | --- |
| `*70` during a call | the lowest free slot | the core reads the slot number to the parker, who then hangs up |
| a blind transfer to `*70`, which a phone's park key may send as a `REFER` | the lowest free slot | nobody hears it, the transferrer's phone having left the call |
| a blind transfer to a free slot, as a slot's BLF key sends it | that slot | nobody hears it, the transferrer's phone having left the call |
| `POST /calls/{id}/park` | the lowest free slot | the answer returns the slot instead of reading it out |

- `*70` moves the other party into a holding bridge with the default hold music.
- A blind transfer parks the transferee the same way. Its transferrer is the parker, and the transfer's onward call is the parked call.
- Such a transfer to a taken slot, or to `*70` with every slot taken, rings the transferrer back at once as the timeout does. The transferee is therefore not dropped.
- A call carries its parker in the routing trace.

**Parking over the API.** `POST /calls/{id}/park` hangs up the parker's leg in the call as `*70` does. Its `legId` names the party parked. The other side is the parker, whose user the ring-back rings. The API answers 409 `noParker` when that side is no user's.

**Added parties.** The call of a party added to another ("Three-way calls") is not parked. `*70` from it is released. The API answers 409 `notBridged`, as it does for a transfer, consultation or hold of that call.

**Retrieving a call.**

- Dialling the slot from any device takes the call out of the bridge.
- Dialling a slot as a call of its own only retrieves.
- A click-to-dial to the slot retrieves ("Click-to-dial").

**Timeout.** A call parked for longer than `settings.parking_timeout_s` (default 300) rings the parker back. The ring-back is an internal call to the parker's extension, so the parker's own rules apply. If it ends without an answer, the parked party goes on:

| Case | Outcome |
| --- | --- |
| a forward or mailbox of the parker's applies | it takes the parked party |
| otherwise | the tenant fallback target (§11.3) takes the parked party |
| there is no tenant fallback target either | the party is released with 404 |

In the first two cases the party goes on as a blind transfer's transferee does (§10.1 "Transfers and pickup"). The parked call ends as answered, and the party's call onward is a new `calls` row with `parent_call_id` set to it. In the last case the parked call still ends as answered, with no missed-call mail.

**Listing and ending.** `GET /parking/calls` lists every parked call to every user, as every phone's BLF shows every slot. An entry has the slot, the call, the parked party's number (none when withheld), since when and by whom.

A parked call has no connected user (§10.3 "Live calls"). Only an admin therefore ends it over the API, until the parker answers the ring-back and is connected in it again.

### Three-way calls

`*5<target>` dialled from a device that is in a call originates a leg to the target, an extension or an external number, through the normal outbound resolution. On answer the leg joins the caller's current bridge, which mixes all three parties.

**History and recording.** The added leg is its own `calls` row with `parent_call_id` set to the running call, the same shape as a transfer leg. History renders "Anna and customer, Ben joined at 14:02". The recording rule ("Recording semantics") evaluates Ben's participation on its own flags.

**An own DID as the target,** forwarding to an external or SIP target:

- It dials that target as the DID's own forward, for its ring timeout at most and never to its fallback (§10.1 step 7).
- A target that records records the added leg as that target's ("Effective flag").

**A decision as the target.** A decision's extension, or an own DID whose target is a decision, is taken by the kind the decision resolves to, playing nothing, for the user who dials (§10.1 step 7 "Decisions").

**Refused targets.**

| Target | Refusal |
| --- | --- |
| a menu, mailbox, `hangup` or WebSocket outcome; a menu's extension | as an unowned number is; 422 `invalidTarget` over the API |
| a decision met again | 480 |

**Hanging up.** Hanging up the added leg leaves the original two-party call intact. The initiator hanging up ends the bridge for everyone.

**Over the API.** The same leg is also added through `calls.addParty` (§10.3), from the actor's side of the call. With no line of anyone's dialling it, it only rings its target, without the target's forward or mailbox rules.

### Click-to-dial

`POST /calls` with a target, an extension or an external number, originates a call on behalf of a user. The core rings the user's devices first, or with the optional `deviceId` that one device of theirs alone. When one answers, it dials the target exactly as if that device had dialled it, so CLIR, routes, caller-ID and the channel cap all apply.

- A parking slot as target retrieves the call parked there, as dialling it does.
- The optional `clir` is the call's own CLIR, as `#31#`/`*31#` give it (§9.4). An emergency call ignores it.
- A `user` may originate for themselves, an `admin` for any user.
- The call is a normal `calls` row with the originating actor in its routing trace (§7).

**Refusals.**

| Case | Answer |
| --- | --- |
| a user with no registered device, or a named device without a registered contact | a 409 problem whose `detail` names the cause, `noRegisteredDevice`; the attempt appears in the history with a trace line |
| a `deviceId` that is not a live device of the user's | 404 |

This is the operation behind a CRM's call button and the MCP assistant's "call John".

### Device provisioning

See §10.4:

- `manual` devices are set up by hand from their connection settings.
- `yealink` desk phones are provisioned from a link.
- `ringotel` is a provider. QR-code login is provided by Ringotel's own onboarding flow.

### Mail

Mail is optional. Zamfono runs no mail server and handles neither inbound mail nor bounces.

The relay is `settings.smtp_host`, `smtp_port`, `smtp_security`, `smtp_user` and `smtp_password_enc`. It is owner-editable and seeded from `.env` at first boot (§6.3). `api` sends every mail through it once `smtp_host` is set. The mails the core triggers arrive as requests over the internal API (§3.1).

The mails sent on the core's request:

- **The voicemail notification,** with the audio attached.
- **The missed-call mail,** one per missed inbound call to a user with `notify_missed_calls` set. It carries caller number, the phone-book name where known, time and the targeted DID. A call that leaves a message sends only the voicemail mail.

The mails `api` sends itself:

- **The setup mail** with the set-password link, sent when an admin creates an account (§5.2).
- **The reset mails,** admin-triggered and self-service.
- **The second-factor notice** to the user, that a second factor of theirs was set up, removed or reset (§5.2 "Two-factor authentication").
- **The update mails** to every owner: the failed automatic update, and the breaking release that needs a manual update (§6.3 "Automatic updates").

#### Without a relay

- `POST /users` and `POST /users/{id}/resetPassword` return the one-time set-password link in their response, and the admin passes it on. The link is returned to the admin in both modes, with a relay too, since a mailed link can land in a spam folder.
- The login page offers no forgot-password form.
- Voicemail notifications are skipped. MWI and the `voicemail.new` event remain.
- `/healthz` has no `mail:relay` check.

#### Sender

The sender is `settings.mail_from`, with `settings.company_name` as display name. It is seeded at first boot from `MAIL_FROM` in `.env` (§6.3) and editable by owners afterwards like the relay itself. It is NULL while no relay is configured. Like `MAIL_FROM`, it is a plain address, such as `no-reply@example.com`: `PATCH /settings` refuses any other value with 422, a display name included.

The operator seeds an address the relay is authorized to send for, such as `no-reply@<operator-domain>`, since a small company's own domain rarely authorizes the relay under SPF, DKIM and DMARC. An owner who changes it to the company's domain must have that authorization in place.

#### Attachments

Voicemail audio is attached as an MP3 transcode, never as WAV. At the default 180 s cap that is roughly 1.5 MB.

*Why:* a link is no alternative. `GET /voicemails/{id}/audio` requires a bearer token, or a download link that opens for five minutes only (§10.5), and would not open from a mail client later.

#### Failure

A relay outage never affects a call. A send is retried a few times over some minutes in process, then logged as a warning and dropped. There is no persistent mail queue.

*Why:* the notification is a courtesy next to MWI and the `voicemail.new` event.

#### Relay check

`api` checks a configured relay in the background with nodemailer's `verify()`, which connects, upgrades to TLS and authenticates but sends nothing. It checks:

- at its start;
- after each change of the relay (`smtp_host`, `smtp_port`, `smtp_security`, `smtp_user`, `smtp_password_enc`);
- every `settings.smtp_check_interval_s` seconds. With NULL there is no periodic check, and the other checks and the outcomes of real sends still count.

It never checks for a request, since `/healthz` is public.

Every delivery attempt of a real mail counts as well, a test mail's included. A relay that takes the connection but refuses the mail at send time therefore shows too.

**State.** The latest outcome, of a check or a send, is the relay's state. `/healthz` shows it as `mail:relay`:

| Latest outcome | `mail:relay` |
| --- | --- |
| a success | passes |
| a failure | warns, naming only the failure's class |
| none yet | warns without an `output` |

| Class | Failure |
| --- | --- |
| `unreachable` | no connection |
| `tls` | the TLS handshake or upgrade |
| `authentication` | the authentication |
| `rejected` | the relay refused the envelope or the message |

`system.info` adds the relay's own message for signed-in users (§10.3 "System").

#### Transport

`settings.smtp_security` is `tls` (implicit TLS on connect) or `starttls` (required upgrade). There is no plaintext mode. A relay that offers neither is refused, also on the `internal` network.

`POST /mailTemplates/{kind}/test` ("Templates") is how an owner checks a changed relay.

#### Templates

Every mail is rendered from a template with a subject, a plain-text body and an optional HTML body. The `api` package ships one template per kind and language (`de`, `en`, `es`, `fr`, `it`, `pl`, `ru`).

**Overrides.** A tenant overrides any of them through `PUT /mailTemplates/{kind}/{language}`, and `DELETE` removes the override (§10.3).

**Which template a mail takes.** It is the tenant's template for the kind in `settings.language`, else the shipped template for that language. A mail to an owner differs:

- It takes the tenant's template only of a kind only owners write: `updateFailed` and `breakingUpdate`. Of every other kind it takes the shipped one.
- What counts is the recipient's role when the mail is sent, after the operation that sends it. Creating an owner or promoting someone to owner therefore sends them the shipped mail.
- A ring-group mailbox's mail with an owner among its members is rendered from the shipped template.

*Why:* owners are the hosting provider and admins the customer's IT managers, a boundary an admin must not cross.

- A `setup` or `reset` template carries the recipient's one-time set-password link. An admin's template could hand it to another host, in a link, a form, a `ping` attribute or the plain-text body alike. No rule for where `{{link}}` may stand closes that.
- That host would set an owner's password. Since an owner without a second factor sets one up at the next login, it would also enrol its own.
- Any other user's link an admin gets directly anyway (§10.3 "Users"). An override is therefore harmless as long as it never reaches an owner, and admins keep editing the mails their users get.

**Shipped texts.**

- The shipped subjects of `setup`, `reset`, `mfaChanged`, `updateFailed` and `breakingUpdate` name the stack, as `{{companyName}} ({{fqdn}})`, or `{{fqdn}}` alone while no company name is set. A provider's staff get these mails from many stacks.
- The shipped subjects of `voicemail` and `missedCall` name the caller.
- Every shipped body ends with `{{companyName}} · {{fqdn}}`, or the FQDN alone while no company name is set.
- The shipped `voicemail` and `missedCall` templates name a withheld number in their language.

**Syntax.** Templates are Handlebars, with:

- `{{placeholder}}` substitution;
- the built-in `if`, `unless`, `each` and `with` blocks;
- one registered helper, `{{date value}}`, which formats a timestamp in the tenant's time zone and language.

No other helpers and no partials are available. A template can therefore only read the values its kind offers and can never run code. Values are HTML-escaped in the HTML body.

**Checks on write.** The API parses a template on write and rejects one that:

- names a placeholder its kind does not offer;
- calls anything but the allowed helpers;
- omits a required placeholder.

**Test mail.** `POST /mailTemplates/{kind}/test` sends the effective template to the caller with sample values. It is the tenant's even to an owner, since it carries no real link.

**Kinds and placeholders.** Every kind offers `companyName`, `recipientName` and `fqdn`. The rest per kind, with the ones a template must use and who writes and removes the override:

| Kind | Placeholders | Required | Override by (min. role) |
| --- | --- | --- | --- |
| `voicemail` | `callerNumber`, `callerName`, `mailboxName`, `receivedAt`, `durationS` | — | admin |
| `missedCall` | `callerNumber`, `callerName`, `receivedAt`, `didLabel` | — | admin |
| `setup` | `link`, `linkExpiresAt`, `invitedBy` | `link` | admin |
| `reset` | `link`, `linkExpiresAt` | `link` | admin |
| `mfaChanged` | `added`, `removed`, `reset`, `passkeyName`, `changedAt` | — | admin |
| `updateFailed` | `fromVersion`, `toVersion`, `reason`, `failedAt` | — | owner |
| `breakingUpdate` | `currentVersion`, `version`, `releaseUrl`, `publishedAt` | — | owner |

- `voicemail` has the audio attached.
- `updateFailed` and `breakingUpdate` go to owners alone.
- `callerNumber` is empty for a withheld caller, as in the header templates (§9.4).
- `callerName` is the phone book's name, else empty, so `{{#if callerName}}` chooses the wording.
- `invitedBy` is the admin who created the account. The first owner at first boot gets no setup mail (§6.3).
- Of `added`, `removed` and `reset`, exactly one is true.
- `passkeyName` is the passkey's name. It is empty for the authenticator app and for a reset.
- `fromVersion` is empty when unknown.
- The `breakingUpdate` placeholders are never empty: `api` ignores a release for which GitHub names no URL or no publication date.

### Recording semantics

A recording captures one user's participation in a call. Flags are evaluated per participation. A call yields zero or more `recordings` rows, one per recorded participation.

#### Effective flag

A participation is recorded when at least one of these flags is set:

- the participant's `users.record_calls`;
- `ring_groups.record_calls` on the group that routed this participation.

This OR-resolution has the same shape as the §7 log level. A participation created outside a group, such as a direct call or a transfer target, is governed by the user flag alone.

**A user's `unconditional` forward** to an external number, a SIP target or a WebSocket target makes its answered trunk or bot leg that user's participation. This includes the forwarded leg of a ring-group member (§10.1 step 5). Its row names the user. Left is the far end, right what it heard. Any other forward's trunk leg is nobody's.

**A forward target with `record_calls` set,** of kind external, SIP or WebSocket, records the trunk or bot leg it answers on.

- This holds however the call reached it: a DID's own target, a user's or ring group's forward under any condition, a menu, an OOO rule, a schedule.
- Left is the far end, right what it heard.
- The row names the user whose participation the leg is, else nobody.
- A leg already recorded as a user's is still one recording.
- A leg a transfer hands on (§10.1) goes on being recorded as its own participation in the row it continues in. It names nobody unless its user's own flag is set.

**DIDs carry no recording flag.**

*Why:* users and groups are also reachable internally without a DID, through a group extension or a transfer, which a DID-level flag cannot cover. Per-number granularity can be added later if a concrete need appears.

#### Channels and stereo mapping

The snoop pair attaches to the recorded user's answering channel. Left is the recorded user's voice. Right is everything they heard: counterpart, hold music, announcements. The mapping is constant across inbound and outbound calls.

#### Sample rate

A recording is 16 kHz when at least one leg of the bridge it records runs a wideband codec (Opus, G.722, AMR-WB), and 8 kHz otherwise. A wideband call is therefore not recorded at narrowband quality.

#### Start and end

Recording starts when the user's leg enters the bridge, that is at answer. Ringing, early media and group greetings are not captured. It ends when the user leaves the bridge, by hangup or transfer-away.

The next participation after a transfer is evaluated on its own flags and, if recorded, gets its own row and file.

#### Internal calls

Internal calls with both parties flagged produce two recordings with identical content and swapped channels. This is accepted.

*Why:* deduplication would trade a rare redundancy for perspective and RBAC special-casing.

#### Never recorded

- unanswered calls;
- voicemail deposits, since the voicemail file is the record;
- feature-code service calls, since `*95`, `*96` and `*97` would duplicate voicemail audio into recordings.

#### Best effort

A snoop or mixing failure never affects the call. A failed mix leaves the raw per-leg files on the media volume for manual salvage, logs an error and is visible in `/metrics`. A `recordings` row asserts that a playable file exists.

#### On-demand recording and announcements

Pause and resume and on-demand recording are call-center features (§12). A recording announcement or beep remains the operator's responsibility (§11.6).

## 10.3 Operations layer & configuration REST API

### Operations layer

Every v1 operation is one module, `packages/api/src/lib/server/ops/<area>/<operation>.ts`. For example, `users.update` is `users/update.ts`, and `backups.targets.create` is `backups/targets/create.ts`.

Each module exports one `Operation` object, a plain record built with a `defineOperation` helper. The helper infers `In` from the schema and `Out` from the body:

```ts
type Operation<In, Out, Prepared = void> = {
  name: string
  description: string
  available?: (stack: { hostControl: boolean }) => boolean
  input: ZodType<In>
  output: ZodType<Out>
  problems?: ProblemStatus[]
  minRole: 'owner' | 'admin' | 'user'
  scope: 'any' | ((ctx: Context, input: In) => Promise<boolean>)   // required with minRole 'user'
  readOnly?: boolean
  ownerOnly?: (ctx: Context, input: In) => boolean | Promise<boolean>
  writesDatabase?: false
  confirm?: (ctx: Context, input: In) => Promise<string>
  audit?: false
  pureAction?: true
  entity?: (input: In, out: Out) => { kind: string, id: string | null }
  prepare?: (ctx, input: In) => Promise<Prepared>
  run(ctx: Context, input: In, prepared: Prepared): Promise<Out>
}

type Context = {
  actor: User
  db: Kysely
  now: string
  channel: 'rest' | 'mcp' | 'ui' | 'undo' | 'job'
  clientId?: string
  clientName?: string
  requestId: string
  effects: Effects
}
```

The fields of `Operation`:

| Field | Meaning |
| --- | --- |
| `name` | For example `users.update`. Stored as `audit_log.operation`; also the MCP tool name. |
| `description` | One line: the MCP tool description and the OpenAPI summary. |
| `available` | Whether this stack offers the operation, by its `HOST_CONTROL`. One it does not is unknown: 404, and absent from `tools/list` and the OpenAPI document (§6.3 "Host control"). Left out, every stack offers it. |
| `input` | Drives validation, OpenAPI and the MCP tool schema. |
| `output` | The result on the wire: the OpenAPI response and the MCP tool's `outputSchema`. |
| `problems` | The problem statuses `run` answers with besides the runner's (422, 403, 409). |
| `minRole` | The lowest role that may call the operation. |
| `scope` | Required with `minRole` `user`: whether what the input names is a user's own (§5.3). |
| `readOnly` | `true` for reads. It is the MCP `readOnlyHint`, so clients need not confirm them. |
| `ownerOnly` | Whether this call is one only an owner makes, by what the input names ("REST surface"). |
| `writesDatabase` | `false` marks a write that changes nothing in the database: a live-call action `core` carries out. |
| `confirm` | Present on destructive operations: the question a human must answer first. |
| `audit` | `false` takes a write out of the audit log (§5.7). |
| `pureAction` | `true` marks an audited call that changes no state of its entity (§5.8). |
| `entity` | On a write: the entity its `audit_log` row names. |
| `prepare` | Work too slow to hold the database, such as transcoding an upload or a Ringotel call. It only reads, and runs after the gates and before the transaction. |

The fields of `Context`:

| Field | Meaning |
| --- | --- |
| `actor` | The authenticated user. RBAC and audit use it. |
| `db` | The runner's transaction, in which body and audit entry commit together. For `readOnly` and `writesDatabase: false` it is the database itself. |
| `now` | One ISO 8601 instant per operation, for every timestamp it writes. |
| `channel` | How the call arrived; recorded in `audit_log.channel`. |
| `clientId` | The OAuth client behind the token, when there is one. |
| `clientName` | That client's name, for the audit entry. |
| `requestId` | The correlation id for the operation's log lines. |
| `effects` | What `run` accumulates for the runner: the audit diff, reload kinds and after-commit steps. |

#### Registry

A registry, filled by each area's `index.ts`, maps every name to its object. The REST route table, the MCP tool list and the OpenAPI document are all generated from that one map. This keeps the three surfaces from drifting.

#### Runner

One runner wraps every `run` and does the four things they share:

- It validates the input against `input`.
- It enforces `minRole`, and through `scope` the own-scope rules of §5.3 (a `user` reading only their own voicemails). For a `user` it checks the own scope before confirmation and before `run`, and answers 403 when what the input names is not their own. For a caller below `owner` it checks `ownerOnly` at the same point, with the same 403. `users.update` checks a role change and an owner's e-mail in its `run`.
- It writes the `audit_log` entry with the field-level diff.
- It performs config propagation (§3.1) after a config write.

The runner also builds the `Context`:

- It opens the transaction that `run` and the audit entry share. A call that writes nothing to the database gets none, so `api`'s connection serves other requests while the call waits on `core`.
- It fixes `now`.
- It records how the call arrived, so the trail can tell a person's own change from their assistant's.

`run` holds only what differs between operations.

#### Confirmation

An operation with `confirm` runs only after a human has answered its question. The question is built from the rows the input names, after the own-scope check and a 404 for an unknown id. An example: "Delete Anna Huber (extension 101)? The deletion can be undone for 30 days." The days are `settings.soft_delete_retention_days`; while that is NULL, the question says "at any time".

The runner enforces the confirmation per channel:

| Channel | How the human answers |
| --- | --- |
| MCP | Elicitation where the client supports it, else a `confirm: true` tool input (§10.5). |
| REST | The request body carries `confirm: true`. Without it the answer is 409 with the question text, so a client can show it and retry. |
| Tenant UI | The question is its dialog. |
| Undo and jobs | They never ask. |

These operations carry `confirm`:

- every `DELETE`
- `users.erase`
- `users.resetMfa`
- `devices.rotate`
- `devices.resendActivation`
- `personalAccessTokens.revoke`
- `provisioning.ringotelAdopt`
- `system.update`
- `system.reboot`

Of these, the following cannot be undone:

- the deletion of a voicemail or a recording
- the deletion of a personal voicemail greeting, which is outside the audit log (§5.7)
- `sipBans.lift`
- `users.erase`
- `users.resetMfa`
- `devices.rotate`
- `devices.resendActivation`
- `personalAccessTokens.revoke`
- `provisioning.ringotelAdopt`
- `system.update`
- `system.reboot`

*Why:* the guard is not a substitute for undo, which is what makes a wrong deletion cheap. It is there so that neither a human nor an assistant deletes by momentum.

#### Callers

The callers add transport and nothing else:

- the REST catch-all (`routes/api/v1/[...path]/+server.ts`), via a route table `(method, path pattern) → operation`
- the MCP server (§10.5), one tool per operation
- undo (§5.8), which replays `from` values through the owning operation
- the tenant UI's remote functions (§12), in the same process

### REST surface

- The base is `https://<host>/api/v1`.
- The API speaks JSON only.
- Every endpoint but the public OpenAPI document requires bearer auth: a JWT access token issued by the OAuth server, or a personal access token (§5.2).

The RBAC roles are `owner`, `admin` and `user`. There is any number of owners, at least one.

Only owners:

- change roles
- reset an owner's password
- change an owner's e-mail
- soft-delete an owner
- write or remove the `updateFailed` and `breakingUpdate` mail templates
- create an admin or owner
- undo the soft delete of an admin or owner, or the creation of an owner

An admin gets 403 for these, before any confirmation. The last owner with a password (§5.2) cannot be demoted or soft-deleted.

The sections below sketch the endpoints by area, each with the minimum role it needs.

#### Auth

Public, and outside the `/api/v1` base like `/oauth/*`:

- `POST /auth/resetRequest` sends the reset-link e-mail. It answers 404 while no relay is configured.
- `POST /auth/reset`

Tokens are issued exclusively via OAuth 2.1 (§5):

- `/oauth/authorize`: login and consent, PKCE
- `/oauth/token`
- `/oauth/revoke`
- `/oauth/register`: dynamic client registration, the fallback for clients without a Client ID Metadata Document
- discovery under `/.well-known/*`

#### Audit

Minimum role: admin.

- `GET /audit` lists the entries. Its filters are entity kind and id, actor, channel, client, operation, time range and `state` (`live`, `undone` or `all`).
- `POST /audit/{id}/undo` undoes one entry per call (§5).

#### Confirmation

These endpoints require `confirm: true` in the body. Without it they answer 409 with the question text ("Operations layer", "Confirmation"):

- every `DELETE`
- `POST /users/{id}/erase`
- `POST /users/{id}/resetMfa`
- `POST /devices/{id}/rotate`
- `POST /devices/{id}/resendActivation`
- `POST /personalAccessTokens/{id}/revoke`
- `POST /provisioning/ringotel/adopt`
- `POST /system/update`
- `POST /system/reboot`

#### Users

Minimum role: admin, with a self-service subset for `user`. A `user` calls the endpoints marked "own" on their own user id alone and gets 403 for another's.

| Endpoint | Minimum role | Behaviour |
| --- | --- | --- |
| `GET /users` | admin | |
| `POST /users` | admin | Returns the one-time set-password link; see below. |
| `GET /users/me` | user | The user the caller's credential acts as, in the shape of `GET /users/{id}`. A client can thus check whose personal access token it holds (§5.2). |
| `GET /users/{id}` | user (own) | |
| `PATCH /users/{id}` | user (own, the fields below) | See below. |
| `DELETE /users/{id}` | admin | Answers 409 with the blocking references (§5.9). |
| `POST /users/{id}/resetPassword` | admin | Same link semantics as `POST /users`. |
| `POST /users/{id}/resetMfa` | admin; owner for an owner | Removes the user's second factors and recovery codes, and ends their sessions, sign-ins in flight and the personal access tokens they hold (§5.2). |
| `POST /users/{id}/erase` | owner | §5.10 |
| `GET /users/{id}/forwarding` | user (own) | The rules in the shape the `PUT` takes, `sip` targets with their `headers`. A `user` sees an admin target as its marker ("Forward targets"). |
| `PUT /users/{id}/forwarding` | user (own) | Replaces the rules as a whole. A `user` can set no new or changed admin target; they keep one already set by sending back its marker ("Forward targets"). |
| `PUT /users/{id}/presence` | user (own) | Sets dnd. Outside the audit log (§5.7). |
| `PUT /users/{id}/voicemailGreeting` | user (own) | The personal greeting, a WAV or MP3 upload. Outside the audit log (§5.7). |
| `DELETE /users/{id}/voicemailGreeting` | user (own) | Removes the personal greeting. Outside the audit log (§5.7). |

`POST /users`:

- It takes an `email`, an `extension` or both. An owner or admin always needs an `email`.
- It returns the one-time set-password link. With a relay the link is mailed too. Without an e-mail the link is `null`.
- Reads return `null` for the one of `email` and `extension` that is absent.

`PATCH /users/{id}`:

- Setting `extension` to `null` answers 409 while the user has devices or ring-group memberships, or has no e-mail (§11.2).
- Setting `email` to `null` answers 409 for an owner or admin, and for a user without an extension (§11.2).
- Promoting a user without a password to owner returns the same set-password link (§5.2).
- A `user` may set these fields on themselves: `clir`, `rejectAnonymous`, `ringTimeoutS`, `notifyMissedCalls` and `findMe`.
- `callerIdDidId` is admin-set (§9.4).

#### Personal access tokens

Minimum role: `user` for their own tokens, admin for others'. An owner's tokens are owner-only.

| Endpoint | Minimum role | Behaviour |
| --- | --- | --- |
| `GET /users/{id}/personalAccessTokens` | user (own) | Lists the user's tokens, never their values, with `createdBy`, `createdAt`, `expiresAt`, `lastUsedAt` and `revokedAt`. |
| `POST /users/{id}/personalAccessTokens` | user (own) | Takes `name` and an optional `expiresAt`, and returns the token once. |
| `GET /personalAccessTokens` | admin | Every user's tokens, paginated, in the shape the list above gives them, each with its `user` (`id`, `name` and `email`). An admin's list leaves out owners' tokens. |
| `GET /personalAccessTokens/current` | any role | The token the caller authenticated with, in the same shape. 404 for a caller without one. |
| `POST /personalAccessTokens/{id}/revoke` | user (own) | §5.2 |

#### Devices

Minimum role: `user` for their own devices, `tls` only; admin for everything else. `plain` devices, reveal, rotate and resending the welcome mail are admin.

| Endpoint | Minimum role | Behaviour |
| --- | --- | --- |
| `GET /users/{id}/devices` | user (own) | |
| `POST /users/{id}/devices` | user (own) | See below. |
| `PATCH /devices/{id}` | user (own) | Changes the label, `allowedIps`, a `yealink` device's `ringtone`, and `mwiRingGroups` (§9.3 "MWI"). `POST` takes `mwiRingGroups` too. |
| `DELETE /devices/{id}` | user (own) | |
| `GET /devices/{id}/credentials` | admin | Reveals a `manual` or `yealink` device's connection settings. Audited. |
| `POST /devices/{id}/rotate` | admin | Sets a new password, re-pushes it and returns it. |
| `POST /devices/{id}/resendActivation` | admin | Sends a `ringotel` device's new welcome mail (§10.4 "Configuration and lifecycle"). |
| `POST /devices/{id}/provisioningLink` | admin | Returns a new provisioning link for a `yealink` device once, and revokes the one before (§10.4). |
| `GET /devices/{id}/blf` | user (own) | The device's key list (§10.4). |
| `PUT /devices/{id}/blf` | user (own) | Replaces the key list as a whole (§10.4). |

`POST /users/{id}/devices`:

- It takes the transport class, and an allowlist for `plain`.
- It refuses a `plain` device while both plain transports are disabled (§9.3).
- It returns a `manual` or `yealink` device's connection settings, and a `yealink` device's provisioning link (§10.4).

The `kind` of a key-list entry tells the entries apart:

- On a `ringotel` and on a `yealink` device: `{kind: "blf", ext}`, on an extension or parking slot.
- On a `yealink` device also:
  - `{kind: "quickDial", number, label}`
  - `{kind: "feature", feature, label}`
  - `{kind: "mailbox", ext, label}`
  - `{kind: "line"}`
  - `{kind: "empty"}`

#### Provisioning

Minimum role: owner.

- `POST /provisioning/ringotel/setup` takes the Ringotel `domain`, `region` and `packageid`. It runs `createOrganization` and `createBranch` (§10.4) and stores the ids in `settings`.
  - A `region` or `packageid` the account does not offer is refused with 422 before anything is created. The answer names the ones it does offer.
  - A domain the account already has is refused with 409. The answer names its organization and the adoption call that takes it over.
- `GET /provisioning/ringotel/options` lists those choices live (`getRegions`, `getPackages`), each package with the registrations per user it allows. The list is live since Ringotel adds regions and the packages are the account's own.
- `POST /provisioning/ringotel/adopt` takes over an organization that already exists instead (§10.4). It takes `orgId`, `domain` and an optional `branchId`, and is confirmed.

Setup and adoption set `ringotel_max_regs` to the package's value while it is still at its default (§11.4).

#### Trunks

Minimum role: admin.

| Endpoint | Behaviour |
| --- | --- |
| `GET /trunks`, `POST /trunks` | |
| `GET /trunks/{id}` | |
| `PATCH /trunks/{id}` | |
| `DELETE /trunks/{id}` | Answers 409 with the outbound routes and the owners of the live `sip` forward targets using the trunk (§5.9). |
| `PUT /trunks/order` | Takes the ordered trunk ids (§9.4 "Trunk order"). |
| `POST /trunks/{id}/reregister` | A `registration` trunk registers afresh (§9.4 "Provisioning and status"). 409 for an `ip` trunk; 503 while `core` or Asterisk does not answer. Audited as a pure action (§5.8). |
| `GET /outboundRoutes` | The ordered routes, each with its users, user groups and numbers. |
| `PUT /outboundRoutes` | Replaces the ordered routes as a whole. |

A trunk carries these fields:

| Field | Rule |
| --- | --- |
| auth mode | |
| inbound auth | |
| transport | Refused for a disabled transport (§9.4). |
| qualify | `true` unless given (§9.4 "Provisioning and status"). |
| diversion | `off`, `last` or `all`; `off` unless given (§9.4 "Forwarded calls"). |
| forwarded caller ID | `own`, `original` or `originalPreferred`; `own` unless given. The latter two are allowed only with caller-ID header `from` and diversion `last` or `all` (§9.4 "Forwarded calls"). |
| emergency | Required on create (§9.4 "Emergency trunks"). |
| codecs | |
| clir | |
| max channels | |
| hosts | |
| status | |

#### Extensions & DIDs

Minimum role: admin.

- `GET /dids`, `POST /dids`
- `PATCH /dids/{id}` edits the label and `target`, a forward target of any kind (§11.2). `number` is immutable, since inbound calls are matched by it.
- `DELETE /dids/{id}`
- `GET /didBlocks`, `POST /didBlocks`
- `PATCH /didBlocks/{id}` edits the label, digits and fallback target. `base` is immutable, since the DIDs inside are matched by it.
- `DELETE /didBlocks/{id}`

A number is the normalized international form or a provider's verbatim called-party string (§11.3).

#### Forward targets

A forward target is not a resource of its own. Every `target`, `fallbackTarget` and `closedTarget` that a DID, block, forwarding rule, OOO rule, schedule, menu or the tenant fallback carries is one of the kinds below. Each names a live row (404 otherwise).

| Kind | Shape | Notes |
| --- | --- | --- |
| `user` | `{ kind: 'user', userId }` | |
| `ringGroup` | `{ kind: 'ringGroup', ringGroupId }` | |
| `external` | `{ kind: 'external', external, ringTimeoutS, record, afterCall, fallback }` | `external` is in E.164 |
| `sip` | `{ kind: 'sip', trunkId, user, headers, ringTimeoutS, record, afterCall, fallback }` | §9.4 "SIP targets" |
| `webSocket` | `{ kind: 'webSocket', protocol, url, sampleRate, record, afterCall, fallback }` | §9.4 "WebSocket targets" |
| `mailboxUser` | `{ kind: 'mailboxUser', userId }` | |
| `mailboxRingGroup` | `{ kind: 'mailboxRingGroup', ringGroupId }` | |
| `menu` | `{ kind: 'menu', menuId }` | |
| `decision` | `{ kind: 'decision', decisionId }` | §10.1 step 7 "Decisions" |
| `httpRequest` | `{ kind: 'httpRequest', httpRequestId }` | §10.1 step 7 "HTTP requests" |
| `extension` | `{ kind: 'extension', extension, fallback }` | §10.1 step 7 "Templates" |
| `hangup` | `{ kind: 'hangup' }` | |

A `webSocket` target's `protocol` is `twilio` or `vonage`. Its `sampleRate` depends on the protocol, and every read returns it:

| `protocol` | `sampleRate` |
| --- | --- |
| `twilio` | 8000 |
| `vonage` | 8000, 16000 or 24000; 16000 unless given |

##### Templates in a target

These fields take a template in place of a fixed value (§9.4 "Templates"):

- `external`
- a `sip` target's `user` and header values
- a `webSocket` target's `url`

`extension` is always a template. A fixed destination is a `user`, `ringGroup`, `menu` or `decision` target instead.

A write is refused with 422 for:

- a template that is none
- a name the template reads that is neither a placeholder nor a live HTTP request
- an `extension` without a mustache

##### Options of a target

| Field | Kinds | Default | Meaning |
| --- | --- | --- | --- |
| `announcementAudioId` | every kind | `null` | A live audio asset of kind `announcement` that plays before the call goes on to the target, or before a `hangup` ends it (§10.1 step 7). 404 for an asset that is not live, 422 for another kind. |
| `record` | `external`, `sip`, `webSocket` | `false` | Records the calls the target answers ("Recording semantics", §10.2). |
| `fallback` | `external`, `sip`, `webSocket`, `extension` | `null` | Where the call goes when the target does not work: any target, with a fallback of its own, to any depth (§10.1 step 7). |
| `ringTimeoutS` | `external`, `sip` | `null` | 1 to 86400: how long the target rings before it counts as not working (§10.1 step 7). |
| `afterCall` | `external`, `sip`, `webSocket` | `null` | The target's after-call request, see below. |

- `record`, `fallback` and `afterCall` are refused on every other kind.
- Every read returns `announcementAudioId`, `fallback`, `ringTimeoutS` and `afterCall`.

##### After-call request of a target

`afterCall` is the target's after-call request (§10.6 "After-call requests").

A write gives `{ method, url, headers, body, contentType, secret, recordings }`:

- The HTTP request block (§10.6 "HTTP requests"), with `method` `POST` unless given.
- `secret`, the signing secret.
- `recordings`, a list of `download` and `delete`, empty unless given.

A read returns `{ method, url, headers, body, contentType, secretSet: true, recordings, lastStatus, lastDeliveryAt, failingSince, failedDeliveries, lastError, lastErrorAt }`, or `null` without a request. It returns a secret header without its value.

An operation that stores an after-call request answers the request as a read returns it, and records it in its audit entry in the same form. An operation that sets or drops one of the request's secrets, or deletes the request, cannot be undone (§5.8).

##### Writing a target

A write gives a target as a whole. It updates the target its place holds already (§11.2 `forward_targets`):

- the DID's
- the forwarding rule's of that condition
- the menu key's of those digits
- the decision case's at that position

The after-call request stays that target's:

- A write keeps the request's delivery health.
- It keeps the request's `secret` and the values of its secret headers wherever the write leaves them out.
- The fields only a read sets are ignored.
- A target that was read can therefore be written back, changed or not.
- A target that has no request has nothing to keep them from. That includes a new rule, key or case, and a target copied to another place. A missing `secret` or secret header value is then refused with 422.
- A write of the target without `afterCall`, or of a kind that takes none, deletes the request.

##### Published schema of a target

The published JSON Schema names the target `ForwardTarget`, since a fallback nests it:

- An MCP tool's input carries it under `$defs`.
- The OpenAPI document carries it under `components/schemas` (`ForwardTargetInput` for a request).

##### Admin targets

These are admin targets:

- a `sip`, `webSocket`, `decision`, `httpRequest` or `extension` target
- an `external` target with `record`, a template for its number or an `afterCall`

A decision is one since its cases may hold any of the others.

Only an `admin` or `owner` sets an admin target, wherever it is set and anywhere in a fallback chain. The check is the shared target writer's (`ops/forwardTargets.ts`). Every operation a `user` may call writes its targets through it.

**Reading.** A `user` reads a target as a marker when its chain holds an admin target anywhere. This applies to reading their own forwarding rules, OOO rules or opening hours, and to the answer to writing them.

- The marker is `{ managed: true, kind }` (`ManagedForwardTarget` in the published schemas).
- `kind` is that of the chain's first target: `external`, `sip`, `webSocket`, `decision`, `httpRequest` or `extension`.
- The marker shows nothing else of the chain: no number, trunk, user part, header, URL, the token a bot's URL carries or a decision's id.
- Targets carry no display name, so the marker has none.
- Admins and owners read the chain in full.

**Keeping.** A marker sent back in the same place keeps the chain as it is, its rows untouched.

- The same place is the same forwarding rule's condition, the same OOO rule or the same scope's opening hours, while that place holds such a chain of the same `kind`.
- Anywhere else the marker is refused with 422: under another condition, in a new OOO rule, or after an admin changed the kind.
- A `PATCH` of an OOO rule that leaves `target` out keeps the chain the same way.

**Writing.** What a `user` may write depends on what the place holds:

| Input of a `user` | Outcome |
| --- | --- |
| An admin target, in a place that holds no such chain | Refused with 403 |
| A target with an admin target in full, unchanged or not, in a place that holds such a chain | Refused with 422, naming the marker to send back instead |
| A `PUT` that leaves out a forwarding rule | The rule is removed like any other |
| Another target for an OOO rule or schedule | Replaces its target |

##### Headers of a `sip` target

A `sip` target's `headers` is a list of `{ name, value }` (§9.4 "Header templates"), for example `[{ "name": "X-Called", "value": "{{calledExtension}}" }]`. Every read returns it.

- A write that leaves `headers` out gets `X-Zamfono-Caller: {{callerNumber}}` and `X-Zamfono-Did: {{did}}`.
- `[]` sends none.

The write is refused with 422 for:

- a name other than `X-`, in any case, followed by 1 to 64 of `A-Z a-z 0-9 -`
- a name given twice, compared without case
- a value with a control character
- a value that is no template (§9.4 "Templates")
- headers whose size exceeds 2048 bytes

No count limit applies.

The size is the sum over the headers of:

- the name's length
- 2 for `: `
- the value's maximum rendered length, at most 256: its literal text, plus each plain placeholder's maximum, plus 256 for any other mustache (a helper call or an HTTP request's answer)

On a trunk whose `transport` is `udp`, headers larger than 150 bytes by that measure are written with the warning `sip target headers may push an INVITE over UDP trunk '<name>' past 1300 bytes`.

- An INVITE past about 1300 bytes risks IP fragmentation.
- 150 bytes is the room beside a baseline INVITE of 1150 bytes: the harness's forwarded INVITE over UDP, 1126 bytes without custom headers, rounded up.
- The warning is evaluated when a target is written alone. A trunk switched to UDP later warns for none of its targets.

#### Ring groups

Minimum role: admin.

- `GET /ringGroups`, `POST /ringGroups`
- `GET /ringGroups/{id}`, `PATCH /ringGroups/{id}`, `DELETE /ringGroups/{id}`
- `GET /ringGroups/{id}/forwarding` returns the rules in the shape the `PUT` takes, `sip` targets with their `headers`.
- `PUT /ringGroups/{id}/forwarding` replaces the `unanswered` and `unavailable` rules as a whole (§11.2).

A ring group carries its `extension`, members, strategy, timeouts, greeting and MoH, skip-busy and reject flags, recording flag and mailbox. Members are replaced as a whole when present.

`extension` on a write:

| Request | Left out | A value | `null` |
| --- | --- | --- | --- |
| `POST` | The next free extension | That extension | No extension |
| `PATCH` | | Gives or moves the extension, taking the BLF and mailbox keys watching it along | Removes the extension; the FK cascade drops those keys as a delete does |

- The audit diff records either `PATCH` change of the extension, and the keys a removal drops.
- A call ringing the group rings on meanwhile.
- Reads return the extension as `ext`, `null` for none.

#### User groups

Minimum role: admin.

- `GET /userGroups`, `POST /userGroups`
- `GET /userGroups/{id}`, `PATCH /userGroups/{id}`, `DELETE /userGroups/{id}`

Members may be nested. A write is cycle-checked.

#### Audio

Minimum role: admin.

- `GET /audio`, `POST /audio`. The kinds are `greeting`, `moh`, `vmGreeting` and `announcement`.
- `PATCH /audio/{id}` changes the label.
- `DELETE /audio/{id}`

Every column that references an asset names its kind (§11.2). Naming an asset of another kind is refused with 422, one that is not live with 404.

`POST /audio` and `PUT /users/{id}/voicemailGreeting` answer 507 while the media volume is at its limit (§10.2 "Greetings and audio", §11.6 "Media storage limit").

#### Voicemail

Minimum role: user. A `user`'s own voicemails are those of the personal mailbox and of the mailboxes of ring groups the user belongs to. An admin reaches all.

- `GET /voicemails?userId=&ringGroupId=&read=&from=&to=` lists voicemails. `userId` and `ringGroupId` select that user's or ring group's mailbox.
- `GET /voicemails/{id}/audio` returns the file; over MCP a download link (§10.5).
- `PATCH /voicemails/{id}` marks a voicemail read or unread (`read`).
- `DELETE /voicemails/{id}`

#### Recordings

Minimum role: admin.

- `GET /recordings?callId=&userId=&from=&to=`
- `GET /recordings/{id}/audio` returns the file; over MCP a download link (§10.5).
- `DELETE /recordings/{id}`

The audio and the deletion are also open to the recording link an after-call request carried, for that one recording (§10.6 "After-call requests").

#### Call history

Minimum role: user for their own calls (as caller, callee or answerer), admin for all.

`GET /calls?direction=&from=&to=&userId=&ringGroupId=&status=&parentCallId=` lists the calls.

- `parentCallId` selects the rows whose `parent_call_id` is that call: its transfer, added and park legs (§10.2).
- For a `user`, `parentCallId` yields only the rows in their own scope, so another's call yields an empty list.
- `parentCallId`, `from`, `to` and `status` apply to the history only. They are ignored with `live=true`.

`GET /calls/{id}` returns one ended call with:

- its `log`. For a `user`, `***` replaces the values of its SIP messages' `X-`, `Authorization` and `Proxy-Authorization` headers and their SDP `a=crypto` lines. The header names are kept.
- its `qos` rows (§7): each leg's `channelId`, `role`, `jitterMs`, `lossPct`, `rttMs`, `rxPackets` and `txPackets` (§11.2 `call_qos`).
- `childCallIds`, the ids of the ended rows whose `parent_call_id` is this call: its direct children only, by `started_at`. A `user` gets only those in their own scope.

#### Presence log

Minimum role: admin.

`GET /presence/log?at=&userId=` returns the status snapshot at a past timestamp.

#### Time filters

The time filters of these reads are `from` and `to` of `GET /audit`, `GET /calls`, `GET /recordings`, `GET /voicemails` and `GET /stats`, and `at` of `GET /presence/log`.

| Value | Read as |
| --- | --- |
| An ISO 8601 date-time (seconds optional) with an offset or `Z` | The instant it names |
| A date-time without an offset | A local time in the tenant's time zone (§11.4 `timezone`) |
| A date alone | Its midnight, as a local time in the tenant's time zone |
| A local time that a DST change skips or repeats | The earlier of its two possible instants |

A range is half-open, `[from, to)`. A date alone as `to` covers that whole day, up to the next local midnight.

#### Statistics

Minimum role: admin.

`GET /stats?metric=&from=&to=&bucket=&ringGroupId=` computes one metric per bucket, on demand from `calls`. There are no rollup tables at this scale.

| Metric | Value |
| --- | --- |
| `callVolume` | The number of calls or offers |
| `answerRate` | The answered among those that ended answered, missed or busy |
| `ringToAnswer` | The mean seconds from `started_at` to `answered_at` of the answered; for a call a `hangup` target answered with its announcement, that includes the announcement (§10.1 "Announcement and hangup") |
| `avgCallLength` | The mean seconds from `answered_at` to `ended_at` of the answered; for an offer the member's part; for a call a `hangup` target answered, only what follows the announcement |

Buckets:

- `bucket` is `minute`, `hour`, `day` or `week`.
- Buckets align to the tenant clock (§11.4 `timezone`): the local hour, local midnight, local Monday midnight (ISO week). A day across a DST change therefore lasts 23 or 25 hours. A minute is the same in every zone.
- A request has at most 10080 buckets; more is refused with 422.
- A call counts in the bucket of its `started_at`.

What counts:

| Request | Counted | Answered when |
| --- | --- | --- |
| Without `ringGroupId` | Each call once, as its top-level row (`parent_call_id` NULL) | Its status is `answered` |
| With `ringGroupId` | Each offer to that group: every row with that `ring_group_id`, a transfer into it included | A member took it (`answered_by_user_id` set) |

#### Phone book

Minimum role: user to read, admin to write.

- `GET /contacts`, `POST /contacts`
- `GET /contacts?q=` returns the contacts whose name, company or numbers match as in `GET /search` (§10.2 "Search").
- `GET /contacts/{id}`, `PATCH /contacts/{id}`, `DELETE /contacts/{id}`

A contact carries `phones: [{ label, number }]`. A `PATCH` that includes `phones` replaces the set.

#### Blocklist

Minimum role: admin.

- `GET /blockedNumbers`, `POST /blockedNumbers`
- `DELETE /blockedNumbers/{id}`

An entry has `number` in E.164, `isPrefix` and `label`. `rejectAnonymous` is a `PATCH /users/{id}` field, self-service.

#### SIP bans

Minimum role: admin (§5.6).

- `GET /sipBans` lists the bans. `state` is `active`, `ended` or `all`, `active` unless given.
- `DELETE /sipBans/{id}` (`sipBans.lift`) ends an active ban now, on its protocol alone. Its row is kept as history. Not undoable.
- `GET /sipAllowlist`, `POST /sipAllowlist`
- `DELETE /sipAllowlist/{id}`

Each ban has:

- `address`
- `protocol`: `udp`, or `tcp` for TCP and TLS
- `step` and `failures`
- `createdAt`
- `expiresAt`: `null` for a permanent ban
- `liftedAt` and `liftedBy`

An allowlist entry has `address`, an IP address or CIDR range of either family, and `label`. A new entry ends the active bans it covers.

#### Parking

Minimum role: admin; user for `GET /parking/calls`.

- `GET /parking/slots` returns the set of parking-slot extensions.
- `PUT /parking/slots` replaces the set as a whole. The primary key refuses a slot that collides with a user's or group's extension.
- `GET /parking/calls` lists the calls parked right now (§10.2 "Call parking").

#### Menus

Minimum role: admin.

- `GET /menus`, `POST /menus`
- `GET /menus/{id}`, `PATCH /menus/{id}`, `DELETE /menus/{id}`
- `GET /menus/{id}/targets`, `PUT /menus/{id}/targets`: the DTMF map, replaced as a whole.

A menu has a name, greeting, timeout, attempts, fallback, dial-by-extension and `extension`. `extension` works as for ring groups, but left out on `POST` it means none.

#### Decisions

Minimum role: admin.

- `GET /decisions`, `POST /decisions`
- `GET /decisions/{id}`, `PATCH /decisions/{id}`
- `DELETE /decisions/{id}` answers 409 with the targets outside the decision naming it (§5.9).
- `POST /decisions/{id}/dryRun` answers which case a call would take.

A decision has these fields (§10.1 step 7 "Decisions"):

- `name`, unique among live decisions
- `cases`, each `{ when, target }`, replaced as a whole
- `default`, the target when no case matches
- `extension`, as for ring groups, but left out on `POST` it means none

##### Dry run

The input describes the call:

| Field | Meaning | Left out |
| --- | --- | --- |
| `at` | An instant, read as the time filters read one | Now |
| `caller` | `{ number }`, `null` for withheld, or `{ userId }` | |
| `direction` | `inbound` or `internal`. Opening hours apply to an inbound call alone. | `inbound` for a number, `internal` for a user |
| `presence` | A status per user id, standing in for their effective status | |
| `values` | An object standing in for what templates read, by placeholder or HTTP request name | |

`values` goes on top of what a call that does not exist has: the caller's number, the direction, the language and `at` as its start.

The answer holds:

- Each decision evaluated, with:
  - the case taken, `null` for the default
  - its target
  - each case's conditions as `{ type, matched, value, conditions }`. `value` is the input the condition read: the tenant-local weekday and time, the date, the caller or the status.
- `loop`: the decision met again.
- `target`: the target they resolve to, a template in it as written.
- `invalid`: the field and rendered value of that target where its template renders no usable value for these values (§10.1 step 7 "Templates"), `null` otherwise.
- For a user, ring group or menu: the OOO rule in effect (`ooo`), else the opening hours that apply (`hours`, with `open`) (§10.1 steps 2-3).

The dry run is evaluated in `core`, where presence and hours live. It answers 503 while `core` does not answer.

Nothing is dialled, sent or changed. An HTTP request the decisions lead to is therefore where the run ends.

#### Out of Office

Minimum role: user for their own, admin for all.

- `GET /users/{id}/ooo`, `POST /users/{id}/ooo`
- `GET /ringGroups/{id}/ooo`, `POST /ringGroups/{id}/ooo`
- `GET /menus/{id}/ooo`, `POST /menus/{id}/ooo`
- `GET /tenant/ooo`, `POST /tenant/ooo`
- `PATCH /ooo/{id}`, `DELETE /ooo/{id}`

#### Opening hours

Minimum role: user for their own, admin for all. Each path takes `GET`, `PUT` and `DELETE`:

- `/users/{id}/hours`
- `/ringGroups/{id}/hours`
- `/menus/{id}/hours`
- `/tenant/hours`

#### HTTP requests

Minimum role: admin (§10.1 step 7 "HTTP requests").

- `GET /httpRequests`, `POST /httpRequests`
- `GET /httpRequests/{id}`, `PATCH /httpRequests/{id}`
- `DELETE /httpRequests/{id}` answers 409 with the targets outside the request naming it (§5.9).

| Field | Rule |
| --- | --- |
| `name` | Unique among live requests, and the name templates read the answer under. A letter, then letters, digits or `_`, and none of the placeholders, the helpers or `cdr`; 422 otherwise. |
| `request` | The HTTP request block of §10.6 "HTTP requests", with `method` `GET` unless given and an optional `secret`. Replaced as a whole. |
| `timeoutS` | 1 to 86400, 5 unless given |
| `target`, `errorTarget` | Forward targets |

- A read returns the `secret` as `secretSet`. A write that leaves `secret` out keeps it, and `null` removes it.
- A write that sets or keeps a secret or a secret header cannot be undone (§5.8).

#### Webhooks

Minimum role: admin.

- `GET /webhooks`, `POST /webhooks`
- `PATCH /webhooks/{id}`, `DELETE /webhooks/{id}`

A webhook has a URL, a secret, `headers` as §10.6 "Request headers" has them, an event-type filter and an active flag. Its delivery status is `lastStatus`, `lastDeliveryAt`, `failingSince`, `failedDeliveries`, `lastError` and `lastErrorAt` (§10.6).

#### Mail templates

Minimum role: admin. Only owners write `updateFailed` and `breakingUpdate`. See §10.2 "Mail".

- `GET /mailTemplates` lists the effective templates in `settings.language`, each marked `builtin` or `tenant`.
- `GET /mailTemplates/{kind}/{language}`, `PUT /mailTemplates/{kind}/{language}`, `DELETE /mailTemplates/{kind}/{language}`. An override of any other kind never reaches an owner, who gets the shipped mail.
- `POST /mailTemplates/{kind}/test` sends the effective template to the caller with sample values, an owner included.

#### Backups

Minimum role: admin.

- `GET /backups/targets`, `POST /backups/targets`
- `PATCH /backups/targets/{id}`, `DELETE /backups/targets/{id}`
- `GET /backups/runs` returns history and status.
- `POST /backups/runs` starts a run.
- `GET /backups/runs/{id}`

A target's write-only `secret` is a JSON object. It holds `resticPassword` and the backend credentials its kind takes, and nothing else:

| Kind | Backend credentials |
| --- | --- |
| `sftp`, `ftp`, `ftps`, `webdav` | `username`, `password` |
| `s3` | `accessKeyId`, `secretAccessKey` |

A change of a target's `kind`, or of its `params` except `forget`, needs its `secret` again (§5.4).

A run carries `bytesAdded` and `bytesTotal` (§6.5).

#### Settings

Minimum role: admin; owner for the columns marked 👑 in §11.4.

`GET /settings` and `PATCH /settings` carry the columns of the singleton row (§11.4) under their wire names.

- Unknown fields are rejected.
- Each 🔒 secret is read as its `<name>Set`.
- A change to the tenant's Ringotel profile reaches Ringotel after the write committed. A refusal is a `warnings` entry of the result, never a failed write (§10.4 "Tenant profile push").

#### Live calls

Minimum role: user in their own scope, admin for all.

| Endpoint | Behaviour |
| --- | --- |
| `GET /calls?live=true` | The calls in progress, see "Fields of a live call" below. |
| `POST /calls` | Click-to-dial (§10.2). Takes a target, an optional `userId` for admins, `deviceId` (one device of that user's to ring alone) and `clir`. |
| `POST /calls/{id}/transfer` | Takes a `target`, with `voicemail` for the target's mailbox, or `toCallId`, the consultation (§10.1 "Transfers and pickup"). `legId` is the leg that moves, with `toCallId` the held one. |
| `POST /calls/{id}/pickup` | |
| `POST /calls/{id}/hangup` | With `legId`, hangs up that leg alone, as its phone hanging up would. Without it, the whole call. |
| `POST /calls/{id}/park` | `legId` is the party parked (§10.2 "Call parking"). |
| `POST /calls/{id}/consult` | `legId` is the party held. The target is dialled from the other side. |
| `POST /calls/{id}/parties` | Adds a third party (§10.2 "Three-way calls"). |
| `POST /calls/{id}/hold` | `legId` is the party held. |
| `POST /calls/{id}/resume` | |
| `POST /calls/{id}/decline` | Declines the actor's own ringing legs (§10.1 steps 4 and 5). |

Hold and resume happen in the core, so the phone does not show them (§10.2 "Hold music"). Hangup, transfer and park work as usual while a call is held.

##### Fields of a live call

Each call carries:

- `callId`, `direction`, `from`, `to`, `state` and `startedAt`
- `ringGroupId`, its ring-group context
- `userIds`, the users the call concerns now: its caller, callee and answerer, and every user with a leg ringing or up in it
- `legs`, the parties in it now

Each leg carries:

- `id`. It is the core's own, not Asterisk's, and stays the leg's while it is in the call.
- `role`: `caller`, `callee`, or `added` for a party added to the call (§10.2 "Three-way calls").
- `state`: `ringing` (the caller's while the call rings), `up` or `held`.
- Whichever applies of `userId`, `deviceId`, `trunkId` and `target`. `target` is the number or SIP target a trunk leg dials.

##### The leg an action takes

Without `legId`, transfer, park, consult and hold take the actor's other party. An actor with no channel in the call must name a leg.

| Condition | Answer |
| --- | --- |
| No `legId` from an actor with no channel in the call | 422 |
| A leg the call does not hold | 404 `legNotFound` |
| A leg still ringing | 409 `legNotUp` |
| An added party's leg, or an added party's own call | 409 `notBridged` |
| With `toCallId`, a leg other than the held party | 409 `notHeld` |
| Park, with every slot taken | 409 `noFreeSlot` |
| Decline, when none of the actor's legs rings | 409 |

##### A user's own scope

- The live calls list a call the `user` placed, was called on or answered, or in which a leg of theirs rings or is up right now.
- A `user` transfers, parks, hangs up, consults on, adds to, holds or resumes only:
  - a call they placed, while their own channel is in it
  - a call they have a leg up in

#### Search

Minimum role: user.

`GET /search?q=` searches users, ring groups, decisions, menus and contacts (§10.2 "Search").

#### Health

Minimum role: none (public, unauthenticated). The endpoint is served through the proxy so the §7 external uptime check can reach it.

`GET /healthz` answers `application/health+json` (§6.3 "Health"), with 200 for `pass` and `warn` and 503 for `fail`.

| Request | Answer |
| --- | --- |
| With `Authorization: Bearer <METRICS_TOKEN>` (§7) | The full document with its `checks` |
| Without credentials, with a wrong token, and always while the variable is unset | The top-level `status` alone |

`system.health` gives admins and owners the full document too.

The checks:

| Check | `fail` | `warn` | Other fields |
| --- | --- | --- | --- |
| `database:status` | While the database cannot be opened or read, or a migration is pending. The checks read from tables are left out meanwhile. | | `output`: `closed` or `migrationPending` |
| `core:reachable` | While `core` does not answer within three seconds. Else `core`'s own `core:database` and `core:ari` join it. | | |
| `core:database`, `core:ari` | While down | | |
| `certificate:sync` (§6.4) | For `missing`, `failed` and `expired` | For `unknown`, `pending` and `expiring` (`pass` for `ok`) | `observedValue`: the sync's state; `time`: the last pass |
| `sipBan:helper` (§5.6, §9.1) | While the ban helper does not run: its heartbeat in `sip_ban_helper.status` is older than 60 seconds, or the list it applied is not the one `api` last rendered | | `time`: the heartbeat |
| `trunks:emergency` | While no trunk carries emergency calls (§9.4 "Emergency trunks") | | |
| `mail:relay`, only while a relay is configured (§10.2 "Relay check") | | Before the first outcome, and while the last check or send failed | `output`: the class of the failure, with its `time` |
| `secrets:keyRotation` (§5.4) | | While `observedValue` is not 0 | `observedValue`: the blobs the current key cannot decrypt |
| `config:propagation` | | While a config propagation is owed (§3.1 "Config propagation") | |
| `config:render` (§3.1 "Config propagation") | | While `observedValue` is not 0 | `observedValue`: the rows the latest render left out; `output`: `skipped` with the `warn`, naming none of them |
| `ringotel:profile` | | While a tenant profile change has not reached Ringotel (§10.4 "Tenant profile push") | |
| `ringotel:roster` | | While a roster change has not reached Ringotel (§10.4 "Colleague presence") | |
| `update:automatic` | | From an automatic update's first failed attempt until an update succeeds (§6.3 "Automatic updates") | |
| `media:storage`, only while `MEDIA_STORAGE_MAX` is set (§11.6 "Media storage limit") | | While at or over the limit | `observedValue`: the space the media volume's files take, in bytes |

The document carries no version, neither the stack's nor a release's, nothing else of releases, and no configuration values.

#### API catalog

Minimum role: none (public, unauthenticated).

`GET /.well-known/api-catalog` (RFC 9727) answers `application/linkset+json` (RFC 9264) with `profile="https://www.rfc-editor.org/info/rfc9727"`. It holds one link context, anchored at `https://<FQDN>/api/v1`. Each link is an absolute URL on the FQDN:

| Relation | Target | Media type |
| --- | --- | --- |
| `service-desc` | `/api/v1/openapi.json` | `application/vnd.oai.openapi+json` |
| `status` | `/healthz` | `application/health+json` |

#### Icons

Minimum role: none (public, unauthenticated).

| Endpoint | Icon |
| --- | --- |
| `GET /favicon.ico` | |
| `GET /favicon.svg` | Black, white under a dark color scheme |
| `GET /logo.svg`, `GET /logo.png` (192 px) | For a light background |
| `GET /logoDark.svg`, `GET /logoDark.png` | For a dark background |

They are static files of `packages/api/static/`. The MCP `serverInfo` names them (§10.5), and the authentication pages link them (§5.2). They are at the paths a client that shows a domain's favicon asks for.

#### CORS

Every endpoint that needs no authentication and serves clients on other origins answers any origin with `Access-Control-Allow-Origin: *`, never with credentials:

- `/healthz`
- `/api/v1/openapi.json`
- `/.well-known/api-catalog`
- the discovery documents under `/.well-known/*`
- the icons
- `/oauth/register`, `/oauth/token` and `/oauth/revoke`

`api` answers an `OPTIONS` preflight to one of them itself: 204, with the endpoint's methods, `Authorization` and `Content-Type` as the allowed headers, and a max age of a day.

These carry no CORS headers:

- the pages a browser navigates to: `/oauth/authorize`, `/oauth/callback`, and the authentication, upload and secret pages
- the password-reset endpoints `/auth/resetRequest` and `/auth/reset`, which only the stack's own pages call
- every authenticated or internal path

#### System

Minimum role: user, for `GET /system/info` in part. The other operations need the role in the table.

| Endpoint | Operation | Minimum role | Behaviour |
| --- | --- | --- | --- |
| `GET /system/info` | `system.info` | user | See "Fields of `system.info`" below. |
| `GET /system/health` | `system.health` | admin | The full health document `/healthz` computes, `status` and `checks` (§10.3 "Health"). `/healthz` shows it only to the bearer of `METRICS_TOKEN`. |
| `POST /system/updateCheck` | `system.checkUpdate` | admin | Asks GitHub for the latest release now, at most once a minute, and answers with `system.info`'s `update`. 503 with `Retry-After` while GitHub's rate limit is spent (§6.3 "Updates"). |
| `POST /system/update` | `system.update` | owner, with confirmation | Hands the update to the host agent once a backup run finished `ok` within the hour, refused otherwise. `version` is optional; `breaking: true` takes a breaking release. Not undoable. |
| `POST /system/hostCheck`, with `HOST_CONTROL` only | `system.checkHost` | admin | Has the host agent read the host now and answers with `system.info`'s `host`. The host job follows at once (§6.3 "Host control"). |
| `POST /system/reboot`, with `HOST_CONTROL` only | `system.reboot` | owner, with confirmation | Reboots the host now or at the next maintenance moment, as `when` says: `now` or `maintenance` (§6.3 "Host control"). Not undoable. |

##### Fields of `system.info`

| Field | Content |
| --- | --- |
| `api` | The version and commit `api` runs (§7 "Version"), with its process's `startedAt` |
| `core` | The version and commit `core` reports (§7 "Version"), with its process's `startedAt` and its `asteriskStartedAt` (§10.4 "After a restart"); `null` while `core` does not answer within three seconds |
| `update` | The latest release, whether `system.update` takes it, and the last update's outcome with who asked for it (§6.3 "Updates") |
| `autoUpdate` | `enabled` (`settings.auto_update`) and `failed` (§6.3 "Automatic updates"). `failed` is `{ version, reason, at, attempts }`: the release, reason and time of the last automatic update's failure and the failed attempts on that release. It stands until an update succeeds, else it is `null`. |
| `maintenanceGate` | For each of `certSync`, `autoUpdate` and, with `HOST_CONTROL`, `reboot`: the time (`at`) and `reason` the maintenance gate last gave up on it, else `null` (§6.4 "Maintenance gate") |
| `ringotel.profilePending` | Whether a tenant profile change has not reached Ringotel yet (§10.4 "Tenant profile push") |
| `ringotel.rosterPending` | Whether a roster change has not reached Ringotel yet (§10.4 "Colleague presence") |
| `mail` | The relay's last check or send, `{ ok, at, error }`. On a failure `error` holds its class and the relay's own message. `null` while no relay is configured or before the first outcome (§10.2 "Relay check"). |
| `host`, with `HOST_CONTROL` only | See below (§6.3 "Host control"). |
| `skippedConfigRows` | The rows the latest config render left out, each `{ type, id, field }`, never the value (§3.1 "Config propagation") |
| `stack` | `domain`, the `FQDN`, and `ipv4`, the address SIP and media use (§6.1): `EXTERNAL_IPV4` in the ports mode and `STACK_IPV4` in the macvlan mode |

`host` carries the following, or is `{ unavailable }` while the host agent's report cannot be read:

- `rebootRequired`: `{ since, packages }` while the host waits for a reboot, else `null`
- `rebootScheduled`: `{ at, by }` of the reboot an owner scheduled, else `null`
- `rebootRefused`: why `system.reboot` is refused

A `user` gets `api`'s `version` and `stack` alone.

*Why:* everything else diagnoses the stack, and an error text, a commit or a package name helps an attacker more than a user.

#### Metrics

Minimum role: the bearer of `METRICS_TOKEN` from `.env`. The endpoints answer 404 while it is unset.

- `GET /metrics` (Prometheus, §7)
- `GET /metrics/litestream`, with continuous replication (§6.5)

#### Versioning

The URL prefix is `v1`. Within v1, changes are additive only.

#### Conventions

##### Casing on the wire

Every name a client sees has one casing on the wire, camelCase:

- path segments (`/ringGroups`, `/mailTemplates/missedCall/de`)
- query parameters (`?ringGroupId=`)
- JSON fields
- enum values (`noAnswer`)
- event scopes
- operation names
- mail placeholders

The exceptions are the `X-Zamfono-Signature` header and the paths, parameters and fields standards fix:

- `/oauth/token`, `/.well-known/…`, `/healthz` and `/metrics`
- the snake_case parameters and fields of OAuth 2.1 and the discovery metadata
- RFC 6750's `access_token` query parameter

##### Mapping to the database

- Columns are snake_case in the database (§11.1). The operations' zod schemas name the wire fields, and Kysely's `CamelCasePlugin` maps column names.
- The plugin is configured with `maintainNestedObjectKeys: true`. Otherwise it recurses into any value that is already an object and rewrites the keys inside JSON columns. JSON columns are therefore parsed in the operations layer, after the row is mapped.
- Enum values are stored camelCase (§11.1), so they need no mapping.
- Storage suffixes do not cross the boundary: `codecs_json` is `codecs` and carries a JSON value, `sso_client_secret_enc` is the write-only `ssoClientSecret`.
- A unit suffix such as `ringTimeoutS` is meaning, and crosses.

##### Secrets on the wire

The secrets are every `*_enc` column: the 🔒 settings, a trunk's `password`, and the `secret` of a webhook, an after-call request, an HTTP request and a backup target. The secret headers of the first three are in §10.6 "Request headers".

A secret is never returned. A read carries the read-only boolean `<name>Set` instead (`smtpPasswordSet`, `passwordSet`, `secretSet`), saying whether one is stored.

A write treats a secret as a merge patch:

| Value in the write | Effect |
| --- | --- |
| Omitted | Keeps it |
| `null` | Clears it; 422 where the secret is required |
| A string, whatever the string | Sets it |

A write that changes where a stored secret is sent must carry it too, or answers 422 (§5.4).

##### Lists

List endpoints page as Google's AIP-158 has it. The parameters:

| Parameter | Rule |
| --- | --- |
| `?pageSize=` | Left out or 0: 50. At most 200; a larger value counts as 200. A negative one is refused with 422. |
| `?pageToken=` | Opaque. Valid only for the list that handed it out and the request's other parameters it was handed out for; any other is refused with 422. |
| `?skip=` | The items to skip from the token's position or the start. |

They return `{ items, nextPageToken, totalSize }`:

- `nextPageToken` is `null` on the last page.
- `totalSize` is the exact count of the list's items under the request's filters.

The lists that grow without bound sort as AIP-132 has it. `?orderBy=` is a comma-separated list of fields, each ascending unless followed by ` desc`. Ties are ordered by id. Another field is refused with 422. Left out, each list keeps its own order.

| List | Fields of `orderBy` |
| --- | --- |
| Call history | `startedAt`, `endedAt` |
| Audit log | `createdAt` |
| Recordings | `createdAt`, `durationS` |
| Voicemails | `createdAt`, `durationS`, `caller` |
| Contacts | `displayName`, `createdAt` |

##### Errors

Errors are RFC 9457 `application/problem+json`.

**Failures of `core`.** This applies to an operation that reads from or acts through `core`: the live calls list, the parked calls, a call action and the own-scope check before it.

- It answers `core`'s refusal with `core`'s status and reason.
- It answers any other failure of `core` with 503, `core` not answering included.
- The exceptions are `system.info`'s `core: null` ("System") and a trunk's `unknown` status (§9.4 "Provisioning and status").

**Validation issues.** Two problems list validation issues: a 422 for an invalid input, and `audit.undo`'s 409 for a change its operation can no longer take.

- The problem carries the issues under `errors`, in order from the first.
- It carries as many as fit as a JSON array into a quarter of the 512 KiB request body limit (§10.2 "Greetings and audio").
- `errorsOmitted` counts the issues left out. The member is present only when there are any.

*Why:* the quarter leaves room for an MCP tool error, which carries the problem as its structured content and again serialised as text (§10.5), so no refusal is larger than a request may be. Unbounded, a 512 KiB body could draw some 170,000 issues and 23 MB of JSON.

#### OpenAPI document

An **OpenAPI 3.1 document** is generated at build time from the REST route table and the operations' zod schemas (JSON Schema export). The same schemas drive request validation, remote-function validation and the MCP tool definitions (§10.5).

- The document is generated twice: once without and once with the operations only host control offers (§6.3 "Host control").
- `api` serves the static file its `HOST_CONTROL` calls for at `/api/v1/openapi.json`. The other's own path answers 404.
- The document is public like `/healthz`, since it is the same for every stack set up alike and carries no tenant data.

##### Responses

Each operation's responses are its `output` and the problem statuses it answers with. The `output` is, for a list, its `{ items, nextPageToken, totalSize }` page, and for a file its bytes in each media type it comes in. The problem statuses:

| Status | When |
| --- | --- |
| The operation's own `problems` | |
| 422 | |
| 403 | With a minimum role above `user`, or with an own scope |
| 409 | With `confirm` |
| 401 | For a missing token |
| 400 | For a JSON body that is no object |

##### Tags and descriptions

- Each operation carries one tag, its area: the first part of its name (`users`, `devices`, `hours`).
- The document lists every tag it uses with a line on its area and, where the admin guide has a topic on it, a link to that topic. A viewer or a generated client thus groups the operations by area.
- `info` describes the API (authentication, problems, pages, confirmation, undo, the MCP guide). It names the API's licence and, as its contact, the public repository's issues.
- `externalDocs` links the admin guide.
- The guide's links point at the repository's main branch, since the document is built before the image learns its release.
- Each parameter carries its field's description. An `{id}` whose field has none names the path it is an item of ("The id of the `/users` item.").
- Each option of a `oneOf` or `anyOf` that a property fixed to one value tells apart is titled by the union's name and that value (`ForwardTarget: user`, `ForwardTargetInput: user`, `scope: user`). The union's name is its schema's in `components`, or else the field holding it. Viewers label an option and code generators name its type this way.
- A union whose options no fixed value tells apart titles them itself (`OutsideCaller`, `UserCaller`).

##### Schema names

| Schema | Name | Examples |
| --- | --- | --- |
| A resource | Its own | `User`, `Device`, `OooRule`, `Settings`, … |
| A part several operations share | Its own | `Scope`, `OpeningHours`, `DeviceKey`, `UpdateRun`, `Release` |
| A part a resource holds | Its own | `ContactPhone`, `DecisionCase`, `MenuTarget`, `RingGroupMember`, `TrunkHost`, `HttpHeader`, `SipHeader`, … |
| A part only a request takes | Its own, ending in `Input`, which the document keeps as it is | `TrunkHostInput`, `HttpHeaderTemplateInput` |
| A list's page | After its item | `UserPage` |
| A write's result: the resource with the `warnings` its commit may add | After the resource | `UserWriteResult` |
| Any other result | After its operation | `users.setPresence` → `UsersSetPresenceResult` |

The document lifts each named schema into `components/schemas` and refers to it wherever it appears. A generated client thus has one type per resource and a name for every result.

Where a named schema is a request's or an MCP tool's whole input or output, the published schema writes it out in full at the root. REST reads a body's fields there, and an MCP client a tool's `properties`. The OpenAPI document's responses keep the reference.

## 10.4 Device provisioning (modular)

A device has one of three kinds:

| Kind | What it is |
| --- | --- |
| `manual` | a SIP softphone or desk phone set up by hand |
| `yealink` | a Yealink desk phone that fetches its configuration from the stack |
| `ringotel` | the user's Ringotel apps, provisioned through the Ringotel Admin API |

### Provider interface

Provisioning is a pluggable interface. Its one MVP implementation is `ringotel`. The other two kinds need no provider: a `manual` device is set up by hand (`manual` below), and a `yealink` phone fetches its configuration (`yealink` below).

```ts
interface ProvisioningProvider {
  onDeviceCreated(device, sipCredentials): Promise<{ remoteId } | null>
  onDeviceDeleted(device): Promise<void>
  onCredentialsRotated(device, sipCredentials): Promise<{ remoteId } | null>
  onDeviceBlfChanged?(device, keys): Promise<void>
  onRosterChanged?(users): Promise<void>
  onTenantProfileChanged?(settings): Promise<void>
  onPbxRestarted?(): Promise<void>
  resendActivation?(device): Promise<void>
}
```

| Hook | Called for | Ringotel's implementation |
| --- | --- | --- |
| `onDeviceCreated` | a new device; returns the provider's user id, for the audit entry | `createUser` |
| `onDeviceDeleted` | a deleted device | `deleteUser` |
| `onCredentialsRotated` | `POST /devices/{id}/rotate` (§5.2) | `updateUser` |
| `onDeviceBlfChanged` | `PUT /devices/{id}/blf` | `updateUser` with `options.blfs` |
| `onRosterChanged` | any user or extension change | re-renders the branch and per-user `blfs` lists |
| `onTenantProfileChanged` | a change of codecs, `ringotel_max_regs`, feature codes, emergency numbers, country or language | `updateBranch`, which carries all of these but the language, and `updateOrganization`, which carries the language (`params.lang`) |
| `onPbxRestarted` | a restart of Asterisk | `updateBranch` with `rereg: true` |
| `resendActivation` | `POST /devices/{id}/resendActivation` | `resetUserPassword` |

### `manual`

`manual` is always available: a device set up by hand on any SIP softphone or desk phone. A `manual` device has no provider.

`POST /users/{id}/devices` answers it once with its **connection settings**. `GET /devices/{id}/credentials` returns the same set later (audited, §5.2):

| Field | Value |
| --- | --- |
| `server`, `domain` | the stack's FQDN |
| `transport`, `port` | for a `tls` device, TLS on 5061 with SDES-SRTP media; for a `plain` device, 5060 over UDP or TCP, whichever `SIP_UDP_ENABLED` and `SIP_TCP_ENABLED` allow (§9.1), accepted only from the device's IP allowlist |
| `username`, `password` | the SIP credentials; `username` is also the authentication username |
| `extension`, `displayName` | the user's extension and name, the caller ID the phone shows |
| `mediaEncryption` | `srtp` for a `tls` device, `none` for a `plain` one |
| `codecs` | `settings.codecs_json` in order |
| `voicemailCode` | the own-voicemail feature code (§9.3) |
| `adminPassword` | a `yealink` device's admin password for its phone's web interface (`yealink` below); `null` for a `manual` one |

No STUN server or outbound proxy is needed: Asterisk handles NAT itself (§9.1). A phone that asks for a STUN server anyway can have the stack's own, `<FQDN>:3478`, unless `STUN_ENABLED` switches it off (§6.1).

The admin guide documents tested bring-your-own clients and maps these fields onto each:

- Groundwire: Acrobits' retail app, with a one-time purchase, vendor-run push and BLF. It is the recommended no-subscription mobile option.
- MicroSIP: Windows desktop, which needs no push.

### `yealink`

`yealink` is a Yealink desk phone (T7x/T8x firmware). It fetches its whole configuration from a **provisioning link** entered once on the phone, and fetches it again daily, so later changes reach it without hand edits.

It is always `tls`, like a `ringotel` device.

*Why:* a phone that fetches its link over HTTPS against the stack's certificate can register over SIP-TLS against the same one, so `plain` would gain it nothing.

#### Creation and the provisioning link

`POST /users/{id}/devices` answers a `yealink` device once with its connection settings, as a `manual` device's, and its link, `https://<FQDN>/provision/<token>/`.

- The token is 32 random bytes in base64url. The device keeps only its SHA-256 (`devices.provisioning_token_hash`).
- `POST /devices/{id}/provisioningLink` (admin, audited, never undoable, §5.2) answers once with a new link and revokes the one before.
- The link lives and dies with the device: a deletion revokes it and its undo restores it.

Creation also generates the phone's admin password, 24 random characters (`devices.admin_password_enc`). The phone's web interface then asks for it in place of the factory one. The phone keeps it after the device is deleted, until a factory reset.

A new `yealink` device's key list holds its line key and a DND key: `[{kind: "line"}, {kind: "feature", feature: "dndToggle", label: "DND"}]`.

#### Fetching the configuration

`GET /provision/<token>/<file>` takes no other authentication. It renders the file on every request from the data of that moment. So a rotated password, a renamed endpoint (§9.3), a changed key list or a changed tenant profile reaches the phone at its next fetch.

The phone appends its own file names to the link:

| Request | Answer |
| --- | --- |
| a `<file>` ending in `.cfg` | the configuration |
| any other `<file>`, Yealink's `.boot` files included | 404 |
| a token of no live `yealink` device | 404 |

An answered fetch records its time and client address on the device (`provisioned_at`, `provisioned_from`) rather than an audit entry.

#### What the file carries

- **Account**, from the connection settings above:
  - the device's label is the account label;
  - SIP runs over TLS, with SRTP compulsory;
  - every codec outside `codecs` is disabled. The T7x/T8x line has no Opus, so a tenant's `opus` is left out;
  - the voicemail key dials `voicemailCode`, with MWI subscribed.
- **DND and call forwarding**: the phone's own are disabled, since DND and forwarding live in the core, which lamps, API and forwarding read.
- **Call park**: the phone's own is on in its feature-code mode with the tenant's park code. So its Park soft key and park keys hold the call and dial the code (§10.2).
- **Key list**: the entries of `device_blf_keys`, set through `PUT /devices/{id}/blf`, on the line keys in order from the first (table below). Every other line key is emptied.
- **Time zone, language and ringtone**:
  - the tenant's time zone (`settings.timezone`, mapped onto the vendor's zone names);
  - the tenant's language (`settings.language`);
  - the device's `ringtone`, a name from the phone's built-in ringtones (NULL = the phone's own choice).
- **Certificates**: checked against the phone's trusted roots, for the fetch and SIP-TLS alike.
- **SIP requests**: accepted only from the server.
- **Admin password**: set on both of the phone's web accounts, `admin` and `user`. The `user` account otherwise keeps its factory password and the phone warns about it.
- **STUN**: the stack's server, `<FQDN>:3478`. While `STUN_ENABLED` is `false`, STUN is off and the server is cleared (§6.1).
- **Daily fetch** of the configuration.
- **Power LED**: no blinking in power-saving mode.

| Key list entry | Key on the phone |
| --- | --- |
| `blf`: an extension or parking slot | a BLF key labelled as for Ringotel (its owner's name, "Parking 701"); it picks up a ringing call through the `pickup` code |
| `quickDial` | a quick-dial key |
| `feature` | a key dialling that feature code (`ownVoicemail`, §9.3), except for `park` and `dndToggle` |
| `feature` with `park` | the phone's own park key, which holds the call and dials the park code as a call of its own, so the slot is read out |
| `feature` with `dndToggle` | a BLF key on the user's DND hint (§9.3 "BLF and presence"), lit while DND is on and toggling it when pressed |
| `mailbox`: the extension of the user's own mailbox, or of a ring group's they belong to | a BLF key on that mailbox's hint, lit while it holds new messages and opening it when pressed |
| `line` | the account's line key, which shows its registration and calls |
| `empty` | a line key left empty, so the entries after it move further along |

The phone's network (VLAN, 802.1X, Wi-Fi, static addresses), volumes, firmware and dial plan stay on the phone, since the core routes every call, emergency calls included. A wrong network value would strand the phone.

### `ringotel`

`ringotel` drives the Ringotel Admin API: RPC-style `POST https://shell.ringotel.co/api` with a Bearer API key and `{"method": …, "params": …}` bodies.

#### Object mapping

| Ringotel object | In Zamfono |
| --- | --- |
| **Account** (Ringotel Shell) | the operator holds the API key; one account across all customer stacks ("Key scope" below) |
| **Organization** | one per customer stack |
| **Branch** ("connection", the provisioning template) | the stack's Asterisk; one per stack |
| **User** | at most one Zamfono device of kind `ringotel` per user (`devices_one_ringotel_per_user`) |

**Organization.** It is created by `POST /provisioning/ringotel/setup` (§10.3) via `createOrganization`. If it already exists, `POST /provisioning/ringotel/adopt` adopts it: it was created in the Ringotel Shell, or left behind by a setup whose cleanup failed.

- Adoption finds the organization only by its id and its domain together, and only while it has no users, since the account's API key reaches every customer's organization.
- Adoption points the named connection, or a new one it creates, at this stack as setup's would be. It writes the organization's `params` as setup does.
- Ringotel requires `name`, a globally unique `domain`, and the `region` (immutable after creation; `3` = Europe/Frankfurt). `packageid` selects the Ringotel plan.
- The organization's nested `params` object always carries `hidePassInEmail: true`, so onboarding mails carry no plaintext SIP password.
- `params.lang` is `settings.language`, or `en` where the Shell offers no welcome mail in that language (`ru`).

**Branch.** The same setup operation creates it via `createBranch`, with `address` = stack FQDN and SIP-TLS port, plus the provision profile ("Branch provision profile" below).

**User.** The limit is one device per user, since the Ringotel user already covers every app the person runs and Ringotel keeps extensions unique per organization.

- `onDeviceCreated` calls `createUser` ("`createUser` parameters" below).
- An extension change, a change of the person's name or e-mail address, or a password rotation (§5.2) pushes the new values via `updateUser` (§9.3).
- A device whose Ringotel user is missing when a push needs it gets the user `onDeviceCreated` would give it. Within the 24 hours after a deletion that user is recovered, as an undo's is ("Configuration and lifecycle" below).

#### `createUser` parameters

| Parameter | Value |
| --- | --- |
| `extension` | the user's extension |
| `username`, `authname` | the SIP username `e<ext>-d<slug>` |
| `password` | the generated SIP password |
| display name | the user's |
| e-mail | the user's; `''` for a user without one, so Ringotel mails nothing |
| `status` | `1`, since Ringotel sends the onboarding mail only for activated users |

#### When a device reaches Ringotel

**After propagation.** `onDeviceCreated`, `onCredentialsRotated` and `onDeviceBlfChanged` run after the device's write has committed and propagated (§3.1), outside the operation's transaction, never inside it.

*Why:* an activated user registers against the stack with its SIP credentials before Ringotel accepts it, and Asterisk holds a device only once its write has committed and propagated.

**Refusals.** The device's write stands whatever Ringotel answers.

- A refusal becomes a `warnings` entry of the operation's result, naming Ringotel's reason.
- `POST /devices/{id}/rotate` pushes the device again. For a BLF panel, `PUT /devices/{id}/blf` does so.
- Ringotel reports some refusals inside an HTTP 200 `result` (`{"error": …, "status": -1}`). Those count as refusals as much as a top-level `error`.

**Without a Ringotel setup.** The stack pushes nothing and says so in a `warnings` entry too. Setup and adoption provision such a device once they committed and propagated. There, too, a refusal is a `warnings` entry of theirs and never fails them. So a setup or adoption that rolls back has created no Ringotel user.

**Undo.** An undo that restores a `ringotel` device, or its user, pushes it the same way, after the undo propagated.

**One at a time.** Device pushes run one at a time. Each sends the device as the database holds it when its turn comes, so Ringotel ends up with the last committed write whatever order the requests would have reached it in. A device deleted by then is not pushed (`skipped`).

**Audit.** Each of these pushes appends an `audit_log` entry of its own (§5.7), so what Ringotel answered outlives the result and the logs. Its operation is `ringotel.push` on the device, attributed to the caller of the operation it follows. Its changes are:

| Field | Value |
| --- | --- |
| `outcome` | `pushed`, `refused` or `skipped` |
| `trigger` | the operation: `devices.create`, `devices.rotate`, `devices.setBlf`, `audit.undo`, `provisioning.ringotelSetup` or `provisioning.ringotelAdopt`; or `api.start` |
| `ringotelUserId` or `reason` | either one |

`api.start` is the push of every device after a restart that dropped the pushes waiting for an owed propagation (§3.1). It is attributed to the job.

**Calls before the commit.** Some operations call Ringotel before they commit: setup, adoption, `provisioning.ringotelOptions`, `devices.delete`, and `users.delete` or `users.erase` of a user with a `ringotel` device.

- They make those calls before their transaction opens, so no write lock waits on Ringotel.
- Each of them gives its caller a refusal of such a call as a 502 carrying Ringotel's message. Setup answers a domain the account already has with 409 instead (§10.3). Every push that runs after the commit makes a refusal a `warnings` entry instead.
- In the transaction they check again what a concurrent write could have changed since:
  - a stack set up meanwhile refuses with 409, and the organization or connection the losing call created is deleted again;
  - a profile or roster changed meanwhile leaves both pending.

**Deletions.** A deletion's Ringotel call takes the device pushes' turn and keeps it until its write is in the transaction, so no push re-creates the user. A deletion that does not commit pushes the device's stored credentials again, so a device that stays live keeps its Ringotel user.

#### Key scope

Ringotel scopes API keys to the account, so the key in each stack can manage every customer's organization. A compromised stack (`.env` plus database, or an owner token) reaches every customer's Ringotel organization.

This is accepted for the MVP. The mitigation is an operator-side provisioning service that holds the key and that the stacks call with a per-stack credential.

#### Branch provision profile

Zamfono owns the keys it sends in the branch's `provision` object.

- The provider sends all of them at setup and on every `updateBranch` push. A value of one of them edited in the Ringotel Shell is overwritten at the next push.
- `updateBranch` merges the keys of `provision` into the stored object. A key Zamfono does not send keeps whatever the Shell or an earlier push stored.
- An existing branch takes the values below at its next push: setup, adoption, a roster or profile change, or a re-registration after a restart.
- A key an earlier release sent and this one leaves out, such as `internal`, keeps its stored value.

The settings below make Ringotel behave as a thin SIP client of the Zamfono core.

**Media**

| Key | Value |
| --- | --- |
| `protocol` | `sips` |
| `nosrtp` | `false` |
| `codecs` | the tenant's `settings.codecs_json` in order, filtered to what Ringotel supports (`Opus`, `G.711 Alaw`, `G.711 Ulaw`; G.722 is dropped), each with `frame: 20`; re-pushed via `updateBranch` when the setting changes |
| `dtmfmode` | `rfc2833` |

**Features.** `features` is `"pbx"`, with the feature objects set so that DND, voicemail and forwarding execute in the core:

| Key | Value |
| --- | --- |
| `dnd.on`, `dnd.off`, `vmail.ext` | the Zamfono feature codes (§9.3) |
| `vmail.unsolicited` | `false`, so the app subscribes for MWI as §9.3 describes |
| the `forwarding` codes | empty, since forwarding is configured through `PUT /users/{id}/forwarding` (§10.3) and a Ringotel-side forward would bypass the core |
| `callpark.park`, `callpark.retrieve`, `callpark.subscribe` | empty, Ringotel's "Asterisk" preset, since each is a prefix added to the slot: the app parks by transferring the call to the slot, retrieves by dialling it and subscribes to its hint (§10.2, §9.3) |
| `callpark.slots` | the parking-slot extensions, so the app shows the slots with their state |

**Call routing and registration.** `docs/ringotel.yaml` documents these keys after reading them back from a live branch, one Shell control at a time:

| Key | Meaning and reason |
| --- | --- |
| `internalRouting: 1` | "Route internal calls through PBX only". Ringotel's default 2 routes them through the PBX only "if possible". |
| `extst: true` | users' calls to their own extension number pass through the PBX |
| `extvc: true` | video calls pass through the PBX |
| `keepCallerName: true` | "Prioritize Caller Name from the PBX", so the caller-ID name set by the core's contact lookup (§10.2) wins over app-local contacts |
| `displayname: ""` | the name the app itself sends to the PBX; it stays empty, since the core sets the caller-ID |
| `keepreg: true` | an app that is closed stays registered for its push |
| `regexpires: 120` | the registration TTL in seconds (Ringotel's default 3600), so a registration Asterisk lost returns within two minutes even without the re-registration of "After a restart" below |
| `inboundFormat: ""` | no rewriting of incoming numbers, which the core normalizes already (§9.4) |

With the first three, every call passes through the PBX, since history, recording and presence depend on the core seeing every call. The legacy `internal` key has no effect beside `internalRouting` and is not sent.

**Emergency numbers.** `emergency` holds one `{title, number}` per number of `settings.emergency_numbers_json` (§11.4), the number as its own title. It is re-pushed via `updateBranch` when the setting changes, after the change committed ("Tenant profile push" below). The mobile apps dial these through the phone's cellular dialer (§10.1 "Emergency calls").

**Caller-ID restriction.** The Admin API description carries no provision object for it. The app dials the `#31#` and `*31#` prefixes (§9.3) like any digits.

#### Tenant profile push

**When it runs.** The profile carries these columns: codecs, `ringotel_max_regs`, feature codes, emergency numbers, country and language. A `PATCH /settings` that changes one of them stores it and propagates it to Asterisk and `core` first. `onTenantProfileChanged` runs after that, outside the transaction, as a device's push does. So a Ringotel outage never fails the write nor keeps the PBX from the new values.

This holds for every profile column alike rather than for the emergency numbers alone, since every push carries the whole profile, whichever column changed: one `updateBranch` with the branch's keys, and one `updateOrganization` with the organization's `params`, the language among them.

**The pending marker.** While Ringotel is set up, the write also sets `settings.ringotel_profile_pending` in its own transaction, so an `api` that stops before the push still owes it.

| Event | Marker |
| --- | --- |
| Ringotel took both the push's `updateBranch` and its `updateOrganization` | cleared |
| Ringotel refused either | stays set |
| setup or adoption, which write the connection's profile and the organization's `params` alike | cleared |
| a roster change, or the re-registration after a restart | stays set: their `updateBranch` carries the branch's profile, the country included, but not the organization's language |
| a retry finds the stack no longer set up with Ringotel | dropped, as `skipped` |

`GET /system/info` shows the marker as `ringotel.profilePending`, and `/healthz` as its check `ringotel:profile`.

**Outcome.** A refusal is a `warnings` entry of the result, naming Ringotel's reason. Every outcome is appended to `audit_log` as `ringotel.profile` on the settings (§5.7), with `outcome` (`pushed`, `refused`, `skipped`), `trigger` and, unless pushed, `reason`. It is attributed to the caller, with `trigger` `settings.update`, an undo replaying it included.

**Retries.** While the marker is set, `api` tries once more at its start and at each Asterisk start. An Asterisk start is announced as `asterisk.started`, or found unhandled when the internal event stream connects ("After a restart" below).

- The retry runs before that start's re-registration. While a propagation is owed (§3.1), it runs once one has succeeded.
- It is recorded as `ringotel.profile` with channel `job` and `trigger` `api.start` or `asterisk.started`.
- A refusal waits for the next such moment. No timer retries, so nothing loops.

#### Registrations per user

A Ringotel user registers up to `maxregs` times (desktop and mobile). That number is `settings.ringotel_max_regs` (§11.4, default 3, the value the Admin API's examples use).

- The provider writes it into the branch profile.
- The endpoint renderer writes the same value as every `ringotel` device's `max_contacts`. So changing the setting moves both sides in one operation.
- Endpoints carry `remove_existing=yes`, so a reinstalled or roaming app replaces its own stale contact instead of being refused until that contact expires.
- A `manual` or `yealink` device is one phone and gets `max_contacts=1` with the same `remove_existing=yes`. PJSIP's own default of 0 would accept no registration at all.

#### Colleague presence (BLF)

**The branch list.** The provider maintains the branch's `blfs` provision list (`[{number, title}]`). It holds one indicator per user, ring-group, decision and menu extension in the tenant, titled by its owner's name. Parking slots show under the branch's `callpark.slots`. This list is what a device shows by default.

The list is pushed via `updateBranch` on every user or extension change. A decision's or menu's rename while it has an extension counts as one.

**The roster push.** It is `onRosterChanged`, with the `updateUser` of each user whose extension, SIP username, name or e-mail moved. It runs once the change committed and propagated, as a device's push does. So a Ringotel outage never fails a user, ring group, decision, menu or parking slot write, and a renamed app registers against an endpoint Asterisk holds.

**The pending marker.** While Ringotel is set up, the write sets `settings.ringotel_roster_pending` in its own transaction.

- A push Ringotel took clears it. So do setup and adoption, which write the whole roster.
- A refusal keeps it set, is logged and is a `warnings` entry of the result.
- `GET /system/info` shows it as `ringotel.rosterPending`, and `/healthz` as its check `ringotel:roster`.

**Outcome.** Every attempt is appended to `audit_log` as `ringotel.roster` on the settings (§5.7), with `outcome` (`pushed`, `refused`, `skipped`), `trigger` and, unless pushed, `reason`. It is attributed to the caller, with `trigger` the operation that changed the roster.

**Retries.** While the marker is set, `api` pushes the whole roster, every live user's `updateUser` included, once more at its start and at each Asterisk start, after the pending tenant profile. The rules are those of the "Tenant profile push" above: channel `job`, `trigger` `api.start` or `asterisk.started`, a stack no longer set up with Ringotel drops the marker as `skipped`, and no timer retries, so nothing loops.

**A device's own panel.** A user narrows their own device's panel through `PUT /devices/{id}/blf`, an ordered list of extensions and parking slots (`{kind: "blf", ext}` entries).

- The list is stored in `device_blf_keys` and pushed as the Ringotel user's `options.blfs` via `updateUser`.
- Each title is taken from the extension's owner, or reads "Parking 701".
- An empty list means the branch default.
- Whether Ringotel treats the per-user list as a replacement of the branch list or as an addition is not stated in the Admin API description and is settled on a live branch.

**What the apps show.** The apps subscribe to the §9.3 hints and display PBX-truth presence, desk-phone calls and DND included. Ringotel's own in-app presence reflects only calls its cloud handles.

#### After a restart

A new Asterisk holds none of the registrations over TLS or TCP the one before held, the Ringotel apps' among them. It removes them at start, and the `astdb` volume keeps only those over UDP (§9.1). This is so whether Asterisk alone restarted, or the stack or an update recreated it.

**Learning of the start.** `core` reports when the Asterisk it is connected to started, as `asteriskStartedAt` of its internal `GET /internal/version`. The value is read from ARI's `startup_time` and is `null` while ARI is down.

- `core` announces it on the internal event stream each time its ARI connection opens, as an `asterisk.started` frame. The frame is for `api` alone and is never relayed to `/events` or webhooks.
- `api` also reads `/internal/version` each time that stream connects or reconnects, since a start announced while it was down went unheard.
- Nothing polls.

**Re-registration.** For an Asterisk start it has not handled, while Ringotel is set up, `api` calls `onPbxRestarted` once. The provider sends `updateBranch` with the branch's fields and `rereg: true`, the Shell's "Reset registrations". Ringotel then re-registers every user of the connection. A normal push never sends `rereg`.

- The attempt is appended to `audit_log` as `ringotel.rereg`: channel `job`, entity `settings`, `outcome` `reregistered` or `refused` with `reason`, and `asteriskStartedAt`.
- A refusal is logged. It is never retried for the same start, so nothing loops.

**Across an `api` restart.** `settings.ringotel_registered_at` is what remembers. The re-registration, a refused one included, setup and adoption set it to their time. An Asterisk start older than it needs nothing, since the apps registered against that Asterisk afterwards.

**Trunks.** The trunks of the stack itself that register over TCP or TLS are registered afresh by `core` for each such start (§9.4 "Provisioning and status").

#### Configuration and lifecycle

**Configuration.** The provider is configured in `settings`: `ringotel_api_token_enc`, `ringotel_org_id`, `ringotel_branch_id` (§11.4). The key comes from one of two places:

- `RINGOTEL_API_TOKEN` at first boot, which `setup.sh` asks for (§6.3 "First boot"). The first boot stores it unchecked. So the first call that uses it is the one a wrong key fails, normally `POST /provisioning/ringotel/setup` right after the first login.
- an owner's `settings.update`.

**Onboarding.** End-user onboarding, QR login and mobile push are handled entirely by the Ringotel platform through its activation e-mail and QR code.

**Deletion.** `onDeviceDeleted` runs `deleteUser`, which frees the extension at Ringotel the moment Zamfono frees it (§5.9).

*Why:* Ringotel keeps an extension unique per organization, so a retained user would block the next holder of that extension.

**Undo of a deletion**

| When | What the undo calls | Effect |
| --- | --- | --- |
| within 24 hours after the deletion, the time Ringotel accepts it for | `recoverDeletedUser` | the person's app logins are kept |
| after that window | `createUser` again | the person onboards again through a new activation e-mail |

**A new activation e-mail.** A person who lost or never received the activation e-mail gets a new one from `POST /devices/{id}/resendActivation` (admin, `confirm`). It calls `resetUserPassword` with `noemail: false`.

- Ringotel gives the device's user a new app password and mails a new welcome mail, which links to Ringotel's page showing it.
- So the app signs out on every phone until the person signs in again. The call cannot be undone.
- The password Ringotel returns is neither stored, logged nor returned.
- The call runs in the device pushes' turn, so a device created a moment ago has its Ringotel user by then.
- It is audited as a pure action (§5.8).

| Condition | Status |
| --- | --- |
| a device of another kind | 422 |
| a user without an e-mail address | 409 |
| a stack without a Ringotel setup | 409 |
| Ringotel's refusal | 502 |

### Further providers

Further providers can be added behind the same interface post-MVP, in this order of preference:

1. Acrobits Cloud Softphone: the same category as Ringotel, with a provisioning API, vendor-run SIPIS push and deep SIP and BLF support. Implementing it second also proves the interface generalizes beyond Ringotel's object model.
2. SessionCloud/SessionTalk: transparent low pricing, explicit Asterisk support, QR credential provisioning, multi-tenant branding. It is a match for the cost-conscious 5–20-seat segment.
3. Bria: only on concrete customer demand. It has quote-based enterprise sales and the least API-shaped provisioning.

Linphone and Zoiper are not candidates for mobile, since their push reliability would fall to Zamfono, which §2.3 rules out.

Desk-phone vendors beyond Yealink become kinds of their own beside `yealink`, each a renderer of the same provisioning link, one at a time. Redirect services and DHCP option 66 stay out.

## 10.5 MCP interface

The `api` service exposes the v1 operations as a Model Context Protocol server over Streamable HTTP at `/mcp`. Any MCP client can administer the stack conversationally: Claude Code, Codex, ops tooling, later the tenant UI's assistant (§12). In the MVP, which has no UI, this is the human-friendly admin surface.

### Protocol revision

The server speaks only revision 2026-07-28. A client opening with a 2025-era `initialize` is refused as speaking an unsupported revision. So a client must be one that speaks 2026-07-28, such as Claude Code from v2.1.274.

- The server is stateless: there is no `Mcp-Session-Id`. Version, client info and capabilities travel in each request's `_meta`.
- It implements `server/discover`.
- Every result carries `resultType`. List results carry `ttlMs` and `cacheScope`.
- `tools/list` returns tools in a deterministic order, so clients can cache and hit prompt caches.

Its `serverInfo` is `{ name: "zamfono", title: "Zamfono", version, websiteUrl, icons }`:

| Field | Value |
| --- | --- |
| `version` | the version of §7 |
| `websiteUrl` | the repository, `https://github.com/zamfono/pbx` |
| `icons` | the logo the stack serves itself (§10.3 "Icons") under `https://<FQDN>`: an SVG and a 192 px PNG, each for a light and for a dark background |

### Context budget

What a client loads at session start is the server `instructions` and the tool list, so both stay small. Tool descriptions are one line each. A description also names the everyday words an admin would search for where the tool's own name is Zamfono's term, such as IVR for a menu, hunt group for a ring group, vacation for an out-of-office rule or API key for a personal access token.

*Why:* a client with many tools loads most of them on demand, by searching their names and descriptions, so a tool found only under Zamfono's own term would stay out of reach.

`instructions`, returned by `server/discover`, is under 512 characters and self-contained. It says:

- what Zamfono is;
- that every write is audited and undoable;
- to call `zamfono.help` before configuring anything;
- to take no password or API key in the chat but ask for it with `zamfono.secret` ("Secrets" below).

Everything longer sits behind the read-only tool `zamfono.help(topic)`. It returns the requested section of the admin guide (`docs/guide/*.md` and `docs/guide/recipes/*.md` in the repository):

- the mental model, with entities and the forward-target vocabulary;
- the routing order;
- recipes (onboard an employee, vacation rule, diagnose a bad call, undo);
- a glossary;
- guardrails.

*Why:* a tool carries this because every client supports tools, whereas MCP resources are not documented for Codex.

The same guide files ship as the reference files of the admin skill ("Admin skill" below).

### Admin skill

`skills/zamfono` in the repository is an admin skill for Claude Code and Codex. It holds:

- a thin, hand-written `SKILL.md` with the `claude mcp add` and `codex mcp add` lines and a pointer to read the mental model, the routing order and the guardrails before the first change;
- `reference/*.md`, copied from the `docs/guide/` files that `zamfono.help` serves, recipes included, in one flat directory. As in `zamfono.help`, a guide wins over a recipe of the same name;
- `reference/tools.md`, a catalog of every operation with its REST call, description, minimum role and whether it asks for confirmation. It is generated from the operation registry and the REST route table. The guide names each step by its operation, the MCP tool, with the REST call beside it.

`scripts/build-skill.sh` rebuilds `reference/`. CI fails while a copy differs from the guide or the catalog from the registry, so neither can drift.

### Prompts

The recipes are also published as MCP prompts through `prompts/list`, one per recipe with its parameters, for clients that surface prompts in their UI.

### Tools

Tools derive from the operation registry (§10.3):

| Operation | Tool |
| --- | --- |
| `name` | the tool name |
| `description` | the tool description |
| `input` schema, exported as JSON Schema | the tool input schema |
| `output` schema | `outputSchema`; for a file or an upload, the link's `{ url, expiresAt }` |
| `readOnly` | `readOnlyHint` |
| the presence of `confirm` | `destructiveHint` |

Tool handlers invoke the operation itself, so RBAC and auditing behave exactly as for REST.

**Per role.** `tools/list` holds only the operations the caller's role reaches (`minRole`, §5.3), beside `zamfono.help` and `zamfono.secret`: a `user` gets the user-level tools, an `admin` everything but the owner-only ones. A tool above the caller's role is unknown to it, as `system.reboot` is on a stack without `HOST_CONTROL`: a call of it is refused as a tool not found, a JSON-RPC invalid-params error, where REST answers 403. Whether the call may act on what it names is still the operation's own-scope check (§5.3).

*Why:* a client loads the whole tool list into the model's context, and the tools a caller can only be refused cost context and push the list past the size clients handle well.

**Coverage.** Read tools cover active calls, call history, trunk and registration status, voicemails and config inspection. Mutating tools cover the full configuration surface.

**Invalid arguments.** A call's arguments are validated against the operation's own input schema before it runs. An invalid one is refused as a tool execution error in the MCP SDK's words rather than as REST's 422 problem. Its issues are bounded as a problem's `errors` are (§10.3 "Conventions"), with the count of those left out last, as `<n> more issues left out`.

**Requests the SDK refuses.** The SDK refuses some requests itself, before any handler runs, as a JSON-RPC error. Examples are a prompt's arguments that are not strings, whose message lists their issues, and a header and body that disagree, whose message and `data` quote both. Such an error larger than a quarter of the request body limit is cut down to fit that quarter:

- its message is cut to its first 21,845 characters, followed by `… <n> more characters left out`;
- its `data` is left out, and the message says so as `(its data left out)`.

So this refusal, too, is no larger than a request may be.

**Large request ids.** A response echoes the request's `id`, which may take most of a request. Such an error, or a tool's refusal of its arguments, could therefore still make the response larger than the request body limit. Then the error's message, or the refusal's text, is cut further in the same way until the whole response fits. The `id` is kept whole.

### Audio

`voicemails.audio` and `recordings.audio` return `{ url, expiresAt }` over MCP, not the file, since MCP clients do nothing with audio content.

`url` is the operation's REST endpoint with the call's `format`, if any, and an `access_token` query parameter (RFC 6750 §2.3). So it opens without the session's bearer token, in a browser or a player.

The token is an HS256 JWT signed with `JWT_SECRET`:

- its `typ` is `download+jwt`, which sets it apart from an access token, so neither is accepted in place of the other;
- it names the tool call's user and OAuth client;
- its `aud` is the endpoint's path, the one file it opens;
- it expires five minutes after the call (`expiresAt`).

The download acts as that user, with the role they hold at that moment (§5.3). Its response carries `Cache-Control: private`, as RFC 6750 §2.3 asks of a token in the URI.

### Uploads

`audio.create` and `users.setVoicemailGreeting` take no file over MCP. The tool takes the operation's other fields and returns `{ url, expiresAt }`, an upload link.

**Refusals.** The tool call is refused as the operation would be for invalid fields; a role below the operation's has no such tool ("Tools" above). A `user` asking for a link to another user's upload is refused with 403 up front, as the operation's own-scope check (§5.3) refuses its run.

**The link.** `url` is `https://<FQDN>/upload/<path>`, where `/api/v1/<path>` is the operation's REST endpoint. It carries the call's other fields as the query and an `access_token` parameter. The token is a JWT like a download link's ("Audio" above), with its `typ` `upload+jwt` and its `aud` that REST path, expiring five minutes after the call.

**Uploading by request.** A `POST` of the file to the link as multipart form data, field `upload`, runs the operation as the call's user and OAuth client. It is audited with channel `mcp` like the tool call, and answers as the REST endpoint does.

**Uploading in a browser.** Opened in a browser, the link shows a page in the tenant's language with a file picker that runs the operation the same way. It is for a person handed the link by a chat assistant. An expired link shows that it has expired.

The link authenticates by its token alone, so its `POST` needs no `Origin`. Its responses carry `Cache-Control: private`.

### Secrets

A password or API key never passes through a chat: assistants rightly refuse one typed there, and a chat keeps it. The tool `zamfono.secret`, which is no operation, asks the person for it on the stack's own page instead. It takes a `label`, what the person is asked for.

**The result.** The tool opens an entry for the call's user and OAuth client and answers with `{ ref, entered, url, expiresAt }`:

| Field | Value |
| --- | --- |
| `ref` | `zsr_` followed by the entry's id, 256 random bits in base64url |
| `entered` | whether the person has saved the value |
| `url` | `https://<FQDN>/secret/<id>` with an `access_token` parameter; left out once the person has saved the value |

The token is a JWT like an upload link's, with its `typ` `secret+jwt` and its `aud` that path, expiring with the entry.

**Elicitation.** This applies where the request's capabilities declare URL-mode elicitation:

1. The call first returns an `input_required` result. Its `inputRequests` carry the link as a URL-mode `elicitation/create`. Its `requestState` is the entry's id, which acts for the entry's own user and client alone and so needs no signature.
2. The client shows the link and takes the answer itself, so the model sees neither.
3. The client calls a second time. On `accept`, the call gets the result. On `decline` or `cancel`, the entry is closed and the call refused.

Since the model sees neither, a result after `accept` carries a second text block after the one of its value. It says the person was shown the page and either saved the value there, `url` then left out, or has not saved one yet.

**The page.** Opened in a browser, it shows, in the tenant's language, the OAuth client's name and the label. It takes the value in a password field. Saving it again replaces it.

**Using the reference.** A tool call then carries `ref` in place of the value. Before the operation runs, a reference of the caller's own in a write-only secret field is replaced by its value. These are the write-only secret fields:

- `password`;
- `secret`, and the members of a `secret` object;
- `smtpPassword`;
- `ssoClientSecret`;
- `ringotelApiToken`;
- the `value` of a header with `secret: true`.

| Reference | Refused with |
| --- | --- |
| anywhere else, since its value would reach a reply | 422 |
| unknown, expired, used or another's | 422 |
| its value is not saved yet | 409 |

A call that succeeds closes the entries it used, so a reference works once.

**Lifetime.** An entry lives in `api`'s memory alone, never in SQLite. It is deleted with its value ten minutes after it opened, which leaves the person time to fetch a key from another system. A restart drops it, and the person enters the value again.

### Confirmation over MCP

A tool with `confirm` pauses before running and asks the person through elicitation:

1. The call returns an `input_required` result whose `inputRequests` carry one boolean field with the question.
2. The client answers with `inputResponses`. It answers the elicitation itself and calls again with the model's own arguments, so the model sees no question.
3. The tool runs only on an affirmative answer.

Claude Code offers the capability. Codex advertises it but declines every request at the time of writing.

**Without elicitation.** With a client that lacks the capability, and whenever a client declines the elicitation, the tool mirrors the REST contract: the first call returns the question and `confirmationRequired`, and the second must carry `confirm: true` in its input.

On such clients the human gate is the client's own permission prompt for tools marked destructive. That is why the hint is set even though it is advisory. The guard there is as strong as a REST call with `confirm: true`, and no stronger.

**What the result says.** Since the model sees no question, the result tells it whether the person was asked:

| The tool ran on | Its result |
| --- | --- |
| an affirmative answer | carries, after the text block of its value, a second one saying `The person confirmed this in the client's confirmation dialog before it ran.`; its `structuredContent` is unchanged |
| `confirm: true` in the input, which the model sent itself | carries no second block |

### Auth

Auth follows the MCP authorization spec on OAuth 2.1. The endpoint publishes protected-resource metadata pointing at the stack's own authorization server (§5.2). So MCP clients connect via Client ID Metadata Documents or dynamic registration plus PKCE, without manual token handling.

A server application may present a personal access token instead (§5.2), and acts as its user without an OAuth client.

An MCP session acts as the authenticated user with that user's role. Mutating tool calls appear in `audit_log` under that actor with channel `mcp` and the MCP client's OAuth client id and name, so "was that you or your assistant" has an answer.

## 10.6 Realtime events (WebSocket `/events` + webhooks)

Consumers are the future admin frontends, the operator's tooling and integrations. End-user softphones are not consumers; they use SIP-native BLF and MWI.

The WebSocket is served by the `api` process on its HTTP port, with `ws` attached to the server in `server.ts` (§10).

### Authentication

Authentication happens in the first message: the client sends `{ "type": "auth", "token": "<token>" }` as its first frame. The token is an access token or a personal access token (§5.2). It never travels in the URL, since Caddy logs every request line and a log shipper forwards it off the host (§7).

The server closes a connection:

- that sends anything else first;
- that sends nothing within 5 s;
- that sends a frame over 4 KiB, with 1009 and before the frame is read; 4 KiB is far more than the auth frame needs.

**Checking open sockets again.** The server checks every open socket against its user and credential again:

- once any write operation commits;
- once a session is revoked (§5.2 "Tokens");
- when the personal access token of an open socket reaches its `expires_at`.

It closes a socket with code 4401 in these cases:

- its user is deleted or holds another role than at the handshake;
- its access token's session has ended;
- its personal access token is revoked or expired.

The other sockets see the ring-group mailboxes of their current memberships.

**Lifetime.** A socket otherwise lives until either side closes it, with no re-authentication on it. An access token running out after its 15 minutes does not end a socket it opened while its session lives.

### Visibility

Visibility follows roles:

| Role | Receives |
| --- | --- |
| `admin`, `owner` | every event, except the two a `user` alone gets for a call that starts or stops being theirs (below) |
| `user` | events about themselves (own presence, own calls, and voicemails for the mailboxes they may read, §5.3) plus the tenant-scope `ooo` and `hours` events. These are their own `presence`, the `call.state` of their own calls and `voicemail.new` for those mailboxes. A `user` receives no other event: no `call.legs`, and no `history.appended` for their own calls either. |

**A user's own calls.** A call is a user's own while the live calls list it for them (§10.3 "Live calls").

- A user whose leg starts ringing a call receives its current state.
- A call can stop being a user's own while it goes on, their leg having stopped ringing or left. The user then receives `ended`, and nothing of it after.
- Neither event goes to an admin or a webhook.

**`call.legs`.** An admin and a webhook instead receive `call.legs` whenever a leg of a live call starts ringing, stops ringing or leaves while the call's own state is unchanged. So a call's legs over `call.state` and `call.legs` tell them, for every user, when the call started ringing for them, was answered by them and stopped being theirs.

### Event types

Server-to-client messages. Each also carries the envelope's own `id` and its time `at` (ISO 8601), left out here:

```jsonc
{ "type": "presence",  "userId": "0198a4f2-…", "status": "busy", "peer": "+49…", "ringGroupId": "0198b7c1-…" }
{ "type": "call.state", "callId": "0198c2d4-…", "state": "ringing|up|ended", "peer": "…", "ringGroupId": "0198b7c1-…", "userId": "0198a4f2-…", "legs": [{ "id": "0198c2d5-…", "role": "caller", "state": "up", "trunkId": "0198f0b3-…" }] }
{ "type": "call.legs", "callId": "0198c2d4-…", "state": "ringing|up", "peer": "…", "ringGroupId": "0198b7c1-…", "userId": null, "legs": [{ "id": "0198c2d6-…", "role": "callee", "state": "ringing", "userId": "0198a4f2-…", "deviceId": "0198a5e0-…" }] }
{ "type": "voicemail.new", "voicemailId": "0198d0aa-…", "mailbox": "ringGroup:0198b7c1-…" }
{ "type": "ooo", "scope": "tenant", "active": true, "startsAt": null, "expiresAt": "2026-08-01T00:00:00Z" }
{ "type": "hours", "scope": "ringGroup:0198b7c1-…", "open": false }
{ "type": "trunk.status", "trunkId": "0198f0b3-…", "status": "unreachable" }
{ "type": "sipBan.added", "banId": "0199a1c3-…", "address": "203.0.113.7", "protocol": "udp", "expiresAt": "2026-10-05T13:00:00Z" }
{ "type": "history.appended", "callId": "0198c2d4-…" }
{ "type": "backup.started", "targetId": "0198e511-…", "runId": "0198e6c0-…" }
{ "type": "backup.finished", "targetId": "0198e511-…", "runId": "0198e6c0-…", "snapshotId": "…", "bytesAdded": 580000, "bytesTotal": 27000000, "durationS": 42 }
{ "type": "backup.failed", "targetId": "0198e511-…", "runId": "0198e6c0-…", "error": "…" }
```

| Event | Notes |
| --- | --- |
| `call.state` | `legs` are as §10.3 "Live calls" lists them at the event, `[]` once ended. A hold or resume through the API sends the call's `call.state` again, for its legs. |
| `call.legs` | The call's legs changed, its state did not. Admins and webhooks only. |
| `hours` | `scope` is `tenant`, `user:<id>`, `ringGroup:<id>` or `menu:<id>`. |
| `sipBan.added` | `protocol` is `udp` or `tcp` (TCP and TLS). `expiresAt` `null` means permanent. |

Subscribers render presence, live call state and OOO status from this stream, without polling. A connection that stops reading is dropped once 1 MiB of events waits unsent on it.

### Webhooks

The same events are delivered as HTTP POSTs to admin-configured endpoints from the `webhooks` table. A hook has:

- a URL;
- a per-hook secret;
- custom headers ("Request headers" below);
- an optional event-type filter;
- an `active` flag, off on creation and switched on with `PATCH` once the receiver is ready.

**What a POST carries:**

- the JSON event;
- an event id for consumer-side deduplication;
- the hook's custom headers;
- an `X-Zamfono-Signature` header holding the HMAC-SHA256 of the body with the hook's secret.

**Delivery and retries.** `api` delivers at least once from the `webhook_deliveries` outbox: three attempts with exponential backoff and a 5 s timeout per request.

- A delivery's row holds the body, its attempt count and when the next attempt is due.
- The row is deleted once the delivery succeeds or its third attempt fails, or when its hook is deleted or switched off. The hook is checked for both again before every attempt.
- Switching a hook on again brings back none of its dropped deliveries.
- A delivery still pending when `api` restarts resumes from its row, after what remains of its backoff.
- A delivery whose hook secret or secret headers cannot be decrypted (§5.4) fails at once, without a retry, for the reason `secret unreadable — set a new secret`.

**Allowed addresses.** A delivery connects only to an allowed address (§3.1 "Outbound targets"). The address is checked as the connection is made:

| Address | Allowed |
| --- | --- |
| loopback, link-local or the stack's own network | never |
| a private network | only while `ALLOW_PRIVATE_TARGETS` allows it |
| a public address over plain `http://` | no: plain `http://` reaches a private network alone. A name resolving to a public address fails the attempt as `plain HTTP to a public address`. |

A URL naming a loopback, link-local or unspecified address literal, or `http://` with a public one, is refused with 422 when it is written.

**Redirects.** A delivery follows no redirect, which could lead where the check did not look. A 3xx answer is a failed attempt like any other that is not 2xx.

**Hook health.** One delivery whose three attempts all fail marks the hook `failing` in `GET /webhooks`. The next delivery that succeeds marks it `ok`. A hook is never auto-disabled.

- A failed delivery's reason is its last attempt's, kept as the hook's `lastError` and `lastErrorAt`. It is the HTTP status (`HTTP 404`) or the class of error (`timeout`, `DNS lookup failed`, `forbidden address`, `plain HTTP to a public address`, `TLS error <code>`, `connection refused`, …).
- While the hook is failing, `failingSince` and `failedDeliveries` say since when and how many deliveries failed. They are `null` and 0 again once one succeeds.

**Logging.** `api` logs a warning with the URL, without credentials or query, the reason and the event type:

- when a hook turns `failing`;
- whenever the reason changes while it stays failing;
- once a day while it keeps failing for the same reason.

It also logs the hook's recovery. `webhooks.last_logged_at` keeps the time across restarts.

### Request headers

A webhook, an after-call request and a call flow's HTTP request each take `headers`, a list of `{ name, value, secret }` sent with every request. They mirror a `sip` target's custom headers (§9.4 "Header templates") where HTTP forces no difference:

- names are unique without case;
- a value with a control character is refused;
- each value is trimmed, and a header that renders empty is left out.

The differences:

- **Names.** A name is any HTTP field name, an RFC 9110 token of 1 to 64 characters, not only `X-`, since `Authorization` is the main use.
- **Refused names.** These are refused with 422, in any case:
  - the fields the request sets itself: `Host`, `Content-Length`, `Content-Type`, `Transfer-Encoding`, `Connection`, `Keep-Alive`, `TE`, `Trailer`, `Upgrade` and `Expect`;
  - `X-Zamfono-Signature`.
- **Size.** There is no cap per value, a bearer token often exceeding the 256 bytes a SIP header value is cut to for UDP's sake. The headers together take at most 8 KiB as written, name, `: ` and value. That is the common limit of a receiver's header buffer.
- **Secret headers.** A header with `secret: true` holds a credential:
  - its value is stored encrypted (§5.4) and never returned;
  - it is read back as `{ name, secret: true, secretSet: true }`;
  - a write that names the header without a `value` keeps the value, so headers that were read can be written back.
- **Other headers.** A header that is no secret needs its value.
- **No defaults.** Nothing is sent unless given: there are no default headers.
- **Templates.** An after-call request's and a call flow's values are templates of the call (§9.4 "Templates"). A webhook's are literal text, since an event belongs to no call whose values they could read. A webhook value with a `{{` is refused with 422 rather than sent as written.

`headers` is replaced as a whole by a write that gives it. A change of headers with a secret one among them, before or after, cannot be undone (§5.8).

### HTTP requests

An after-call request (below) and a call flow's HTTP request (§10.1 step 7) are configured as the same block:

| Field | Value |
| --- | --- |
| `method` | `GET`, `POST`, `PUT`, `PATCH` or `DELETE`; `GET` and `DELETE` send no body |
| `url` | an `http(s)` URL, or a template of one whose scheme, host and port are literal (§9.4 "Templates"); under the address rules of §3.1 "Outbound targets", plain `http://` to a private network alone |
| `headers` | as above |
| `body` | optional; a template, given together with `contentType` or not at all |
| `contentType` | `application/json`, `application/x-www-form-urlencoded` or `text/plain`; given together with `body` or not at all |
| `secret` | the signing secret; write-only and read as `secretSet` |

`body` without `contentType` or the reverse is refused with 422. So is either with a method that sends no body.

**Escaping.** Each value a template substitutes is escaped for where it lands:

| Place | Escaping |
| --- | --- |
| the URL | as a URL component |
| the body | by the content type |
| a header | control characters stripped |

**Signature.** A request with a secret carries `X-Zamfono-Signature`, the HMAC-SHA256 of the body it sends, or of the empty string where it sends none.

**Shared code.** These live in `packages/shared`:

- the block's validation;
- its rendering;
- the one function that sends a request, with the address check, no redirect followed, the timeout and the signature, and that names why one failed.

`api` uses them for webhooks and after-call requests, `core` for a call flow's request.

### After-call requests

A forward target of kind `external`, `sip` or `webSocket` may name an after-call request, `afterCall` (§10.3 "Forward targets"). It is an HTTP request sent after each attempt of that target.

*Why:* a system of the tenant's can do its work once a forwarded call is over, without reading the routing trace, which is no contract and empty at level `none`.

Only an `admin` or `owner` sets one, since it sends the call's record to whatever URL it names. A `user` reads a target that has one as the managed marker.

**What an attempt is.** An attempt is every time the target is applied: it answered, failed, timed out or was given up for its fallback, a template that rendered no usable value included.

- Each target of a fallback chain reports its own attempt.
- So do a ring-group member's followed forward and a party added through an own DID, which never follow their fallback (§10.1 step 7).
- An external number that is one of the tenant's own DIDs is entered internally and is no attempt.

**When it is sent.** The request is sent once the call's history row and every recording of the call are written, not at hangup. A recording is mixed after the call (§10.2 "Recording semantics"), so the recordings the request names exist. One that was not made at the storage limit, or whose mix failed, is absent.

`core` notes each attempt on the call as it ends, with the template values of that moment. It posts the call's attempts to `api` once the row and the recordings are written (§3.1 "HTTP requests").

**Delivery.** Delivery is the webhooks' ("Webhooks" above):

- one row of `webhook_deliveries` per attempt of the target;
- three delivery attempts with backoff and a 5 s timeout;
- the address check, with no redirect followed;
- the signature under the request's secret;
- the request's own `lastStatus`, `lastError`, `failingSince` and `failedDeliveries`, logged as a hook's are.

A row holds the call's id and the attempt, not a body: each delivery attempt builds the request anew.

| Condition | The delivery |
| --- | --- |
| its request is gone, taken off its target or deleted with it | is dropped with no status |
| its call is no longer in the history | fails at once |
| its URL template renders no URL | fails at once |

**The default body.** Without a `body`, the request carries the call's record as JSON, with the content type `application/json`. It is sent with the request's own `method`, a `POST` unless another is given (§10.3 "Forward targets"). A `GET` or `DELETE` sends no body, so it carries no record. The record holds:

- the call as `GET /calls/{id}` returns it to an admin, without `log`, which is a diagnostics format and can hold SIP header values;
- `recordings`: the call's recordings as `{ id, userId, durationS, createdAt }`;
- `target`: the attempt, as `{ forwardTargetId, kind, external | trunkId and user, outcome, cause, startedAt, endedAt }`. A bot's URL is left out, since it carries the bot's token.

| Field of `target` | Value |
| --- | --- |
| `outcome` | `answered`, `failed`, or `cancelled` for a ring-group member's leg still ringing when the group's ring ended |
| `cause` | `null` for an answer, else what the trace's `fallback` line names: the far end's final SIP status, or what kept the target from answering, `templateInvalid` among them |

**A body of its own.** With a `body`, the rendered template is sent instead. The record is the placeholder `cdr` beside the call's own (`{{cdr.fromUri}}`, `{{cdr.target.outcome}}`, `{{cdr.recordings.0.downloadUrl}}`), one documented shape for both.

**Recording links.** With `recordings` naming `download`, `delete` or both, each recording of the record also carries `downloadUrl`, `deleteUrl` or both: the recording's REST endpoints (§10.3) with an `access_token` query parameter.

The token is an HS256 JWT signed with `JWT_SECRET`:

- its `typ` is `recording+jwt`, which sets it apart from every other token;
- it names the forward target, its scope and, as `aud`, that one recording's path;
- it expires an hour after it was made, time enough for a receiver to fetch and file the audio;
- it is made for each delivery attempt and stored nowhere, so no credential sits in the outbox and a retry never sends an expired one.

| Request | Effect |
| --- | --- |
| `GET` of `downloadUrl` | answers the audio, with `format` as the endpoint takes it |
| `DELETE` of `deleteUrl` | removes the recording at once and for good, as every recording's deletion is (§5.8); it asks no confirmation, the link being its holder's decision already |

Both act for no user. The delete is audited as the after-call request of its forward target (§5.7). The token opens nothing else.
