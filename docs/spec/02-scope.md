# 2. Scope

## 2.1 MVP scope

### Calls and routing

- DIDs & extensions
- Ring groups (simultaneous / sequential / random, configurable timeouts, greeting & waiting music, fallback rule)
- User groups (organizational, nestable; usable as ring-group members)
- Call forwarding (to voicemail, to other users, manual DND → mailbox)
- Find-me: external numbers rung alongside or after a user's devices, staged by delay, with an accept key
- Anonymous outbound calls (CLIR) per call, per user, per trunk and tenant-wide
- Inbound blocklist (tenant-wide numbers and prefixes) and anonymous-call rejection per user
- Call parking on shared slots
- Ad-hoc three-way calls by feature code
- Click-to-dial through the API (`POST /calls`), the hook for CRM integrations and the MCP assistant
- HD voice (modern codecs)

### Schedules and menus

- Out-of-Office rules per user, per ring group, per menu, plus a tenant-wide fallback rule:
  - inbound calls go to a mailbox, an external number or an announcement;
  - start and expiry can be scheduled; without an expiry the rule holds until deactivated
- Opening hours: recurring weekly schedules per user, ring group, menu, and tenant; outside hours → forward target
- Auto-attendant menus (IVR):
  - a greeting, and DTMF strings mapped to forward targets;
  - nesting through targets that are menus;
  - optional dial-by-extension;
  - own out-of-office rules and opening hours

### Voicemail, audio and recording

- Voicemail (mailboxes per user and per ring group, configurable greetings & notifications)
- Greetings & audio management (greetings, hold music, voicemail audio)
- Call recording (stereo, centralized management; search comes later)

### Directory, presence and history

- Company phone book (Microsoft 365 contact sync is future work, §12)
- Presence status (Available, Busy) + BLF-style live presence with one-click transfer & pickup
- Call history with filtering
- Search bar (users, extensions, contacts)

### Roles and clients

- Role & rights management (owner, admin, end user)
- Desktop & mobile clients: **third-party SIP softphones** (e.g. Ringotel) are the primary clients. Zamfono provides the telephony stack and provisioning contract, not its own apps (no web app in initial release)
- QR-code login for the mobile app, fulfilled by Ringotel's native onboarding (activation e-mail / QR, §10.4)

## 2.2 Explicit non-goals (MVP)

**No web-phone.** A tenant UI for customer self-administration follows the MVP as the next step.

- The `api` service is designed as its backend from day one: the tenant UI runs as pages inside it over the operations layer (§10.3), and external tooling consumes REST and `/events`.
- In the MVP itself, administration happens directly against the REST API or conversationally through the MCP interface (§10.5) with any MCP client.
- The only browser-served surfaces in the MVP are the authentication pages (§5.2) and the upload and secret pages an MCP link opens (§10.5).

**No call-center features**: queues, skill-based routing, whisper, monitor, barge-in, voice bots and speech recognition, dashboards. These are future releases.

**No AI features**: voicemail transcription, call summaries, AI receptionist, intelligent routing. These are a future extension, and the architecture must not block them.

**No high availability or clustering.** The MVP is a single-node deployment; HA belongs to the vision.

**No external contact sources.** The phone book is managed through the REST API. Microsoft 365 sync is future work (§12).

**No fax.** Neither T.38 nor audio fax pass-through is supported or tested. Fax over SIP trunks with modern codecs is unreliable by nature, and every trunk provider in this segment offers fax-to-mail on their side. The admin guide points there.

## 2.3 Out of scope of this document

This document specifies the server platform and its external contracts: REST API, MCP, WebSocket events and SIP provisioning.

End-user clients are third-party SIP softphones such as Ringotel and are out of scope. They constrain the server only through:

- standard SIP mechanisms: registration, SRTP, BLF via SUBSCRIBE/NOTIFY, MWI;
- the provisioning contract.

Mobile push wake-up is the softphone vendor's responsibility.
