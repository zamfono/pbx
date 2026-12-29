#!/usr/bin/env bash
# §10.1 "Emergency calls", §9.4 "Trunk order", "Emergency trunks": `112` bypassed the outbound
# routes and was tried on the emergency trunks alone, in trunk order. What each trunk side
# traced (`_emergency-check.py`): the first emergency trunk got the INVITE and refused it 503,
# the unflagged trunk between got none, the next emergency trunk answered it presenting the
# caller's own number, shown, and `ci-trunk`, emergency too and the catch-all route's trunk, got
# the control call's INVITE alone. The history agrees: the control call's one attempt answered
# on `ci-trunk`; the emergency call's routing trace has one line per attempt, 503 on the first
# trunk, then the answer on the third, and nothing else. At level `sip` (§7), the control call's
# log holds the device's leg, its INVITE in, the 401 and the 200 out and its BYE in, and the trunk
# leg, the INVITE out, the trunk's 200 in and the BYE out. A call at that level closes a few
# seconds after it ends, so each call is waited for by its number.
set -euo pipefail

api_base=$1
token=$2
compose=$3
# shellcheck source=_lib.sh
. "$(dirname "$0")/_lib.sh"

CONTROL=+15557401

traces=$(mktemp -d)
trap 'rm -rf "$traces"' EXIT
# Each trunk side's trace (`_emergency-check.py` asserts which INVITEs each received).
for side in 1 2 3; do
  sipp_trace sipp-provider "/tmp/emergency-$side-messages.log" > "$traces/$side.log"
done
sipp_trace sipp /tmp/trunk-messages.log > "$traces/4.log"
python3 "$(dirname "$0")/_emergency-check.py" \
  "$traces/1.log" "$traces/2.log" "$traces/3.log" "$traces/4.log" "$CONTROL"

read -r refuse_id _ answer_id ci_id < "$(state_file emergency-order)"
bash "$(dirname "$0")/_sip-log-check.sh" "$1" "$2" outbound-emergency-trunk-order "$CONTROL" \
  'in ^INVITE ' 'out ^SIP/2\.0 401 ' 'out ^SIP/2\.0 200 ' 'in ^BYE ' \
  'out ^INVITE ' 'in ^SIP/2\.0 200 ' 'out ^BYE '
before=$(cat "$(state_file outbound-emergency-trunk-order-before)")
emergency=$(api GET "/calls/$(await_call_to "$before" 112 20)")
control=$(api GET "/calls/$(await_call_to "$before" "$CONTROL" 20)")
PYTHONPATH="$(dirname "$0")" python3 -c '
import json, sys
from _call_trace import trace

emergency, control = json.loads(sys.argv[1]), json.loads(sys.argv[2])
refuse, answer, ci, number = sys.argv[3:7]


def trunks(call, event):
    return [(line.get("trunkId"), line.get("cause")) for line in trace(call)
            if line.get("event") == event]


problems = []
for call, to, attempts in ((control, number, [(ci, "answered")]),
                           (emergency, "112", [(refuse, 503), (answer, "answered")])):
    dialled, status, attempted = call["toUri"], call["status"], trunks(call, "attempt")
    if dialled != to or status != "answered":
        problems.append(f"the call to {dialled!r} ended {status!r}, not {to} answered")
    if attempted != attempts:
        problems.append(f"the call to {to} attempted {attempted}, not {attempts}")
tried = [trunk for trunk, _ in trunks(emergency, "emergencyAttempt")]
if tried != [refuse, answer]:
    problems.append(f"the emergency call tried {tried}, not {[refuse, answer]}")
if problems:
    sys.exit("; ".join(problems) + ": " + json.dumps([emergency, control]))
' "$emergency" "$control" "$refuse_id" "$answer_id" "$ci_id" "$CONTROL"
