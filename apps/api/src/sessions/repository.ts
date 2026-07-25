import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  PASSWORD_ALPHABET,
  PASSWORD_LENGTH,
  canTransition,
  isOpen,
  rustdeskDeepLink,
  type ProvisioningStep,
  type Session,
  type SessionMode,
  type SessionState,
} from '@a1m/shared';
import type { Db } from '../db/index.ts';

interface SessionRow {
  id: string;
  endpoint_id: string;
  endpoint_name: string;
  mode: SessionMode;
  state: SessionState;
  step: ProvisioningStep;
  operator: string;
  callback_token_hash: string;
  callback_token_used: number;
  rustdesk_id: string | null;
  rustdesk_version: string | null;
  password: string | null;
  provision_execution_id: string | null;
  cleanup_execution_id: string | null;
  cleanup_attempts: number;
  cleanup_status: string | null;
  message: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
  reported_at: string | null;
  closed_at: string | null;
}

export interface CreatedSession {
  session: Session;
  /** Plaintext callback token. Only ever returned here, at creation. */
  callbackToken: string;
  /** Plaintext one-time password, empty for attended sessions. */
  password: string;
}

export class SessionRepository {
  constructor(private readonly db: Db) {}

  create(input: {
    endpointId: string;
    endpointName: string;
    mode: SessionMode;
    operator: string;
    ttlMinutes: number;
  }): CreatedSession {
    const id = randomUUID();
    const callbackToken = randomBytes(32).toString('base64url');
    const password = input.mode === 'unattended' ? generatePassword() : '';
    const now = new Date();
    const expiresAt = new Date(now.getTime() + input.ttlMinutes * 60_000);

    this.db
      .prepare(
        `INSERT INTO remote_sessions
           (id, endpoint_id, endpoint_name, mode, state, step, operator,
            callback_token_hash, rustdesk_id, password, created_at, updated_at, expires_at)
         VALUES (@id, @endpointId, @endpointName, @mode, 'created', 'queued', @operator,
                 @callbackTokenHash, NULL, @password, @now, @now, @expiresAt)`,
      )
      .run({
        id,
        endpointId: input.endpointId,
        endpointName: input.endpointName,
        mode: input.mode,
        operator: input.operator,
        callbackTokenHash: hashToken(callbackToken),
        password: password || null,
        now: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
      });

    this.db
      .prepare(
        `INSERT INTO touched_endpoints (endpoint_id, endpoint_name, last_session_at)
         VALUES (?, ?, ?)
         ON CONFLICT (endpoint_id)
           DO UPDATE SET endpoint_name = excluded.endpoint_name,
                         last_session_at = excluded.last_session_at`,
      )
      .run(input.endpointId, input.endpointName, now.toISOString());

    const session = this.get(id);
    if (!session) throw new Error('session vanished immediately after insert');
    return { session, callbackToken, password };
  }

  get(id: string): Session | null {
    const row = this.db.prepare('SELECT * FROM remote_sessions WHERE id = ?').get(id) as
      | SessionRow
      | undefined;
    return row ? toSession(row) : null;
  }

  /** Sessions still holding resources on an endpoint. */
  listOpen(): Session[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM remote_sessions
           WHERE state NOT IN ('closed')
           ORDER BY created_at DESC`,
        )
        .all() as SessionRow[]
    ).map(toSession);
  }

  listOpenForEndpoint(endpointId: string): Session[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM remote_sessions
           WHERE endpoint_id = ? AND state NOT IN ('closed')
           ORDER BY created_at DESC`,
        )
        .all(endpointId) as SessionRow[]
    ).map(toSession);
  }

  listRecent(limit = 50): Session[] {
    return (
      this.db
        .prepare('SELECT * FROM remote_sessions ORDER BY created_at DESC LIMIT ?')
        .all(Math.min(Math.max(limit, 1), 500)) as SessionRow[]
    ).map(toSession);
  }

  countOpen(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM remote_sessions WHERE state NOT IN ('closed')`)
      .get() as { n: number };
    return row.n;
  }

  /** Open sessions whose TTL has passed, oldest first. */
  listExpired(now = new Date()): Session[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM remote_sessions
           WHERE state NOT IN ('closed') AND expires_at <= ?
           ORDER BY expires_at ASC`,
        )
        .all(now.toISOString()) as SessionRow[]
    ).map(toSession);
  }

  /**
   * Move a session to a new state, refusing illegal transitions.
   *
   * Returns the updated session, or null when the transition is not allowed —
   * which is how concurrent callers (reaper vs. operator) are made safe: the
   * loser sees null and stops rather than double-dispatching cleanup.
   */
  transition(
    id: string,
    to: SessionState,
    patch: {
      step?: ProvisioningStep;
      rustdeskId?: string | null;
      rustdeskVersion?: string | null;
      message?: string | null;
      provisionExecutionId?: string | null;
      cleanupExecutionId?: string | null;
      cleanupStatus?: string | null;
      clearPassword?: boolean;
      reportedAt?: string | null;
      incrementCleanupAttempts?: boolean;
    } = {},
  ): Session | null {
    const apply = this.db.transaction((): Session | null => {
      const row = this.db.prepare('SELECT * FROM remote_sessions WHERE id = ?').get(id) as
        | SessionRow
        | undefined;
      if (!row) return null;
      if (row.state !== to && !canTransition(row.state, to)) return null;

      const now = new Date().toISOString();
      const closing = to === 'closed';

      this.db
        .prepare(
          `UPDATE remote_sessions SET
             state = @state,
             step = COALESCE(@step, step),
             rustdesk_id = COALESCE(@rustdeskId, rustdesk_id),
             rustdesk_version = COALESCE(@rustdeskVersion, rustdesk_version),
             message = CASE WHEN @messageSet = 1 THEN @message ELSE message END,
             provision_execution_id = COALESCE(@provisionExecutionId, provision_execution_id),
             cleanup_execution_id = COALESCE(@cleanupExecutionId, cleanup_execution_id),
             cleanup_status = COALESCE(@cleanupStatus, cleanup_status),
             cleanup_attempts = cleanup_attempts + @cleanupAttemptDelta,
             password = CASE WHEN @clearPassword = 1 THEN NULL ELSE password END,
             reported_at = COALESCE(@reportedAt, reported_at),
             closed_at = CASE WHEN @closing = 1 THEN COALESCE(closed_at, @now) ELSE closed_at END,
             updated_at = @now
           WHERE id = @id`,
        )
        .run({
          id,
          state: to,
          step: patch.step ?? null,
          rustdeskId: patch.rustdeskId ?? null,
          rustdeskVersion: patch.rustdeskVersion ?? null,
          message: patch.message ?? null,
          messageSet: patch.message === undefined ? 0 : 1,
          provisionExecutionId: patch.provisionExecutionId ?? null,
          cleanupExecutionId: patch.cleanupExecutionId ?? null,
          cleanupStatus: patch.cleanupStatus ?? null,
          cleanupAttemptDelta: patch.incrementCleanupAttempts ? 1 : 0,
          // A closed session must never keep a usable password on disk.
          clearPassword: patch.clearPassword || closing ? 1 : 0,
          reportedAt: patch.reportedAt ?? null,
          closing: closing ? 1 : 0,
          now,
        });

      const updated = this.db.prepare('SELECT * FROM remote_sessions WHERE id = ?').get(id) as SessionRow;
      return toSession(updated);
    });

    return apply();
  }

  setStep(id: string, step: ProvisioningStep): void {
    this.db
      .prepare('UPDATE remote_sessions SET step = ?, updated_at = ? WHERE id = ?')
      .run(step, new Date().toISOString(), id);
  }

  /**
   * Verify and consume a callback token.
   *
   * Single-use: the second presentation fails even if the first arrived
   * milliseconds earlier, so a token captured in transit cannot be replayed to
   * overwrite a session's RustDesk ID.
   */
  consumeCallbackToken(id: string, token: string): { ok: true; session: Session } | { ok: false; reason: 'not_found' | 'invalid' | 'already_used' | 'wrong_state' } {
    const consume = this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM remote_sessions WHERE id = ?').get(id) as
        | SessionRow
        | undefined;
      if (!row) return { ok: false as const, reason: 'not_found' as const };
      if (!tokenMatches(token, row.callback_token_hash)) {
        return { ok: false as const, reason: 'invalid' as const };
      }
      if (row.callback_token_used === 1) return { ok: false as const, reason: 'already_used' as const };
      if (row.state !== 'provisioning' && row.state !== 'created') {
        return { ok: false as const, reason: 'wrong_state' as const };
      }

      this.db.prepare('UPDATE remote_sessions SET callback_token_used = 1 WHERE id = ?').run(id);
      return { ok: true as const, session: toSession(row) };
    });

    return consume();
  }

  /**
   * Bookkeeping columns the orchestrator needs but the client never sees:
   * Action1 execution ids and the cleanup retry count.
   */
  getInternals(
    id: string,
  ): { provisionExecutionId: string | null; cleanupExecutionId: string | null; cleanupAttempts: number } | null {
    const row = this.db
      .prepare(
        'SELECT provision_execution_id, cleanup_execution_id, cleanup_attempts FROM remote_sessions WHERE id = ?',
      )
      .get(id) as
      | { provision_execution_id: string | null; cleanup_execution_id: string | null; cleanup_attempts: number }
      | undefined;
    if (!row) return null;
    return {
      provisionExecutionId: row.provision_execution_id,
      cleanupExecutionId: row.cleanup_execution_id,
      cleanupAttempts: row.cleanup_attempts,
    };
  }

  /** Endpoints that have ever hosted a session, for the orphan sweep. */
  listTouchedEndpoints(): Array<{ endpointId: string; endpointName: string; lastSessionAt: string; lastSweptAt: string | null }> {
    const rows = this.db
      .prepare(
        'SELECT endpoint_id, endpoint_name, last_session_at, last_swept_at FROM touched_endpoints',
      )
      .all() as Array<{
      endpoint_id: string;
      endpoint_name: string;
      last_session_at: string;
      last_swept_at: string | null;
    }>;
    return rows.map((row) => ({
      endpointId: row.endpoint_id,
      endpointName: row.endpoint_name,
      lastSessionAt: row.last_session_at,
      lastSweptAt: row.last_swept_at,
    }));
  }

  recordSweep(endpointId: string, result: string, now = new Date()): void {
    this.db
      .prepare('UPDATE touched_endpoints SET last_swept_at = ?, last_sweep_result = ? WHERE endpoint_id = ?')
      .run(now.toISOString(), result, endpointId);
  }
}

function toSession(row: SessionRow): Session {
  const open = isOpen(row.state);
  const connectable = row.state === 'ready' || row.state === 'active';
  return {
    id: row.id,
    endpointId: row.endpoint_id,
    endpointName: row.endpoint_name,
    mode: row.mode,
    state: row.state,
    step: row.step,
    rustdeskId: row.rustdesk_id,
    // Only surface the password while it is actually usable.
    password: connectable ? row.password : null,
    deepLink: connectable && row.rustdesk_id ? rustdeskDeepLink(row.rustdesk_id) : null,
    message: row.message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    closedAt: row.closed_at,
    cleanupStatus: normalizeCleanupStatus(row.cleanup_status, open),
  };
}

function normalizeCleanupStatus(value: string | null, open: boolean): Session['cleanupStatus'] {
  if (value === 'clean' || value === 'partial' || value === 'failed') return value;
  if (value === 'pending') return 'pending';
  return open ? null : 'pending';
}

export function generatePassword(length = PASSWORD_LENGTH): string {
  // Rejection sampling keeps the distribution uniform across the alphabet.
  const alphabet = PASSWORD_ALPHABET;
  const limit = Math.floor(256 / alphabet.length) * alphabet.length;
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= limit) continue;
      out += alphabet[byte % alphabet.length];
      if (out.length === length) break;
    }
  }
  return out;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function tokenMatches(token: string, expectedHash: string): boolean {
  const actual = Buffer.from(hashToken(token), 'hex');
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
