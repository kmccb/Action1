import type {
  CreateSessionRequest,
  EndpointDetailResponse,
  EndpointListResponse,
  MeResponse,
  QuickActionRequest,
  QuickActionResponse,
  ScriptListResponse,
  SessionListResponse,
  SessionResponse,
  LoginRequest,
} from '@a1m/shared';

/** Thrown for any non-2xx response, carrying the server's operator-facing text. */
export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      // The session cookie is HttpOnly, so it has to ride along on every call.
      credentials: 'same-origin',
      headers: init.body ? { 'content-type': 'application/json' } : undefined,
      ...init,
    });
  } catch {
    throw new ApiRequestError(
      'Could not reach the server. Check your connection.',
      0,
      'network_error',
    );
  }

  if (response.status === 204) return undefined as T;

  const text = await response.text();
  const payload: unknown = text ? safeJsonParse(text) : {};

  if (!response.ok) {
    const error = (payload as { error?: { code?: string; message?: string } }).error;
    throw new ApiRequestError(
      error?.message ?? `Request failed (${response.status}).`,
      response.status,
      error?.code ?? 'unknown',
    );
  }

  return payload as T;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return {};
  }
}

export const api = {
  me: () => request<MeResponse>('/api/auth/me'),

  login: (body: LoginRequest) =>
    request<MeResponse>('/api/auth/login', { method: 'POST', body: JSON.stringify(body) }),

  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  listEndpoints: (options: { refresh?: boolean } = {}) =>
    request<EndpointListResponse>(`/api/endpoints${options.refresh ? '?refresh=true' : ''}`),

  getEndpoint: (id: string) => request<EndpointDetailResponse>(`/api/endpoints/${encodeURIComponent(id)}`),

  listScripts: () => request<ScriptListResponse>('/api/scripts'),

  runQuickAction: (endpointId: string, body: QuickActionRequest) =>
    request<QuickActionResponse>(`/api/endpoints/${encodeURIComponent(endpointId)}/actions`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listSessions: () => request<SessionListResponse>('/api/sessions'),

  getSession: (id: string) => request<SessionResponse>(`/api/sessions/${encodeURIComponent(id)}`),

  createSession: (body: CreateSessionRequest) =>
    request<SessionResponse>('/api/sessions', { method: 'POST', body: JSON.stringify(body) }),

  markConnected: (id: string) =>
    request<SessionResponse>(`/api/sessions/${encodeURIComponent(id)}/connect`, { method: 'POST' }),

  endSession: (id: string) =>
    request<SessionResponse>(`/api/sessions/${encodeURIComponent(id)}/end`, { method: 'POST' }),
};
