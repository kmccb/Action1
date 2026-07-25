import type { EndpointDetail, EndpointSummary } from '@a1m/shared';

export interface ScriptRunRequest {
  endpointId: string;
  /** Shown in the Action1 console so sessions are traceable from their side. */
  name: string;
  /** Fully rendered script text. Parameters are inlined by the caller. */
  body: string;
  language: 'powershell' | 'cmd' | 'bash';
}

export interface ScriptRunHandle {
  executionId: string;
}

export type ScriptExecutionState = 'pending' | 'running' | 'succeeded' | 'failed' | 'unknown';

export interface ScriptExecutionResult {
  executionId: string;
  state: ScriptExecutionState;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/**
 * The surface the orchestrator depends on. Both the HTTP client and the fake
 * implement it, so nothing above this line knows which one it is talking to.
 */
export interface Action1Api {
  listEndpoints(): Promise<EndpointSummary[]>;
  getEndpoint(endpointId: string): Promise<EndpointDetail | null>;
  /** Endpoint ids in the allowlist group, or null when no group is configured. */
  listAllowlistedEndpointIds(): Promise<Set<string> | null>;
  runScript(request: ScriptRunRequest): Promise<ScriptRunHandle>;
  getScriptExecution(executionId: string): Promise<ScriptExecutionResult>;
  rebootEndpoint(endpointId: string): Promise<ScriptRunHandle>;
  refreshInventory(endpointId: string): Promise<ScriptRunHandle>;
}

export class Action1Error extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'Action1Error';
  }

  /** Retrying the same request may succeed. */
  get retryable(): boolean {
    if (this.status === undefined) return true; // network/timeout
    if (this.status === 429) return true;
    return this.status >= 500;
  }
}
