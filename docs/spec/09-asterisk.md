# 9. Asterisk Layer

## 9.1 Static configuration

Asterisk's own configuration ships in the image. An `envsubst` entrypoint templates it from environment variables at container start. Only what `api` renders comes from a volume, `asterisk-config`, mounted at `/etc/asterisk/gen`.

### The `asterisk-config` volume

That volume belongs to uid 1000, which `api` and Asterisk both run as, so a link planted in it must not redirect a write by root elsewhere. The entrypoint, root until it starts Asterisk, therefore:

- creates the directory and hands it to `asterisk` (`chown -R`, which follows no link);
- writes everything inside it as `asterisk`: the placeholder certificate and the empty files that keep the `#include`s valid.

A link there to where `asterisk` cannot write stops the start.

### Transports

`pjsip.conf` holds its `global` section (§5.6) and the transports only. The public side is IPv4 in the MVP (§6.1 for the IP model, §12 for the IPv6 switch-on).

| Transport | Port | For |
| --- | --- | --- |
| `transport-tls` | 5061, SIP over TLS | clients, and the TLS trunks that check their provider's certificate (§9.4 "Signaling") |
| `transport-tls-noverify` | 5062, SIP over TLS | the TLS trunks that do not check their provider's certificate |
| `transport-udp`, `transport-tcp` | 5060 | trunks per provider requirement, and allowlisted desk-phone registration (§9.3) |

**`transport-tls`**

- It accepts TLS 1.2 or newer and refuses older versions.
- It reads the stack certificate from the `asterisk-config` volume, where `api` keeps it synced from Caddy (§6.4).
- It has no switch, since every client depends on it.
- It carries `verify_server=yes` against the system CA bundle (`ca_list_path=/etc/ssl/certs`, wildcard certificates allowed). Asterisk applies that to outgoing connections alone, so a connecting client is not asked for anything.

**`transport-tls-noverify`**

- It is the same TLS server with `verify_server=no`. It exists because PJSIP checks certificates per transport, not per endpoint.
- The ports mode does not publish 5062. There its Contact and Via name port 5061 (`external_signaling_port`), where a provider opening its own connection reaches `transport-tls`.
- In the macvlan mode 5062 is reachable at the stack address.

**`transport-udp` and `transport-tcp`**

- `SIP_UDP_ENABLED` and `SIP_TCP_ENABLED` (`.env`, default `true`) switch them individually.
- A disabled transport is still defined but bound to `127.0.0.1`. The rendered configuration thus stays valid under every flag combination while nothing outside the container reaches the port.
- A macvlan stack (§6.2.1) has no host firewall in front of it, so these flags are how such a stack becomes TLS-only.

**Binding.** The transports bind to `STACK_IPV4` when set, else `0.0.0.0`. When `EXTERNAL_IPV4` is set, every transport carries it as `external_media_address` and `external_signaling_address`, so SIP and SDP name the host's public address in the ports mode (§6.1).

**RTP.** `rtp.conf` sets the RTP range from `RTP_PORT_START` and `RTP_PORT_END` (default 10000–10200/udp) and the ICE and STUN settings for far-end NAT where needed.

### ARI and AMI

`ari.conf` and `http.conf` enable ARI with credentials from the environment. `ari.conf` names `RTPAUDIOQOS` in `channelvars` (§7 "Level `qos`").

`manager.conf` enables AMI for one user, `zamfono`, with `AMI_PASSWORD` from the environment and these classes:

| Class | For |
| --- | --- |
| `system` read | the `Registry` events (§9.4) |
| `security` read | the security events §5.6 counts |
| `system` write | the `PJSIPShowRegistrationsOutbound`, `PJSIPRegister` (both §9.4) and `PJSIPShowEndpoint` (§9.3) actions the core uses, since Asterisk authorises AMI actions against the write classes |

The namespace holds the public IP, so `bindaddr` is never `0.0.0.0`. The entrypoint resolves the namespace's address on the `internal` network at start and binds ARI and AMI to it alone.

### Ban list

This is how the bans of §5.6 are enforced.

**The nftables table.** The entrypoint, as root before it starts Asterisk as user `asterisk`, loads the table in one transaction that first deletes the table an earlier start left in the namespace (§6.1). The table holds, per family and protocol:

- one set, whose elements time out on their own, a permanent ban's never;
- a rule that counts and drops the set's packets of that protocol (`udp dport` or `tcp dport`) to 5060–5062.

The entrypoint then starts the ban helper, a root process of the container that needs its `CAP_NET_ADMIN` (§6.3) while Asterisk holds none.

**The list.** `api` renders `sip_bans.list` at each change of `sip_bans`, `sip_allowlist` or `settings.sip_ban_steps_json` and at its start. It holds one line `<address> <protocol> <expires_at>` per active ban:

- the address is an IPv4 address or an IPv6 /64;
- the protocol is `udp` or `tcp`;
- a permanent ban has no `<expires_at>`.

**Applying it.** The helper applies the file at its own start and at each change (inotify). While inotify cannot watch, as when a host's `fs.inotify.max_user_instances` is spent, it logs that once and looks at the file every 2 seconds instead, never spinning.

- It replaces the sets' elements in one `nft` transaction, each with the time left to its `expires_at`, or without a timeout for a permanent ban. A restart of either container therefore rebuilds the sets from the database.
- It parses every line as an address, a protocol and an optional instant. It refuses a list with any other line as a whole, keeping the sets as they are.
- It never hands the file's text to `nft`.
- A missing file is the empty list.

**The status file.** The helper is the one writer of `sip_ban_helper.status` on the volume. After every apply and every 30 seconds it writes, as `asterisk`, one line of space-separated fields:

1. the time in ISO 8601 UTC to the second;
2. the hex SHA-256 of the list it applied;
3. the packets and bytes the drop rules' counters hold, UDP's then TCP's, each summed over both families.

It writes into a file `mktemp` creates beside the status file and renames it over that, so it never writes through a link. The container's healthcheck (§6.3) only reads that file and fails once the time is older than 60 seconds. `api` reads the same file for `/healthz` (§10.3).

### HEP

`hep.conf` names `core`'s UDP listener on the internal network as HEP collector, with `enabled=no` when `HEP_ENABLED=false` (§7).

`res_hep` takes a numeric address only, and `core` starts after Asterisk and gets a new address whenever it is recreated. The file therefore names no address itself: its `#exec` (`execincludes` in `asterisk.conf`) has Asterisk run a script each time it loads the file. The script prints the address `core` resolves to, or the loopback, with a warning in the log, while `core` does not resolve.

`core` reloads `res_hep` over ARI each time its ARI connection opens. That covers a first boot, where Asterisk starts before `core`, and a `core` recreated at another address. Nothing polls for the address.

### Registrations across a restart

`asterisk.conf` puts the astdb, where the PJSIP contacts live (`sorcery.conf`), in a directory of its own on the `astdb` volume. Registrations over UDP therefore survive a recreated container.

Those over TLS or TCP do not, in any Asterisk. `rewrite_contact` makes such a contact the connection's source address, which dies with the connection, so `res_pjsip_registrar` marks it `prune_on_boot` and Asterisk removes it at start. Those devices register again, and the Ringotel apps, which register over TLS, are told to at once (§10.4 "After a restart").

### Tones and dialplan

- `indications.conf` holds one tone zone, ITU-T E.180's. The core plays its congestion tone for an empty parking slot (§10.1).
- `extensions.conf` is the minimal dialplan (§9.2). Every context ends in `Stasis(zamfono,<context-tag>)`.

### Prompt sets

Every tenant language has its own prompt sets in the image, generated ones. The set of tenant languages is exactly the set of languages the image has prompts for.

The core sets every channel's language from `settings.language` and `settings.prompt_voice` as `<language>_<voice>`, so Asterisk plays the tenant's set, which ships under that name.

**English safety net.** Debian's English set, `asterisk-core-sounds-en`, which the `asterisk` package depends on, stays in the image as a safety net only. Asterisk looks for a prompt missing from `<language>_<voice>` under `<language>` and then `en`. A prompt the core gains before its clips are generated is therefore heard in English rather than not at all.

**Content.** The prompt sets are text-to-speech audio committed to the repository, two per language, a female and a male voice, so neither the build nor a running stack needs the speech service. A set holds every prompt the core can play in its language and nothing else, so no prompt the core plays reaches the English safety net:

- the fixed prompts;
- the mailbox menu, its counted phrases and number clips;
- the digits;
- the recording tone.

A unit test compares the committed set with the core's own list, and the image test compares the image.

**Sentences and pieces.** Each mailbox menu option is one sentence. A piece that must be joined to others, a count or a number, is spoken alone. The words around it in a sentence are passed to the service as context: the piece is said as if continuing them and continued by them, without speaking them. It thus keeps the intonation it has mid-sentence, and nothing is cut out of a longer recording.

**Numbers.** The core reads the numbers itself:

- Every number below 100 is a clip of its own, so only a hundred or a scale word is joined to it.
- Each count takes the form its language gives it before the counted noun or a scale word (German "hundert eine", Spanish "veintiún", Polish "dwie", Russian "две тысячи", French "deux millions de"), and the noun phrase takes the plural form the count needs.
- The phrase a single message takes says its numeral itself ("eine neue Nachricht", "одно новое сообщение").
- A number that ends what the caller hears, a message's place in its folder or the last digit of a parking slot, ends on a clip spoken at the end of a sentence. It therefore falls, where a count rises into the noun after it.

**Manifest.** A language's manifest, `images/asterisk/prompts/<language>.json`:

- names the ElevenLabs voice of each of its two sets;
- maps a prompt name to its text, a piece's context around it in brackets;
- maps a word to the spelling that makes the voices say it right.

**Generation.** `scripts/generate-prompts.mjs <language> <voice> [prompt …]` generates the clips. It runs with an ElevenLabs API key in `ELEVENLABS_API_KEY` that never enters the repository or an image. The script:

1. speaks the manifest's text with that voice and one fixed model and settings;
2. normalizes every clip to one loudness and trims its silence;
3. checks it by having the service's speech-to-text read it back, listing the clips that do not read as their text for the native speaker;
4. writes 8 kHz `.wav` and `.g722` into `images/asterisk/prompts/<language>/<voice>/`, which the image ships as `sounds/<language>_<voice>`.

A native speaker reviews each set before it ships.

### Codec modules

The codec and format modules cover `opus`, `g722`, `amrwb`, `amr`, `alaw` and `ulaw`. AMR-WB is ITU G.722.2. `amrwb` and `amr` both transcode through `codec_amr` from the build's `asterisk-modules-amr` package, the reason the image builds from Debian's source package.

This set is what `codecs_json` values are validated against, since a codec without its module breaks the PJSIP reload. Every endpoint's `allow=` line is rendered from the tenant default or the trunk's own list (§9.4).

### Generated configuration and reload

Dynamic SIP objects use generated configuration plus reload:

1. `api` renders `pjsip_users.conf`, `pjsip_trunks.conf`, the hints include file and `musiconhold.conf` (one class per `moh` asset) onto the shared `asterisk-config` volume.
2. It asks `core` over the internal API to trigger the matching reloads over ARI: PJSIP, dialplan, `res_musiconhold`.

The ban list needs no reload, since the ban helper watches its file.

*Why:* this is boring and debuggable, and a reload is cheap at the tenant sizes of §6.6.

## 9.2 Dialplan (thin shim)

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

- **No user part.** A Request-URI without a user part arrives in `from-trunk` as `s`. A provider's user part, a number or an account name, has at least two characters, so Asterisk's other one-character extensions (`h`, run when a channel hangs up, `i`, `t`) match nothing there.
- **Core down.** While the core is down, `Stasis()` returns immediately and the next priority releases the call with congestion, so a caller hears a busy tone.
- **SIP `MESSAGE`** is outside the MVP:
  - `res_pjsip_messaging` is not loaded;
  - the core enters no call for a `from-users` channel that is neither a device nor a transferee, nor for a `from-trunk` channel that is neither a chan_pjsip leg nor a transfer's Local channel.
- **Decisions.** All routing decisions (DID → ring group → user → voicemail, OOO, forwarding, permissions) are made in the Node core.

## 9.3 SIP endpoints

Clients are third-party classic SIP softphones such as Ringotel; desk phones are possible too. Zamfono provisions standard SIP accounts. Anything a client needs beyond SIP, such as push wake-up or its own call history, is the softphone vendor's concern.

### One endpoint per device

A user may have several devices, and each is its own PJSIP endpoint. An inbound call to the user rings all registered devices of that user; the core dials them in parallel.

A device registered several times (a Ringotel app on desktop and mobile, §10.4) rings on each reachable contact, as a leg of that device's. The core reads the contacts over AMI (`PJSIPShowEndpoint`) and dials each at `PJSIP/<endpoint>/<contact URI>`, since `PJSIP/<endpoint>` alone reaches only one.

### Naming

Endpoints are named `e<ext>-d<slug>`, for example `e101-d3kx7`. The slug is a short random identifier generated once per device. A user has at most one extension, and only a user with one has devices (§11.2), so all their devices share the `e<ext>` part and differ only by slug.

SIP passwords are 24 random characters generated by the application.

Changing a user's extension renames their endpoints:

- the configuration is regenerated and reloaded;
- the provisioning provider re-pushes the new names (§10.4);
- `manual` devices must be updated by hand;
- a `yealink` phone takes the new name at its next fetch (§10.4).

The `PATCH /users/{id}` response and the audit entry list the affected devices.

### Transport policy

The policy is declared per device in `devices.transport`:

| Value | Transport | Registration from | Devices |
| --- | --- | --- | --- |
| `tls` | SIP over TLS with SRTP | anywhere, no IP restriction | all |
| `plain` | UDP or TCP | only the device's admin-configured IP allowlist, rendered as `permit=<devices.allowed_ips_json>`; typically office addresses for desk phones | `manual` alone |

Creating a `plain` device is refused while both plain transports are disabled (`SIP_UDP_ENABLED`, `SIP_TCP_ENABLED`, §9.1).

**Residual risk.** PJSIP transports carry no ACL, and an endpoint ACL applies to every transport alike. A `tls` device's credentials are therefore technically accepted over UDP and TCP as well, and any device's over `transport-tls-noverify` where its port is reachable (§9.1). This is an accepted residual risk (§5.6): the passwords are 24 random characters, and a leaked credential is equally usable over TLS.

**Desk phones.** Hardware desk phones are `manual` devices, or `yealink` devices that fetch their whole configuration from a provisioning link (§10.4), without DHCP option 66, TFTP or a vendor's redirect service.

### NAT

Clients work from the office and from home without a VPN. Endpoints carry `rewrite_contact=yes`, `rtp_symmetric=yes`, `force_rport=yes` and `direct_media=no`. Media always flows through Asterisk, which recording, presence and internal routing depend on.

A device endpoint's `from_domain` is the stack's `FQDN`, the domain the device registers in. Every request Asterisk sends a device, a call, an OPTIONS probe or an MWI `NOTIFY`, therefore names it as the `From` host. The transport's bound address, the container's own in the ports mode, would stand there otherwise (§9.4 "Caller-ID"). A call to a device never withholds its caller, so the `anonymous.invalid` host that `from_domain` overrides is never wanted there.

### Connected party

A device's own call may reach someone other than the number it dialled: a parking slot's retrieval (§10.2) or a pickup through `*8<ext>`. The phone then shows that party:

- Before answering the call, the core sets the channel's connected line to the parked party's or the picked-up caller's number, with the phone book's name for it as the ringing phones show it (§10.2 "Phone book").
- Device endpoints carry `send_pai = yes`, so the 200 OK asserts it in `P-Asserted-Identity`.
- Device endpoints carry `send_connected_line = no`, so nothing updates a phone's display during a call. A leg the core places carries its caller's identity, not its own, which Asterisk's update on bridging would hand back to that caller.

### BLF and presence

Softphones learn extension state through standard SIP `SUBSCRIBE` and `NOTIFY`. The core maintains per-extension state as ARI-controlled device state (`PUT /deviceStates/Stasis:presence-<ext>`; ARI can only drive the `Stasis:` provider). Generated `extensions.conf` hints (`exten => <ext>,hint,Stasis:presence-<ext>`) expose that state to subscribers.

**Hint states:**

- a user, the first that applies:
  1. `RINGING` while any of their devices rings, a call waiting during a call included;
  2. `INUSE` in a call;
  3. `BUSY` on DND;
  4. `UNAVAILABLE` with no registered device;
  5. else `NOT_INUSE`;
- a ring group: `RINGING` while any call rings the group, else `NOT_INUSE`;
- a parking slot: `INUSE` while a call is parked there, so a BLF key per slot shows where the waiting callers are;
- a decision or a menu with an extension (§10.1 step 7 "Decisions", step 6): always `NOT_INUSE`, since a call passes through at once and nothing rings there.
  - The core sets it at its start and after every configuration change, so one added or renumbered is lit right.
  - It has no mailbox, so no mailbox hint, and `*8` on it finds nothing to pick up.
  - Its BLF key and Ringotel entry dial and transfer to it in one tap;
- a user's DND, a second hint per user at `<dndToggle code><ext>` (`*92205`) watching `Stasis:dnd-<ext>`: `BUSY` while the user's DND is on, else `NOT_INUSE`. A desk phone's DND key thus lights while DND is on whoever set it, and dials the toggle when pressed;
- a mailbox, a hint per user and ring group at `<mailbox code><ext>` (`*95600`) watching `Stasis:mwi-<ext>`: `BUSY` while the mailbox holds new messages, else `NOT_INUSE`. A desk phone's mailbox key thus lights while there is something to hear, and opens the mailbox when pressed (`*95`, permission-checked).

**Without an extension.** A ring group, decision or menu without an extension (§11.2) has none of these hints, so no BLF lamp, Ringotel `blfs` entry, BLF or mailbox key watches it. A ring group's mailbox MWI still reaches its members' devices, and it is opened on the web or over the API.

**Which lamps a device shows.** Any registered device may subscribe to any hint. Which lamps it shows is the device's own configuration:

| Device | Lamps |
| --- | --- |
| `manual` | set on the phone |
| `yealink` | the device's key list (`device_blf_keys`, §10.4) |
| `ringotel` | the user's own list of extensions and parking slots (`device_blf_keys`, §10.4), or every extension of the tenant when that list is empty |

One-click transfer and pickup in third-party clients use their native SIP transfer. Pickup is also available through the `*8<ext>` feature code, handled in Stasis.

### MWI

The core sets message counts per mailbox through the ARI mailboxes API (`res_mwi_external`), and PJSIP notifies the subscribed devices.

**What a device's indicator counts** is the AOR's `mailboxes`: its user's own mailbox and the ring-group mailboxes its `mwiRingGroups` names among the user's groups.

| `mwiRingGroups` | Counted besides the own mailbox | Default of a new |
| --- | --- | --- |
| `null` | every group the user belongs to | device of any other kind |
| `[]` | nothing | `yealink` device, so its indicator means what its message key opens and group mailboxes go on mailbox keys |

**Mailbox hints.** With the counts the core sets the mailbox's hint ("BLF and presence" above). It sets every mailbox's hint at its start, after an Asterisk restart and after every configuration change, as it does every user's presence and DND hint. A renumbered mailbox's lamp is therefore right at once.

### Feature codes

Feature codes are handled in Stasis, since the clients are third-party. The codes are the values of `settings.feature_codes_json`, a JSON object with one fixed camelCase key per action. Each value is the dialled prefix:

| Keys | Dialled |
| --- | --- |
| `pickup`, `mailbox`, `deposit`, `addParty`, `clirOn`, `clirOff` | followed by an extension or number |
| `dndToggle` | followed by nothing or the caller's own extension |
| `dndOn`, `dndOff`, `ownVoicemail`, `park` | alone |

The defaults below are the column's default value. An admin remaps a code through `PATCH /settings`.

| Code | Function |
| --- | --- |
| `*8<ext>` | directed pickup; any user may pick up any ringing call in the tenant, and the picker is recorded as the answerer in the history |
| `*90` / `*91` | DND on / off |
| `*92`, `*92<own ext>` | DND toggle; with an extension, only the caller's own, the form a desk phone's DND key dials as its BLF target ("BLF and presence" above); another extension is refused |
| `*95<ext>` | mailbox access for the user or ring group owning `<ext>`; permission-checked: own mailbox, or member of the group |
| `*96` | own voicemail access: listen, delete, and record the personal greeting (§10.2) |
| `*97<ext>` | deposit the caller in the mailbox of the user or ring group owning `<ext>`, without ringing; the usual transfer target for "put them through to her voicemail" |
| `*5<ext or number>` | during a call: add a third party; the answered leg joins the current bridge (§10.2) |
| `#31#<number>` | this call anonymous (CLIR, §9.4) |
| `*31#<number>` | this call with number, overriding a user, trunk or tenant default |
| `*70` | park the current call on the lowest free slot; the slot number is announced to the parker (§10.2) |
| `<slot>` | dialling a parking slot, an extension whose owner is a slot, retrieves the call parked there |

The operation refuses a remapped code that breaks either rule:

- It must start with `*` or `#`. That keeps codes disjoint from extensions and emergency numbers, both digits only.
- It may not be a prefix of another code, nor another of it, since Stasis resolves a dialled string by its longest matching code.

Parking slots are `extensions` rows of their own kind, so the primary key keeps them apart from users' and groups' extensions.

## 9.4 Trunks (PSTN connectivity)

SIP trunks are first-class, admin-configurable objects managed through the REST API and stored in the `trunks` table. Any standards-compliant SIP trunk provider must work.

### Auth mode

Both modes are in the MVP:

| Mode | Registration | Credentials |
| --- | --- | --- |
| `registration` | Asterisk sends `REGISTER` with the trunk's username and password at `register_expiry_s` and retries every `register_retry_s` | Asterisk also answers digest challenges on outbound INVITEs |
| `ip` | none; the provider whitelists the stack IP | pass only where `inbound_auth` is set |

**A new destination for a stored password.** Where a password is stored, an update that gives it a new destination needs the password again (§5.4). A new destination is:

- a host of direction `outbound` or `both` whose host and port no such host had before. A host without a port resolves through SRV, so it differs from the same host with one;
- an outbound proxy other than the current one.

These need none: reordering or removing hosts, clearing the proxy, an `inbound` host, which is never sent anything, and every other field.

**Password characters.** A password takes every character but CR, LF and NUL. It cannot begin or end with whitespace or a control character, which Asterisk's config parser strips. The rendered config writes a `;` as `\;`, since an unescaped one starts a comment.

**Username characters.** A username takes the characters of a SIP URI's user part (RFC 3261 `user`: letters, digits, `-_.!~*'()&=+$,;?/` and `%` followed by two hex digits), since it is the user of the registration's client URI. A stored one with any other character leaves its trunk out of the rendered config (`config:render`, §3.1 "Config propagation").

### Inbound identification

Asterisk classifies an incoming call by trunk in one of three ways, depending on how the provider sends its INVITEs.

**By source address: `ip` trunks.** An `identify` section matches every host of the trunk whose `direction` is `inbound` or `both`. A host may be a single IP, a CIDR range or an FQDN (resolved, `srv_lookups=yes`).

**By the `line` parameter: `registration` trunks.** The outbound registration carries `line=yes`, Asterisk registers a contact tagged `;line=<id>`, and INVITEs sent to that contact carry the tag back. Calls are thus recognized even when the provider's media gateways send from addresses outside the host list. This is the primary way; the source-address match is the fallback.

**By digest authentication: trunks with `inbound_auth` set**, available in both auth modes. The provider answers Asterisk's 401 challenge with the trunk's username and password, and the retried INVITE is matched by its `Authorization` username (`identify_by=auth_username`, §5.6). Asterisk looks that username up as an endpoint's name. What accepts the credential depends on the trunk's hosts:

| The trunk has | Second endpoint | The credential is accepted |
| --- | --- | --- |
| no `inbound` or `both` host | yes, named by its username. It carries an `auth=` section with the same credentials the trunk uses outbound and delivers into the same context. | wherever the call comes from, since the credential identifies it; so such a trunk needs no `inbound` hosts |
| an `inbound` or `both` host | none | only on a call its hosts (or, for a `registration` trunk, its `line` tag) identify (§5.6) |

The trunk's own `trunk-<id>` endpoint keeps `identify_by=ip` and challenges a call its hosts identify with the same section.

`trunks.create` and `trunks.update` keep the username free as an endpoint name:

| Username | Status |
| --- | --- |
| with a `;`, the `trunk-` prefix or more than 79 characters, the most an Asterisk section name keeps | 422 |
| held by a live device or another `inbound_auth` trunk | 409 |

### Hosts

Every trunk has an ordered list of hosts in `trunk_hosts`, each with a `direction`:

| `direction` | Meaning |
| --- | --- |
| `both` (default) | both of the below |
| `outbound` | a target for our INVITEs and registration only |
| `inbound` | a source address the provider sends from, never dialed; typically a media-gateway IP or CIDR |

- A host that is dialed (`outbound`, `both`) is an FQDN or an IPv4 address, since the public side is IPv4 (§9.1) and the host becomes a `sip:<host>` URI.
- An IPv6 literal, like a CIDR range, is `inbound` only.
- A `registration` trunk needs at least one `outbound` or `both` host, its registrar. The API refuses one without.

**Resolution.** A host without a port is resolved per RFC 3263: NAPTR for the transport, SRV for the server list with priorities and weights, then A records. A host with an explicit port is resolved by A record alone. Registration and outbound hosts should therefore be entered without a port unless the provider requires one. The API warns on a write that names a port.

**Inbound.** `identify` matches the `inbound` and `both` hosts ("Inbound identification").

**Outbound, `ip` trunks.** The core attempts the `outbound` and `both` hosts in priority order. It fails over to the next host on a 5xx or when no provisional response arrives within the 8-second budget of "Route fallthrough". Host failover is core logic, since the core originates all legs.

**Outbound, `registration` trunks.** Every INVITE targets the registrar, the first `outbound` or `both` host, and PJSIP walks that host's SRV targets. The core does not iterate hosts, because for TCP and TLS the registration owns the connection the call should use ("Flows"). Failover is re-registration: PJSIP walks the SRV targets across registration retries. For providers that publish several explicit registrar hostnames without SRV, failover is manual: the admin reorders the hosts.

### Flows

A `registration` trunk over TCP or TLS opens one connection to the registrar, and PJSIP keeps it open for the life of the registration, with keepalives.

- **Inbound.** The registration advertises RFC 5626 SIP Outbound (`support_outbound=yes`), so a provider that supports it sends inbound requests down that connection. A provider that does not opens its own connection to the registered Contact, which the stack's public address accepts without NAT.
- **Outbound.** INVITEs reuse the open connection whenever they resolve to the server it is connected to. That holds for a single SRV target or one with the highest priority. Behind several equal-weight SRV targets an INVITE may open a second connection to another server. A provider that requires the registered connection for every request is entered with one explicit registrar host, so registration and INVITEs resolve identically.
- **State.** Which server a trunk is registered at, and over which connection, is PJSIP's (`pjsip show registrations`, transport states). The application keeps no copy, since the core originates legs as `PJSIP/<number>@<trunk>` and the endpoint resolves them.

### Signaling

A trunk uses UDP, TCP or TLS.

**Outbound proxy.** It is optional. `trunks.outbound_proxy` is a `sip:` or `sips:` URI (host, optional port, `;transport=` and `;lr` parameters); any other value is refused with 422. It is used as a loose route, `;lr` added where missing.

**Disabled transports.** A trunk transport that `SIP_UDP_ENABLED` or `SIP_TCP_ENABLED` switches off (§9.1) is refused when a write sets it, on create or in an update naming the transport. A trunk configured before the switch turns `unreachable`, whatever its `qualify` or registration reports, and stays editable.

**TLS verification.** A TLS trunk follows `trunks.tls_verify`:

| `tls_verify` | Check | Transport (§9.1) |
| --- | --- | --- |
| set, the default for a new trunk | the provider's certificate must chain to a public CA and name the host dialled, else the connection is closed and the trunk turns `unreachable` | `transport-tls` |
| cleared, for a provider with a self-signed certificate | nothing is checked | `transport-tls-noverify` |

**SRTP.** `trunks.srtp` encrypts the trunk's media with SDES-SRTP (`media_encryption=sdes`) like a `tls` device's (§9.3). SDES carries the keys in the SDP, so it is refused on a trunk whose transport is not `tls`.

### Codecs

`trunks.codecs_json` is the trunk's ordered offer; NULL means the tenant default `settings.codecs_json` (§11.4). Client and trunk lists need not overlap: Asterisk transcodes between the legs of a bridged call. A G.711-only provider therefore never blocks an Opus client, at the cost of CPU on that call.

### Channels

`trunks.max_channels` is the number of concurrent calls the provider sells on the trunk; NULL means unlimited. The core counts the active legs per trunk.

- **Outbound**, a call that would exceed the cap skips the route without an INVITE and falls through to the next matching route ("Route fallthrough"). When no route remains, the call fails with 486 busy and a line in the routing trace.
- **Inbound**, the provider enforces its own limit, so the counter is informational there.

Channels in use per trunk are exported in `/metrics` (§7).

### Inbound numbers

An inbound call is matched by called number alone, DID or block, most precise match first (§11.3), whatever trunk delivered it. A provider's redundant trunk pair therefore delivers every number over whichever account is up.

The trunk that identified the call is recorded in the call's routing trace (§7). Numbers are not bound to a trunk: which provider account delivers a number is the provider's business, and a trunk is deleted or replaced without touching the numbers.

### Inbound number normalization

A called or calling party that consists of digits with an optional leading `+` is normalized to the international form at the trunk boundary per `trunks.inbound_number_format`:

| Format | Read as a number | Not normalized |
| --- | --- | --- |
| `e164` | a leading `+` and digits, taken as they are | a number without a leading `+`, `00…` or bare international digits alike; it is not guessed |
| `national` | the number as dialled in `settings.country` | anything else, such as `42` or a German number without its `0` |

`national` is read with libphonenumber and its full metadata. The number must be valid under that country's real number patterns and dialled in one of these ways:

- with the country's own international prefix (`00`, `011` in the US, `0011` in Australia …);
- as a national number with its trunk prefix (Germany's, Austria's, the UK's and France's leading `0`);
- as a bare national number, where the country has no trunk prefix or it is optional (Italy, which keeps its `0` in the international form, Spain, Denmark, the US's ten digits).

**The called party** is the Request-URI's user part, unless that is no number and the `To` header's user part is. A registration trunk's provider addresses the INVITE to the contact the stack registered, whose user part is the account name, and many carry the dialled number in `To` alone. The number in `To` is then normalized the same way and recorded in the routing trace (`calledFrom: to`).

**Anything else** passes the boundary verbatim and is matched verbatim against `dids.number`. A registration trunk whose provider addresses the INVITE to the account name, `acct-4711`, and names it in `To` too, is served by a `dids` row with that string as its `number`.

**Behind the boundary**, everything — pipeline, contact lookup, `calls`, `voicemails.caller` — sees the normalized or the verbatim form, never a raw national one.

Both formats assume the provider delivers a complete number. A provider that sends only the DDI digits behind a block base is not supported.

### Withheld caller

A call whose caller number is absent or withheld carries the literal `anonymous` as its caller behind the boundary. That is a `From` without a usable user part, or an identity suppressed under RFC 3323 privacy.

That single value is what `reject_anonymous` acts on (§10.1 "Entry"), what the contact lookup skips, and what `calls.from_uri` and `voicemails.caller` store. No consumer therefore has to recognise the several ways SIP expresses "no number".

### Outbound routing

Outbound routing selects the trunk. `outbound_routes` are evaluated per call in priority order. The call is attempted over the first matching route and, when that attempt fails for a reason listed under "Route fallthrough", over the next matching route, down the list.

**Matching.** A route matches when both of its lists pass; an empty list passes everything:

- callers: users and user groups, nested groups flattened (`outbound_route_users`, `outbound_route_user_groups`);
- numbers: E.164 entries, each matching exactly or as a prefix (`outbound_route_numbers`).

**Callers are people.**

- A soft-deleted caller matches nobody, so a deleted department never opens its route to the rest of the company.
- A leg the system dials on behalf of a DID, a menu, a ring group or a tenant rule carries no user and matches only routes without callers.
- A user's own forwards and find-me legs count as that user's calls.

**The catch-all route.** Creating the first trunk inserts it, a row with no callers and no numbers over that trunk, which the admin edits or reorders like any other. Kept at the bottom of the list, it is the default every other route falls through to.

**When no route carries the call:**

| Case | Outcome |
| --- | --- |
| no route matches | refused with 503 and logged at level `events` |
| every matching route failed, the last skipped for its channel cap ("Channels") | 486 |
| every matching route failed, the last skipped for CLIR ("Anonymous calls") | 403 |
| every matching route failed, the last for any other reason | 503 |

Routes reference their trunk with `RESTRICT`, so a trunk in use cannot be deleted (§5.9).

A department's own trunk is a user group in a route's caller list; least-cost routing is a prefix per route.

### Route fallthrough

**Falling through.** An attempt over a route falls through to the next matching route when the trunk could not carry the call:

- the trunk is `unreachable` ("Provisioning and status") or its channel cap is reached ("Channels"); the attempt is skipped without an INVITE;
- the trunk cannot present the call as resolved, a `from` trunk for a withheld number ("Anonymous calls");
- every host of an `ip` trunk failed ("Hosts");
- no provisional response arrived within 8 seconds of the INVITE. A working provider answers `100 Trying` at once, so this budget catches only a dead trunk without holding the caller for the 32-second SIP transaction timeout;
- a final response arrived before any alerting, other than the four that end the call below. Among them are:
  - 401, 403 and 407: credentials or the presented number refused by this provider;
  - 404, 410, 484 and 488: this provider cannot route the number or the offer;
  - 408, every 5xx, and every 6xx but 600 and 603.

**Final attempts.** An attempt is final, and the call ends with that outcome:

- once the far end alerted (a 180 or 183) or answered, whatever follows, since the callee's phone already rang;
- on the responses that state the callee's own condition: 480, 486, 600 and 603.

**Per attempt.** Caller-ID and CLIR are resolved per attempt, since each route may carry its own override. Every attempt writes one line to the routing trace at level `events` naming route, trunk and cause. `calls.status` reflects the last attempt.

**A caller who hangs up** ends the dialling: no further host, route or emergency trunk is tried.

### SIP targets

A forward target of kind `sip` (§10.1 step 7, §11.2 `forward_targets`) names a trunk and the user part of a request URI, such as an AI agent's `proj_…` at `sip.api.openai.com`, which has no number a route could match. It bypasses `outbound_routes`.

**Dialling.** The core dials:

| Trunk | Dial string |
| --- | --- |
| `ip` | `PJSIP/<user>@trunk-<id>/sip:<host>[:<port>]` for each `outbound` or `both` host in priority order, failing over as "Hosts" describes |
| `registration` | `PJSIP/<user>@trunk-<id>` to the trunk's registrar |

The INVITE's request URI is therefore `sip:<user>@<host>[:<port>]` and its `To` `<sip:<user>@<host>>`. Asterisk adds no `transport` parameter to either.

**Like any trunk leg.** Everything else is a trunk leg's:

- the `unreachable`, channel-cap and CLIR pre-checks, whose failure ends the call as the last route's does ("Outbound routing");
- Caller-ID and CLIR, as for an external forward with no route override;
- the attempt's trace line, with a `null` route;
- the channel count, the call history and QoS.

**Failure.** A trunk that is soft-deleted, or has no outbound host, releases the call with 503 and a `sipTarget` line at level `events` naming the cause, `trunkMissing` or `noOutboundHost`, as an external forward that matches no route is refused. Where the target has a fallback, that takes the call instead, as it does any attempt that fails. The target's ring timeout bounds how long it rings (§10.1 step 7).

**The user part** is one of:

- 1 to 64 characters of `A-Z a-z 0-9 . _ ~ + -`, a subset of RFC 3261's `user` that needs no escaping and cannot reach into the dial string;
- a template rendering one ("Templates"), whose substituted values have every other character `%`-escaped as RFC 3261 escapes a `user`.

**Headers.** The target also names the custom headers its leg sends ("Forwarded calls").

**Permissions.** Only an `admin` or `owner` sets one, since it sends calls to whatever host a trunk names. A `user` reads one on their own forwarding, OOO rule or opening hours as a marker, without its trunk, user part or headers (§10.3 "Forward targets").

### WebSocket targets

A forward target of kind `webSocket` (§10.1 step 7, §11.2 `forward_targets`) hands the call to a voice bot over a WebSocket, which answers it. No trunk and no route take part.

**The target names:**

- a `wss://` URL of at most 2048 characters, or a `ws://` one for a bot on a private network. A token the bot checks rides in its query string. Past its host the URL may be a template ("Templates");
- the protocol the bot speaks, `twilio` or `vonage`;
- for `vonage`, the sample rate.

**Opening the socket.** The core opens the WebSocket while the caller still waits, with a 10-second handshake timeout, no redirect followed and a `wss://` certificate checked against the system's trust store.

**Allowed addresses.** The core connects only to an allowed address (§3.1 "Outbound targets"), checked as the socket connects:

- never loopback, link-local or the stack's own network;
- a private network only while `ALLOW_PRIVATE_TARGETS` allows it;
- over `ws://` a private network alone.

A URL naming a loopback, link-local or unspecified address literal, or `ws://` with a public one, is refused with 422 when the target is written.

**The media channel.** Once the socket is open, the core creates an ARI `externalMedia` channel (AudioSocket over TCP) streaming the call's audio, signed linear at the target's rate. It runs between Asterisk and a TCP server the core listens with for that one channel. That server uses an ephemeral port of the core's own address on the `internal` network, the one it reaches Asterisk from. The connection must open with the channel's id as its AudioSocket UUID; any other is dropped. For `twilio` the core converts between μ-law and 8 kHz linear itself.

*Why AudioSocket rather than RTP:* an RTP `externalMedia` channel takes only the static payload types back, so 16 and 24 kHz linear from the core would be dropped.

**The bot's leg.** That channel is the bot's leg:

- It is claimed and bridged with the caller as any answer is. The call is therefore answered by nobody's participation, unless it stands in for the user whose unconditional forward it is (§10.2 "Effective flag").
- The `answered` trace line names the leg `webSocket` and its protocol.
- The target's `record` records it as an external or SIP target's does.
- It takes no port of the RTP range and has no QoS row, since its media only crosses the `internal` network.

**Failure.** A socket that does not open and media that cannot be set up release the call with 503 and a `webSocket` line at level `events`, unless the target has a fallback, which takes the call instead (§10.1 step 7). The line names the cause:

| Cause | Meaning |
| --- | --- |
| `connectFailed` | the socket did not open |
| `forbiddenAddress` | an address refused, a public one over `ws://` included |
| `mediaFailed` | the media could not be set up |

**Ending.**

- The bot closing its socket hangs up its leg, which ends the call as the far end hanging up does.
- The leg ending, the caller hanging up or a transfer included, closes the socket, Twilio's `stop` sent first.
- After a core restart a bridge holding such a leg is torn down at once (§10.1 "Boot and restart"), since the stream died with the process.

**Protocol `twilio`:** Twilio Media Streams as a bidirectional `<Connect><Stream>` runs it. Its sample rate is always 8000. The core sends, each message after `connected` numbered by `sequenceNumber`:

1. `connected`;
2. `start`, with `callSid` the call's own id, `accountSid` the stack's FQDN, `tracks` `["inbound"]`, `mediaFormat` μ-law at 8000 Hz mono and the metadata below as `customParameters`;
3. the caller's audio as `media` frames of base64 μ-law, and `dtmf` for each digit the caller presses;
4. as the call ends, `stop`.

The bot sends:

- `media`: base64 μ-law, any length;
- `mark`: echoed once the audio sent before it has played;
- `clear`: drops the audio not yet played and echoes the marks dropped with it.

**Protocol `vonage`:** the Vonage Voice API WebSocket. The target's rate is 8000, 16000 or 24000 Hz, 16000 unless given. The core sends:

1. `websocket:connected`, with `content-type` `audio/l16;rate=<rate>` and the metadata below as its properties;
2. the caller's audio as binary frames of 16-bit little-endian PCM at the target's rate, and `websocket:dtmf` with the digit and its duration.

The bot sends:

- binary PCM in the same format;
- `{"action":"notify","payload":…}`: answered `websocket:notify` with the payload once the audio sent before it has played;
- `{"action":"clear"}`: answered `websocket:cleared`.

**Metadata.** It is every placeholder of the call (the table under "Header templates") that is not empty, under its name, plus:

- `apiUrl` (`https://<FQDN>/api/v1`);
- `sessionToken` (§5.2 "Session tokens");
- `callerLegId` and `botLegId`, the two legs' ids in the live calls (§10.3 "Live calls").

Through these the bot acts on its call: it hangs up, or transfers the caller to a person.

**Pacing.**

- The core sends the bot's audio to Asterisk one 20 ms frame at a time, whatever pace it arrives at. It sends silence while the bot sends none, from the moment Asterisk connects.
- It queues up to a minute of the bot's audio and drops the rest with a WARN line.
- The caller's audio goes to the bot as each frame arrives. It is dropped while the socket holds more than 1 MiB unsent.

*Why silence:* Asterisk 24's AudioSocket channel waits for the next message with the channel locked, so a quiet stream would stall its bridge and every ARI request touching it.

**DTMF** reaches the bot as the caller's channel reports it. Neither protocol sends DTMF back.

**Permissions.** Only an `admin` or `owner` sets one, since it sends a call's audio to whatever URL it names. A `user` reads one on their own forwarding, OOO rule or opening hours as a marker, without its URL, which carries the token the bot checks (§10.3 "Forward targets").

### Caller-ID

Caller-ID is decided separately from the trunk. The presented number is the first of:

1. the matching route's `caller_id_did_id`, when the route sets one;
2. the caller's own `users.caller_id_did_id`, the primary number. The API sets it when a user receives their first DID and has none, and the admin may change it afterwards;
3. the company main number (`settings.main_did_id`).

A leg the system dials without a user ("Outbound routing") presents the main number unless a route overrides it. A forwarded or blind-transferred leg over a trunk with `trunks.forwarded_caller_id` set may present the original caller instead ("Forwarded calls").

Only a numeric DID can be presented: the operation refuses a DID whose `number` is a provider's verbatim string as `caller_id_did_id`.

**Per-trunk settings.** Number format and header layout are per-trunk settings, since providers differ. The format (`trunks.caller_id_format`) is E.164, or national: a number of `settings.country`'s calling code as dialled within that country, any other in E.164. The layout is `trunks.caller_id_header`:

| Value | `From` | `P-Asserted-Identity` |
| --- | --- | --- |
| `from` | the presented number | none |
| `pai` | the trunk's account identity | the presented number, which some providers require |
| `both` | the presented number | the presented number |

The account identity is the trunk's `username`, so the API refuses `pai` on a trunk without one.

**The host of `From`.** On a trunk leg it is:

| Trunk | Host | Carried as |
| --- | --- | --- |
| `pai` | the trunk's `from_domain`, its first outbound host | `from_domain` |
| `from` | the stack's `FQDN` (§6.3) | the endpoint's `from_domain`, so its OPTIONS probes name it too |
| `both` | the stack's `FQDN` (§6.3) | `SIPFROMDOMAIN` on the leg, set by the core |

*Why a host name:* unlike an address, Asterisk's multihomed message filter never rewrites it to the address the request leaves from. A transport's `external_signaling_address` rewrites `Contact` and `Via` alone, and `From` would otherwise name the container's own address in the ports mode.

*Why `SIPFROMDOMAIN` on a `both` trunk:* a `from_domain` would keep its host in a withheld call's anonymous `From`, and an anonymous host set on the leg would reach its `P-Asserted-Identity` too.

### Anonymous calls (CLIR)

Whether the presented number is shown or withheld is resolved per call from four levels; the first that is set wins:

1. the per-call prefix: `#31#` withholds, `*31#` shows (§9.3);
2. `users.clir`;
3. `trunks.clir` of the selected trunk;
4. `settings.clir`, the tenant default.

The user and trunk levels are tri-state, NULL meaning inherit. Emergency numbers are never anonymous, whatever any level says.

**Headers.** A withheld call is sent per RFC 3325. The real number travels in `P-Asserted-Identity`, and `Privacy: id` asks the provider to strip it before the callee. `From` depends on the trunk's `caller_id_header`:

| Trunk | `From` of a withheld call |
| --- | --- |
| `both` | `"Anonymous" <sip:anonymous@anonymous.invalid>` |
| `pai` | stays the account identity |

**`from` trunks.** Withholding needs a trunk that carries PAI, `caller_id_header` `pai` or `both`, since a `from`-only trunk has nowhere to carry the identity.

- The API refuses `clir = 1` on a `from` trunk.
- The core skips a route whose trunk is `from`-only for a call that resolves to "withhold" ("Route fallthrough"). It refuses the call with 403 and a line at level `events` only when no matching route remains.

### Forwarded calls

**Which legs carry a forwarding context.** These trunk legs carry the call's forwarding context:

- a leg the core dials for a forward target of kind `external` or `sip`, a ring-group member's followed forward included;
- a leg a blind transfer's onward call (a `REFER` or `calls.transfer`, §10.1) dials to an external number or forwards to. Its context starts with one hop: the transferring user, `REDIRECTING` reason `deflection`, `Diversion` reason `deflection`.
  - A forward's leg with no user, a voice bot's or a SIP target's, transfers for the party whose forward reached it: the call's newest hop.
  - Where the call has no hop, as when a menu reached the leg, it transfers for the DID the inbound call came in on.

A user's own dial, a find-me leg, an attended transfer and a click-to-dial carry none.

**What such a leg adds:**

- `Diversion`, as `trunks.diversion` says;
- the caller ID and its identity header, as `trunks.forwarded_caller_id` says;
- for a `sip` target alone, the target's own headers.

No other header is added.

#### Hops

Each forward hop of the call (§10.1 step 7) records the diverting party with its name, and a reason. The diverting party is a user, a ring group, a menu, or a tenant number whose own target is `external`, `sip` or `webSocket`. A tenant number is:

- a DID (dialled, entered through another's forward or reached by an inbound call), whose name is its label;
- the called number of an inbound call a block's or the tenant's fallback routes (§11.3), whose name is the block's label.

The reason is recorded as Asterisk's `REDIRECTING` reason and sent as the `Diversion` `reason`:

| Forward | `REDIRECTING` reason | `Diversion` `reason` |
| --- | --- | --- |
| an OOO rule | `away` | `away` |
| a closed schedule | `time_of_day` | `time-of-day` |
| a user's `unconditional` rule, a member's followed forward, a tenant number's forward | `cfu` | `unconditional` |
| `busy` | `cfb` | `user-busy` |
| `noAnswer`, a group's `unanswered` | `cfnr` | `no-answer` |
| `offline`, a group's `unavailable` | `unavailable` | `unavailable` |
| `dnd` | `dnd` | `do-not-disturb` |
| a blind transfer, as the first hop of its onward call | `deflection` | `deflection` |

#### `REDIRECTING` data

The core sets the leg's `REDIRECTING` data without an indication (`,i`) before the INVITE:

- the first hop as the original party (`orig-*`);
- the last hop as the redirecting party (`from-*`, `reason`);
- the number of hops (`count`).

It feeds the header placeholders ("Header templates") and the call log, and nothing is sent from it. Every trunk endpoint section, a trunk's username endpoint included, carries `send_diversion = no`. `send_history_info` stays at its default `no`, since Asterisk builds `History-Info` from the same party.

#### The number of a hop

| Diverting party | In `REDIRECTING` | In `Diversion` |
| --- | --- | --- |
| user | their primary number, else their extension | their primary number |
| ring group | its extension, else its `Diversion` number | its DID: of the DIDs in the international form whose target is the group, the one created first |
| menu | the called number of an inbound call, else the tenant's main number | the called number of an inbound call in the international form |
| DID | its number | its own number in the international form |
| fallback | the called number | the called number of an inbound call in the international form |

Where the party has no number of its own, `Diversion` names the tenant's main number (`settings.main_did_id`), never an extension. The number is formatted as the trunk formats a caller ID (`caller_id_format`). A hop with neither its own nor a main number, a main DID since deleted, is left out before `last` or `all` picks.

#### `Diversion`

`trunks.diversion` says which entries of the header (RFC 5806) the leg sends:

| Value | Entries |
| --- | --- |
| `off` (default) | none |
| `last` | one, the newest hop |
| `all` | one per hop, newest first, the order of RFC 5806 §4 |

The core writes the header itself, as the originate variable `PJSIP_HEADER(add,Diversion)` beside the custom headers. It is one header field, its entries comma-separated: RFC 5806 §4's `1#` list, which RFC 3261 §7.3.1 makes equivalent to one field per entry and the one form a single originate variable can carry.

An entry is `"<name>" <sip:<number>@<host>>;reason=<reason>`, one per hop:

- **Counter**: there is no `counter`, which counts 1 when absent (RFC 5806 §9.2.4).
- **Number**: as in the table above.
- **Name**: its control characters are stripped, `"` and `\` are escaped, and it is cut to 64 bytes. A party without one has no display name.
- **Host**: the one chan_pjsip's own `Diversion` took, the host of the leg's `From` ("Caller-ID").

#### The caller ID of a forwarded leg

`trunks.forwarded_caller_id` says which caller the leg presents:

| Value | Caller ID, so `From` | Identity header |
| --- | --- | --- |
| `own` (default) | the number the leg presents under "Caller-ID" | as under "Caller-ID" |
| `original` | the original caller | one `P-Asserted-Identity` with the number `own` would present |
| `originalPreferred` | the original caller | one `P-Preferred-Identity` with the number `own` would present |

- The original caller is an inbound call's caller or a blind transfer's transferee. It is sent in the trunk's `caller_id_format` and without a display name.
- The identity header is in the same format, at the host of the leg's `From`: `<sip:<number>@<host>>`. The core writes it as the originate variable `PJSIP_HEADER(add,…)` beside `Diversion`. The trunk's endpoint has neither `send_pai` nor `send_rpid`, so chan_pjsip adds no identity header of its own.

**When the original caller is presented.** Only when both hold; otherwise the leg presents as with `own`:

- they are an inbound outside caller whose number was transmitted in the international form, so neither a withheld nor an internal caller;
- the leg sends a `Diversion`, by which the carrier recognises the forwarding.

**Allowed trunks.** The API accepts `original` and `originalPreferred` only on a trunk with `caller_id_header` `from` and `diversion` `last` or `all`. It refuses with 422 a create or update that would leave such a trunk without either, as a `trunks` CHECK does (§11.2).

*Why:* carriers sell this as "CLIP no screening". § 120 (2) TKG allows the caller's transmitted and displayed number as an additional, user-provided number on a forwarded call, while the network-provided identity stays the tenant's own.

#### Custom headers

A `sip` target's leg also carries the target's own headers (§10.3 "Forward targets", §11.2 `forward_targets`), each a name and a value template ("Header templates").

An `external` forward and a blind transfer carry `Diversion` and the identity header above alone, under the trunk's settings, since a carrier has no use for the rest. Some carriers present the original caller's number on a forwarded call only with a `Diversion` naming one of the tenant's numbers.

### Templates

A template is literal text with `{{…}}` mustaches, rendered for one call. One renderer in `packages/shared` does it, Handlebars with its HTML escaping off. `api` validates a template with it on write, and `api` and `core` render with it.

A mustache names a value or calls a helper on values.

**Values.** A value is one of:

- one of the call's placeholders (the table under "Header templates");
- a path into the answer of an HTTP request the call passed, by the request's name (§10.1 step 7 "HTTP requests"): `{{crm.data.tier}}`, `{{crm.items.0.id}}`. An after-call request also reads the call's record under `cdr` (§10.6).

A value renders as follows:

- one that is missing, or a path that is, renders empty, never an error;
- text renders as it is, a number or a boolean as its text, an object or a list empty.

A placeholder wins over an HTTP request of its name, which no request can have.

**Helpers** are a fixed set, each taking values or literals, nested with parentheses. Characters are code points.

| Helper | Result |
| --- | --- |
| `slice value start end?` | the characters from `start` up to `end` as JavaScript's `String.prototype.slice` reads them, `end` exclusive, a negative index counting from the end (`{{slice did -2}}` is the last two digits) |
| `length value` | the number of characters |
| `replace value from to` | the value with every occurrence of the literal text `from` replaced |
| `stripPrefix value prefix` | the value without the prefix it starts with, else unchanged |
| `digits value` | only its digits |

There are no blocks, no partials, no regular expressions and no arithmetic: a template derives text from text, and branching is a decision's (§10.1 step 7 "Decisions").

**Fields and escaping.** These fields take a template. Each mustache's output is escaped for its field, so that a substituted value never adds syntax of its own:

| Field | Escaping of a substituted value |
| --- | --- |
| an `external` target's number, an `extension` target's extension | none; what is rendered must be a number or an extension (§10.1 step 7) |
| a `sip` target's user part | RFC 3261 `user` escaping, `%XX` for all but `A-Z a-z 0-9 . _ ~ + -` |
| a `webSocket` target's URL, an HTTP request's URL | URL-component escaping; the scheme, host and port are literal |
| a `sip` target's header, an HTTP request's header | control characters stripped |
| an HTTP request's body | by its content type: JSON string escaping, form URL encoding, or control characters stripped for `text/plain` |
| a decision's `template` condition | none; the rendered text is compared, not sent |

**Validation.** A write refuses with 422:

- a template that does not parse;
- a block, partial, comment or unescaped `{{{…}}}`;
- an unknown helper, or one with the wrong number of arguments;
- a top-level name that is neither a placeholder nor a live HTTP request's name (nor `cdr` in an after-call request);
- literal text its field cannot hold, such as a letter in a number.

An HTTP request deleted or renamed later leaves the templates that read it rendering that value empty.

**Permissions.** Only an `admin` or `owner` writes a template into a target (§10.3 "Forward targets"): a number built from what a caller sends is a way to place calls at the tenant's cost.

### Header templates

A `sip` target's header value is a template. The core renders each header for the leg it dials:

1. It strips every control character (CR, LF, tab and the rest of C0, DEL and C1) from each placeholder's value, which is cut to its maximum in the table, and from each mustache's output.
2. It trims the value and cuts it to 256 bytes.
3. It omits a header whose value renders empty, which is how a withheld caller's `{{callerNumber}}` leaves its header out.

Lengths are bytes of UTF-8, and a cut never splits a character. The maxima apply to a SIP header alone; every other field takes a placeholder's value whole.

The rendered value reaches Asterisk as the originate variable `PJSIP_HEADER(add,<name>)`, which is set literally, so a `${…}` in it is sent as written and never expanded.

**Defaults.** A `sip` target written without headers gets `X-Zamfono-Caller: {{callerNumber}}` and `X-Zamfono-Did: {{did}}`.

**Placeholders.** The hops are the call's forward hops ("Forwarded calls"), first to last.

| Placeholder | Max bytes | Value |
| --- | --- | --- |
| `callerNumber` | 32 | the original caller, an inbound caller's in the international form and an internal caller's extension; empty for `anonymous` |
| `callerName` | 64 | the phone book's name for the caller (§10.2 "Phone book"), else an internal caller's user name, else empty |
| `did` | 16 | the called number of an inbound call in the international form; empty for an internal call and a verbatim one |
| `calledExtension` | 16 | the extension of the user or ring group the call was for: the diverting party of the first hop from a user or group; empty for a group without one |
| `calledName` | 64 | that user's or ring group's name |
| `forwardedByExtension` | 16 | the extension of the last hop's diverting user or ring group; empty for a menu, a number or a group without one |
| `forwardedByName` | 64 | the name of the last hop's diverting party, a DID's or block's label |
| `forwardReason` | 13 | the last hop's reason: `outOfOffice`, `closed`, `unconditional`, `busy`, `noAnswer`, `unavailable`, `dnd` or `deflection` |
| `hopCount` | 2 | the number of hops, the `REDIRECTING` count |
| `callId` | 36 | the call's id (`calls.id`) |
| `direction` | 8 | `inbound` or `internal` |
| `language` | 2 | the tenant's language (`settings.language`) |
| `startedAt` | 24 | when the call started, ISO 8601 in UTC |

A placeholder that names a hop is empty without one, and `hopCount` is `0`.

**`forwardReason`** is the hop's `REDIRECTING` reason in the wire's camelCase:

| `REDIRECTING` reason | `forwardReason` |
| --- | --- |
| `away` | `outOfOffice` |
| `time_of_day` | `closed` |
| `cfu` | `unconditional` |
| `cfb` | `busy` |
| `cfnr` | `noAnswer` |
| `unavailable`, `dnd`, `deflection` | keep their names |

### Provisioning and status

Trunk changes regenerate `pjsip_trunks.conf` through the same mechanism as the endpoint generation (§9.1, §9.3) and trigger a PJSIP reload.

Trunk status, `registered`, `unreachable`, `unmonitored` or `unknown`, is live state the core holds in memory and resyncs at boot. Nothing about it is stored (§10.1). Per-host reachability is post-MVP.

#### Status of an `ip` trunk

It is the `qualify` reachability of the first host, carried by the ARI `ContactStatusChange` events. Asterisk OPTIONS-probes that host's contact every 60 seconds while `trunks.qualify` is set, the default.

**`qualify` cleared.** An endpoint that answers no OPTIONS would stay `unreachable` although it takes calls, so the admin clears `qualify` for it:

- Its AOR gets `qualify_frequency = 0`, and Asterisk probes nothing and reports the contact `NonQualified`.
- The core reports the trunk `unmonitored` whatever the contact says, from boot and from the config change that clears it.
- A trunk whose `qualify` is set again is `unknown` until its first probe answers.
- No pre-check skips an `unmonitored` trunk, as none skips an `unknown` one, so it fails over on real call failures alone ("Hosts", "Route fallthrough", "Emergency trunks").

`qualify` is accepted and ignored on a `registration` trunk, like `tls_verify` on a trunk that is not `tls`.

#### Status of a `registration` trunk

It is the registration outcome, which ARI does not carry. The core reads it at boot with the AMI action `PJSIPShowRegistrationsOutbound` and follows it through AMI `Registry` events:

| `Registry` event status | Trunk status |
| --- | --- |
| `Registered` | `registered` |
| `Rejected`, `Failed`, `Unregistered` | `unreachable` |

An event's `Username` and `Domain` are the registration's client URI, `sip:<username>@<registrar host>`, and server URI, `sip:<registrar host>[:<port>]`, as `pjsip_trunks.conf` carries them. Which server a registration is with stays PJSIP's ("Flows"): AMI names only the configured server URI.

**`registeredAt`.** Asterisk raises a `Registry` event for every REGISTER it gets an answer to, a refresh that keeps the trunk `registered` included. The core keeps the time of the last `Registered` one as the trunk's `registeredAt`, so a registration after an Asterisk restart shows although `statusChangedAt` does not move. `registeredAt` is `null`:

- for an `ip` trunk;
- for a `registration` trunk until the core sees a REGISTER succeed after its AMI connection opened. One that succeeded while the core was not connected raised an event nobody read.

#### Registering afresh

`trunks.reregister` has Asterisk register a `registration` trunk afresh, with the AMI action `PJSIPRegister` on the trunk's registration:

1. Asterisk unregisters it, a REGISTER with `Expires: 0` during which the trunk reads `unreachable`.
2. It then registers it over a fresh transaction and reschedules its refreshes.

The operation answers once Asterisk has queued both; `status` and `registeredAt` show the outcome.

**After an Asterisk start.** The core does the same for every `registration` trunk over TCP or TLS once for each Asterisk start, the ARI `startup_time` it reports as `asteriskStartedAt` (§10.4 "After a restart"), as soon as both its ARI and its AMI connection are up.

*Why:* a new Asterisk does not reliably register again over a connection that died with the one before.

- A failure is logged and not retried for that start, Asterisk's own retries going on.
- The start handled last lives in the core's memory. A reconnect to the same Asterisk therefore sends nothing, and a restart of the core against it registers those trunks once more.

#### Where status is shown

- `api` merges `status`, `statusChangedAt` and `registeredAt` into `GET /trunks` responses at read time from the core's internal API, answering `unknown` while the core is unreachable.
- `api` relays the core's `trunk.status` event on `/events`.
- The `/metrics` gauge comes from the same source, 1 for `registered` and 0 otherwise. An `unmonitored` trunk, of which nothing is measured, has no line.

### Trunk order

`trunks.priority` (1 = first) is the tenant's trunk order: the order of `GET /trunks`, rewritten as a whole by `PUT /trunks/order`. A new trunk appends. Emergency calls (§10.1) try the emergency trunks in this order; nothing else consumes it in the MVP.

### Emergency trunks

`trunks.emergency` states that the provider carries emergency calls to the emergency service of the company's registered address, which a provider in another country does not. It is required on `POST /trunks`, so every trunk carries the admin's explicit choice.

While no trunk has it set, emergency calls fail (§10.1). A write that leaves the tenant in that state returns the warning `no emergency trunk; emergency calls will fail`, and `/healthz`'s check `trunks:emergency` fails.

### Cross-trunk failover

Ordinary calls fail over by route fallthrough, so a second trunk carries them exactly when a matching route names it. Emergency calls fail over by the trunk order (§10.1).

What the caller hears before the call is released:

| Outcome | Caller hears |
| --- | --- |
| the route list ends in 503, its last route failed | the announcement for a failed call, `please-try-call-later`, in the tenant's language |
| refused with 486 for a channel cap or 403 for CLIR | that code's own signal |
