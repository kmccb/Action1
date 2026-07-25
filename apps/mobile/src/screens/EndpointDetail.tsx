import { useState } from 'react';
import type { SessionMode } from '@a1m/shared';
import {
  useCreateSession,
  useEndpoint,
  useQuickAction,
  useScripts,
  useSessions,
} from '../api/hooks.ts';
import { ErrorBanner, Sheet, Spinner, StatusDot, TopBar } from '../components/Chrome.tsx';
import { formatBytes, relativeTime } from '../format.ts';
import { ApiRequestError } from '../api/client.ts';

export function EndpointDetail({
  endpointId,
  onBack,
  onSession,
}: {
  endpointId: string;
  onBack: () => void;
  onSession: (sessionId: string) => void;
}) {
  const detail = useEndpoint(endpointId);
  const sessions = useSessions();
  const createSession = useCreateSession();
  const [sheet, setSheet] = useState<'mode' | 'scripts' | null>(null);

  const endpoint = detail.data?.endpoint;
  const openSession = (sessions.data?.sessions ?? []).find(
    (session) => session.endpointId === endpointId && session.state !== 'closed',
  );

  const startSession = (mode: SessionMode): void => {
    setSheet(null);
    createSession.mutate(
      { endpointId, mode },
      { onSuccess: ({ session }) => onSession(session.id) },
    );
  };

  return (
    <>
      <TopBar title={endpoint?.name ?? 'Endpoint'} onBack={onBack} />

      <div className={endpoint ? 'content content--with-dock' : 'content'}>
        {detail.isLoading ? <Spinner label="Loading endpoint…" /> : null}

        {detail.error ? (
          <ErrorBanner
            message={
              detail.error instanceof ApiRequestError ? detail.error.message : 'Could not load endpoint.'
            }
            onRetry={() => void detail.refetch()}
          />
        ) : null}

        {endpoint ? (
          <>
            <div className="card">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
                <StatusDot status={endpoint.status} />
                <strong>{endpoint.status === 'online' ? 'Online' : 'Offline'}</strong>
                <span className="muted small">
                  {endpoint.status === 'online'
                    ? `checked in ${relativeTime(endpoint.lastSeen)}`
                    : `last seen ${relativeTime(endpoint.lastSeen)}`}
                </span>
              </div>

              <dl className="kv">
                <dt>Signed in</dt>
                <dd>{endpoint.loggedOnUser ?? 'nobody'}</dd>
                <dt>OS</dt>
                <dd>
                  {endpoint.os ?? '—'}
                  {endpoint.osVersion ? ` (${endpoint.osVersion})` : ''}
                </dd>
                <dt>Hardware</dt>
                <dd>
                  {[endpoint.manufacturer, endpoint.model].filter(Boolean).join(' ') || '—'}
                </dd>
                <dt>Memory</dt>
                <dd>{formatBytes(endpoint.totalMemoryBytes)}</dd>
                <dt>IP</dt>
                <dd>{endpoint.ipAddress ?? '—'}</dd>
                {endpoint.pendingUpdates !== null ? (
                  <>
                    <dt>Updates</dt>
                    <dd>
                      {endpoint.pendingUpdates === 0
                        ? 'up to date'
                        : `${endpoint.pendingUpdates} pending`}
                      {endpoint.rebootRequired ? ' · reboot required' : ''}
                    </dd>
                  </>
                ) : null}
              </dl>
            </div>

            {!endpoint.connectable && endpoint.notConnectableReason ? (
              <div className="notice" style={{ marginTop: 12 }}>
                <strong>Remote session unavailable.</strong> {endpoint.notConnectableReason}
              </div>
            ) : null}

            <QuickActions endpointId={endpointId} onOpenScripts={() => setSheet('scripts')} />

            {createSession.error ? (
              <div style={{ marginTop: 12 }}>
                <ErrorBanner
                  message={
                    createSession.error instanceof ApiRequestError
                      ? createSession.error.message
                      : 'Could not start a session.'
                  }
                />
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      {endpoint ? (
        <div className="dock">
          {openSession ? (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => onSession(openSession.id)}
            >
              Open session in progress
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--primary"
              disabled={!endpoint.connectable || createSession.isPending}
              onClick={() => setSheet('mode')}
            >
              {createSession.isPending ? <span className="spinner" aria-hidden="true" /> : null}
              {createSession.isPending ? 'Starting…' : 'Connect'}
            </button>
          )}
        </div>
      ) : null}

      {sheet === 'mode' ? (
        <Sheet
          title="How should we connect?"
          description="Both connect to the desktop the person at the machine sees."
          onDismiss={() => setSheet(null)}
        >
          <button type="button" className="sheet__option" onClick={() => startSession('attended')}>
            <strong>Attended — ask permission</strong>
            <span>
              A prompt appears on their screen and they tap Accept. No password. Use this when
              someone is sitting there.
            </span>
          </button>
          <button type="button" className="sheet__option" onClick={() => startSession('unattended')}>
            <strong>Unattended — use a one-time password</strong>
            <span>
              Connects without asking anyone. You&apos;ll get a password to paste into RustDesk. Use
              this for a machine nobody is at.
            </span>
          </button>
        </Sheet>
      ) : null}

      {sheet === 'scripts' ? (
        <ScriptSheet endpointId={endpointId} onDismiss={() => setSheet(null)} />
      ) : null}
    </>
  );
}

function QuickActions({
  endpointId,
  onOpenScripts,
}: {
  endpointId: string;
  onOpenScripts: () => void;
}) {
  const action = useQuickAction(endpointId);
  const [confirmReboot, setConfirmReboot] = useState(false);

  return (
    <div className="card" style={{ marginTop: 12 }}>
      <h2 className="card__title">Quick actions</h2>

      {action.data ? (
        <div className="notice" style={{ marginBottom: 10 }}>
          {action.data.message}
        </div>
      ) : null}

      {action.error ? (
        <div style={{ marginBottom: 10 }}>
          <ErrorBanner
            message={
              action.error instanceof ApiRequestError ? action.error.message : 'That action failed.'
            }
          />
        </div>
      ) : null}

      <div className="stack">
        <button type="button" className="btn" onClick={onOpenScripts} disabled={action.isPending}>
          Run a script
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => action.mutate({ action: 'refresh_inventory' })}
          disabled={action.isPending}
        >
          Refresh inventory
        </button>
        <button
          type="button"
          className={confirmReboot ? 'btn btn--danger' : 'btn'}
          onClick={() => {
            if (!confirmReboot) {
              setConfirmReboot(true);
              return;
            }
            setConfirmReboot(false);
            action.mutate({ action: 'reboot' });
          }}
          disabled={action.isPending}
        >
          {confirmReboot ? 'Tap again to reboot now' : 'Reboot'}
        </button>
        {confirmReboot ? (
          <button type="button" className="btn btn--quiet" onClick={() => setConfirmReboot(false)}>
            Never mind
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ScriptSheet({ endpointId, onDismiss }: { endpointId: string; onDismiss: () => void }) {
  const scripts = useScripts();
  const action = useQuickAction(endpointId);
  const [armed, setArmed] = useState<string | null>(null);

  return (
    <Sheet
      title="Run a script"
      description="Runs through Action1. Output appears in the Action1 console."
      onDismiss={onDismiss}
    >
      {scripts.isLoading ? <Spinner label="Loading scripts…" /> : null}

      {(scripts.data?.scripts ?? []).map((script) => (
        <button
          key={script.id}
          type="button"
          className="sheet__option"
          disabled={action.isPending}
          onClick={() => {
            // Destructive scripts need a second, deliberate tap.
            if (script.destructive && armed !== script.id) {
              setArmed(script.id);
              return;
            }
            action.mutate(
              { action: 'run_script', scriptId: script.id },
              { onSuccess: onDismiss },
            );
          }}
        >
          <strong>
            {script.name}
            {script.destructive ? ' ⚠' : ''}
          </strong>
          <span>
            {armed === script.id ? 'Tap again to confirm — the user will notice this.' : script.description}
          </span>
        </button>
      ))}
    </Sheet>
  );
}
