import type { Db } from './db/index.ts';

export type AuditOutcome = 'success' | 'failure' | 'denied';

export interface AuditEntry {
  actor: string;
  action: string;
  outcome: AuditOutcome;
  sessionId?: string | null;
  endpointId?: string | null;
  detail?: Record<string, unknown>;
}

export interface AuditRecord extends AuditEntry {
  id: number;
  ts: string;
}

/**
 * Append-only record of every consequential action.
 *
 * This is the artifact that shows remote access was authorized and bounded — who
 * connected, to what, in which mode, and whether the endpoint was cleaned up
 * afterwards. Nothing in the app updates or deletes rows.
 */
export class AuditLog {
  private readonly insert;

  constructor(private readonly db: Db) {
    this.insert = db.prepare(
      `INSERT INTO audit_log (ts, actor, action, outcome, session_id, endpoint_id, detail)
       VALUES (@ts, @actor, @action, @outcome, @sessionId, @endpointId, @detail)`,
    );
  }

  record(entry: AuditEntry): void {
    this.insert.run({
      ts: new Date().toISOString(),
      actor: entry.actor,
      action: entry.action,
      outcome: entry.outcome,
      sessionId: entry.sessionId ?? null,
      endpointId: entry.endpointId ?? null,
      detail: entry.detail ? JSON.stringify(redact(entry.detail)) : null,
    });
  }

  recent(limit = 100): AuditRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, ts, actor, action, outcome, session_id, endpoint_id, detail
         FROM audit_log ORDER BY id DESC LIMIT ?`,
      )
      .all(Math.min(Math.max(limit, 1), 1000)) as Array<{
      id: number;
      ts: string;
      actor: string;
      action: string;
      outcome: AuditOutcome;
      session_id: string | null;
      endpoint_id: string | null;
      detail: string | null;
    }>;

    return rows.map((row) => ({
      id: row.id,
      ts: row.ts,
      actor: row.actor,
      action: row.action,
      outcome: row.outcome,
      sessionId: row.session_id,
      endpointId: row.endpoint_id,
      detail: row.detail ? (JSON.parse(row.detail) as Record<string, unknown>) : undefined,
    }));
  }

  forSession(sessionId: string): AuditRecord[] {
    return this.recent(1000).filter((entry) => entry.sessionId === sessionId);
  }
}

const SECRET_KEYS = [
  'password',
  'token',
  'callbacktoken',
  'secret',
  'clientsecret',
  'authorization',
  'cookie',
  'totp',
];

/**
 * Strip anything secret-shaped before it reaches the log. The audit trail is
 * meant to be readable and shareable; a session password in it would make it a
 * liability instead.
 */
function redact(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (SECRET_KEYS.some((secret) => key.toLowerCase().includes(secret))) {
      out[key] = '[redacted]';
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = redact(value as Record<string, unknown>);
      continue;
    }
    out[key] = value;
  }
  return out;
}
