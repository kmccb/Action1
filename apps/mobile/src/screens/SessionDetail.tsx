import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ProvisioningStep, Session } from '@a1m/shared';
import { queryKeys, useEndSession, useMarkConnected, useSession } from '../api/hooks.ts';
import { ErrorBanner, Spinner, TopBar } from '../components/Chrome.tsx';
import { timeUntil } from '../format.ts';
import { ApiRequestError } from '../api/client.ts';

const STEPS: Array<{ key: ProvisioningStep; label: string }> = [
  { key: 'queued', label: 'Queued with Action1' },
  { key: 'dispatched', label: 'Waiting for the endpoint to check in' },
  { key: 'agent_picked_up', label: 'Endpoint picked up the job' },
  { key: 'installing', label: 'Setting up the remote session' },
  { key: 'ready', label: 'Ready to connect' },
];

export function SessionDetail({
  sessionId,
  onBack,
}: {
  sessionId: string;
  onBack: () => void;
}) {
  const query = useSession(sessionId);
  const session = query.data?.session;

  return (
    <>
      <TopBar title={session?.endpointName ?? 'Session'} onBack={onBack} />
      <div className="content content--with-dock">
        {query.isLoading ? <Spinner label="Loading session…" /> : null}

        {query.error ? (
          <ErrorBanner
            message={
              query.error instanceof ApiRequestError ? query.error.message : 'Could not load the session.'
            }
            onRetry={() => void query.refetch()}
          />
        ) : null}

        {session ? <SessionBody session={session} onBack={onBack} /> : null}
      </div>
    </>
  );
}

function SessionBody({ session, onBack }: { session: Session; onBack: () => void }) {
  const endSession = useEndSession();
  const markConnected = useMarkConnected();
  const client = useQueryClient();
  const [confirmEnd, setConfirmEnd] = useState(false);

  const connectable = session.state === 'ready' || session.state === 'active';
  const settling = session.state === 'created' || session.state === 'provisioning';

  // This screen polls the session directly, so it learns about a state change
  // before the sessions list does. Push that through so the tab badge and the
  // endpoint's Connect button stop showing a session that is over.
  useEffect(() => {
    void client.invalidateQueries({ queryKey: queryKeys.sessions });
    void client.invalidateQueries({ queryKey: queryKeys.endpoint(session.endpointId) });
  }, [client, session.state, session.endpointId]);

  return (
    <>
      {settling ? <Provisioning session={session} /> : null}
      {connectable ? <ReadyToConnect session={session} /> : null}
      {session.state === 'failed' ? <FailedNotice session={session} /> : null}
      {session.state === 'closing' ? (
        <div className="card">
          <h2 className="card__title">Cleaning up</h2>
          <p style={{ margin: 0 }}>
            Removing the remote-access component from {session.endpointName}. This finishes on its own —
            you can leave this screen.
          </p>
        </div>
      ) : null}
      {session.state === 'closed' ? <ClosedNotice session={session} /> : null}

      <div className="card" style={{ marginTop: 12 }}>
        <h2 className="card__title">Session</h2>
        <dl className="kv">
          <dt>Endpoint</dt>
          <dd>{session.endpointName}</dd>
          <dt>Mode</dt>
          <dd>{session.mode === 'attended' ? 'Attended (they accept)' : 'Unattended (password)'}</dd>
          <dt>Started</dt>
          <dd>{new Date(session.createdAt).toLocaleString()}</dd>
          {session.state !== 'closed' ? (
            <>
              <dt>Expires</dt>
              <dd>{timeUntil(session.expiresAt)}</dd>
            </>
          ) : null}
          {session.rustdeskId ? (
            <>
              <dt>RustDesk ID</dt>
              <dd>{session.rustdeskId}</dd>
            </>
          ) : null}
        </dl>
      </div>

      {endSession.error ? (
        <div style={{ marginTop: 12 }}>
          <ErrorBanner
            message={
              endSession.error instanceof ApiRequestError
                ? endSession.error.message
                : 'Could not end the session.'
            }
          />
        </div>
      ) : null}

      <div className="dock">
        {connectable ? (
          <a
            className="btn btn--primary"
            href={session.deepLink ?? '#'}
            onClick={() => markConnected.mutate(session.id)}
          >
            Open in RustDesk
          </a>
        ) : null}

        {session.state === 'closed' ? (
          <button type="button" className="btn" onClick={onBack}>
            Done
          </button>
        ) : (
          <>
            <button
              type="button"
              className={confirmEnd ? 'btn btn--danger' : 'btn'}
              disabled={endSession.isPending}
              onClick={() => {
                if (!confirmEnd) {
                  setConfirmEnd(true);
                  return;
                }
                endSession.mutate(session.id);
                setConfirmEnd(false);
              }}
            >
              {endSession.isPending ? <span className="spinner" aria-hidden="true" /> : null}
              {confirmEnd
                ? 'Tap again to end and clean up'
                : settling
                  ? 'Cancel and clean up'
                  : 'End session and clean up'}
            </button>
            {confirmEnd ? (
              <button type="button" className="btn btn--quiet" onClick={() => setConfirmEnd(false)}>
                Keep the session
              </button>
            ) : null}
          </>
        )}
      </div>
    </>
  );
}

function Provisioning({ session }: { session: Session }) {
  const elapsed = useElapsedSeconds(session.createdAt);
  const currentIndex = Math.max(
    0,
    STEPS.findIndex((step) => step.key === session.step),
  );

  return (
    <div className="card">
      <h2 className="card__title">Setting up</h2>
      <p style={{ marginTop: 0 }}>
        This usually takes 30 to 120 seconds — Action1 has to wait for the endpoint&apos;s agent to
        check in before it can run anything.
      </p>

      <ol className="steps">
        {STEPS.map((step, index) => (
          <li
            key={step.key}
            data-state={index < currentIndex ? 'done' : index === currentIndex ? 'active' : 'pending'}
          >
            <span className="steps__marker" aria-hidden="true">
              {index < currentIndex ? '✓' : ''}
            </span>
            <span>{step.label}</span>
          </li>
        ))}
      </ol>

      <p className="muted small" style={{ marginBottom: 0 }}>
        {elapsed}s elapsed. Leaving this screen is fine — the session keeps setting up, and it shows
        up under Sessions.
      </p>
    </div>
  );
}

function ReadyToConnect({ session }: { session: Session }) {
  const [copied, setCopied] = useState(false);

  const copyPassword = async (): Promise<void> => {
    if (!session.password) return;
    try {
      await navigator.clipboard.writeText(session.password);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard access is denied in some in-app browsers; the password is on
      // screen either way, so this is not worth an error banner.
      setCopied(false);
    }
  };

  return (
    <div className="card">
      <h2 className="card__title">Ready</h2>

      {session.mode === 'unattended' ? (
        <>
          <p style={{ marginTop: 0 }}>
            Copy the password, then open RustDesk. The ID is filled in for you — RustDesk&apos;s link
            format can&apos;t carry a password, so you paste that part.
          </p>
          <div className="secret">
            <code>{session.password ?? '—'}</code>
            <button
              type="button"
              className="btn"
              style={{ width: 'auto', minHeight: 44, padding: '0 14px' }}
              onClick={() => void copyPassword()}
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="muted small">
            One-time password for this session only. It stops working when the session ends.
          </p>
        </>
      ) : (
        <p style={{ marginTop: 0 }}>
          Open RustDesk and a prompt appears on {session.endpointName}. Whoever is at the machine has
          to tap Accept — there is no password for attended sessions.
        </p>
      )}

      <p className="muted small" style={{ marginBottom: 0 }}>
        Nothing happens when you tap Open? Install RustDesk from your app store, then point it at your
        relay once — see docs/setup.md.
      </p>
    </div>
  );
}

function FailedNotice({ session }: { session: Session }) {
  return (
    <div className="card">
      <h2 className="card__title">Could not set up</h2>
      <p style={{ marginTop: 0 }}>{session.message ?? 'The endpoint did not become ready.'}</p>
      <p className="muted small" style={{ marginBottom: 0 }}>
        Cleanup is running on {session.endpointName} so nothing is left behind.
      </p>
    </div>
  );
}

function ClosedNotice({ session }: { session: Session }) {
  const clean = session.cleanupStatus === 'clean';
  const failed = session.cleanupStatus === 'failed';

  return (
    <div className="card">
      <h2 className="card__title">Session ended</h2>
      {clean ? (
        <p style={{ marginTop: 0 }}>
          RustDesk was removed from {session.endpointName} and the connection details no longer work.
        </p>
      ) : failed ? (
        <>
          <div className="error" role="alert">
            Cleanup could not be confirmed. RustDesk may still be installed on {session.endpointName} —
            check it in the Action1 console.
          </div>
          {session.message ? (
            <p className="muted small" style={{ marginBottom: 0 }}>
              {session.message}
            </p>
          ) : null}
        </>
      ) : (
        <p style={{ marginTop: 0 }}>
          {session.message ?? 'Cleanup finished with something left behind; see the Action1 console.'}
        </p>
      )}
    </div>
  );
}

/** Seconds since a timestamp, ticking once a second. */
function useElapsedSeconds(since: string): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return Math.max(0, Math.round((now - Date.parse(since)) / 1000));
}
