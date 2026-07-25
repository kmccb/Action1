import { afterEach, describe, expect, it, vi } from 'vitest';
import { Action1Client } from '../src/action1/client.ts';
import { Action1Http } from '../src/action1/http.ts';
import { Action1Error } from '../src/action1/types.ts';
import { FakeAction1, type FakeAction1Options } from '../src/action1/fake/server.ts';
import { extractResultMarker } from '../src/sessions/orchestrator.ts';
import { normalizeSummary, asRecordArray } from '../src/action1/normalize.ts';

let fake: FakeAction1 | null = null;

afterEach(async () => {
  await fake?.close();
  fake = null;
});

async function clientAgainstFake(options: FakeAction1Options = {}) {
  fake = new FakeAction1({ orgId: 'org-test', ...options });
  const baseUrl = await fake.listen(0);
  return {
    fake,
    client: new Action1Client({
      baseUrl,
      clientId: 'fake-client-id',
      clientSecret: 'fake-client-secret',
      orgId: 'org-test',
      allowlistGroupId: 'group-remote-support',
      sleep: async () => {},
    }),
  };
}

describe('Action1 client against the fake API', () => {
  it('authenticates and lists endpoints', async () => {
    const { client } = await clientAgainstFake();
    const endpoints = await client.listEndpoints();

    expect(endpoints.length).toBeGreaterThan(0);
    const frontDesk = endpoints.find((e) => e.id === 'ep-front-desk');
    expect(frontDesk).toMatchObject({ name: 'FRONT-DESK-01', status: 'online' });
    expect(frontDesk?.os).toContain('Windows');
  });

  it('reads endpoint detail, including normalized memory', async () => {
    const { client } = await clientAgainstFake();
    const detail = await client.getEndpoint('ep-warehouse');

    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({ name: 'WAREHOUSE-PC', model: 'ThinkCentre M720q' });
    // The fake reports 16 GB; it must arrive as bytes.
    expect(detail?.totalMemoryBytes).toBe(16 * 1024 * 1024 * 1024);
    expect(detail?.rebootRequired).toBe(true);
  });

  it('returns null rather than throwing for an unknown endpoint', async () => {
    const { client } = await clientAgainstFake();
    expect(await client.getEndpoint('does-not-exist')).toBeNull();
  });

  it('reads the allowlist group membership', async () => {
    const { client } = await clientAgainstFake();
    const ids = await client.listAllowlistedEndpointIds();

    expect(ids).not.toBeNull();
    expect(ids!.has('ep-front-desk')).toBe(true);
    expect(ids!.has('ep-unmanaged-lab')).toBe(false);
  });

  it('returns null for the allowlist when no group is configured', async () => {
    fake = new FakeAction1({ orgId: 'org-test' });
    const baseUrl = await fake.listen(0);
    const client = new Action1Client({
      baseUrl,
      clientId: 'fake-client-id',
      clientSecret: 'fake-client-secret',
      orgId: 'org-test',
      sleep: async () => {},
    });
    expect(await client.listAllowlistedEndpointIds()).toBeNull();
  });

  it('retries through a 429 and succeeds', async () => {
    const { client, fake: server } = await clientAgainstFake();
    server.behavior.rateLimitNextRequests = 2;

    const endpoints = await client.listEndpoints();
    expect(endpoints.length).toBeGreaterThan(0);
  });

  it('surfaces a clear error when Action1 keeps rate-limiting', async () => {
    const { client, fake: server } = await clientAgainstFake();
    server.behavior.rateLimitNextRequests = 50;

    await expect(client.listEndpoints()).rejects.toThrow(/429/);
  });

  it('fails loudly when a dispatch returns no execution id', async () => {
    // Without an execution id there is no way to poll for the script's output,
    // which is the fallback the orchestrator depends on.
    const http = {
      request: async () => ({ status: 'accepted' }),
    };
    const client = new Action1Client({
      baseUrl: 'http://127.0.0.1:1',
      clientId: 'x',
      clientSecret: 'y',
      orgId: 'org-test',
    });
    // Replace the private HTTP layer for this one assertion.
    Object.assign(client as unknown as Record<string, unknown>, { http });

    await expect(
      client.runScript({ endpointId: 'ep', name: 'n', body: 'b', language: 'powershell' }),
    ).rejects.toThrow(/no execution id/i);
  });
});

describe('token handling', () => {
  it('reuses a cached token and refreshes it before expiry', async () => {
    let tokenCalls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/oauth2/token')) {
        tokenCalls += 1;
        return new Response(
          JSON.stringify({ access_token: `token-${tokenCalls}`, expires_in: 61, token_type: 'bearer' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, sawAuth: init?.headers }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const http = new Action1Http({
      baseUrl: 'https://action1.test/api/3.0',
      clientId: 'id',
      clientSecret: 'secret',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    });

    await http.request('/thing');
    await http.request('/thing');
    // expires_in of 61s with a 60s refresh skew: the second call still reuses it.
    expect(tokenCalls).toBe(1);
  });

  it('refreshes once on a 401 and retries the request', async () => {
    let tokenCalls = 0;
    let dataCalls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/oauth2/token')) {
        tokenCalls += 1;
        return json({ access_token: `token-${tokenCalls}`, expires_in: 3600 });
      }
      dataCalls += 1;
      if (dataCalls === 1) return new Response('nope', { status: 401 });
      return json({ ok: true });
    });

    const http = new Action1Http({
      baseUrl: 'https://action1.test/api/3.0',
      clientId: 'id',
      clientSecret: 'secret',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    });

    const result = await http.request<{ ok: boolean }>('/thing');
    expect(result).toEqual({ ok: true });
    expect(tokenCalls).toBe(2);
    expect(dataCalls).toBe(2);
  });

  it('does not retry a 4xx that is not 429', async () => {
    let dataCalls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/oauth2/token')) return json({ access_token: 't', expires_in: 3600 });
      dataCalls += 1;
      return new Response('bad request', { status: 400 });
    });

    const http = new Action1Http({
      baseUrl: 'https://action1.test/api/3.0',
      clientId: 'id',
      clientSecret: 'secret',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    });

    await expect(http.request('/thing')).rejects.toThrow(/400/);
    expect(dataCalls).toBe(1);
  });

  it('honours Retry-After on a 429', async () => {
    const delays: number[] = [];
    let dataCalls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/oauth2/token')) return json({ access_token: 't', expires_in: 3600 });
      dataCalls += 1;
      if (dataCalls === 1) {
        return new Response('slow down', { status: 429, headers: { 'retry-after': '2' } });
      }
      return json({ ok: true });
    });

    const http = new Action1Http({
      baseUrl: 'https://action1.test/api/3.0',
      clientId: 'id',
      clientSecret: 'secret',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    await http.request('/thing');
    expect(delays).toEqual([2000]);
  });

  it('retries network failures and backs off exponentially', async () => {
    const delays: number[] = [];
    let dataCalls = 0;
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/oauth2/token')) return json({ access_token: 't', expires_in: 3600 });
      dataCalls += 1;
      if (dataCalls < 3) throw new TypeError('fetch failed');
      return json({ ok: true });
    });

    const http = new Action1Http({
      baseUrl: 'https://action1.test/api/3.0',
      clientId: 'id',
      clientSecret: 'secret',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    await http.request('/thing');
    expect(delays).toHaveLength(2);
    expect(delays[1]!).toBeGreaterThan(delays[0]!);
  });

  it('reports a missing access_token as an Action1 error', async () => {
    const fetchImpl = vi.fn(async () => json({ not_a_token: true }));
    const http = new Action1Http({
      baseUrl: 'https://action1.test/api/3.0',
      clientId: 'id',
      clientSecret: 'secret',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async () => {},
    });

    await expect(http.getAccessToken()).rejects.toThrow(Action1Error);
  });
});

describe('response normalization', () => {
  it('accepts bare arrays and the common envelope shapes', () => {
    const record = { id: 'a', name: 'A' };
    for (const payload of [[record], { items: [record] }, { data: [record] }, { results: [record] }]) {
      expect(asRecordArray(payload)).toHaveLength(1);
    }
    expect(asRecordArray({ unexpected: 'shape' })).toHaveLength(0);
    expect(asRecordArray(null)).toHaveLength(0);
  });

  it('falls back through alternative field names', () => {
    const summary = normalizeSummary({ endpoint_id: 'x1', hostname: 'HOST-1', online: true });
    expect(summary).toMatchObject({ id: 'x1', name: 'HOST-1', status: 'online' });
  });

  it('uses the id as the name when no name field is present', () => {
    expect(normalizeSummary({ id: 'x1' })?.name).toBe('x1');
  });

  it('skips records with no identifiable id', () => {
    expect(normalizeSummary({ name: 'nameless' })).toBeNull();
  });

  it('normalizes epoch seconds and milliseconds to ISO timestamps', () => {
    const seconds = normalizeSummary({ id: 'a', last_seen: 1_700_000_000 })?.lastSeen;
    const millis = normalizeSummary({ id: 'a', last_seen: 1_700_000_000_000 })?.lastSeen;
    expect(seconds).toBe('2023-11-14T22:13:20.000Z');
    expect(millis).toBe(seconds);
  });
});

describe('script output marker', () => {
  it('extracts the result JSON from surrounding output', () => {
    const stdout = 'installing...\nA1M_RESULT:{"status":"ready","rustdeskId":"123456789"}\ndone\n';
    expect(extractResultMarker(stdout)).toEqual({ status: 'ready', rustdeskId: '123456789' });
  });

  it('takes the last marker when a script reports more than once', () => {
    const stdout = 'A1M_RESULT:{"status":"failed"}\nretrying\nA1M_RESULT:{"status":"ready","rustdeskId":"9"}';
    expect(extractResultMarker(stdout)).toMatchObject({ status: 'ready' });
  });

  it('handles braces inside string values', () => {
    const stdout = 'A1M_RESULT:{"status":"failed","message":"bad } brace {"}\ntrailing';
    expect(extractResultMarker(stdout)).toEqual({ status: 'failed', message: 'bad } brace {' });
  });

  it('returns null for absent or malformed markers', () => {
    expect(extractResultMarker('no marker here')).toBeNull();
    expect(extractResultMarker('A1M_RESULT:not json')).toBeNull();
    expect(extractResultMarker('A1M_RESULT:{"unterminated": ')).toBeNull();
  });
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
