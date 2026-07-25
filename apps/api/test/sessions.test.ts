import { afterEach, describe, expect, it } from 'vitest';
import type { Session } from '@a1m/shared';
import { createHarness, waitFor, type Harness } from './support/harness.ts';
import { parseScriptParams } from '../src/action1/fake/server.ts';

let harness: Harness | null = null;

afterEach(async () => {
  await harness?.close();
  harness = null;
});

async function readSession(h: Harness, cookie: string, id: string): Promise<Session> {
  const response = await h.app.inject({
    method: 'GET',
    url: `/api/sessions/${id}`,
    headers: { cookie },
  });
  expect(response.statusCode).toBe(200);
  return (response.json() as { session: Session }).session;
}

async function createSession(
  h: Harness,
  cookie: string,
  endpointId: string,
  mode: 'attended' | 'unattended',
): Promise<Session> {
  const response = await h.app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers: { cookie },
    payload: { endpointId, mode },
  });
  expect(response.statusCode, response.body).toBe(201);
  return (response.json() as { session: Session }).session;
}

describe('session lifecycle', () => {
  it('provisions an unattended session and hands back an ID, password, and deep link', async () => {
    harness = await createHarness({ fake: { behavior: { agentDelayMs: 50 } } });
    const cookie = await harness.login();

    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');
    expect(created.state).toBe('provisioning');
    expect(created.rustdeskId).toBeNull();

    const ready = await waitFor(
      'the session to become ready',
      () => readSession(harness!, cookie, created.id),
      (session) => session.state === 'ready',
    );

    expect(ready.rustdeskId).toMatch(/^[0-9]{9}$/);
    expect(ready.deepLink).toBe(`rustdesk://${ready.rustdeskId}`);
    // Unattended sessions need a password; it must be usable while ready.
    expect(ready.password).toMatch(/^[A-Za-z2-9]{14}$/);
    expect(ready.step).toBe('ready');
  });

  it('does not issue a password for an attended session', async () => {
    harness = await createHarness({ fake: { behavior: { agentDelayMs: 50 } } });
    const cookie = await harness.login();

    const created = await createSession(harness, cookie, 'ep-front-desk', 'attended');
    const ready = await waitFor(
      'the attended session to become ready',
      () => readSession(harness!, cookie, created.id),
      (session) => session.state === 'ready',
    );

    expect(ready.password).toBeNull();
    expect(ready.deepLink).not.toBeNull();

    // The script must put RustDesk in click-to-accept mode, not password mode:
    // this is the difference between the local user consenting and not.
    const dispatched = harness.fake.dispatchedScripts.at(0);
    expect(dispatched).toBeDefined();
    expect(dispatched!.body).toContain("$A1MMode = 'attended'");
    expect(dispatched!.body).toContain("$A1MPassword = ''");
  });

  it('inlines the callback URL, token, and relay details into the dispatched script', async () => {
    harness = await createHarness({ fake: { behavior: { agentDelayMs: 50 } } });
    const cookie = await harness.login();
    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');

    const dispatched = harness.fake.dispatchedScripts.at(0);
    expect(dispatched).toBeDefined();
    const params = parseScriptParams(dispatched!.body);

    expect(params.kind).toBe('provision');
    expect(params.sessionId).toBe(created.id);
    expect(params.callbackUrl).toBe(
      `${harness.config.publicBaseUrl}/api/sessions/${created.id}/report`,
    );
    expect(params.callbackToken).toBeTruthy();
    expect(dispatched!.body).toContain("$A1MRelayHost = 'rd.test.example'");
    expect(dispatched!.body).toContain("$A1MRelayKey = 'test-public-key='");
  });

  it('ends a session and confirms the endpoint was cleaned up', async () => {
    harness = await createHarness({ fake: { behavior: { agentDelayMs: 50 } } });
    const cookie = await harness.login();

    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');
    await waitFor(
      'ready',
      () => readSession(harness!, cookie, created.id),
      (session) => session.state === 'ready',
    );

    const ended = await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/end`,
      headers: { cookie },
    });
    expect(ended.statusCode).toBe(200);

    const closed = await waitFor(
      'the session to close with a confirmed cleanup',
      () => readSession(harness!, cookie, created.id),
      (session) => session.state === 'closed',
    );

    expect(closed.cleanupStatus).toBe('clean');
    // A closed session must not keep a usable password or link.
    expect(closed.password).toBeNull();
    expect(closed.deepLink).toBeNull();

    const cleanupScript = harness.fake.dispatchedScripts.at(-1);
    expect(parseScriptParams(cleanupScript!.body).kind).toBe('cleanup');
  });

  it('cleans up the endpoint when the endpoint reports provisioning failure', async () => {
    harness = await createHarness({
      fake: { behavior: { agentDelayMs: 50, failProvisioning: true } },
    });
    const cookie = await harness.login();

    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');

    const settled = await waitFor(
      'the failed session to be torn down',
      () => readSession(harness!, cookie, created.id),
      (session) => session.state === 'closed',
    );

    expect(settled.cleanupStatus).toBe('clean');
    expect(settled.message).toBeTruthy();
    // Provision then cleanup: a failure must not leave the install behind.
    expect(harness.fake.dispatchedScripts).toHaveLength(2);
    expect(parseScriptParams(harness.fake.dispatchedScripts[1]!.body).kind).toBe('cleanup');
  });

  it('falls back to script output when the endpoint cannot reach the callback', async () => {
    harness = await createHarness({
      fake: { behavior: { agentDelayMs: 50, suppressCallback: true } },
    });
    const cookie = await harness.login();

    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');

    // No callback will arrive; the reaper's poll has to notice the A1M_RESULT
    // marker in the script's stdout instead.
    await new Promise((resolve) => setTimeout(resolve, 200));
    let session = await readSession(harness, cookie, created.id);
    expect(session.state).toBe('provisioning');

    await harness.ctx.orchestrator.tick();

    session = await readSession(harness, cookie, created.id);
    expect(session.state).toBe('ready');
    expect(session.rustdeskId).toMatch(/^[0-9]{9}$/);
  });

  it('times out and cleans up when the endpoint never reports at all', async () => {
    harness = await createHarness({
      fake: { behavior: { agentDelayMs: 50, suppressCallback: true, omitStdoutResult: true } },
      config: { provisionTimeoutSeconds: 30 },
    });
    const cookie = await harness.login();

    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');

    // Wind the session's creation time back past the provisioning deadline rather
    // than waiting 30 seconds for real.
    harness.ctx.db
      .prepare('UPDATE remote_sessions SET created_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), created.id);

    await harness.ctx.orchestrator.tick();

    const session = await waitFor(
      'the timed-out session to be cleaned up',
      () => readSession(harness!, cookie, created.id),
      (s) => s.state === 'closed',
    );
    expect(session.message).toMatch(/did not report back in time/i);
    expect(parseScriptParams(harness.fake.dispatchedScripts.at(-1)!.body).kind).toBe('cleanup');
  });

  it('expires a session once its TTL passes and tears it down', async () => {
    harness = await createHarness({ fake: { behavior: { agentDelayMs: 50 } } });
    const cookie = await harness.login();

    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');
    await waitFor('ready', () => readSession(harness!, cookie, created.id), (s) => s.state === 'ready');

    harness.ctx.db
      .prepare('UPDATE remote_sessions SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), created.id);

    await harness.ctx.orchestrator.tick();

    const closed = await waitFor(
      'the expired session to close',
      () => readSession(harness!, cookie, created.id),
      (s) => s.state === 'closed',
    );
    expect(closed.cleanupStatus).toBe('clean');
  });

  it('records a failed cleanup instead of silently closing the session', async () => {
    harness = await createHarness({
      fake: { behavior: { agentDelayMs: 50, cleanupStatus: 'failed' } },
    });
    const cookie = await harness.login();

    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');
    await waitFor('ready', () => readSession(harness!, cookie, created.id), (s) => s.state === 'ready');

    await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/end`,
      headers: { cookie },
    });

    const closed = await waitFor(
      'the session to close with a failed cleanup',
      () => readSession(harness!, cookie, created.id),
      (s) => s.state === 'closed',
    );

    expect(closed.cleanupStatus).toBe('failed');
    // The operator has to be told the endpoint may still have RustDesk on it.
    expect(closed.message).toMatch(/may still be installed/i);
  });

  it('gives up after repeated unconfirmed cleanups and says so', async () => {
    harness = await createHarness({
      fake: { behavior: { agentDelayMs: 50, suppressCleanupCallback: true, omitStdoutResult: true } },
    });
    const cookie = await harness.login();

    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');
    await waitFor('ready', () => readSession(harness!, cookie, created.id), (s) => s.state === 'ready');

    await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/end`,
      headers: { cookie },
    });
    await waitFor(
      'closing',
      () => readSession(harness!, cookie, created.id),
      (s) => s.state === 'closing',
    );

    // Each tick backdates the session so the retry window has elapsed.
    for (let i = 0; i < 4; i++) {
      harness.ctx.db
        .prepare('UPDATE remote_sessions SET updated_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 10 * 60_000).toISOString(), created.id);
      await harness.ctx.orchestrator.tick();
    }

    const session = await readSession(harness, cookie, created.id);
    expect(session.state).toBe('closed');
    expect(session.cleanupStatus).toBe('failed');
    expect(session.message).toMatch(/could not be confirmed/i);
  });
});

describe('session guards', () => {
  it('refuses a second session on an endpoint that already has one', async () => {
    harness = await createHarness({ fake: { behavior: { agentDelayMs: 50 } } });
    const cookie = await harness.login();

    await createSession(harness, cookie, 'ep-front-desk', 'unattended');
    const second = await harness.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie },
      payload: { endpointId: 'ep-front-desk', mode: 'unattended' },
    });

    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: { code: 'session_conflict' } });
  });

  it('refuses endpoints outside the allowlist group', async () => {
    harness = await createHarness();
    const cookie = await harness.login();

    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie },
      payload: { endpointId: 'ep-unmanaged-lab', mode: 'unattended' },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'endpoint_not_connectable' } });
    expect((response.json() as { error: { message: string } }).error.message).toMatch(/group/i);
  });

  it('refuses offline endpoints, which could never report back', async () => {
    harness = await createHarness();
    const cookie = await harness.login();

    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie },
      payload: { endpointId: 'ep-laptop-roaming', mode: 'unattended' },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { message: string } }).error.message).toMatch(/offline/i);
  });

  it('refuses non-Windows endpoints', async () => {
    harness = await createHarness();
    const cookie = await harness.login();

    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie },
      payload: { endpointId: 'ep-design-mac', mode: 'unattended' },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { message: string } }).error.message).toMatch(/windows/i);
  });

  it('enforces the concurrent session limit', async () => {
    harness = await createHarness({
      fake: { behavior: { agentDelayMs: 50 } },
      config: { maxConcurrent: 1 },
    });
    const cookie = await harness.login();

    await createSession(harness, cookie, 'ep-front-desk', 'unattended');
    const second = await harness.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie },
      payload: { endpointId: 'ep-warehouse', mode: 'unattended' },
    });

    expect(second.statusCode).toBe(409);
    expect((second.json() as { error: { message: string } }).error.message).toMatch(/limit of 1/);
  });

  it('cleans up when Action1 refuses the provisioning dispatch', async () => {
    harness = await createHarness({ fake: { behavior: { failScriptDispatch: true } } });
    const cookie = await harness.login();

    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie },
      payload: { endpointId: 'ep-front-desk', mode: 'unattended' },
    });

    expect(response.statusCode).toBe(502);
    // The session must not be left dangling in `created`.
    const open = harness.ctx.orchestrator.listOpen();
    expect(open.every((s) => s.state === 'closing' || s.state === 'closed')).toBe(true);
  });
});

describe('endpoint callbacks', () => {
  it('rejects a report with the wrong token and does not change the session', async () => {
    harness = await createHarness({ fake: { behavior: { agentDelayMs: 100_000 } } });
    const cookie = await harness.login();
    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');

    const response = await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/report`,
      headers: { authorization: 'Bearer not-the-right-token' },
      payload: { status: 'ready', rustdeskId: '123456789' },
    });

    expect(response.statusCode).toBe(401);
    const session = await readSession(harness, cookie, created.id);
    expect(session.state).toBe('provisioning');
    expect(session.rustdeskId).toBeNull();
  });

  it('accepts a report only once, so a captured token cannot be replayed', async () => {
    harness = await createHarness({ fake: { behavior: { agentDelayMs: 100_000 } } });
    const cookie = await harness.login();
    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');

    const token = parseScriptParams(harness.fake.dispatchedScripts[0]!.body).callbackToken;
    expect(token).toBeTruthy();

    const first = await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/report`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status: 'ready', rustdeskId: '111222333' },
    });
    expect(first.statusCode).toBe(200);

    const replay = await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/report`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status: 'ready', rustdeskId: '999888777' },
    });
    expect(replay.statusCode).toBe(401);

    const session = await readSession(harness, cookie, created.id);
    expect(session.rustdeskId).toBe('111222333');
  });

  it('does not let the provisioning token pass as a cleanup token, or the reverse', async () => {
    harness = await createHarness({ fake: { behavior: { agentDelayMs: 50 } } });
    const cookie = await harness.login();
    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');

    const provisionToken = parseScriptParams(harness.fake.dispatchedScripts[0]!.body).callbackToken;
    expect(provisionToken).toBeTruthy();

    // The two callbacks are authenticated differently — one stored and single-use,
    // one derived — so neither token may work on the other's route.
    const wrongRoute = await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/cleanup-report`,
      headers: { authorization: `Bearer ${provisionToken}` },
      payload: { status: 'clean' },
    });
    expect(wrongRoute.statusCode).toBe(401);

    await waitFor('ready', () => readSession(harness!, cookie, created.id), (s) => s.state === 'ready');
    await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/end`,
      headers: { cookie },
    });
    await waitFor(
      'the cleanup script to be dispatched',
      () => harness!.fake.dispatchedScripts.length,
      (count) => count >= 2,
    );

    const cleanupToken = parseScriptParams(
      harness.fake.dispatchedScripts.at(-1)!.body,
    ).callbackToken;
    expect(cleanupToken).toBeTruthy();
    expect(cleanupToken).not.toBe(provisionToken);

    const reverse = await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/report`,
      headers: { authorization: `Bearer ${cleanupToken}` },
      payload: { status: 'ready', rustdeskId: '123123123' },
    });
    expect(reverse.statusCode).toBe(401);
  });

  it('rejects a report whose RustDesk ID is not an ID', async () => {
    harness = await createHarness({ fake: { behavior: { agentDelayMs: 100_000 } } });
    const cookie = await harness.login();
    const created = await createSession(harness, cookie, 'ep-front-desk', 'unattended');
    const token = parseScriptParams(harness.fake.dispatchedScripts[0]!.body).callbackToken;

    const response = await harness.app.inject({
      method: 'POST',
      url: `/api/sessions/${created.id}/report`,
      headers: { authorization: `Bearer ${token}` },
      payload: { status: 'ready', rustdeskId: 'not-an-id' },
    });

    expect(response.statusCode).toBe(400);
  });
});
