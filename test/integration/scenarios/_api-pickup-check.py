"""The history check the `inbound-api-pickup*` scenarios share (§10.1 "Pickup" over the API, §7).

Reads the picked-up call (`GET /calls/{id}`) on stdin and asserts its row and its trace: the
pickup is recorded with its actor, and the ring it started on the picker's own phone is written
into this call's trace, each line a `pickupRing` whose `step` names what happened, so a pickup
that failed is explained where it was asked for.

Usage: _api-pickup-check.py <picker-id> <outcome> <GET /voicemails>

`outcome` is `answered` (the picker's phone answered and took the call: the row names the picker
as its answerer), `unanswered` (it rang out: the call went on to the group's mailbox, where the
caller's silence let the mailbox's own 5 s silence stop end the message it left, §10.2
"Voicemail", and the trace says the pickup went unanswered) or `declined` (it refused at once: the call rang on and
went to the group's mailbox the same way, and the trace also says the picker's phone declined).
"""

import json
import sys

from _call_trace import trace

picker, outcome, voicemails = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])["items"]
call = json.load(sys.stdin)
lines = trace(call)


def having(event, **fields):
    """The trace lines of `event` carrying every one of `fields`."""
    return [
        line
        for line in lines
        if line.get("event") == event and all(line.get(k) == v for k, v in fields.items())
    ]


problems = []
if not call["ringGroupId"]:
    problems.append("the call did not reach the group")
if not call["endedAt"]:
    problems.append("the call was never closed")
# The extension rung is the group's own, which the call reached through its DID.
if not [line for line in having("pickup", userId=picker) if line.get("ext")]:
    problems.append("no pickup line names the picker and the rung extension")
if not [line for line in having("pickupRing", step="rungDevice", userId=picker) if line.get("channelId")]:
    problems.append("the pickup's ring on the picker's phone is not in the trace")
if having("rungDevice", userId=picker):
    problems.append("the pickup's ring reads as the call's own")

if outcome == "answered":
    if call["status"] != "answered":
        problems.append("the picked-up call ended %s, not answered" % call["status"])
    if call["answeredByUserId"] != picker:
        problems.append("the picked-up call does not name the picker as its answerer")
else:
    if call["status"] != "voicemail":
        problems.append("the call ended %s, not in the group mailbox" % call["status"])
    if call["answeredByUserId"] == picker:
        problems.append("the call names the picker as its answerer")
    # A message this call left: the shared group's mailbox keeps every earlier scenario's.
    if not any(v["mailboxRingGroupId"] == call["ringGroupId"] and v["createdAt"] >= call["startedAt"]
               and v["caller"] == call["fromUri"] for v in voicemails):
        problems.append("the call left no message in the group mailbox")
    if not having("pickup", userId=picker, result="unanswered"):
        problems.append("the trace does not say the pickup went unanswered")

if outcome == "declined":
    rung = having("pickupRing", step="rungDevice", userId=picker)
    if not having("pickupRing", step="declined", channelId=rung and rung[0]["channelId"]):
        problems.append("the trace does not say the picker's phone declined")

if problems:
    sys.exit("; ".join(problems) + ": " + json.dumps(call)[:2000])
