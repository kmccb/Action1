import { useMemo, useState } from 'react';
import type { EndpointSummary } from '@a1m/shared';
import { useEndpoints, useLogout, useRefreshEndpoints, useSessions } from '../api/hooks.ts';
import { ErrorBanner, Spinner, StatusDot, TopBar } from '../components/Chrome.tsx';
import { relativeTime } from '../format.ts';
import { ApiRequestError } from '../api/client.ts';

export function Endpoints({ onOpen }: { onOpen: (endpointId: string) => void }) {
  const endpoints = useEndpoints();
  const refresh = useRefreshEndpoints();
  const logout = useLogout();
  const sessions = useSessions();
  const [query, setQuery] = useState('');

  const openByEndpoint = useMemo(() => {
    const map = new Map<string, number>();
    for (const session of sessions.data?.sessions ?? []) {
      map.set(session.endpointId, (map.get(session.endpointId) ?? 0) + 1);
    }
    return map;
  }, [sessions.data]);

  const filtered = useMemo(() => {
    const list = endpoints.data?.endpoints ?? [];
    const needle = query.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((endpoint) =>
      [endpoint.name, endpoint.os, endpoint.loggedOnUser]
        .filter(Boolean)
        .some((field) => field!.toLowerCase().includes(needle)),
    );
  }, [endpoints.data, query]);

  return (
    <>
      <TopBar
        title="Endpoints"
        action={
          <button
            type="button"
            className="btn btn--quiet"
            style={{ width: 'auto', minHeight: 44 }}
            onClick={() => refresh.mutate()}
            disabled={refresh.isPending}
          >
            {refresh.isPending ? <span className="spinner" aria-hidden="true" /> : 'Refresh'}
          </button>
        }
      />

      <div className="content">
        <div className="search">
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search by name, OS, or user"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-label="Search endpoints"
          />
        </div>

        {endpoints.isLoading ? <Spinner label="Loading endpoints…" /> : null}

        {endpoints.error ? (
          <ErrorBanner
            message={
              endpoints.error instanceof ApiRequestError
                ? endpoints.error.message
                : 'Could not load endpoints.'
            }
            onRetry={() => void endpoints.refetch()}
          />
        ) : null}

        {endpoints.data && filtered.length === 0 ? (
          <p className="muted center" style={{ padding: '32px 0' }}>
            {query ? `No endpoint matches “${query}”.` : 'No endpoints in this Action1 organization.'}
          </p>
        ) : null}

        <div className="list">
          {filtered.map((endpoint) => (
            <EndpointRow
              key={endpoint.id}
              endpoint={endpoint}
              openSessions={openByEndpoint.get(endpoint.id) ?? 0}
              onOpen={() => onOpen(endpoint.id)}
            />
          ))}
        </div>

        {endpoints.data ? (
          <p className="muted small center" style={{ marginTop: 18 }}>
            Inventory from Action1, {relativeTime(endpoints.data.fetchedAt)}.
          </p>
        ) : null}

        <button
          type="button"
          className="btn btn--quiet"
          style={{ marginTop: 8 }}
          onClick={() => logout.mutate()}
        >
          Sign out
        </button>
      </div>
    </>
  );
}

function EndpointRow({
  endpoint,
  openSessions,
  onOpen,
}: {
  endpoint: EndpointSummary;
  openSessions: number;
  onOpen: () => void;
}) {
  const subtitle = [
    endpoint.status === 'online' ? 'Online' : `Last seen ${relativeTime(endpoint.lastSeen)}`,
    endpoint.loggedOnUser,
    endpoint.os,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <button type="button" className="row" onClick={onOpen}>
      <StatusDot status={endpoint.status} />
      <span className="row__body">
        <span className="row__title">{endpoint.name}</span>
        <span className="row__sub">{subtitle}</span>
      </span>
      {openSessions > 0 ? <span className="pill pill--ok">Session</span> : null}
      <span className="row__chevron" aria-hidden="true">
        ›
      </span>
    </button>
  );
}
