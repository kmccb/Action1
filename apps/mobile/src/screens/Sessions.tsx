import type { Session } from '@a1m/shared';
import { useSessions } from '../api/hooks.ts';
import { ErrorBanner, Spinner, TopBar } from '../components/Chrome.tsx';
import { relativeTime, timeUntil } from '../format.ts';
import { ApiRequestError } from '../api/client.ts';

export function Sessions({ onOpen }: { onOpen: (sessionId: string) => void }) {
  const sessions = useSessions();
  const list = sessions.data?.sessions ?? [];

  return (
    <>
      <TopBar title="Sessions" />
      <div className="content">
        {sessions.isLoading ? <Spinner label="Loading sessions…" /> : null}

        {sessions.error ? (
          <ErrorBanner
            message={
              sessions.error instanceof ApiRequestError
                ? sessions.error.message
                : 'Could not load sessions.'
            }
            onRetry={() => void sessions.refetch()}
          />
        ) : null}

        {sessions.data && list.length === 0 ? (
          <div className="notice">
            <strong>No open sessions.</strong> Nothing is installed on any of your endpoints right now.
          </div>
        ) : null}

        <div className="list">
          {list.map((session) => (
            <SessionRow key={session.id} session={session} onOpen={() => onOpen(session.id)} />
          ))}
        </div>

        {list.length > 0 ? (
          <p className="muted small" style={{ marginTop: 16 }}>
            An open session means the remote-access component is installed on that endpoint. Ending a
            session removes it.
          </p>
        ) : null}
      </div>
    </>
  );
}

function SessionRow({ session, onOpen }: { session: Session; onOpen: () => void }) {
  return (
    <button type="button" className="row" onClick={onOpen}>
      <span className="row__body">
        <span className="row__title">{session.endpointName}</span>
        <span className="row__sub">{describe(session)}</span>
      </span>
      <StatePill session={session} />
      <span className="row__chevron" aria-hidden="true">
        ›
      </span>
    </button>
  );
}

function StatePill({ session }: { session: Session }) {
  if (session.cleanupStatus === 'failed') return <span className="pill pill--danger">Check</span>;
  switch (session.state) {
    case 'created':
    case 'provisioning':
      return <span className="pill pill--warn">Setting up</span>;
    case 'ready':
      return <span className="pill pill--ok">Ready</span>;
    case 'active':
      return <span className="pill pill--ok">Connected</span>;
    case 'closing':
      return <span className="pill">Cleaning up</span>;
    case 'failed':
      return <span className="pill pill--danger">Failed</span>;
    case 'closed':
      return <span className="pill">Ended</span>;
  }
}

function describe(session: Session): string {
  const mode = session.mode === 'attended' ? 'attended' : 'unattended';
  switch (session.state) {
    case 'created':
    case 'provisioning':
      return `${mode} · started ${relativeTime(session.createdAt)}`;
    case 'ready':
    case 'active':
      return `${mode} · ${timeUntil(session.expiresAt)}`;
    case 'closing':
      return `${mode} · removing RustDesk`;
    case 'failed':
      return session.message ?? `${mode} · failed`;
    case 'closed':
      return session.cleanupStatus === 'failed'
        ? 'ended · cleanup not confirmed'
        : `ended ${relativeTime(session.closedAt)}`;
  }
}
