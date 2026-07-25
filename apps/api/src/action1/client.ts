import type { EndpointDetail, EndpointSummary } from '@a1m/shared';
import { Action1Http, type HttpClientOptions } from './http.ts';
import { action1Paths } from './paths.ts';
import {
  asRecordArray,
  endpointIdOf,
  isRecord,
  normalizeDetail,
  normalizeSummary,
  pickString,
  type RawRecord,
} from './normalize.ts';
import {
  Action1Error,
  type Action1Api,
  type ScriptExecutionResult,
  type ScriptExecutionState,
  type ScriptRunHandle,
  type ScriptRunRequest,
} from './types.ts';

export interface Action1ClientOptions extends Omit<HttpClientOptions, 'baseUrl'> {
  baseUrl: string;
  orgId: string;
  allowlistGroupId?: string | undefined;
}

/**
 * Action1 REST client, scoped to what this app needs.
 *
 * Read paths are corroborated; the write paths (run script, reboot, refresh) are
 * inferred — see `paths.ts`. Response shapes go through `normalize.ts` so field
 * naming differences stay contained.
 */
export class Action1Client implements Action1Api {
  private readonly http: Action1Http;
  private readonly orgId: string;
  private readonly allowlistGroupId: string | undefined;

  constructor(options: Action1ClientOptions) {
    this.http = new Action1Http(options);
    this.orgId = options.orgId;
    this.allowlistGroupId = options.allowlistGroupId;
  }

  async listEndpoints(): Promise<EndpointSummary[]> {
    const payload = await this.http.request<unknown>(action1Paths.managedEndpoints(this.orgId));
    return asRecordArray(payload)
      .map(normalizeSummary)
      .filter((e): e is EndpointSummary => e !== null);
  }

  async getEndpoint(endpointId: string): Promise<EndpointDetail | null> {
    let payload: unknown;
    try {
      payload = await this.http.request<unknown>(action1Paths.managedEndpoint(this.orgId, endpointId));
    } catch (error) {
      if (error instanceof Action1Error && error.status === 404) return null;
      throw error;
    }

    // The detail endpoint may wrap the record, or return it bare.
    const record = unwrapRecord(payload);
    if (!record) return null;

    const summary = normalizeSummary(record);
    if (!summary) return null;
    return normalizeDetail(record, summary);
  }

  async listAllowlistedEndpointIds(): Promise<Set<string> | null> {
    if (!this.allowlistGroupId) return null;
    const payload = await this.http.request<unknown>(
      action1Paths.endpointGroupContents(this.orgId, this.allowlistGroupId),
    );
    const ids = new Set<string>();
    for (const record of asRecordArray(payload)) {
      const id = endpointIdOf(record);
      if (id) ids.add(id);
    }
    return ids;
  }

  async runScript(request: ScriptRunRequest): Promise<ScriptRunHandle> {
    const payload = await this.http.request<unknown>(action1Paths.runScript(this.orgId), {
      method: 'POST',
      body: {
        name: request.name,
        endpoints: [request.endpointId],
        action: {
          type: 'run_script',
          language: request.language,
          script: request.body,
        },
      },
    });
    return { executionId: extractExecutionId(payload, request.name) };
  }

  async getScriptExecution(executionId: string): Promise<ScriptExecutionResult> {
    const payload = await this.http.request<unknown>(
      action1Paths.scriptExecution(this.orgId, executionId),
    );
    const record = unwrapRecord(payload) ?? {};
    return {
      executionId,
      state: normalizeExecutionState(record),
      exitCode: normalizeExitCode(record),
      stdout: collectOutput(record, ['stdout', 'output', 'result', 'script_output', 'text']),
      stderr: collectOutput(record, ['stderr', 'error_output', 'errors']),
    };
  }

  async rebootEndpoint(endpointId: string): Promise<ScriptRunHandle> {
    const payload = await this.http.request<unknown>(
      action1Paths.rebootEndpoint(this.orgId, endpointId),
      { method: 'POST', body: {} },
    );
    return { executionId: extractExecutionId(payload, 'reboot') };
  }

  async refreshInventory(endpointId: string): Promise<ScriptRunHandle> {
    const payload = await this.http.request<unknown>(
      action1Paths.refreshInventory(this.orgId, endpointId),
      { method: 'POST', body: {} },
    );
    return { executionId: extractExecutionId(payload, 'refresh_inventory') };
  }
}

function unwrapRecord(payload: unknown): RawRecord | null {
  if (!isRecord(payload)) return null;
  for (const key of ['data', 'item', 'endpoint', 'result']) {
    const nested = payload[key];
    if (isRecord(nested)) return nested;
  }
  return payload;
}

/**
 * Executions are identified inconsistently across Action1 responses. If none of
 * the candidates is present we fail loudly: without an id we cannot poll for the
 * script's output, which is the fallback path when the endpoint callback is lost.
 */
function extractExecutionId(payload: unknown, label: string): string {
  const record = unwrapRecord(payload);
  const id = record
    ? pickString(record, 'id', 'execution_id', 'instruction_id', 'task_id', 'automation_id', 'job_id')
    : null;
  if (!id) {
    throw new Action1Error(
      `Action1 accepted "${label}" but returned no execution id; cannot track the run`,
      undefined,
      payload,
    );
  }
  return id;
}

function normalizeExecutionState(record: RawRecord): ScriptExecutionState {
  const raw = pickString(record, 'status', 'state', 'execution_status')?.toLowerCase();
  if (!raw) return 'unknown';
  if (['pending', 'queued', 'scheduled', 'new', 'waiting'].some((s) => raw.includes(s))) return 'pending';
  if (['running', 'in_progress', 'inprogress', 'executing', 'started'].some((s) => raw.includes(s)))
    return 'running';
  if (['success', 'succeeded', 'completed', 'complete', 'finished', 'ok'].some((s) => raw.includes(s)))
    return 'succeeded';
  if (['fail', 'error', 'timeout', 'cancel', 'abort'].some((s) => raw.includes(s))) return 'failed';
  return 'unknown';
}

function normalizeExitCode(record: RawRecord): number | null {
  for (const key of ['exit_code', 'exitcode', 'return_code', 'code']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value);
    }
  }
  return null;
}

/**
 * Output may arrive as a string, or split per-endpoint in a nested array. Join
 * whatever we find so the caller can scan it for the `A1M_RESULT:` marker.
 */
function collectOutput(record: RawRecord, keys: string[]): string {
  const parts: string[] = [];

  const visit = (value: unknown, depth: number): void => {
    if (depth > 4) return;
    if (typeof value === 'string') {
      if (value.trim() !== '') parts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (isRecord(value)) {
      for (const key of keys) {
        if (key in value) visit(value[key], depth + 1);
      }
      // Per-endpoint result containers.
      for (const key of ['results', 'endpoints', 'items', 'data']) {
        if (key in value) visit(value[key], depth + 1);
      }
    }
  };

  visit(record, 0);
  return parts.join('\n');
}
