export interface Migration {
  version: number;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    sql: `
      -- Operator (phone) login sessions. Cookie carries the id only.
      CREATE TABLE operator_sessions (
        id            TEXT PRIMARY KEY,
        username      TEXT NOT NULL,
        created_at    TEXT NOT NULL,
        expires_at    TEXT NOT NULL,
        last_seen_at  TEXT NOT NULL,
        user_agent    TEXT
      );
      CREATE INDEX idx_operator_sessions_expires ON operator_sessions (expires_at);

      -- Remote support sessions against Action1-managed endpoints.
      CREATE TABLE remote_sessions (
        id                    TEXT PRIMARY KEY,
        endpoint_id           TEXT NOT NULL,
        endpoint_name         TEXT NOT NULL,
        mode                  TEXT NOT NULL CHECK (mode IN ('attended','unattended')),
        state                 TEXT NOT NULL,
        step                  TEXT NOT NULL,
        operator              TEXT NOT NULL,

        -- Only a hash is stored; the plaintext token lives in the provisioning
        -- script on the endpoint and nowhere else on this side.
        callback_token_hash   TEXT NOT NULL,
        callback_token_used   INTEGER NOT NULL DEFAULT 0,

        rustdesk_id           TEXT,
        rustdesk_version      TEXT,
        -- One-time connection password (unattended only). Cleared on close.
        password              TEXT,

        provision_execution_id TEXT,
        cleanup_execution_id   TEXT,
        cleanup_attempts       INTEGER NOT NULL DEFAULT 0,
        cleanup_status         TEXT,

        message               TEXT,
        created_at            TEXT NOT NULL,
        updated_at            TEXT NOT NULL,
        expires_at            TEXT NOT NULL,
        reported_at           TEXT,
        closed_at             TEXT
      );
      CREATE INDEX idx_remote_sessions_state ON remote_sessions (state);
      CREATE INDEX idx_remote_sessions_endpoint ON remote_sessions (endpoint_id);
      CREATE INDEX idx_remote_sessions_expires ON remote_sessions (expires_at);

      -- Append-only record of who did what. Never updated or deleted.
      CREATE TABLE audit_log (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        ts          TEXT NOT NULL,
        actor       TEXT NOT NULL,
        action      TEXT NOT NULL,
        outcome     TEXT NOT NULL,
        session_id  TEXT,
        endpoint_id TEXT,
        detail      TEXT
      );
      CREATE INDEX idx_audit_ts ON audit_log (ts);
      CREATE INDEX idx_audit_session ON audit_log (session_id);

      -- Consumed TOTP steps, so a code cannot be replayed inside its window.
      CREATE TABLE totp_used (
        username  TEXT NOT NULL,
        step      INTEGER NOT NULL,
        used_at   TEXT NOT NULL,
        PRIMARY KEY (username, step)
      );

      -- Endpoints that have ever hosted a session. The daily sweep re-runs
      -- cleanup against these so a missed teardown cannot go unnoticed.
      CREATE TABLE touched_endpoints (
        endpoint_id     TEXT PRIMARY KEY,
        endpoint_name   TEXT NOT NULL,
        last_session_at TEXT NOT NULL,
        last_swept_at   TEXT,
        last_sweep_result TEXT
      );
    `,
  },
];
