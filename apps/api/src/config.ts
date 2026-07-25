import { z } from 'zod';

const boolish = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const intFromEnv = (min: number, max: number) =>
  z.coerce.number().int().min(min).max(max);

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().default('0.0.0.0'),
    PORT: intFromEnv(1, 65535).default(8787),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    /**
     * Externally reachable base URL of this API. Endpoints POST their callback
     * here, so it has to resolve from the endpoint's network, not just yours.
     */
    A1M_PUBLIC_BASE_URL: z.string().url(),

    A1M_DATA_DIR: z.string().default('./data'),

    /** Serve the built PWA from this API process (single-container deploys). */
    A1M_SERVE_STATIC: boolish.default(false),
    A1M_STATIC_DIR: z.string().default('../mobile/dist'),
    /**
     * Directory served at /dist/, holding the pinned RustDesk installer.
     *
     * Set this when no separate web server is fronting the deployment — on
     * Synology, DSM already owns ports 80/443, so Caddy is dropped and the API
     * serves the installer itself. Leave unset to keep Caddy doing it.
     */
    A1M_INSTALLER_DIR: z.string().optional(),

    // --- Action1 -------------------------------------------------------------
    A1M_ACTION1_BASE_URL: z.string().url().default('https://app.action1.com/api/3.0'),
    A1M_ACTION1_CLIENT_ID: z.string().min(1),
    A1M_ACTION1_CLIENT_SECRET: z.string().min(1),
    A1M_ACTION1_ORG_ID: z.string().min(1),
    /**
     * Action1 endpoint group whose members may host a session. Strongly
     * recommended: it bounds the blast radius if the app is ever compromised.
     */
    A1M_ALLOWLIST_GROUP_ID: z.string().optional(),
    /** Explicit opt-out of the allowlist. Refuses to start silently unset. */
    A1M_ALLOW_ALL_ENDPOINTS: boolish.default(false),
    /** Run against the built-in fake instead of the real Action1 API. */
    A1M_USE_FAKE_ACTION1: boolish.default(false),
    A1M_FAKE_ACTION1_PORT: intFromEnv(1, 65535).default(8788),

    // --- RustDesk ------------------------------------------------------------
    /** Hostname of your hbbs/hbbr relay, e.g. rd.example.com. */
    A1M_RUSTDESK_RELAY_HOST: z.string().min(1),
    /** hbbs public key (contents of id_ed25519.pub). */
    A1M_RUSTDESK_PUBLIC_KEY: z.string().min(1),
    /** HTTPS URL the endpoint fetches the pinned RustDesk MSI from. */
    A1M_RUSTDESK_MSI_URL: z.string().url(),
    /** Optional sha256 of the MSI; provisioning aborts on mismatch. */
    A1M_RUSTDESK_MSI_SHA256: z
      .string()
      .regex(/^[a-fA-F0-9]{64}$/)
      .optional(),

    // --- Session lifecycle ---------------------------------------------------
    /** Hard ceiling on a remote session before the reaper tears it down. */
    A1M_SESSION_TTL_MINUTES: intFromEnv(5, 720).default(60),
    /** How long to wait for the endpoint to report in before failing. */
    A1M_PROVISION_TIMEOUT_SECONDS: intFromEnv(30, 1800).default(300),
    /** How often the reaper scans for expired sessions. */
    A1M_REAPER_INTERVAL_SECONDS: intFromEnv(10, 3600).default(30),
    /** Max concurrent open sessions, across all endpoints. */
    A1M_MAX_CONCURRENT_SESSIONS: intFromEnv(1, 50).default(5),

    // --- Operator auth -------------------------------------------------------
    A1M_ADMIN_USERNAME: z.string().min(1),
    /** scrypt hash from `pnpm --filter @a1m/api hash-password`. */
    A1M_ADMIN_PASSWORD_HASH: z.string().min(1),
    /** Base32 TOTP secret from `pnpm --filter @a1m/api new-totp`. */
    A1M_ADMIN_TOTP_SECRET: z.string().min(16),
    A1M_COOKIE_SECRET: z.string().min(32),
    A1M_COOKIE_SECURE: boolish.default(true),
    A1M_OPERATOR_SESSION_TTL_MINUTES: intFromEnv(5, 10080).default(720),
    /** Extra origins allowed to call the API (the PWA's origin, if separate). */
    A1M_CORS_ORIGINS: z.string().default(''),
  })
  .superRefine((env, ctx) => {
    if (!env.A1M_ALLOWLIST_GROUP_ID && !env.A1M_ALLOW_ALL_ENDPOINTS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Set A1M_ALLOWLIST_GROUP_ID to the Action1 group allowed to host sessions, ' +
          'or set A1M_ALLOW_ALL_ENDPOINTS=true to deliberately allow the whole fleet.',
        path: ['A1M_ALLOWLIST_GROUP_ID'],
      });
    }
    if (env.NODE_ENV === 'production') {
      if (!env.A1M_PUBLIC_BASE_URL.startsWith('https://')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'A1M_PUBLIC_BASE_URL must be https in production: endpoints post session ' +
            'tokens to it.',
          path: ['A1M_PUBLIC_BASE_URL'],
        });
      }
      if (!env.A1M_COOKIE_SECURE) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'A1M_COOKIE_SECURE must stay true in production.',
          path: ['A1M_COOKIE_SECURE'],
        });
      }
      if (env.A1M_USE_FAKE_ACTION1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'A1M_USE_FAKE_ACTION1 cannot be enabled in production.',
          path: ['A1M_USE_FAKE_ACTION1'],
        });
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

export interface Config {
  env: Env['NODE_ENV'];
  host: string;
  port: number;
  logLevel: Env['LOG_LEVEL'];
  publicBaseUrl: string;
  dataDir: string;
  serveStatic: boolean;
  staticDir: string;
  installerDir: string | undefined;
  corsOrigins: string[];
  action1: {
    baseUrl: string;
    clientId: string;
    clientSecret: string;
    orgId: string;
    allowlistGroupId: string | undefined;
    allowAllEndpoints: boolean;
    useFake: boolean;
    fakePort: number;
  };
  rustdesk: {
    relayHost: string;
    publicKey: string;
    msiUrl: string;
    msiSha256: string | undefined;
  };
  sessions: {
    ttlMinutes: number;
    provisionTimeoutSeconds: number;
    reaperIntervalSeconds: number;
    maxConcurrent: number;
  };
  auth: {
    username: string;
    passwordHash: string;
    totpSecret: string;
    cookieSecret: string;
    cookieSecure: boolean;
    operatorTtlMinutes: number;
  };
}

/**
 * Parse and validate configuration. Throws with a readable summary rather than
 * booting half-configured — a session orchestrator with a wrong callback URL
 * would leave RustDesk installed on endpoints with no way to reach it.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join('\n')}`);
  }
  const env = parsed.data;

  return {
    env: env.NODE_ENV,
    host: env.HOST,
    port: env.PORT,
    logLevel: env.LOG_LEVEL,
    publicBaseUrl: env.A1M_PUBLIC_BASE_URL.replace(/\/+$/, ''),
    dataDir: env.A1M_DATA_DIR,
    serveStatic: env.A1M_SERVE_STATIC,
    staticDir: env.A1M_STATIC_DIR,
    installerDir: env.A1M_INSTALLER_DIR,
    corsOrigins: env.A1M_CORS_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    action1: {
      baseUrl: env.A1M_ACTION1_BASE_URL.replace(/\/+$/, ''),
      clientId: env.A1M_ACTION1_CLIENT_ID,
      clientSecret: env.A1M_ACTION1_CLIENT_SECRET,
      orgId: env.A1M_ACTION1_ORG_ID,
      allowlistGroupId: env.A1M_ALLOWLIST_GROUP_ID,
      allowAllEndpoints: env.A1M_ALLOW_ALL_ENDPOINTS,
      useFake: env.A1M_USE_FAKE_ACTION1,
      fakePort: env.A1M_FAKE_ACTION1_PORT,
    },
    rustdesk: {
      relayHost: env.A1M_RUSTDESK_RELAY_HOST,
      publicKey: env.A1M_RUSTDESK_PUBLIC_KEY,
      msiUrl: env.A1M_RUSTDESK_MSI_URL,
      msiSha256: env.A1M_RUSTDESK_MSI_SHA256,
    },
    sessions: {
      ttlMinutes: env.A1M_SESSION_TTL_MINUTES,
      provisionTimeoutSeconds: env.A1M_PROVISION_TIMEOUT_SECONDS,
      reaperIntervalSeconds: env.A1M_REAPER_INTERVAL_SECONDS,
      maxConcurrent: env.A1M_MAX_CONCURRENT_SESSIONS,
    },
    auth: {
      username: env.A1M_ADMIN_USERNAME,
      passwordHash: env.A1M_ADMIN_PASSWORD_HASH,
      totpSecret: env.A1M_ADMIN_TOTP_SECRET,
      cookieSecret: env.A1M_COOKIE_SECRET,
      cookieSecure: env.A1M_COOKIE_SECURE,
      operatorTtlMinutes: env.A1M_OPERATOR_SESSION_TTL_MINUTES,
    },
  };
}
