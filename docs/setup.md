# Setup

> **On a Synology?** Use **[setup-synology.md](setup-synology.md)** instead. DSM
> already owns ports 80 and 443, so the Caddy container in this guide cannot bind
> them — that guide uses DSM's own certificate and reverse proxy instead.

Start to finish, roughly an hour: half of it waiting on DNS and certificates.

Do it in this order. Step 1 gates everything else, and step 6 is the one that
proves the whole chain works before you rely on it.

Whichever guide you follow, `sh scripts/preflight.sh` checks every prerequisite and
prints what to fix. Run it after each stage.

---

## 0. What you need

- A NAS or home server that can run Docker, reachable from the internet on a
  hostname you control.
- The ability to forward ports on your router. **Not optional** — see step 3.
- An Action1 account with API credentials.
- The RustDesk app on your phone.

---

## 1. Verify the Action1 API works for you

Before building anything, confirm your tier mints a token:

```bash
curl -s -X POST https://app.action1.com/api/3.0/oauth2/token \
  -d client_id=YOUR_CLIENT_ID -d client_secret=YOUR_CLIENT_SECRET
```

Create credentials in the Action1 console: **Configuration → Users & API
Credentials → + New API Credentials**. Keep the client ID and secret.

You also need your **organization id** and, strongly recommended, the **id of an
endpoint group** whose members are allowed to host remote sessions. Both appear in
console URLs.

Then work through `docs/action1-api-notes.md` — some Action1 paths in this project
are inferred rather than confirmed, and that file tells you exactly which and how
to check them.

### Why the allowlist group matters

Create an Action1 group, put only the machines you actually support in it, and set
`A1M_ALLOWLIST_GROUP_ID`. The app then physically cannot start a session against
anything else, so a stolen phone session is bounded by that group rather than your
whole fleet. Skipping it requires setting `A1M_ALLOW_ALL_ENDPOINTS=true`
deliberately; the server refuses to start if you set neither.

---

## 2. DNS

Point a hostname at your home connection — a DDNS name is fine
(`a1m.yourddns.net`). Everything below assumes one hostname serving both the app
and the RustDesk relay.

---

## 3. Port forwarding

Forward these to your NAS:

| Port | Protocol | Used by | Why |
|---|---|---|---|
| 443 | TCP | Caddy | the app, and endpoints downloading the installer |
| 80 | TCP | Caddy | certificate issuance (HTTP-01) |
| 21115–21119 | TCP | hbbs / hbbr | RustDesk ID registration and relay |
| 21116 | **UDP** | hbbs | ID registration — easy to miss, and nothing works without it |

**The RustDesk ports cannot go through Cloudflare Tunnel, a reverse proxy, or
anything HTTP-shaped.** hbbs and hbbr speak their own TCP/UDP protocol.

If you are behind CGNAT and cannot forward them, you have two options: run the
relay somewhere with a public address (a cheap VPS), or point
`A1M_RUSTDESK_RELAY_HOST` at RustDesk's public relay and accept shared
infrastructure. The rest of the app works unchanged either way.

---

## 4. Pin the RustDesk installer

Endpoints download the client from *your* server, so you control the version and
provisioning does not depend on GitHub being reachable from a client site.

```bash
cd infra/rustdesk-dist
# Pick a release from https://github.com/rustdesk/rustdesk/releases and fetch the
# x86_64 MSI. Example:
curl -LO https://github.com/rustdesk/rustdesk/releases/download/1.3.7/rustdesk-1.3.7-x86_64.msi
mv rustdesk-1.3.7-x86_64.msi rustdesk.msi
sha256sum rustdesk.msi
```

Put that hash in `A1M_RUSTDESK_MSI_SHA256`. The provisioning script aborts before
installing anything if the download does not match — which is what stops a
compromised download path from becoming code execution on every endpoint you
support.

---

## 5. Configure and start

```bash
cp .env.example infra/.env
cd apps/api && pnpm hash-password   # prints A1M_ADMIN_PASSWORD_HASH=...
pnpm new-totp admin                 # prints the TOTP secret, cookie secret, and
                                    # an otpauth:// URI for your authenticator
```

Add the printed lines to `infra/.env` **with the single quotes** — the scrypt hash
contains `$` characters that a shell would otherwise eat. Scan the `otpauth://`
URI into your authenticator app and check the code it shows matches the one the
command printed, *before* you rely on being able to sign in.

Also set in `infra/.env`:

- `A1M_HOSTNAME` — the hostname from step 2 (Caddy uses this for its certificate)
- `A1M_PUBLIC_BASE_URL` — `https://` + that hostname
- the Action1 credentials from step 1
- `A1M_RUSTDESK_RELAY_HOST` — same hostname, unless your relay lives elsewhere
- `A1M_RUSTDESK_MSI_URL` — `https://<hostname>/dist/rustdesk.msi`
- `A1M_RUSTDESK_MSI_SHA256` — from step 4

Start the relay first, because you need its key:

```bash
cd infra
docker compose up -d hbbs hbbr
sleep 10
docker compose exec hbbs cat /root/id_ed25519.pub
```

Put that value in `A1M_RUSTDESK_PUBLIC_KEY`, then start everything:

```bash
docker compose up -d
curl https://YOUR_HOSTNAME/api/health
```

---

## 6. One-time phone setup

1. Install **RustDesk** from the App Store or Play Store.
2. Open it → Settings → Network (you may need to unlock the settings) → set
   **ID/Relay server** to your hostname and **Key** to the public key from step 5.
   Without this, the app cannot see endpoints on your relay at all.
3. Open `https://YOUR_HOSTNAME` in Safari or Chrome and add it to your home screen.
   It runs standalone from there.

---

## 7. Prove it works, before you need it

Do this once, on a machine you can walk over to. Skipping it means finding out
what is broken while someone waits for support.

1. **Run the provisioning script by hand.** In the Action1 console, run
   `endpoint-scripts/provision.ps1` against one test endpoint, with the `$A1M*`
   variables at the top filled in by hand (any URL and token you like — the
   callback will just fail and fall back to stdout). Confirm you see a
   `A1M_RESULT:{"status":"ready",...}` line with a RustDesk ID.
2. **Run the whole flow from your phone**, attended mode. A prompt must appear on
   the test machine; confirm you *cannot* connect until someone taps Accept.
3. **Run it again unattended.** Confirm the password works and no prompt appears.
4. **End the session**, then check the test machine: no RustDesk in Programs and
   Features, no `RustDesk` service, no `C:\Program Files\RustDesk`.
5. **Break it on purpose.** Pull the test machine's network mid-provision and
   confirm the session fails on its own and reports why, rather than hanging.

---

## Operating notes

**A session means something is installed.** An open session means RustDesk is on
that endpoint. The Sessions tab is the list of endpoints currently carrying it.
Ending a session removes it.

**Nothing stays forever.** Every session has a hard TTL
(`A1M_SESSION_TTL_MINUTES`, default 60). The reaper tears down anything past it,
retries cleanups that were never confirmed, and re-sweeps endpoints that ever
hosted a session once a day.

**When cleanup cannot be confirmed, the app says so** rather than quietly closing
the session — a red "Check" pill in the Sessions tab, and an explicit warning on
the session screen. Treat that as a real to-do: open that endpoint in Action1 and
check whether RustDesk is still installed.

**The audit log** lives in the SQLite database at `/data/a1m.sqlite`
(`audit_log` table), append-only, with session passwords and tokens redacted.
Every connection, mode, and teardown result is in there.

```bash
docker compose exec api node -e "
const D=require('better-sqlite3');
const db=new D('/data/a1m.sqlite',{readonly:true});
for (const r of db.prepare('SELECT ts,actor,action,outcome,endpoint_id FROM audit_log ORDER BY id DESC LIMIT 20').all())
  console.log(Object.values(r).join('  '));
"
```

**Backups.** `/data` holds the database. It contains no Action1 credentials
(those live in `.env`), but it does hold the audit trail.

---

## Development without any of this

The whole app runs against a built-in fake Action1 that also plays the part of the
endpoint agent — no Action1 tenant, no relay, no Windows machine:

```bash
pnpm install
pnpm --filter @a1m/shared build
cp .env.example .env    # set A1M_USE_FAKE_ACTION1=true, A1M_COOKIE_SECURE=false,
                        # A1M_PUBLIC_BASE_URL=http://127.0.0.1:8787
pnpm dev:fake
```

The fake serves five endpoints covering the cases that matter: online Windows,
offline, macOS (not connectable), and one outside the allowlist group. Its
`behavior` object simulates provisioning failure, lost callbacks, failed cleanup,
and rate limiting — see `apps/api/src/action1/fake/server.ts`.

```bash
pnpm test    # 71 tests, no external dependencies
```
