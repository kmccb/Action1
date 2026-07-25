import { useMutation, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import type {
  CreateSessionRequest,
  EndpointDetailResponse,
  EndpointListResponse,
  MeResponse,
  QuickActionRequest,
  ScriptListResponse,
  Session,
  SessionListResponse,
} from '@a1m/shared';
import { api, ApiRequestError } from './client.ts';

export const queryKeys = {
  me: ['me'] as const,
  endpoints: ['endpoints'] as const,
  endpoint: (id: string) => ['endpoint', id] as const,
  sessions: ['sessions'] as const,
  session: (id: string) => ['session', id] as const,
  scripts: ['scripts'] as const,
};

export function useMe(): UseQueryResult<MeResponse | null> {
  return useQuery({
    queryKey: queryKeys.me,
    queryFn: async () => {
      try {
        return await api.me();
      } catch (error) {
        // Not signed in is an expected state, not an error to surface.
        if (error instanceof ApiRequestError && error.isUnauthorized) return null;
        throw error;
      }
    },
    retry: false,
    staleTime: 60_000,
  });
}

export function useEndpoints(): UseQueryResult<EndpointListResponse> {
  return useQuery({
    queryKey: queryKeys.endpoints,
    queryFn: () => api.listEndpoints(),
    // The server caches Action1 inventory for 60s; matching that here avoids
    // pointless round trips without ever showing something older than the server.
    refetchInterval: 60_000,
  });
}

export function useEndpoint(id: string): UseQueryResult<EndpointDetailResponse> {
  return useQuery({
    queryKey: queryKeys.endpoint(id),
    queryFn: () => api.getEndpoint(id),
  });
}

export function useScripts(): UseQueryResult<ScriptListResponse> {
  return useQuery({
    queryKey: queryKeys.scripts,
    queryFn: () => api.listScripts(),
    staleTime: Infinity,
  });
}

export function useSessions(): UseQueryResult<SessionListResponse> {
  return useQuery({
    queryKey: queryKeys.sessions,
    queryFn: () => api.listSessions(),
    refetchInterval: 15_000,
  });
}

/**
 * A single session, polled fast while it is still settling.
 *
 * Provisioning takes 30-120s and the operator is staring at the screen for all of
 * it, so this polls every 2s until the session reaches a state that will not
 * change on its own.
 */
export function useSession(id: string): UseQueryResult<{ session: Session }> {
  return useQuery({
    queryKey: queryKeys.session(id),
    queryFn: () => api.getSession(id),
    refetchInterval: (query) => {
      const state = query.state.data?.session.state;
      if (!state) return 2000;
      return state === 'closed' ? false : state === 'ready' || state === 'active' ? 10_000 : 2000;
    },
  });
}

export function useLogin() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: api.login,
    onSuccess: (data) => {
      client.setQueryData(queryKeys.me, data);
      void client.invalidateQueries({ queryKey: queryKeys.endpoints });
    },
  });
}

export function useLogout() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: api.logout,
    onSuccess: () => {
      client.setQueryData(queryKeys.me, null);
      client.clear();
    },
  });
}

export function useCreateSession() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateSessionRequest) => api.createSession(body),
    onSuccess: ({ session }) => {
      client.setQueryData(queryKeys.session(session.id), { session });
      void client.invalidateQueries({ queryKey: queryKeys.sessions });
      void client.invalidateQueries({ queryKey: queryKeys.endpoint(session.endpointId) });
    },
  });
}

export function useEndSession() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.endSession(id),
    onSuccess: ({ session }) => {
      client.setQueryData(queryKeys.session(session.id), { session });
      void client.invalidateQueries({ queryKey: queryKeys.sessions });
      void client.invalidateQueries({ queryKey: queryKeys.endpoint(session.endpointId) });
    },
  });
}

export function useMarkConnected() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.markConnected(id),
    onSuccess: ({ session }) => client.setQueryData(queryKeys.session(session.id), { session }),
  });
}

export function useQuickAction(endpointId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: QuickActionRequest) => api.runQuickAction(endpointId, body),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.endpoint(endpointId) });
    },
  });
}

export function useRefreshEndpoints() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.listEndpoints({ refresh: true }),
    onSuccess: (data: EndpointListResponse) => client.setQueryData(queryKeys.endpoints, data),
  });
}

export function useSessionListState(): { open: Session[]; needsAttention: Session[] } {
  const { data } = useSessions();
  const sessions = data?.sessions ?? [];
  return {
    open: sessions,
    // Anything the operator should look at: a session still holding an endpoint,
    // or one that closed without a confirmed teardown.
    needsAttention: sessions.filter(
      (session) => session.state === 'failed' || session.cleanupStatus === 'failed',
    ),
  };
}
