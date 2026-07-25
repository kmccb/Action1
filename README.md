# A1 Mobile

Remote support for Action1-managed endpoints, from a phone.

## Why this exists

Action1's remote desktop is effectively unusable on a phone, and that is
structural rather than a settings problem:

- It is a **proprietary viewer inside the Action1 web console**, Windows targets
  only, built for a mouse, a keyboard, and a wide viewport.
- It is **not exposed in Action1's REST API**. There is no supported way to open,
  embed, or proxy that pixel stream, so no third-party app can legitimately wrap
  it.

What Action1 *does* expose is a good control plane: OAuth2 REST API covering
managed endpoints, inventory, and on-demand script execution.

So this app uses **Action1 as the control plane and self-hosted RustDesk for the
pixels**. Tap an endpoint, and Action1 installs and configures RustDesk on it for
that one session; you connect from RustDesk's native mobile app; when you are
done, a cleanup script removes it. Nothing extra sits on your endpoints at rest.

## How it fits together

```
 iPhone/Android PWA ──HTTPS──► A1 Mobile API (your NAS, Docker)
        │                            │
        │                            ├──► Action1 REST API (auth, inventory, run script)
        │                            └──◄─ callback from the endpoint (session id + RustDesk ID)
        │
        └──rustdesk://<id>──► RustDesk app ──► hbbs/hbbr on your NAS ──► Windows endpoint
```

Your Action1 credentials never leave the server.

## What it is honestly like to use

- **Connecting is two taps and a paste, not one tap.** RustDesk's `rustdesk://`
  link pre-fills the ID but cannot carry a password. Attended sessions have no
  password at all, so those really are one tap.
- **Provisioning takes 30–120 seconds**, gated by how often the Action1 agent
  checks in. The UI is built around that wait rather than pretending it away.
- **Your relay needs real port forwarding** (21115–21119/tcp, 21116/udp). Behind
  CGNAT you either host the relay elsewhere or use RustDesk's public relay.
- **You need the RustDesk app** on your phone, pointed at your relay once.

## Two session modes

RustDesk always attaches to the desktop the person at the machine sees, so these
differ in *how access is authorized*, not which desktop you get:

| Mode | What happens | Use when |
|---|---|---|
| **Attended** | A prompt appears on their screen; they tap Accept. No password exists. | Someone is sitting there |
| **Unattended** | One-time password, no prompt. | Nobody is at the machine |

## What keeps this safe

The failure that would matter most is leaving remote-access software installed on
someone's machine, so most of the design goes at that:

- **Nothing is installed at rest.** Deployed per session, removed after.
- **A hard TTL on every session** (default 60 minutes), enforced server-side.
- **A reaper** that tears down expired sessions, retries cleanups that were never
  confirmed, and fails loudly instead of quietly closing a session whose teardown
  could not be verified.
- **A daily orphan sweep** across every endpoint that ever hosted a session.
- **An endpoint allowlist** — an Action1 group; the app cannot touch anything else.
- **Single-use callback tokens**, per session, hashed at rest.
- **An append-only audit log** of every connection, mode, and teardown result.
- **The installer is hash-pinned**; provisioning aborts on a mismatch.
- **A closed list of runnable scripts.** The API never accepts script text from the
  client.

## Layout

```
apps/api/            Fastify API, session orchestrator, SQLite audit log
apps/mobile/         React + Vite PWA (installable, mobile-first)
packages/shared/     zod schemas shared by both
endpoint-scripts/    provision.ps1, cleanup.ps1, and the curated script library
infra/               docker-compose, Caddyfile, Dockerfile
scripts/preflight.sh checks every deployment prerequisite and says what to fix
docs/setup.md        setup runbook
docs/setup-synology.md      Synology-specific runbook (uses DSM's own TLS)
docs/action1-api-notes.md   which Action1 paths are confirmed vs inferred
```

## Getting started

Setup is in **[docs/setup.md](docs/setup.md)**, or
**[docs/setup-synology.md](docs/setup-synology.md)** for a Synology NAS. Run
`sh scripts/preflight.sh` at any point — it checks every prerequisite (DNS, ports,
certificate, Action1 credentials, installer hash, relay key) and prints what to fix.

To try it with no Action1 tenant, no relay, and no Windows machine:

```bash
pnpm install
pnpm --filter @a1m/shared build
cp .env.example .env   # A1M_USE_FAKE_ACTION1=true, A1M_COOKIE_SECURE=false,
                       # A1M_PUBLIC_BASE_URL=http://127.0.0.1:8787
pnpm dev:fake
pnpm test
```

The bundled fake Action1 also plays the part of the endpoint agent — it parses the
dispatched script and calls back exactly as a Windows machine would — so the whole
session lifecycle is exercisable locally, including the failure paths.

## Before you trust it

Some Action1 API paths here are **inferred, not confirmed**: the documentation host
was unreachable from the network this was built on. The server logs a warning
listing them at startup, they are all in one file
(`apps/api/src/action1/paths.ts`), and `docs/action1-api-notes.md` explains how to
verify each. Read that file first.

Likewise, `endpoint-scripts/provision.ps1` has not been run against a real Windows
endpoint from here. Step 7 of the setup runbook walks through proving the chain end
to end on one test machine — including confirming that attended mode really does
refuse to connect until someone accepts.
