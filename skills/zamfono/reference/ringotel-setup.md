---
title: Connect the Ringotel apps
arguments:
  - name: domain
    description: The Ringotel domain for this stack, as in `<domain>.ringotel.co`
    required: true
---

# Connect the Ringotel apps

Ringotel's desktop and mobile apps are this stack's softphones: once connected, a `ringotel`
device is pushed to Ringotel, and the employee onboards through Ringotel's activation e-mail and
QR code instead of typing SIP credentials. The owner connects the stack once.

1. Store the Ringotel Admin API key: `settings.update` (`PATCH /api/v1/settings`) with
   `ringotelApiToken`; over MCP, ask the person for it with `zamfono.secret` and pass its
   reference (`guardrails`), never the key typed into the chat. Skip this where `settings.get` (`GET /api/v1/settings`) already reports
   `ringotelApiTokenSet: true`: the operator gave the key to `setup.sh`, and the stack stored it at
   its first start without checking it, so a wrong key shows in the next step's refusal. The key is
   the account's, so it reaches every organization in that Ringotel account, other customers'
   included; Zamfono only ever touches the one it set up or adopted.
2. Check whether the organization exists already. The domain is unique across Ringotel, so an
   organization created earlier in the Ringotel Shell, or left behind by a setup that failed,
   keeps it.
   - **New:** list the choices with `provisioning.ringotelOptions`
     (`GET /api/v1/provisioning/ringotel/options`), then `provisioning.ringotelSetup`
     (`POST /api/v1/provisioning/ringotel/setup`) with the `domain`, a `region` id and a `packageid`
     from that list. The region cannot be changed later; pick the one closest to the users (`3` is
     Europe (Frankfurt)). A domain the account already has is refused with the adoption call that
     takes it over.
   - **Existing:** `provisioning.ringotelAdopt` (`POST /api/v1/provisioning/ringotel/adopt`) with
     the organization's `orgId` and `domain` together, and optionally the `branchId` of a connection
     to reuse. Only an organization without users is adopted, and the call asks for confirmation.

   Either way the stack's connection points at `<fqdn>:5061`, the parking slots appear as
   Ringotel users, and `ringotelMaxRegs`, the registrations per user, follows the package while
   it is still at its default.

3. Create each employee's device with `kind: "ringotel"` (`onboard-employee`). Once the device's
   SIP account reaches Asterisk, Ringotel registers it and sends the activation e-mail to the
   user's address, so the user needs one.

If an employee lost the activation e-mail or never received it, check their address with
`users.get` and correct it with `users.update`, then call `devices.resendActivation`
(`POST /api/v1/devices/{id}/resendActivation`) on their `ringotel` device. Ringotel sends a new
welcome mail with a new app password, so the app signs out on their phones until they sign in
with it; the call asks for confirmation first and cannot be undone. A user without an e-mail
address gets a 409.

Every push that follows a device's creation or password rotation leaves a `ringotel.push` entry on
the device in `audit.list` (`GET /api/v1/audit?entityKind=device&entityId=…`): its `outcome` is
`pushed` with the Ringotel user id, `refused` with Ringotel's reason, or `skipped` while Ringotel is
not set up. If Ringotel refuses a device, the device is still created and the response carries a
`warnings` entry with Ringotel's reason; `devices.rotate` (`POST /api/v1/devices/{id}/rotate`)
pushes it again with a new password. Nothing is ever pushed to Ringotel before the setup or
adoption: a `ringotel` device created earlier gets a warning saying so, and the setup or adoption
provisions it when it runs.

The stack owns the connection settings it sends and rewrites them at every push to the
connection, so a change made to one of them in the Ringotel Shell does not last; the Shell's other
settings are left alone. With the ones it owns, every call, internal ones included, goes through
the PBX, the caller name the PBX sends wins over the app's contacts, apps stay registered while
closed, and they re-register every two minutes. When Asterisk restarts, an update included, the stack tells
Ringotel to re-register every app once Asterisk is back (a `ringotel.rereg` entry in
`audit.list`), so the apps are reachable again without waiting for their next registration.

A settings change the apps' profile carries (codecs, feature codes, `ringotelMaxRegs`,
emergency numbers, country, language) is stored and in force on the PBX first, and reaches
Ringotel afterwards; a Ringotel outage never fails `settings.update`. Each attempt leaves a
`ringotel.profile` entry on the settings in `audit.list` (`outcome` `pushed`, `refused` with
Ringotel's reason, or `skipped`). After a refusal the response carries a `warnings` entry and
`system.info` shows `ringotel.profilePending: true`: the stack sends the profile again with the
next push that reaches Ringotel, when `api` starts, and when Asterisk restarts, never on a timer.

The colleague panel in the apps, one entry per extension and parking slot, follows every user,
ring group and parking slot change the same way: the change stands on the PBX first, and each
push leaves a `ringotel.roster` entry on the settings in `audit.list`. After a refusal
`system.info` shows `ringotel.rosterPending: true`, and the stack sends the whole roster again
with the next roster change, when `api` starts, and when Asterisk restarts.
