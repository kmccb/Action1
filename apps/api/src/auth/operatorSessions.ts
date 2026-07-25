import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db/index.ts';

export interface OperatorSession {
  id: string;
  username: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * Login sessions for the operator's phone.
 *
 * The cookie carries a random token; only its SHA-256 is stored, so a leaked
 * database file does not hand over live sessions. Absolute expiry only — no
 * sliding renewal, so a stolen phone cannot keep a session alive indefinitely by
 * being used.
 */
export class OperatorSessionStore {
  constructor(
    private readonly db: Db,
    private readonly ttlMinutes: number,
  ) {}

  create(username: string, userAgent: string | undefined): { token: string; session: OperatorSession } {
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + this.ttlMinutes * 60_000);

    this.db
      .prepare(
        `INSERT INTO operator_sessions (id, username, created_at, expires_at, last_seen_at, user_agent)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        hashToken(token),
        username,
        now.toISOString(),
        expiresAt.toISOString(),
        now.toISOString(),
        userAgent?.slice(0, 300) ?? null,
      );

    return {
      token,
      session: {
        id: hashToken(token),
        username,
        createdAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
      },
    };
  }

  verify(token: string | undefined, now = new Date()): OperatorSession | null {
    if (!token) return null;
    const id = hashToken(token);
    const row = this.db
      .prepare('SELECT id, username, created_at, expires_at FROM operator_sessions WHERE id = ?')
      .get(id) as
      | { id: string; username: string; created_at: string; expires_at: string }
      | undefined;
    if (!row) return null;

    if (Date.parse(row.expires_at) <= now.getTime()) {
      this.destroy(token);
      return null;
    }

    this.db
      .prepare('UPDATE operator_sessions SET last_seen_at = ? WHERE id = ?')
      .run(now.toISOString(), id);

    return {
      id: row.id,
      username: row.username,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  destroy(token: string): void {
    this.db.prepare('DELETE FROM operator_sessions WHERE id = ?').run(hashToken(token));
  }

  purgeExpired(now = new Date()): number {
    const result = this.db
      .prepare('DELETE FROM operator_sessions WHERE expires_at <= ?')
      .run(now.toISOString());
    return result.changes;
  }
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
