# 8. Testing Strategy

## Unit

The routing pipeline (OOO/forwarding/ring-group decision logic) as pure functions against fixture configs. These are the highest-value tests, and they need no Asterisk.

## Integration

A Compose test profile with Asterisk + app + [`sipp`](https://github.com/SIPp/sipp) scenarios:

- inbound → ring group → answer;
- inbound → ring group → no answer → voicemail;
- OOO;
- forwarding chains;
- blind transfer and attended transfer;
- pickup.

**In CI** the scenarios run on Docker Compose and on Podman (§6.3 "Runtimes"), on `linux/amd64` and on `linux/arm64` (§6.3 "Images"). Each runtime and platform runs as three parallel runs of a fresh install that split the scenarios, on a runner of that architecture, so nothing is emulated.

**Upgrades.** The harness can also start the stack as an earlier release of the same breaking line and upgrade it to the build under test as §6.3 "Upgrades" describes. Everything that release's first boot seeded must read the same afterwards. CI does not run it while no such release exists.

## Operations

The operations layer (§10.3) called directly against an in-memory SQLite: RBAC, audit diffs, undo. The REST catch-all and the MCP adapter each get one smoke test; they are glue over the same functions.

## Manual checklist

A manual checklist covers device/NAT matrices (office, home office, mobile network).
