# 7. Observability

## Logs

Both Node processes write structured JSON logs (pino) to stdout, where `docker logs` and the host log shipper pick them up. Every call-related line carries the per-call correlation id, which is `calls.id` (§11).

Asterisk logs the same way, to its console alone at `notice` level and up plus `security`, without colour codes. It writes no log file in its container.

`proxy`'s access log leaves out the `token`, `access_token` and `code` query parameters, of the request URI and of its `Referer`, since each is a credential (§6.3 "Caddyfile").

Shipping the logs off the host is the operator's concern. The stack's only requirement on a shipper is that it reads container stdout.

## Version

`api` and `core` report the stack's version as `<ZAMFONO_VERSION> (<short ZAMFONO_REVISION>)`, the tag the deployment pulled and the commit its images were built from: `1.2.3 (a1b2c3d)` for a release, `edge (a1b2c3d)` for main's latest build. A stack on `latest` knows its commit but not the release number, which the release that names the commit supplies.

The version appears in these places:

- Both processes log it in their first line at start.
- `api` exports it in `/metrics` as `zamfono_build_info{version, revision} 1`.
- `api` exports it as the MCP `serverInfo.version` (§10.5).
- `GET /system/info` returns it. Admins and owners get `api`'s and `core`'s each, with when each process and the Asterisk `core` is connected to started (§10.3); a user gets `api`'s version alone.

*Why `GET /system/info` names both:* the handshake's `serverInfo` reaches no tool, and the two can differ while one container still runs an older image.

`/healthz` never shows the version (§10.3), and neither do SIP headers.

## Per-call diagnostics level

### Levels

There are four levels, each adding to the previous:

| Level | Adds |
| --- | --- |
| `none` | nothing |
| `events` | a structured routing trace in `calls.log` |
| `qos` | a per-leg RTCP summary in `call_qos` and a media timeline in `calls.log` |
| `sip` | the call's SIP messages in `calls.log` |

A call's level is resolved at call setup as the maximum of:

- the tenant default: `settings.call_log_level`, default `events`;
- the overrides of the user, the trunk and the ring group that routed the call: `users.log_level`, `trunks.log_level`, `ring_groups.log_level`.

A call with a parent (`parent_call_id`) is at least at its parent's level, so a conversation watched at a level stays watched at it wherever it goes on. Such calls are a transfer's onward call, an attended transfer's consultation once it carries the conversation on, and a party added to a call.

**Overrides.**

- An override can only raise the level, so its values are `events`, `qos` and `sip`, and NULL means no override. `none` exists only as the tenant default.
- Overrides expire automatically (`log_level_expires_at`). A request that sets a level without an expiry gets one 7 days out, so diagnostics never stay on by oversight.
- Level changes are audited like any other mutation (§5.7).

**Without HEP.** `HEP_ENABLED=false` in `.env` (§6.3) switches the mirror (level `sip` below) off in both containers and makes `sip` an invalid level, so the ladder ends at `qos`.

**Size cap.** `calls.log` is capped per call at `CALL_LOG_MAX_BYTES` (default 1 MB). On hitting the cap the earliest messages are kept and the log is marked truncated.

*Why:* the log buffers in `core`'s memory until call end, and a misbehaving peer (a retransmission storm, a re-INVITE loop) can generate messages without limit.

### Level `events`

A structured routing trace, appended to `calls.log` as JSON lines, written once at call end. It records:

- the DID match, or the number that matched none before a 404 release;
- OOO and opening-hours evaluation, also when no schedule applies;
- each decision evaluated, naming the decision and the case taken or its default, and a decision met again (§10.1 step 7 "Decisions");
- a target whose template rendered no value of its field: `templateInvalid`, with the field and the value (§10.1 step 7 "Templates");
- each HTTP request of the call flow: `httpRequest`, with the method, the URL without its query, the status or the class of error and the duration in ms, never a header or a body (§10.1 step 7 "HTTP requests");
- members rung, a device or trunk leg Asterisk would not place marked `cause: placementFailed`;
- answers (with the answering channel and its device, or its trunk) and declines;
- the codecs each side of the bridge negotiated;
- fallback taken and why: the user step's decision with its reason and registered-device count, the reason a call reached a mailbox;
- trunk and host selection, with the caller ID each attempt presented;
- who ended the call (caller, callee, or the system itself) with the cause;
- every REST live-call action (§10.3 "Live calls") with the acting user;
- an API pickup's ring on the picker's own phones, relayed into the picked-up call's trace as `pickupRing` lines, `step` naming the original event.

### Level `qos`

**The summary.** Each leg gets a per-leg RTCP summary, stored in `call_qos` (§11) and queryable alongside the call history. Asterisk sets it on the leg's channel when the leg is hung up: the `RTPAUDIOQOS` variable, which ARI's events carry through `ari.conf`'s `channelvars`. It is taken from the channel's `ChannelDestroyed`, whichever side hung up.

**The mirrored RTCP reports.** Asterisk mirrors the RTCP reports to `core` over HEP (`res_hep_rtcp`, next to the SIP messages of level `sip`), at any level while `HEP_ENABLED` is on. They serve two purposes:

- They fill in a figure the summary left unmeasured; the summary keeps every figure it measured.
- They give the row of a leg whose `ChannelDestroyed` never arrived.

| Figure | From the reports |
| --- | --- |
| Loss | the packets one side reported missed against those the other side's latest sender report counted |
| Round trip | the peer's report on Asterisk's last sender report |
| Jitter | never; it is the summary's alone, since a report gives it in the codec's clock units |

**Packet counts.** Each row also counts the packets the leg's RTP instance received from the peer and sent to it (`RTPAUDIOQOS`'s `rxcount` and `txcount`). A row from the reports alone takes the sent count from Asterisk's latest sender report. It has no received count, since the peer's sender report counts what the peer sent, not what arrived.

A bridged leg no RTP packet reached has a row with nothing measured but a received count of 0. This tells a device whose audio never reached the stack (NAT, a blocked RTP port) from one that sends no RTCP.

**The media timeline.** While the call runs, `core` also appends a media timeline to `calls.log`, read over ARI alone. It samples each channel a `call_qos` row comes from, the caller's and each leg that is up:

- about every 2 s;
- at once when one of them joins or leaves a bridge (`ChannelEnteredBridge`, `ChannelLeftBridge`);
- at once when the core closes the call, which is how a transfer ends the call the transferee leaves;
- at once as a transferee's onward call starts.

The timeline thus places a change at the event that caused it.

Each sample is one `media` line:

| Field | Meaning | Source |
| --- | --- | --- |
| `at` | the sample's time | |
| `channelId` | the channel | |
| `sent`, `received` | the packets the channel's RTP instance sent and received since that channel's previous sample | `CHANNEL(rtcp,txcount)`, `CHANNEL(rtcp,rxcount)` |
| `rtpDest` | the remote address Asterisk sends the channel's RTP to, which symmetric RTP replaces with the address the peer's packets arrive from | `CHANNEL(rtp,dest)` |
| `rtpSrc` | Asterisk's own local address for it | `CHANNEL(rtp,src)` |
| `localSsrc`, `remoteSsrc` | Asterisk's and the peer's SSRC | `CHANNEL(rtcp,local_ssrc)`, `CHANNEL(rtcp,remote_ssrc)` |
| `secure` | whether the stream is encrypted | `CHANNEL(rtp,secure)` |
| `rtpHold` | whether the stream is held by its SDP direction | `CHANNEL(rtp,hold)` |
| `onHold` | whether the channel is on hold | `CHANNEL(onhold)` |
| `nativeFormat`, `readFormat`, `writeFormat` | its native, read and write formats | `CHANNEL(audionativeformat)`, `CHANNEL(audioreadformat)`, `CHANNEL(audiowriteformat)` |
| `bridgeId`, `bridgeTechnology` | the bridge it is in, with that bridge's technology: `simple_bridge`, `softmix`, `native_rtp`, … | ARI's bridge list |
| `on` | only on a sample taken out of turn: what prompted it (`ChannelEnteredBridge`, `ChannelLeftBridge`, `close`, `onward`) | |

- A field Asterisk has no value for is left out.
- A channel with no value at all and in no bridge is gone: its timeline ends there, without a line or an error.
- A call below `qos` makes none of these requests.
- The lines count toward `CALL_LOG_MAX_BYTES` like any other, so the timeline of a call that runs for hours can fill its log.

### Level `sip`

The call's SIP messages, stored in `calls.log`.

**The mirror.** Asterisk mirrors every SIP message it sends or receives to `core` over HEP, the Homer Encapsulation Protocol (`res_hep` and `res_hep_pjsip`). The collector address is in `hep.conf`, resolved again each time `core`'s ARI connection opens (§9.1). `core`'s UDP listener correlates by Call-ID and keeps messages only for calls at this level.

**What is logged.** Only a datagram of HEP protocol type SIP is logged, or one without a type whose payload opens with a SIP start line. The RTCP reports Asterisk mirrors to the same listener go to `qos` and never into the log.

**Direction.** A message is outbound when its source address is one of Asterisk's own; every other message is inbound. Asterisk's own addresses are:

- `STACK_IPV4` or `EXTERNAL_IPV4` from the environment;
- the `asterisk` service's address on `internal`.

*Why both:* the transports bind the stack address in macvlan mode and the container address in ports mode (§9.1).

**When messages are collected.** A call at this level:

- holds its join to the SIP dialog before routing starts;
- joins each leg it places before the leg's INVITE leaves (the channel created, then dialled);
- closes a few seconds after it ends.

A call refused at once, or a leg a trunk refuses at once, thus still records its INVITE, its final response and the ACK.

**Transfers.** A transfer hangs up the transferrer as the call it leaves closes, before that tail, so the call's log holds the BYE ending the transferrer's dialog and its answer. The transferee's dialog goes on in the log of its onward call.

## Metrics

`GET /metrics` exposes Prometheus metrics. They cover:

- active calls;
- registered devices;
- trunk registration state;
- channels in use per trunk against `max_channels` (§9.4);
- ARI connection state;
- API latency;
- database size.

The others, by name:

| Metric | Value |
| --- | --- |
| `zamfono_media_bytes` | the space the media volume's files take (§11.6 "Media storage limit") |
| `zamfono_media_limit_bytes` | its limit; only while `MEDIA_STORAGE_MAX` is set, since a 0 would read as a volume always over it |
| `zamfono_recordings_refused_total` | counter: the call recordings `core` did not start at the limit since it started; left out without a reading from `core` |
| `zamfono_recording_mix_failures_total` | counter: the recording mixes that failed since `core` started (§10.2 "Best effort"); left out without a reading from `core` |
| `zamfono_backup_last_success_age_seconds` | the age of the last successful backup per enabled target; a target with no successful backup yet reports its age since it was created |
| `zamfono_auto_update_failed` | 0 or 1: whether an automatic update failed (§6.3 "Automatic updates") |
| `zamfono_auto_update_failed_attempts` | the failed attempts on its release |
| `zamfono_breaking_update_available` | 0 or 1: whether a breaking release waits for an owner |
| `zamfono_host_reboot_required` | 0 or 1: whether the host waits for a reboot; only with `HOST_CONTROL` (§6.3 "Host control") |
| `zamfono_config_propagation_pending` | 0 or 1: whether a config propagation is owed (§3.1 "Config propagation") |
| `zamfono_config_propagation_failures_total` | the failed propagations since `api` started |
| `zamfono_config_render_skipped_rows` | the rows the latest render left out |
| `zamfono_certificate_sync_ok` | 0 or 1: whether the certificate sync is all clear (§6.4) |
| `zamfono_sip_bans_active` | the active SIP bans (§5.6), labelled `protocol` (`udp`, `tcp`) |
| `zamfono_sip_ban_dropped_packets_total`, `zamfono_sip_ban_dropped_bytes_total` | counters, labelled `protocol` (`udp`, `tcp`): the packets and bytes the bans' drop rules dropped since the `asterisk` container loaded them, as of the ban helper's last heartbeat; left out while its status is unreadable (§9.1) |
| `zamfono_build_info` | the build ("Version" above) |

The three update metrics are all 0 without updates through the API (§6.3 "Automatic updates").

**Access.** `/metrics` is served through Caddy on the stack FQDN behind the bearer token `METRICS_TOKEN` from `.env`. With the variable absent, Caddy answers every `/metrics` request with 404 and `api` does the same, so an unconfigured stack exposes nothing.

**Litestream.** With continuous replication, `compose.local.yaml` (§6.5) adds the Caddy snippet `litestream.caddy` (§6.3), which routes `/metrics/litestream` to the sidecar's own endpoint under the same token.

A scraper thus reads the stack over HTTPS with one static token and no Docker-network plumbing.

## Availability

Availability monitoring additionally needs an external uptime check on `/healthz`, for which the HTTP status suffices: 503 is a failing check, and a warning shows as the document's `status` `warn` under 200 (§6.3 "Health"). Without credentials the document holds that `status` alone; with the same bearer token `METRICS_TOKEN` it holds each check too.

## Dashboards

Dashboards are outside the stack. The stack guarantees the data sources: structured stdout logs, `/metrics`, `/healthz`.
