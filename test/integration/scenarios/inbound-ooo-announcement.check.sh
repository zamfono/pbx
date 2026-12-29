#!/usr/bin/env bash
# §10.1 step 2: the tenant's OOO rule on the ring group applies its forward target and ends the
# pipeline before the group is ever offered a member to ring, so the call lands in the group's
# own mailbox (the rule's `mailboxRingGroup` target) and the phone the group would otherwise ring
# never sees an INVITE (`_unavailable-check.sh`). §10.1 step 2's own trace event, `"ooo"`, is the
# only place the rule firing is visible after the call, so it is checked too, not just where the
# call landed.
# §10.1 step 7 "Announcement and hangup": the rule's target played its announcement first. The
# trace's `announce` line, naming the asset, is where the announcement shows after the call, and
# it comes after the rule applied its target.
set -euo pipefail

api_base=$1
token=$2
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# shellcheck source=_lib.sh
. "$here/_lib.sh"

group_id=$(ci_group)
bash "$here/_unavailable-check.sh" "$1" "$2" "$3" "$group_id" 25

read -r _ audio_id < "$(state_file ooo-announcement)"
newest_call | PYTHONPATH="$here" python3 -c '
import json, sys
from _call_trace import trace

audio_id = sys.argv[1]
call = json.load(sys.stdin)
events = [e.get("event") for e in trace(call)]
announced = [e for e in trace(call) if e.get("event") == "announce" and e.get("audioId") == audio_id]
if not [e for e in trace(call) if e.get("event") == "ooo" and e.get("active") is True]:
    sys.exit("no out-of-office rule recorded as active in the call log: " + json.dumps(call)[:600])
if len(announced) != 1:
    sys.exit("the announcement was not played exactly once: " + json.dumps(events))
if events.index("announce") < events.index("ooo"):
    sys.exit("the announcement played before the rule applied its target: " + json.dumps(events))
' "$audio_id"
