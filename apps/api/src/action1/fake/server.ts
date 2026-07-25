import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';

/**
 * Stand-in for Action1's REST API.
 *
 * It exists because the real API cannot be reached from CI (and was unreachable
 * while this was written), but it earns its keep regardless: the app's real HTTP
 * client talks to it, so token handling, retry policy, and response normalization
 * are all exercised for real. Only the far side is simulated.
 *
 * It also plays the part of the Action1 agent: when a script is dispatched it
 * waits, parses the parameters the renderer inlined, and POSTs the callback back
 * to the API exactly as a Windows endpoint would.
 */

export interface FakeEndpoint {
  id: string;
  name: string;
  status: 'online' | 'offline';
  os: string;
  lastSeen?: string;
  loggedOnUser?: string | null;
  osVersion?: string;
  manufacturer?: string;
  model?: string;
  ipAddress?: string;
  pendingUpdates?: number;
  rebootRequired?: boolean;
}

export interface FakeBehavior {
  /** Simulated agent check-in delay before the callback fires. */
  agentDelayMs: number;
  /** Endpoint reports provisioning failure instead of a RustDesk ID. */
  failProvisioning: boolean;
  /**
   * Endpoint never calls back — exercises the stdout-polling fallback and, if
   * `omitStdoutResult` is also set, the provisioning timeout path.
   */
  suppressCallback: boolean;
  /** Also withhold the A1M_RESULT marker from stdout. */
  omitStdoutResult: boolean;
  /** Cleanup reports this status. */
  cleanupStatus: 'clean' | 'partial' | 'failed';
  /** Cleanup script never reports back. */
  suppressCleanupCallback: boolean;
  /** Answer 429 for the next N requests, to exercise backoff. */
  rateLimitNextRequests: number;
  /** Reject script dispatch with a 500. */
  failScriptDispatch: boolean;
}

const DEFAULT_BEHAVIOR: FakeBehavior = {
  agentDelayMs: 1500,
  failProvisioning: false,
  suppressCallback: false,
  omitStdoutResult: false,
  cleanupStatus: 'clean',
  suppressCleanupCallback: false,
  rateLimitNextRequests: 0,
  failScriptDispatch: false,
};

export const DEFAULT_FAKE_ENDPOINTS: FakeEndpoint[] = [
  {
    id: 'ep-front-desk',
    name: 'FRONT-DESK-01',
    status: 'online',
    os: 'Windows 11 Pro',
    osVersion: '10.0.22631',
    loggedOnUser: 'CONTOSO\\dana',
    manufacturer: 'Dell Inc.',
    model: 'OptiPlex 7010',
    ipAddress: '192.168.1.24',
    pendingUpdates: 3,
    rebootRequired: false,
  },
  {
    id: 'ep-warehouse',
    name: 'WAREHOUSE-PC',
    status: 'online',
    os: 'Windows 10 Pro',
    osVersion: '10.0.19045',
    loggedOnUser: 'CONTOSO\\sam',
    manufacturer: 'Lenovo',
    model: 'ThinkCentre M720q',
    ipAddress: '192.168.1.51',
    pendingUpdates: 12,
    rebootRequired: true,
  },
  {
    id: 'ep-laptop-roaming',
    name: 'LAPTOP-ROAMING',
    status: 'offline',
    os: 'Windows 11 Pro',
    osVersion: '10.0.22631',
    loggedOnUser: null,
    manufacturer: 'HP',
    model: 'EliteBook 840',
    ipAddress: '10.8.0.9',
    pendingUpdates: 0,
    rebootRequired: false,
  },
  {
    id: 'ep-design-mac',
    name: 'DESIGN-MAC',
    status: 'online',
    os: 'macOS 15.1',
    osVersion: '15.1',
    loggedOnUser: 'ash',
    manufacturer: 'Apple',
    model: 'MacBook Pro',
    ipAddress: '192.168.1.77',
    pendingUpdates: 1,
    rebootRequired: false,
  },
  {
    id: 'ep-unmanaged-lab',
    name: 'LAB-BENCH-03',
    status: 'online',
    os: 'Windows 11 Pro',
    osVersion: '10.0.22631',
    loggedOnUser: 'CONTOSO\\lab',
    manufacturer: 'Custom',
    model: 'Bench',
    ipAddress: '192.168.9.13',
    pendingUpdates: 0,
    rebootRequired: false,
  },
];

interface Execution {
  id: string;
  name: string;
  endpointId: string;
  state: 'pending' | 'running' | 'succeeded' | 'failed';
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export interface FakeAction1Options {
  orgId?: string;
  clientId?: string;
  clientSecret?: string;
  endpoints?: FakeEndpoint[];
  /**
   * Endpoint ids returned as the allowlist group's contents. Defaults to every
   * fake endpoint except `ep-unmanaged-lab`, so the allowlist path is testable.
   */
  allowlistGroupId?: string;
  allowlistedEndpointIds?: string[];
  behavior?: Partial<FakeBehavior>;
  logLevel?: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'silent';
}

export class FakeAction1 {
  readonly app: FastifyInstance;
  readonly behavior: FakeBehavior;
  readonly orgId: string;

  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly endpoints: Map<string, FakeEndpoint>;
  private readonly allowlistGroupId: string;
  private readonly allowlisted: Set<string>;
  private readonly executions = new Map<string, Execution>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly issuedTokens = new Set<string>();

  /** Every script body dispatched, newest last. Handy in assertions. */
  readonly dispatchedScripts: Array<{ name: string; endpointId: string; body: string }> = [];

  constructor(options: FakeAction1Options = {}) {
    this.orgId = options.orgId ?? 'org-fake';
    this.clientId = options.clientId ?? 'fake-client-id';
    this.clientSecret = options.clientSecret ?? 'fake-client-secret';
    this.behavior = { ...DEFAULT_BEHAVIOR, ...options.behavior };
    this.endpoints = new Map((options.endpoints ?? DEFAULT_FAKE_ENDPOINTS).map((e) => [e.id, e]));
    this.allowlistGroupId = options.allowlistGroupId ?? 'group-remote-support';
    this.allowlisted = new Set(
      options.allowlistedEndpointIds ??
        [...this.endpoints.keys()].filter((id) => id !== 'ep-unmanaged-lab'),
    );

    this.app = Fastify({ logger: { level: options.logLevel ?? 'silent' } });
    // Real Action1 takes the token request as a form post, so the fake must too
    // — otherwise the client's encoding would never be exercised.
    this.app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_request, body, done) => done(null, body),
    );
    this.registerRoutes();
  }

  async listen(port: number, host = '127.0.0.1'): Promise<string> {
    await this.app.listen({ port, host });
    const address = this.app.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('fake Action1 did not bind a TCP port');
    }
    return `http://${host}:${address.port}`;
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    await this.app.close();
  }

  setEndpointStatus(endpointId: string, status: 'online' | 'offline'): void {
    const endpoint = this.endpoints.get(endpointId);
    if (endpoint) endpoint.status = status;
  }

  private registerRoutes(): void {
    // Rate-limit simulation ahead of everything except the health probe.
    this.app.addHook('onRequest', async (request, reply) => {
      if (request.url === '/__fake/health') return;
      if (this.behavior.rateLimitNextRequests > 0) {
        this.behavior.rateLimitNextRequests -= 1;
        return reply.status(429).header('retry-after', '1').send({ error: 'too many requests' });
      }
    });

    this.app.get('/__fake/health', async () => ({ ok: true }));

    // Control surface for manual and cross-language testing. Unauthenticated, and
    // only ever reachable because this whole server is dev tooling — it is refused
    // in production by config validation.
    this.app.get('/__fake/scripts', async () => ({ scripts: this.dispatchedScripts }));

    this.app.post<{ Body: Partial<FakeBehavior> }>('/__fake/behavior', async (request) => {
      Object.assign(this.behavior, request.body ?? {});
      return { behavior: this.behavior };
    });

    this.app.post('/oauth2/token', async (request, reply) => {
      const body = parseFormOrJson(request.body);
      if (body.client_id !== this.clientId || body.client_secret !== this.clientSecret) {
        return reply.status(401).send({ error: 'invalid_client' });
      }
      const token = `fake-token-${randomUUID()}`;
      this.issuedTokens.add(token);
      return {
        access_token: token,
        refresh_token: `fake-refresh-${randomUUID()}`,
        token_type: 'bearer',
        expires_in: 3600,
      };
    });

    // Bearer check for everything below.
    this.app.addHook('preHandler', async (request, reply) => {
      if (request.url.startsWith('/__fake') || request.url.startsWith('/oauth2/token')) return;
      const header = request.headers.authorization;
      const token = header?.startsWith('Bearer ') ? header.slice(7) : null;
      if (!token || !this.issuedTokens.has(token)) {
        return reply.status(401).send({ error: 'unauthorized' });
      }
    });

    this.app.get<{ Params: { org: string } }>('/endpoints/managed/:org', async (request, reply) => {
      if (request.params.org !== this.orgId) return reply.status(404).send({ error: 'unknown org' });
      return { items: [...this.endpoints.values()].map(toListRecord) };
    });

    this.app.get<{ Params: { org: string; id: string } }>(
      '/endpoints/managed/:org/:id/general',
      async (request, reply) => {
        if (request.params.org !== this.orgId) return reply.status(404).send({ error: 'unknown org' });
        const endpoint = this.endpoints.get(request.params.id);
        if (!endpoint) return reply.status(404).send({ error: 'unknown endpoint' });
        return { data: toDetailRecord(endpoint) };
      },
    );

    this.app.get<{ Params: { org: string; group: string } }>(
      '/endpoints/groups/:org/:group/contents',
      async (request, reply) => {
        if (request.params.group !== this.allowlistGroupId) {
          return reply.status(404).send({ error: 'unknown group' });
        }
        return { items: [...this.allowlisted].map((id) => ({ id })) };
      },
    );

    this.app.post<{ Params: { org: string }; Body: unknown }>(
      '/automations/instant/:org',
      async (request, reply) => {
        if (request.params.org !== this.orgId) return reply.status(404).send({ error: 'unknown org' });
        if (this.behavior.failScriptDispatch) {
          return reply.status(500).send({ error: 'simulated dispatch failure' });
        }

        const body = (request.body ?? {}) as {
          name?: string;
          endpoints?: string[];
          action?: { script?: string };
        };
        const endpointId = body.endpoints?.[0];
        const script = body.action?.script ?? '';
        if (!endpointId || !this.endpoints.has(endpointId)) {
          return reply.status(400).send({ error: 'unknown endpoint' });
        }

        const execution: Execution = {
          id: `exec-${randomUUID()}`,
          name: body.name ?? 'unnamed',
          endpointId,
          state: 'pending',
          stdout: '',
          stderr: '',
          exitCode: null,
        };
        this.executions.set(execution.id, execution);
        this.dispatchedScripts.push({ name: execution.name, endpointId, body: script });

        // An offline endpoint never picks the script up. Mirrors reality, and is
        // what makes the provisioning-timeout path testable.
        if (this.endpoints.get(endpointId)?.status === 'online') {
          this.scheduleAgentRun(execution, script);
        }

        return reply.status(201).send({ id: execution.id, status: 'pending' });
      },
    );

    this.app.get<{ Params: { org: string; id: string } }>(
      '/automations/instant/:org/:id',
      async (request, reply) => {
        const execution = this.executions.get(request.params.id);
        if (!execution) return reply.status(404).send({ error: 'unknown execution' });
        return {
          id: execution.id,
          status: execution.state,
          exit_code: execution.exitCode,
          output: execution.stdout,
          error_output: execution.stderr,
        };
      },
    );

    this.app.post<{ Params: { org: string; id: string } }>(
      '/endpoints/managed/:org/:id/reboot',
      async (request, reply) => {
        if (!this.endpoints.has(request.params.id)) {
          return reply.status(404).send({ error: 'unknown endpoint' });
        }
        return reply.status(202).send({ id: `exec-${randomUUID()}`, status: 'pending' });
      },
    );

    this.app.post<{ Params: { org: string; id: string } }>(
      '/endpoints/managed/:org/:id/refresh',
      async (request, reply) => {
        if (!this.endpoints.has(request.params.id)) {
          return reply.status(404).send({ error: 'unknown endpoint' });
        }
        return reply.status(202).send({ id: `exec-${randomUUID()}`, status: 'pending' });
      },
    );
  }

  /** Play the Action1 agent: wait, "run" the script, then call back. */
  private scheduleAgentRun(execution: Execution, script: string): void {
    const params = parseScriptParams(script);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      void this.runScript(execution, params);
    }, this.behavior.agentDelayMs);
    this.timers.add(timer);
  }

  private async runScript(execution: Execution, params: ScriptParams): Promise<void> {
    execution.state = 'running';

    if (params.kind === 'cleanup') {
      const status = this.behavior.cleanupStatus;
      const payload = {
        status,
        verifiedRemoved: status === 'clean',
        message: status === 'clean' ? 'RustDesk removed' : `simulated cleanup ${status}`,
      };
      execution.stdout = `A1M_RESULT:${JSON.stringify(payload)}`;
      execution.state = status === 'failed' ? 'failed' : 'succeeded';
      execution.exitCode = status === 'failed' ? 1 : 0;
      if (!this.behavior.suppressCleanupCallback && params.callbackUrl && params.callbackToken) {
        await this.postCallback(params.callbackUrl, params.callbackToken, payload);
      }
      return;
    }

    if (this.behavior.failProvisioning) {
      const payload = { status: 'failed' as const, message: 'simulated: MSI install failed' };
      execution.stdout = this.behavior.omitStdoutResult ? '' : `A1M_RESULT:${JSON.stringify(payload)}`;
      execution.state = 'failed';
      execution.exitCode = 1;
      if (!this.behavior.suppressCallback && params.callbackUrl && params.callbackToken) {
        await this.postCallback(params.callbackUrl, params.callbackToken, payload);
      }
      return;
    }

    // A deterministic pseudo-ID per endpoint keeps dev runs readable.
    const rustdeskId = fakeRustdeskId(execution.endpointId);
    const payload = {
      status: 'ready' as const,
      rustdeskId,
      rustdeskVersion: '1.3.7',
      message: 'RustDesk running',
    };
    execution.stdout = this.behavior.omitStdoutResult
      ? 'installing...\ndone'
      : `installing...\nA1M_RESULT:${JSON.stringify(payload)}`;
    execution.state = 'succeeded';
    execution.exitCode = 0;

    if (!this.behavior.suppressCallback && params.callbackUrl && params.callbackToken) {
      await this.postCallback(params.callbackUrl, params.callbackToken, payload);
    }
  }

  private async postCallback(url: string, token: string, body: unknown): Promise<void> {
    try {
      await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // A dropped callback is a scenario the orchestrator already handles via
      // stdout polling, so swallowing this keeps the fake faithful.
    }
  }
}

interface ScriptParams {
  kind: 'provision' | 'cleanup' | 'unknown';
  callbackUrl: string | null;
  callbackToken: string | null;
  sessionId: string | null;
  mode: string | null;
}

/**
 * Read back the values the script renderer inlined. Deliberately regex-based:
 * it asserts the rendered script really carries what the endpoint needs.
 */
export function parseScriptParams(script: string): ScriptParams {
  const read = (name: string): string | null => {
    const match = new RegExp(`\\$${name}\\s*=\\s*'([^']*)'`).exec(script);
    return match?.[1] ?? null;
  };
  const kind = read('A1MKind');
  return {
    kind: kind === 'provision' || kind === 'cleanup' ? kind : 'unknown',
    callbackUrl: read('A1MCallbackUrl'),
    callbackToken: read('A1MCallbackToken'),
    sessionId: read('A1MSessionId'),
    mode: read('A1MMode'),
  };
}

function fakeRustdeskId(endpointId: string): string {
  let hash = 0;
  for (const char of endpointId) hash = (hash * 31 + char.charCodeAt(0)) % 1_000_000_000;
  return String(100_000_000 + (hash % 900_000_000));
}

function toListRecord(endpoint: FakeEndpoint): Record<string, unknown> {
  return {
    id: endpoint.id,
    name: endpoint.name,
    status: endpoint.status,
    os: endpoint.os,
    last_seen: endpoint.lastSeen ?? new Date(Date.now() - 60_000).toISOString(),
    logged_on_user: endpoint.loggedOnUser ?? null,
  };
}

function toDetailRecord(endpoint: FakeEndpoint): Record<string, unknown> {
  return {
    ...toListRecord(endpoint),
    os_version: endpoint.osVersion ?? null,
    manufacturer: endpoint.manufacturer ?? null,
    model: endpoint.model ?? null,
    serial_number: `SN-${endpoint.id.toUpperCase()}`,
    ip_address: endpoint.ipAddress ?? null,
    cpu: 'Intel(R) Core(TM) i5-10500',
    total_memory_gb: 16,
    pending_updates: endpoint.pendingUpdates ?? 0,
    reboot_required: endpoint.rebootRequired ?? false,
  };
}

function parseFormOrJson(body: unknown): Record<string, string> {
  if (typeof body === 'string') {
    return Object.fromEntries(new URLSearchParams(body));
  }
  if (body && typeof body === 'object') {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  }
  return {};
}
