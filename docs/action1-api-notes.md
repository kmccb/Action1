# Action1 API notes — verification checklist

Action1's documentation host and API host were both unreachable from the network
this project was built on (blocked by egress policy), so part of the Action1
contract here is **inferred rather than confirmed**. This file is where you record
what you find when you check it from your own network.

Nothing outside `apps/api/src/action1/paths.ts` needs to change when a path turns
out different, and response field names are absorbed by
`apps/api/src/action1/normalize.ts`.

## What is confirmed

Corroborated from Action1's public API surface and the PSAction1 module:

| Thing | Value |
|---|---|
| Base URL | `https://app.action1.com/api/3.0` |
| Auth | OAuth2 client credentials → bearer token |
| Token endpoint | `POST /oauth2/token` with `client_id` + `client_secret` |
| Token lifetime | `expires_in`, typically 3600s |
| Credentials | Console → Configuration → Users & API Credentials → + New API Credentials |
| Rate limiting | Dynamic; answers HTTP 429 |
| List endpoints | `GET /endpoints/managed/{org_id}` |
| Endpoint detail | `GET /endpoints/managed/{org_id}/{endpoint_id}/general` |
| Group | `GET /endpoints/groups/{org_id}/{group_id}` |
| Group members | `GET /endpoints/groups/{org_id}/{group_id}/contents` |
| Report data | `GET /reportdata/{org_id}/{report_id}/data` |
| Policy schedule | `/policies/schedules/{org_id}/{policy_id}` |

The client sends the token request form-encoded (`application/x-www-form-urlencoded`),
which is the OAuth2 default. **Verify** Action1 does not require JSON instead.

## What is inferred — check these

Read the live Swagger at <https://app.action1.com/apidocs/> and correct
`paths.ts`. The app logs a warning listing these on every start.

### 1. Run a script on one endpoint, now

Currently assumed:

```
POST /automations/instant/{org_id}
{
  "name": "...",
  "endpoints": ["<endpoint_id>"],
  "action": { "type": "run_script", "language": "powershell", "script": "<text>" }
}
→ 201 { "id": "<execution_id>" }
```

What matters, in priority order:

1. **A path that runs a script immediately**, not on a schedule. In the console
   this is Automations → New Automation → Run Script → Run Now, so an equivalent
   API shape should exist.
2. **The response must contain an execution id.** The app treats a missing id as a
   hard error, because without it there is no way to poll for the script's output
   — and that polling is the fallback when an endpoint can reach Action1 but not
   this server. See `extractExecutionId` in `action1/client.ts`.
3. Whether the script body can be **submitted inline** per run, or must reference a
   script already in the Action1 script library. If it must be a library
   reference, the change is confined to `Action1Client.runScript`: upload/update a
   library script named per session, then run it.

### 2. Read a script execution's status and stdout

Currently assumed `GET /automations/instant/{org_id}/{execution_id}` returning
something with a status and the captured output. The client accepts many field
names (`status`/`state`, `output`/`stdout`/`result`, …) — see
`normalizeExecutionState` and `collectOutput`.

The app needs stdout because both endpoint scripts print a
`A1M_RESULT:{json}` line as a fallback channel.

### 3. Whether per-run script parameters exist

The app does **not** rely on them: `ScriptRenderer` inlines values as PowerShell
variable assignments prepended to the script. That works either way, and has the
side benefit that a rendered script can be pasted straight into the Action1
console when debugging one endpoint. If parameters do exist and you prefer them,
`scriptRenderer.ts` is the only file involved.

### 4. Reboot and inventory-refresh endpoints

Assumed `POST /endpoints/managed/{org_id}/{endpoint_id}/reboot` and `.../refresh`.
These back two quick actions only; if they do not exist, drop them from the
curated list or reimplement them as library scripts (`shutdown /r /t 60`).

### 5. API availability on your subscription tier

Action1's free tier is advertised as 200 endpoints with no functionality limits,
but confirm your credentials actually mint a token before assuming the whole app
will work:

```bash
curl -s -X POST https://app.action1.com/api/3.0/oauth2/token \
  -d client_id=YOUR_ID -d client_secret=YOUR_SECRET | head -c 400
```

## RustDesk client settings to verify

`endpoint-scripts/provision.ps1` writes `RustDesk2.toml` and calls
`rustdesk.exe --password`. Confirm against the client version you pin in
`infra/rustdesk-dist/`:

- `approve-mode = 'click'` really does require the local user to accept, with no
  password path. **This is the one to test first** — attended mode's whole
  guarantee rests on it. Start an attended session against a test PC and confirm
  you cannot connect until someone clicks Accept.
- `verification-method = 'use-permanent-password'` plus `--password <value>` sets
  the password the mobile app will use.
- `custom-rendezvous-server` / `relay-server` / `key` point the client at your
  self-hosted relay.
- `rustdesk.exe --get-id` prints the ID, and `--install-service` registers the
  service when the MSI has not already done so.

Config file locations the script writes (it writes all of them, best effort):

```
%WinDir%\ServiceProfiles\LocalService\AppData\Roaming\RustDesk\config\RustDesk2.toml
%APPDATA%\RustDesk\config\RustDesk2.toml
```

## Record your findings here

```
Date checked:
Action1 tier:
Token request format (form / JSON):
Run-script path + body:
Execution status path + response shape:
Per-run parameters supported? (yes / no)
Reboot path:
Inventory refresh path:
RustDesk client version pinned:
approve-mode='click' verified to require consent? (yes / no)
```
