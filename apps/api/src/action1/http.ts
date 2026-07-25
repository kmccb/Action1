import { Action1Error } from './types.ts';

export interface HttpClientOptions {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  /** Per-attempt timeout. */
  timeoutMs?: number;
  /** Attempts for retryable failures, including the first. */
  maxAttempts?: number;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injectable sleep so tests don't wait on real backoff. */
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; reason: string }) => void;
}

interface TokenState {
  accessToken: string;
  /** Epoch ms at which we stop trusting the token. */
  expiresAtMs: number;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_ATTEMPTS = 4;
/** Refresh this far ahead of expiry so in-flight requests don't race it. */
const TOKEN_SKEW_MS = 60_000;

/**
 * Thin Action1 HTTP layer: bearer-token lifecycle plus retry policy.
 *
 * Action1 rate-limits dynamically and answers 429, so every request goes through
 * `request()` and backs off rather than hammering. A 401 mid-flight is treated
 * as an expired token and retried once with a fresh one.
 */
export class Action1Http {
  private token: TokenState | null = null;
  /** In-flight token fetch, shared so concurrent callers don't stampede. */
  private tokenPromise: Promise<TokenState> | null = null;

  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: HttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Drop the cached token. Used by tests and after a 401. */
  invalidateToken(): void {
    this.token = null;
  }

  async getAccessToken(now = Date.now()): Promise<string> {
    if (this.token && this.token.expiresAtMs - TOKEN_SKEW_MS > now) {
      return this.token.accessToken;
    }
    if (!this.tokenPromise) {
      this.tokenPromise = this.fetchToken().finally(() => {
        this.tokenPromise = null;
      });
    }
    const state = await this.tokenPromise;
    return state.accessToken;
  }

  private async fetchToken(): Promise<TokenState> {
    const body = new URLSearchParams({
      client_id: this.options.clientId,
      client_secret: this.options.clientSecret,
      grant_type: 'client_credentials',
    });

    const response = await this.attempt(
      () =>
        this.fetchImpl(`${this.baseUrl}/oauth2/token`, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        }),
      'oauth2/token',
    );

    const payload = (await readJson(response, 'oauth2/token')) as {
      access_token?: string;
      expires_in?: number;
      token_type?: string;
    };

    if (!payload.access_token) {
      throw new Action1Error('Action1 token response had no access_token', response.status, payload);
    }

    // Treat a missing expires_in conservatively rather than assuming an hour.
    const expiresInSeconds = typeof payload.expires_in === 'number' ? payload.expires_in : 300;
    const state: TokenState = {
      accessToken: payload.access_token,
      expiresAtMs: Date.now() + expiresInSeconds * 1000,
    };
    this.token = state;
    return state;
  }

  async request<T>(
    path: string,
    init: { method?: string; body?: unknown; query?: Record<string, string | undefined> } = {},
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(init.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }

    const send = async (token: string): Promise<Response> =>
      this.fetchImpl(url.toString(), {
        method: init.method ?? 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

    let token = await this.getAccessToken();
    let response = await this.attempt(() => send(token), path);

    // A 401 here means the token expired earlier than advertised, or was
    // revoked. Refresh once; a second 401 is a real credential problem.
    if (response.status === 401) {
      this.invalidateToken();
      token = await this.getAccessToken();
      response = await this.attempt(() => send(token), path);
    }

    if (response.status === 204) return undefined as T;
    return (await readJson(response, path)) as T;
  }

  /**
   * Run one request with retries for 429/5xx/network errors. Honours
   * Retry-After when Action1 supplies it, otherwise exponential backoff with
   * jitter so several sessions provisioning at once don't resynchronize.
   */
  private async attempt(send: () => Promise<Response>, label: string): Promise<Response> {
    let lastError: Action1Error | undefined;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      let response: Response;
      try {
        response = await send();
      } catch (cause) {
        lastError = new Action1Error(
          `Action1 request to ${label} failed: ${describe(cause)}`,
          undefined,
          cause,
        );
        if (attempt === this.maxAttempts) break;
        await this.backoff(attempt, 'network error', undefined);
        continue;
      }

      if (response.ok || (response.status >= 400 && response.status < 500 && response.status !== 429)) {
        return response;
      }

      lastError = new Action1Error(
        `Action1 request to ${label} failed with HTTP ${response.status}`,
        response.status,
        await safeText(response),
      );
      if (attempt === this.maxAttempts) break;
      await this.backoff(attempt, `HTTP ${response.status}`, retryAfterMs(response));
    }

    throw lastError ?? new Action1Error(`Action1 request to ${label} failed`, undefined);
  }

  private async backoff(attempt: number, reason: string, retryAfter: number | undefined): Promise<void> {
    const base = Math.min(1000 * 2 ** (attempt - 1), 8000);
    const jitter = Math.floor(base * 0.25 * Math.random());
    const delayMs = retryAfter ?? base + jitter;
    this.options.onRetry?.({ attempt, delayMs, reason });
    await this.sleep(delayMs);
  }
}

function retryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after');
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60_000);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.max(0, Math.min(date - Date.now(), 60_000));
  return undefined;
}

async function readJson(response: Response, label: string): Promise<unknown> {
  const text = await safeText(response);
  if (!response.ok) {
    throw new Action1Error(
      `Action1 request to ${label} failed with HTTP ${response.status}`,
      response.status,
      text,
    );
  }
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Action1Error(`Action1 response for ${label} was not JSON`, response.status, text.slice(0, 500));
  }
}

async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 4000);
  } catch {
    return '';
  }
}

function describe(cause: unknown): string {
  if (cause instanceof Error) return `${cause.name}: ${cause.message}`;
  return String(cause);
}
