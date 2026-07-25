import type { EndpointDetail, EndpointSummary } from '@a1m/shared';
import type { Action1Api } from './types.ts';

export interface InventoryOptions {
  api: Action1Api;
  /** How long a list snapshot is reused. Keeps us clear of Action1 rate limits. */
  ttlMs?: number;
  allowAllEndpoints: boolean;
  now?: () => number;
}

export interface EndpointListSnapshot {
  endpoints: EndpointSummary[];
  fetchedAt: string;
  cached: boolean;
}

const DEFAULT_TTL_MS = 60_000;

/**
 * Endpoint inventory with a short cache.
 *
 * Also the single place that decides whether an endpoint may host a session, so
 * the rule can't drift between the list screen and the create-session path.
 */
export class InventoryService {
  private readonly api: Action1Api;
  private readonly ttlMs: number;
  private readonly allowAllEndpoints: boolean;
  private readonly now: () => number;

  private snapshot: { endpoints: EndpointSummary[]; atMs: number } | null = null;
  private inFlight: Promise<EndpointSummary[]> | null = null;

  constructor(options: InventoryOptions) {
    this.api = options.api;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.allowAllEndpoints = options.allowAllEndpoints;
    this.now = options.now ?? (() => Date.now());
  }

  async list(options: { force?: boolean } = {}): Promise<EndpointListSnapshot> {
    const cached = this.snapshot;
    if (!options.force && cached && this.now() - cached.atMs < this.ttlMs) {
      return {
        endpoints: cached.endpoints,
        fetchedAt: new Date(cached.atMs).toISOString(),
        cached: true,
      };
    }

    // Single-flight: several phones refreshing at once make one Action1 call.
    if (!this.inFlight) {
      this.inFlight = this.fetch().finally(() => {
        this.inFlight = null;
      });
    }

    const endpoints = await this.inFlight;
    const atMs = this.snapshot?.atMs ?? this.now();
    return { endpoints, fetchedAt: new Date(atMs).toISOString(), cached: false };
  }

  async get(endpointId: string): Promise<EndpointDetail | null> {
    const [detail, allowlist] = await Promise.all([
      this.api.getEndpoint(endpointId),
      this.api.listAllowlistedEndpointIds(),
    ]);
    if (!detail) return null;
    const decorated = this.decorate(detail, allowlist);
    return { ...detail, ...decorated };
  }

  /** Authoritative check used before creating a session. */
  async assertConnectable(endpointId: string): Promise<{ ok: true; endpoint: EndpointSummary } | { ok: false; reason: string }> {
    const { endpoints } = await this.list();
    const endpoint = endpoints.find((e) => e.id === endpointId);
    if (!endpoint) {
      // The list is up to 60s stale; a brand-new endpoint deserves one retry.
      const fresh = await this.list({ force: true });
      const retried = fresh.endpoints.find((e) => e.id === endpointId);
      if (!retried) return { ok: false, reason: 'Endpoint is not in this Action1 organization.' };
      return retried.connectable
        ? { ok: true, endpoint: retried }
        : { ok: false, reason: retried.notConnectableReason ?? 'Endpoint cannot host a session.' };
    }
    return endpoint.connectable
      ? { ok: true, endpoint }
      : { ok: false, reason: endpoint.notConnectableReason ?? 'Endpoint cannot host a session.' };
  }

  invalidate(): void {
    this.snapshot = null;
  }

  private async fetch(): Promise<EndpointSummary[]> {
    const [raw, allowlist] = await Promise.all([
      this.api.listEndpoints(),
      this.api.listAllowlistedEndpointIds(),
    ]);
    const endpoints = raw
      .map((endpoint) => ({ ...endpoint, ...this.decorate(endpoint, allowlist) }))
      .sort(byNameThenStatus);
    this.snapshot = { endpoints, atMs: this.now() };
    return endpoints;
  }

  /**
   * Three gates, in the order the operator would care about: allowlist, then
   * platform, then reachability.
   */
  private decorate(
    endpoint: EndpointSummary,
    allowlist: Set<string> | null,
  ): Pick<EndpointSummary, 'connectable' | 'notConnectableReason'> {
    if (allowlist && !allowlist.has(endpoint.id)) {
      return {
        connectable: false,
        notConnectableReason: 'Not in the group allowed to host remote sessions.',
      };
    }
    if (!allowlist && !this.allowAllEndpoints) {
      return {
        connectable: false,
        notConnectableReason: 'No endpoint allowlist is configured on the server.',
      };
    }
    if (!isWindows(endpoint.os)) {
      return {
        connectable: false,
        notConnectableReason: 'Remote sessions currently support Windows endpoints only.',
      };
    }
    if (endpoint.status === 'offline') {
      return {
        connectable: false,
        notConnectableReason: 'Offline — the Action1 agent must be checked in to provision a session.',
      };
    }
    return { connectable: true, notConnectableReason: null };
  }
}

/**
 * Endpoints with no reported OS are treated as Windows-eligible: Action1's
 * inventory sometimes lacks the field, and provisioning fails safely and
 * cleanly if the guess is wrong.
 */
function isWindows(os: string | null): boolean {
  if (!os) return true;
  const lowered = os.toLowerCase();
  if (lowered.includes('windows') || lowered.includes('win')) return true;
  return !(lowered.includes('mac') || lowered.includes('darwin') || lowered.includes('linux'));
}

function byNameThenStatus(a: EndpointSummary, b: EndpointSummary): number {
  const rank = (s: EndpointSummary): number => (s.status === 'online' ? 0 : s.status === 'unknown' ? 1 : 2);
  const byRank = rank(a) - rank(b);
  if (byRank !== 0) return byRank;
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
}
