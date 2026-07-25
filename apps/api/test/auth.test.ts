import { afterEach, describe, expect, it } from 'vitest';
import { createHarness, TEST_PASSWORD, TEST_TOTP_SECRET, TEST_USERNAME, type Harness } from './support/harness.ts';
import { currentStep, totpCode, verifyTotp, generateTotpSecret } from '../src/auth/totp.ts';
import { hashPassword, verifyPassword, safeEqual } from '../src/auth/password.ts';

let harness: Harness | null = null;

afterEach(async () => {
  await harness?.close();
  harness = null;
});

describe('login', () => {
  it('issues an HttpOnly, SameSite=Strict cookie on success', async () => {
    harness = await createHarness();
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: {
        username: TEST_USERNAME,
        password: TEST_PASSWORD,
        totp: totpCode(TEST_TOTP_SECRET, currentStep()),
      },
    });

    expect(response.statusCode).toBe(200);
    const cookie = response.cookies.find((c) => c.name === 'a1m_session');
    expect(cookie).toBeDefined();
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/' });
  });

  it('rejects a wrong password with the same message as a wrong username', async () => {
    harness = await createHarness();
    const totp = totpCode(TEST_TOTP_SECRET, currentStep());

    const badPassword = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: TEST_USERNAME, password: 'wrong-password', totp },
    });
    const badUsername = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'someone-else', password: TEST_PASSWORD, totp },
    });

    expect(badPassword.statusCode).toBe(401);
    expect(badUsername.statusCode).toBe(401);
    // Identical response bodies: nothing reveals which field was wrong.
    expect(badPassword.json()).toEqual(badUsername.json());
  });

  it('rejects a wrong TOTP code', async () => {
    harness = await createHarness();
    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: TEST_USERNAME, password: TEST_PASSWORD, totp: '000000' },
    });
    expect(response.statusCode).toBe(401);
  });

  it('refuses to reuse a TOTP code inside its validity window', async () => {
    harness = await createHarness();
    const totp = totpCode(TEST_TOTP_SECRET, currentStep());
    const payload = { username: TEST_USERNAME, password: TEST_PASSWORD, totp };

    const first = await harness.app.inject({ method: 'POST', url: '/api/auth/login', payload });
    expect(first.statusCode).toBe(200);

    const replay = await harness.app.inject({ method: 'POST', url: '/api/auth/login', payload });
    expect(replay.statusCode).toBe(401);
    expect((replay.json() as { error: { message: string } }).error.message).toMatch(/already used/i);
  });

  it('requires a session for every operator route', async () => {
    harness = await createHarness();
    for (const [method, url] of [
      ['GET', '/api/endpoints'],
      ['GET', '/api/endpoints/ep-front-desk'],
      ['GET', '/api/sessions'],
      ['GET', '/api/scripts'],
      ['POST', '/api/sessions'],
      ['POST', '/api/endpoints/ep-front-desk/actions'],
    ] as const) {
      const response = await harness.app.inject({ method, url, payload: {} });
      expect(response.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('invalidates the session on logout', async () => {
    harness = await createHarness();
    const cookie = await harness.login();

    const before = await harness.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(before.statusCode).toBe(200);

    await harness.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });

    const after = await harness.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(after.statusCode).toBe(401);
  });

  it('rejects an expired session cookie', async () => {
    harness = await createHarness();
    const cookie = await harness.login();

    harness.ctx.db
      .prepare('UPDATE operator_sessions SET expires_at = ?')
      .run(new Date(Date.now() - 1000).toISOString());

    const response = await harness.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(response.statusCode).toBe(401);
  });

  it('rate-limits repeated login attempts', async () => {
    harness = await createHarness();
    let sawRateLimit = false;
    for (let i = 0; i < 15; i++) {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: TEST_USERNAME, password: 'wrong', totp: '123456' },
      });
      if (response.statusCode === 429) {
        sawRateLimit = true;
        break;
      }
    }
    expect(sawRateLimit).toBe(true);
  });
});

describe('password hashing', () => {
  it('round-trips a password and rejects a wrong one', async () => {
    const hash = await hashPassword('a-perfectly-fine-password');
    expect(await verifyPassword('a-perfectly-fine-password', hash)).toBe(true);
    expect(await verifyPassword('a-perfectly-fine-passworD', hash)).toBe(false);
  });

  it('produces a different hash each time', async () => {
    const [a, b] = await Promise.all([hashPassword('same-input'), hashPassword('same-input')]);
    expect(a).not.toBe(b);
  });

  it('rejects malformed stored hashes instead of throwing', async () => {
    for (const bad of ['', 'not-a-hash', 'scrypt$1$2$3', 'bcrypt$1$2$3$4$5', 'scrypt$x$8$1$AA==$AA==']) {
      expect(await verifyPassword('whatever', bad)).toBe(false);
    }
  });

  it('refuses a hash demanding absurd scrypt parameters', async () => {
    // A tampered hash must not be able to turn a login into a memory bomb.
    const hostile = 'scrypt$99999999$99$99$AAAA$AAAA';
    expect(await verifyPassword('whatever', hostile)).toBe(false);
  });

  it('compares strings without leaking length through an exception', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', '')).toBe(true);
  });
});

describe('totp', () => {
  it('accepts the current code and the neighbouring steps', () => {
    const secret = generateTotpSecret();
    const step = currentStep();
    for (const offset of [-1, 0, 1]) {
      const code = totpCode(secret, step + offset);
      expect(verifyTotp(secret, code), `offset ${offset}`).not.toBeNull();
    }
  });

  it('rejects a code two steps away', () => {
    const secret = generateTotpSecret();
    expect(verifyTotp(secret, totpCode(secret, currentStep() + 2))).toBeNull();
  });

  it('reports which step matched, so it can be marked used', () => {
    const secret = generateTotpSecret();
    const step = currentStep();
    expect(verifyTotp(secret, totpCode(secret, step))?.step).toBe(step);
  });

  it('rejects malformed input', () => {
    const secret = generateTotpSecret();
    for (const bad of ['', '12345', '1234567', 'abcdef', '12 34 56']) {
      expect(verifyTotp(secret, bad), bad).toBeNull();
    }
  });

  it('matches a known RFC 6238 test vector', () => {
    // Secret '12345678901234567890' base32-encoded, at T = 59s (step 1).
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    expect(totpCode(secret, 1)).toBe('287082');
  });
});
