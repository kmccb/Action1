# Setup on a Synology NAS

Written for DSM 7.2 with Container Manager and SSH access. About an hour, most of
it waiting on a certificate and clicking through router settings.

**Run `sh scripts/preflight.sh` after each lettered section.** It checks everything
this guide sets up and prints a report — including the exact values to paste into
your `.env`. If something is wrong, it says which thing and what to do. Paste its
output to whoever is helping you; it is designed to be read by someone who cannot
see your screen.

## Why no Caddy on Synology

The generic `infra/docker-compose.yml` runs Caddy for TLS on ports 80 and 443. On a
Synology those belong to DSM — its login portal and Web Station serve there — so
Caddy cannot bind them, and moving DSM off them isn't worth doing to a NAS you use
for other things.

DSM already provides both things Caddy was for: Let's Encrypt certificates and a
reverse proxy. So use `infra/docker-compose.synology.yml`, which drops Caddy. The
API serves the pinned RustDesk installer itself instead.

---

## A. Action1 — do this first

It gates everything else, and a mistake here is invisible until sessions start
failing.

1. Console → **Configuration → Users & API Credentials → + New API Credentials**.
   Name it something like "A1 Mobile". Copy the **Client ID** and **Client Secret**
   — the secret is shown once.
2. Note your **organization id**: it is the long identifier in the console URL.
3. Create an endpoint group — **Endpoints → Groups → New Group**, call it
   "Remote Support" — and add only the machines you actually support. Note its id
   from the URL.

   This becomes `A1M_ALLOWLIST_GROUP_ID`, and it is the single most useful safety
   control in the whole system: the app physically cannot start a session against
   anything outside this group. If your phone is ever stolen, this is what bounds
   the damage. Start it small; you can add machines later.
4. **Read `docs/action1-api-notes.md` and spend ten minutes at
   <https://app.action1.com/apidocs/>.** Some Action1 write paths in this project
   are inferred rather than confirmed — Action1's API host was unreachable from the
   network this was built on. The run-script path is load-bearing: if it is wrong,
   endpoints never get provisioned and every session times out. Correcting it means
   editing one file, `apps/api/src/action1/paths.ts`.

Keep the credentials to hand. They go straight into a file on the NAS — there is
never a reason to paste them into a chat or an email.

---

## B. Get the code onto the NAS

SSH in, then:

```sh
sudo mkdir -p /volume1/docker/a1-mobile
sudo chown "$USER" /volume1/docker/a1-mobile
cd /volume1/docker/a1-mobile
git clone -b claude/action-one-mobile-remote-66me64 <your-repo-url> .
sh scripts/preflight.sh
```

Expect failures — nothing is configured yet. What you are checking here is the top
section: that `docker` and `docker compose` are present and usable. If Container
Manager isn't installed, install it from Package Center now.

If preflight says docker needs `sudo`, that is normal on DSM. Prefix the compose
commands below with `sudo`.

---

## C. Certificate and reverse proxy (DSM web UI)

1. **Control Panel → Security → Certificate → Add → Add a new certificate → Get a
   certificate from Let's Encrypt.**
   Domain name: your hostname. This needs port 80 forwarded to the NAS (step D) —
   do that first if issuance fails.

2. **Control Panel → Login Portal → Advanced → Reverse Proxy → Create:**

   | Field | Value |
   |---|---|
   | Description | A1 Mobile |
   | Source protocol | HTTPS |
   | Source hostname | your hostname |
   | Source port | 443 |
   | Enable HSTS | ✓ |
   | Destination protocol | HTTP |
   | Destination hostname | `localhost` |
   | Destination port | `8787` |

   No WebSocket configuration needed — the app polls rather than holding a socket
   open.

3. **Control Panel → Security → Firewall**, if you have it enabled: allow
   `443/tcp`, `21115-21119/tcp`, and `21116/udp`.

---

## D. Router port forwarding

Forward to the NAS's LAN address:

| Port | Protocol | Why |
|---|---|---|
| 443 | TCP | the app, and endpoints downloading the installer |
| 80 | TCP | Let's Encrypt issuance and renewal only |
| 21115–21119 | TCP | RustDesk relay |
| **21116** | **UDP** | RustDesk ID registration |

**21116/udp is the one people miss.** It is a separate rule from the TCP range on
most routers, and without it RustDesk clients never register — the app will look
fine right up until you try to connect.

These cannot go through Cloudflare Tunnel or any HTTP proxy: hbbs and hbbr speak
their own protocol, not HTTP.

---

## E. Deploy

Everything below runs from `/volume1/docker/a1-mobile`. Add `sudo` if preflight
told you to.

**1. Start the relay first** — you need the key it generates:

```sh
docker compose -f infra/docker-compose.synology.yml up -d hbbs hbbr
sleep 10
cat infra/rustdesk-data/id_ed25519.pub
```

That key goes into `A1M_RUSTDESK_PUBLIC_KEY`, and into your phone's RustDesk app
later. Preflight prints it too, and will tell you if the two ever disagree.

**2. Pin the installer:**

```sh
cd infra/rustdesk-dist
curl -LO https://github.com/rustdesk/rustdesk/releases/download/1.3.7/rustdesk-1.3.7-x86_64.msi
mv rustdesk-1.3.7-x86_64.msi rustdesk.msi
cd ../..
sh scripts/preflight.sh    # prints the SHA-256 to paste into .env
```

Check <https://github.com/rustdesk/rustdesk/releases> for the current version
rather than taking 1.3.7 on faith.

**3. Build the image and generate the auth secrets** — on the NAS, so they never
travel anywhere:

```sh
cp .env.example infra/.env
chmod 600 infra/.env
docker compose -f infra/docker-compose.synology.yml build api
docker run --rm -it a1-mobile-api node dist/cli/new-totp.js admin
docker run --rm -it a1-mobile-api node dist/cli/hash-password.js
```

`new-totp` prints an `otpauth://` URI. Scan it into your authenticator app **and
check the code it shows matches the one the command printed**, before you rely on
being able to log in. It also prints a `A1M_COOKIE_SECRET`.

**4. Fill in `infra/.env`.** Paste the generated lines **keeping their single
quotes** — the scrypt hash contains `$` characters, and an unquoted value gets
mangled by the shell. Set:

- `A1M_HOSTNAME` and `A1M_PUBLIC_BASE_URL` (`https://` + your hostname)
- `A1M_ACTION1_*` from section A
- `A1M_ALLOWLIST_GROUP_ID` from section A
- `A1M_RUSTDESK_RELAY_HOST` — your hostname
- `A1M_RUSTDESK_PUBLIC_KEY` — from E1
- `A1M_RUSTDESK_MSI_URL` — `https://<hostname>/dist/rustdesk.msi`
- `A1M_RUSTDESK_MSI_SHA256` — from E2

**5. Start everything and check:**

```sh
docker compose -f infra/docker-compose.synology.yml up -d
sh scripts/preflight.sh
```

This run should be all green apart from the note about UDP. If not, the failing
lines say what to fix. Useful when something is wrong:

```sh
docker compose -f infra/docker-compose.synology.yml logs -f api
```

---

## F. Your phone

1. Install **RustDesk** from the App Store or Play Store.
2. RustDesk → **Settings → Network** (you may need to unlock settings) → set
   **ID/Relay server** to your hostname and **Key** to the relay key from E1.
   Without this, RustDesk cannot see endpoints on your relay at all.
3. Confirm RustDesk shows itself as ready rather than showing a connection error.
   **Do this on mobile data, not your home Wi-Fi** — that is the only way to prove
   21116/udp is really forwarded.
4. Open `https://<your hostname>` in Safari or Chrome, sign in, and add it to your
   home screen. It runs standalone from there.

---

## G. Prove it before you need it

Do this once, on a machine you can walk over to. Skipping it means discovering
what's broken while someone waits.

1. **Run the provisioning script by hand.** In the Action1 console, run
   `endpoint-scripts/provision.ps1` against one test endpoint with the `$A1M*`
   variables at the top filled in manually. Look for a line beginning
   `A1M_RESULT:{"status":"ready"` with a RustDesk ID in it.
2. **Attended session from your phone.** A prompt must appear on the test machine,
   and you must **not** be able to connect until someone taps Accept. This is the
   consent guarantee — verify it rather than assuming it.
3. **Unattended session.** The password works, no prompt appears.
4. **End the session, then check the machine:** no RustDesk in Programs and
   Features, no `RustDesk` service in services.msc, no `C:\Program Files\RustDesk`.
5. **Break it deliberately.** Pull the test machine's network cable mid-provision.
   The session must fail on its own within `A1M_PROVISION_TIMEOUT_SECONDS` and tell
   you why, rather than hanging.

---

## Day-to-day

**An open session means software is installed on that endpoint.** The Sessions tab
is the list of machines currently carrying it. Ending a session removes it.

**Nothing lingers.** Every session has a hard TTL (default 60 minutes). A
background reaper tears down anything past it, retries cleanups that were never
confirmed, and re-sweeps every endpoint that ever hosted a session once a day.

**A red "Check" pill means a teardown could not be confirmed.** Treat it as a real
to-do: open that endpoint in Action1 and see whether RustDesk is still installed.
The app deliberately does not hide this behind a quiet log line.

**Updating:**

```sh
cd /volume1/docker/a1-mobile
git pull
docker compose -f infra/docker-compose.synology.yml up -d --build
sh scripts/preflight.sh
```

**Backups:** `infra/api-data/` holds the SQLite database — sessions and the audit
log. `infra/rustdesk-data/` holds the relay key; if you lose it, every phone and
endpoint has to be re-pointed at the new one. Neither contains your Action1
credentials, which live only in `infra/.env`.

**Reading the audit log:**

```sh
docker compose -f infra/docker-compose.synology.yml exec api node -e "
const D=require('better-sqlite3');
const db=new D('/data/a1m.sqlite',{readonly:true});
for (const r of db.prepare('SELECT ts,actor,action,outcome,endpoint_id FROM audit_log ORDER BY id DESC LIMIT 20').all())
  console.log(Object.values(r).join('  '));
"
```

---

## When something is wrong

Run `sh scripts/preflight.sh` first — it catches most of it. Beyond that:

| Symptom | Most likely cause |
|---|---|
| Sessions always time out at "waiting for the endpoint" | The Action1 run-script path is wrong (section A4), or the endpoint's Action1 agent isn't checking in |
| Endpoint reports "Installer hash mismatch" | `A1M_RUSTDESK_MSI_SHA256` doesn't match the file; preflight prints the right value |
| Session goes ready, but RustDesk on your phone can't connect | 21116/udp isn't forwarded, or your phone has the wrong relay key |
| Login page loads, sign-in always fails | The password hash lost its single quotes in `.env`, or your authenticator's clock has drifted |
| `502` from your hostname | Reverse proxy is up, API container isn't — check its logs |
| Cleanup never confirms | The endpoint went offline before the cleanup script ran; the daily sweep retries it |
