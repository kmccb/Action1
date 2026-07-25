import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.ts';
import { buildContext } from '../../src/buildContext.ts';
import { loadConfig, type Config } from '../../src/config.ts';
import { Action1Client } from '../../src/action1/client.ts';
import { FakeAction1, type FakeAction1Options } from '../../src/action1/fake/server.ts';
import { currentStep, totpCode } from '../../src/auth/totp.ts';
import type { AppContext } from '../../src/context.ts';

export const TEST_USERNAME = 'operator';
export const TEST_PASSWORD = 'correct-horse-battery-staple';
/** scrypt hash of TEST_PASSWORD, precomputed so each test doesn't pay for the KDF. */
export const TEST_PASSWORD_HASH =
  'scrypt$32768$8$1$j927pkF8zcHnyUjxVFsJpA==$toSewavkGbT3BIYz1v3KXyHUnTrjO9GWU43gjHCS3oU=';
export const TEST_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
export const TEST_COOKIE_SECRET = 'test-cookie-secret-at-least-32-characters-long';

export interface Harness {
  app: FastifyInstance;
  ctx: AppContext;
  fake: FakeAction1;
  config: Config;
  /** Session cookie for an authenticated operator. */
  login(): Promise<string>;
  close(): Promise<void>;
}

/**
 * Boot the real app against the fake Action1 over real HTTP.
 *
 * Only two things are substituted: the Action1 server on the far side, and an
 * in-memory database. Routing, auth, the orchestrator, the HTTP client, and
 * response normalization all run as they do in production.
 */
export async function createHarness(
  options: {
    fake?: FakeAction1Options;
    config?: Partial<Config['sessions']>;
    passwordHash?: string;
  } = {},
): Promise<Harness> {
  const fake = new FakeAction1({ orgId: 'org-test', ...options.fake });
  const fakeBaseUrl = await fake.listen(0);

  // Bind the API first so the callback URL the endpoint receives is real.
  const config = loadConfig({
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    // Unused: the harness listens on an ephemeral port explicitly below.
    PORT: '8787',
    LOG_LEVEL: 'fatal',
    A1M_PUBLIC_BASE_URL: 'http://127.0.0.1:1/placeholder',
    A1M_DATA_DIR: './data-test',
    A1M_ACTION1_BASE_URL: fakeBaseUrl,
    A1M_ACTION1_CLIENT_ID: 'fake-client-id',
    A1M_ACTION1_CLIENT_SECRET: 'fake-client-secret',
    A1M_ACTION1_ORG_ID: 'org-test',
    A1M_ALLOWLIST_GROUP_ID: 'group-remote-support',
    A1M_RUSTDESK_RELAY_HOST: 'rd.test.example',
    A1M_RUSTDESK_PUBLIC_KEY: 'test-public-key=',
    A1M_RUSTDESK_MSI_URL: 'https://files.test.example/rustdesk.msi',
    A1M_ADMIN_USERNAME: TEST_USERNAME,
    A1M_ADMIN_PASSWORD_HASH: options.passwordHash ?? TEST_PASSWORD_HASH,
    A1M_ADMIN_TOTP_SECRET: TEST_TOTP_SECRET,
    A1M_COOKIE_SECRET: TEST_COOKIE_SECRET,
    A1M_COOKIE_SECURE: 'false',
    A1M_SESSION_TTL_MINUTES: String(options.config?.ttlMinutes ?? 60),
    A1M_PROVISION_TIMEOUT_SECONDS: String(options.config?.provisionTimeoutSeconds ?? 300),
    A1M_REAPER_INTERVAL_SECONDS: String(options.config?.reaperIntervalSeconds ?? 3600),
    A1M_MAX_CONCURRENT_SESSIONS: String(options.config?.maxConcurrent ?? 5),
  });

  const action1 = new Action1Client({
    baseUrl: fakeBaseUrl,
    clientId: 'fake-client-id',
    clientSecret: 'fake-client-secret',
    orgId: 'org-test',
    allowlistGroupId: 'group-remote-support',
    // Keep retry backoff instant so the 429 test doesn't add seconds.
    sleep: async () => {},
  });

  const ctx = buildContext({
    config,
    logger: silentLogger(),
    action1,
    dbPath: ':memory:',
  });

  const app = await buildApp(ctx);
  await app.listen({ host: '127.0.0.1', port: 0 });

  const address = app.server.address();
  if (address === null || typeof address === 'string') throw new Error('app did not bind a port');
  // Now that the real port is known, point callbacks at it. The orchestrator
  // reads publicBaseUrl per dispatch, so mutating it here is enough.
  (ctx.config as { publicBaseUrl: string }).publicBaseUrl = `http://127.0.0.1:${address.port}`;

  return {
    app,
    ctx,
    fake,
    config: ctx.config,
    async login(): Promise<string> {
      const response = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: {
          username: TEST_USERNAME,
          password: TEST_PASSWORD,
          totp: totpCode(TEST_TOTP_SECRET, currentStep()),
        },
      });
      if (response.statusCode !== 200) {
        throw new Error(`login failed: ${response.statusCode} ${response.body}`);
      }
      const cookie = response.cookies.find((c) => c.name === 'a1m_session');
      if (!cookie) throw new Error('login returned no session cookie');
      return `a1m_session=${cookie.value}`;
    },
    async close(): Promise<void> {
      ctx.orchestrator.stop();
      await app.close();
      await fake.close();
      ctx.db.close();
    },
  };
}

/** Poll until `predicate` holds, or fail with a useful message. */
export async function waitFor<T>(
  describe: string,
  read: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${describe}; last value was ${JSON.stringify(last)}`);
}

export function silentLogger() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
}
