import type { ReactNode } from 'react';

export function TopBar({
  title,
  onBack,
  action,
}: {
  title: string;
  onBack?: (() => void) | undefined;
  action?: ReactNode;
}) {
  return (
    <header className="topbar">
      {onBack ? (
        <button type="button" className="topbar__back" onClick={onBack} aria-label="Back">
          ‹
        </button>
      ) : null}
      <h1>{title}</h1>
      {action}
    </header>
  );
}

export function TabBar({
  current,
  openSessionCount,
  needsAttention,
  onSelect,
}: {
  current: 'endpoints' | 'sessions';
  openSessionCount: number;
  needsAttention: boolean;
  onSelect: (tab: 'endpoints' | 'sessions') => void;
}) {
  return (
    <nav className="tabbar">
      <button
        type="button"
        onClick={() => onSelect('endpoints')}
        {...(current === 'endpoints' ? { 'aria-current': 'page' as const } : {})}
      >
        Endpoints
      </button>
      <button
        type="button"
        onClick={() => onSelect('sessions')}
        {...(current === 'sessions' ? { 'aria-current': 'page' as const } : {})}
      >
        Sessions
        {openSessionCount > 0 ? (
          <span
            className={needsAttention ? 'badge badge--warn' : 'badge'}
            aria-label={`${openSessionCount} open sessions`}
          >
            {openSessionCount}
          </span>
        ) : null}
      </button>
    </nav>
  );
}

export function StatusDot({ status }: { status: 'online' | 'offline' | 'unknown' }) {
  return <span className={`dot dot--${status}`} aria-label={status} role="img" />;
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="error" role="alert">
      {message}
      {onRetry ? (
        <>
          {' '}
          <button type="button" className="btn btn--quiet" onClick={onRetry} style={{ marginTop: 8 }}>
            Try again
          </button>
        </>
      ) : null}
    </div>
  );
}

export function Spinner({ label }: { label: string }) {
  return (
    <p className="muted center" style={{ padding: '32px 0' }}>
      <span className="spinner" aria-hidden="true" /> <span>{label}</span>
    </p>
  );
}

export function Sheet({
  title,
  description,
  onDismiss,
  children,
}: {
  title: string;
  description?: string;
  onDismiss: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(event) => {
        // Only a tap on the backdrop itself dismisses.
        if (event.target === event.currentTarget) onDismiss();
      }}
    >
      <div className="sheet">
        <h2>{title}</h2>
        {description ? <p className="muted small">{description}</p> : null}
        {children}
        <button type="button" className="btn btn--quiet" onClick={onDismiss} style={{ marginTop: 12 }}>
          Cancel
        </button>
      </div>
    </div>
  );
}
