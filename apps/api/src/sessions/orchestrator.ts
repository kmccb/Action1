import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  cleanupReportSchema,
  sessionReportSchema,
  type CleanupReport,
  type Session,
  type SessionMode,
  type SessionReport,
} from '@a1m/shared';
import type { Config } from '../config.ts';
import type { AuditLog } from '../audit.ts';
import type { InventoryService } from '../action1/inventory.ts';
import type { Action1Api } from '../action1/types.ts';
import { ScriptRenderer } from './scriptRenderer.ts';
import type { SessionRepository } from './repository.ts';

export interface Logger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
}

export interface OrchestratorDeps {
  repo: SessionRepository;
  api: Action1Api;
  inventory: InventoryService;
  audit: AuditLog;
  config: Config;
  logger: Logger;
  renderer?: ScriptRenderer;
  now?: () => Date;
}

export type CreateResult =
  | { ok: true; session: Session }
  | { ok: false; code: 'endpoint_not_connectable' | 'session_conflict' | 'action1_unavailable'; message: string };

/** How long a cleanup dispatch is given before it is retried. */
const CLEANUP_RETRY_AFTER_MS = 120_000;
const MAX_CLEANUP_ATTEMPTS = 3;
/** Endpoints that hosted a session are re-swept if untouched for this long. */
const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Owns the lifecycle of a remote session.
 *
 * The design priority is that no endpoint is ever left with RustDesk installed.
 * Every path that installs something has a matching teardown, and `tick()` is the
 * backstop that runs teardown for anything the happy path missed — a failed
 * provision, an abandoned session, a server restart mid-flight.
 */
export class SessionOrchestrator {
  private readonly repo: SessionRepository;
  private readonly api: Action1Api;
  private readonly inventory: InventoryService;
  private readonly audit: AuditLog;
  private readonly config: Config;
  private readonly logger: Logger;
  private readonly renderer: ScriptRenderer;
  private readonly now: () => Date;

  private ticker: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(deps: OrchestratorDeps) {
    this.repo = deps.repo;
    this.api = deps.api;
    this.inventory = deps.inventory;
    this.audit = deps.audit;
    this.config = deps.config;
    this.logger = deps.logger;
    this.renderer = deps.renderer ?? new ScriptRenderer();
    this.now = deps.now ?? (() => new Date());
  }

  // --- operator-facing operations -------------------------------------------

  async create(input: {
    endpointId: string;
    mode: SessionMode;
    operator: string;
  }): Promise<CreateResult> {
    if (this.repo.countOpen() >= this.config.sessions.maxConcurrent) {
      this.audit.record({
        actor: input.operator,
        action: 'session.create',
        outcome: 'denied',
        endpointId: input.endpointId,
        detail: { reason: 'max_concurrent_sessions' },
      });
      return {
        ok: false,
        code: 'session_conflict',
        message: `Already at the limit of ${this.config.sessions.maxConcurrent} open sessions. End one first.`,
      };
    }

    const existing = this.repo.listOpenForEndpoint(input.endpointId);
    if (existing.length > 0) {
      return {
        ok: false,
        code: 'session_conflict',
        message: 'This endpoint already has an open session. End it before starting another.',
      };
    }

    let check: Awaited<ReturnType<InventoryService['assertConnectable']>>;
    try {
      check = await this.inventory.assertConnectable(input.endpointId);
    } catch (error) {
      this.logger.error({ err: describe(error), endpointId: input.endpointId }, 'inventory lookup failed');
      return {
        ok: false,
        code: 'action1_unavailable',
        message: 'Could not reach Action1 to check the endpoint. Try again shortly.',
      };
    }

    if (!check.ok) {
      this.audit.record({
        actor: input.operator,
        action: 'session.create',
        outcome: 'denied',
        endpointId: input.endpointId,
        detail: { reason: check.reason },
      });
      return { ok: false, code: 'endpoint_not_connectable', message: check.reason };
    }

    const created = this.repo.create({
      endpointId: check.endpoint.id,
      endpointName: check.endpoint.name,
      mode: input.mode,
      operator: input.operator,
      ttlMinutes: this.config.sessions.ttlMinutes,
    });

    this.audit.record({
      actor: input.operator,
      action: 'session.create',
      outcome: 'success',
      sessionId: created.session.id,
      endpointId: check.endpoint.id,
      detail: { mode: input.mode, endpointName: check.endpoint.name },
    });

    const script = this.renderer.renderProvision({
      sessionId: created.session.id,
      callbackUrl: this.callbackUrl(created.session.id, 'report'),
      callbackToken: created.callbackToken,
      mode: input.mode,
      password: created.password,
      relayHost: this.config.rustdesk.relayHost,
      relayPublicKey: this.config.rustdesk.publicKey,
      msiUrl: this.config.rustdesk.msiUrl,
      msiSha256: this.config.rustdesk.msiSha256,
    });

    try {
      const handle = await this.api.runScript({
        endpointId: check.endpoint.id,
        name: `A1 Mobile session ${created.session.id.slice(0, 8)} (${input.mode})`,
        body: script,
        language: 'powershell',
      });
      const updated = this.repo.transition(created.session.id, 'provisioning', {
        step: 'dispatched',
        provisionExecutionId: handle.executionId,
      });
      this.logger.info(
        { sessionId: created.session.id, endpointId: check.endpoint.id, executionId: handle.executionId },
        'provisioning dispatched',
      );
      return { ok: true, session: updated ?? created.session };
    } catch (error) {
      // Dispatch failed, so nothing should be installed — but the request may have
      // reached Action1 before the response was lost, so still run cleanup.
      const message = 'Action1 would not accept the provisioning script.';
      this.logger.error(
        { err: describe(error), sessionId: created.session.id },
        'provisioning dispatch failed',
      );
      this.repo.transition(created.session.id, 'failed', { message });
      this.audit.record({
        actor: input.operator,
        action: 'session.provision_dispatch',
        outcome: 'failure',
        sessionId: created.session.id,
        endpointId: check.endpoint.id,
        detail: { error: describe(error) },
      });
      await this.dispatchCleanup(created.session.id, 'provision_dispatch_failed');
      return { ok: false, code: 'action1_unavailable', message };
    }
  }

  get(id: string): Session | null {
    return this.repo.get(id);
  }

  listOpen(): Session[] {
    return this.repo.listOpen();
  }

  listRecent(limit?: number): Session[] {
    return this.repo.listRecent(limit);
  }

  /** Called when the operator opens the deep link, for the audit trail. */
  markActive(id: string, operator: string): Session | null {
    const session = this.repo.get(id);
    if (!session) return null;
    if (session.state !== 'ready' && session.state !== 'active') return session;
    const updated = session.state === 'ready' ? this.repo.transition(id, 'active') : session;
    if (session.state === 'ready') {
      this.audit.record({
        actor: operator,
        action: 'session.connect',
        outcome: 'success',
        sessionId: id,
        endpointId: session.endpointId,
        detail: { mode: session.mode, rustdeskId: session.rustdeskId },
      });
    }
    return updated ?? session;
  }

  /** Operator ended the session, or cancelled it while provisioning. */
  async end(id: string, operator: string, reason = 'operator_ended'): Promise<Session | null> {
    const session = this.repo.get(id);
    if (!session) return null;
    if (session.state === 'closed') return session;

    this.audit.record({
      actor: operator,
      action: 'session.end',
      outcome: 'success',
      sessionId: id,
      endpointId: session.endpointId,
      detail: { reason, previousState: session.state },
    });

    await this.dispatchCleanup(id, reason);
    return this.repo.get(id);
  }

  // --- endpoint callbacks ---------------------------------------------------

  /**
   * Provisioning report from the endpoint. Authenticated by the session's
   * single-use callback token, which is consumed here.
   */
  async handleReport(
    id: string,
    token: string,
    payload: unknown,
  ): Promise<{ ok: true; session: Session } | { ok: false; code: 'not_found' | 'unauthorized' | 'validation'; message: string }> {
    const parsed = sessionReportSchema.safeParse(payload);
    if (!parsed.success) {
      return { ok: false, code: 'validation', message: parsed.error.issues[0]?.message ?? 'invalid report' };
    }

    const consumed = this.repo.consumeCallbackToken(id, token);
    if (!consumed.ok) {
      if (consumed.reason === 'not_found') {
        return { ok: false, code: 'not_found', message: 'Unknown session.' };
      }
      // Wrong token, already-used token, and late arrivals all get the same
      // answer: nothing about session state is disclosed to an unauthenticated
      // caller, and a genuine duplicate report is harmless to drop.
      this.audit.record({
        actor: 'endpoint',
        action: 'session.report',
        outcome: 'denied',
        sessionId: id,
        detail: { reason: consumed.reason },
      });
      return { ok: false, code: 'unauthorized', message: 'Callback rejected.' };
    }

    return { ok: true, session: await this.applyReport(consumed.session, parsed.data, 'callback') };
  }

  async handleCleanupReport(
    id: string,
    token: string,
    payload: unknown,
  ): Promise<{ ok: true; session: Session } | { ok: false; code: 'not_found' | 'unauthorized' | 'validation'; message: string }> {
    const parsed = cleanupReportSchema.safeParse(payload);
    if (!parsed.success) {
      return { ok: false, code: 'validation', message: parsed.error.issues[0]?.message ?? 'invalid report' };
    }

    const session = this.repo.get(id);
    if (!session) return { ok: false, code: 'not_found', message: 'Unknown session.' };

    const expected = this.callbackTokenForCleanup(id);
    if (!constantTimeEqual(token, expected)) {
      this.audit.record({
        actor: 'endpoint',
        action: 'session.cleanup_report',
        outcome: 'denied',
        sessionId: id,
        detail: { reason: 'bad_token' },
      });
      return { ok: false, code: 'unauthorized', message: 'Callback rejected.' };
    }

    return { ok: true, session: this.applyCleanupReport(session, parsed.data, 'callback') };
  }

  // --- background reconciliation -------------------------------------------

  start(): void {
    if (this.ticker) return;
    const intervalMs = this.config.sessions.reaperIntervalSeconds * 1000;
    this.ticker = setInterval(() => {
      void this.tick().catch((error) => {
        this.logger.error({ err: describe(error) }, 'session tick failed');
      });
    }, intervalMs);
    this.ticker.unref?.();
    this.logger.info({ intervalMs }, 'session reaper started');
  }

  stop(): void {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  /**
   * One reconciliation pass. Exposed so tests can drive it directly instead of
   * waiting on timers.
   *
   * Four jobs, in order of urgency:
   *  1. chase provisioning sessions (poll Action1 stdout, or time them out)
   *  2. expire sessions past their TTL
   *  3. retry cleanups that were never confirmed
   *  4. sweep endpoints that once hosted a session, for orphaned installs
   */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.chaseProvisioning();
      await this.expireOverdue();
      await this.retryStalledCleanups();
      await this.sweepOrphans();
    } finally {
      this.ticking = false;
    }
  }

  private async chaseProvisioning(): Promise<void> {
    const nowMs = this.now().getTime();
    const deadlineMs = this.config.sessions.provisionTimeoutSeconds * 1000;

    for (const session of this.repo.listOpen()) {
      if (session.state !== 'provisioning' && session.state !== 'created') continue;

      const executionId = this.executionIdFor(session.id);
      if (executionId) {
        const applied = await this.pollExecution(session, executionId);
        if (applied) continue;
      }

      if (nowMs - Date.parse(session.createdAt) > deadlineMs) {
        const message =
          'The endpoint did not report back in time. It may be offline, or the Action1 agent has not checked in.';
        this.logger.warn({ sessionId: session.id }, 'provisioning timed out');
        this.repo.transition(session.id, 'failed', { message });
        this.audit.record({
          actor: 'system',
          action: 'session.provision_timeout',
          outcome: 'failure',
          sessionId: session.id,
          endpointId: session.endpointId,
        });
        await this.dispatchCleanup(session.id, 'provision_timeout');
      }
    }
  }

  /**
   * Fallback path: read the script's stdout from Action1 and look for the
   * `A1M_RESULT:` marker. Used when the endpoint could reach Action1 but not us.
   */
  private async pollExecution(session: Session, executionId: string): Promise<boolean> {
    let execution;
    try {
      execution = await this.api.getScriptExecution(executionId);
    } catch (error) {
      this.logger.debug({ err: describe(error), sessionId: session.id }, 'execution poll failed');
      return false;
    }

    if (execution.state === 'running' && session.step === 'dispatched') {
      this.repo.setStep(session.id, 'agent_picked_up');
    }

    const marker = extractResultMarker(execution.stdout);
    if (marker) {
      const parsed = sessionReportSchema.safeParse(marker);
      if (parsed.success) {
        this.logger.info({ sessionId: session.id }, 'applied provisioning result from script output');
        await this.applyReport(session, parsed.data, 'stdout');
        return true;
      }
    }

    if (execution.state === 'failed') {
      const message = 'The provisioning script failed on the endpoint. See the Action1 console for details.';
      this.repo.transition(session.id, 'failed', { message });
      this.audit.record({
        actor: 'system',
        action: 'session.provision_failed',
        outcome: 'failure',
        sessionId: session.id,
        endpointId: session.endpointId,
        detail: { executionId, exitCode: execution.exitCode },
      });
      await this.dispatchCleanup(session.id, 'provision_failed');
      return true;
    }

    return false;
  }

  private async expireOverdue(): Promise<void> {
    for (const session of this.repo.listExpired(this.now())) {
      if (session.state === 'closing' || session.state === 'closed') continue;
      this.logger.info({ sessionId: session.id }, 'session expired; tearing down');
      this.audit.record({
        actor: 'system',
        action: 'session.expired',
        outcome: 'success',
        sessionId: session.id,
        endpointId: session.endpointId,
        detail: { ttlMinutes: this.config.sessions.ttlMinutes, previousState: session.state },
      });
      await this.dispatchCleanup(session.id, 'expired');
    }
  }

  private async retryStalledCleanups(): Promise<void> {
    const nowMs = this.now().getTime();
    for (const session of this.repo.listOpen()) {
      if (session.state !== 'closing') continue;
      if (nowMs - Date.parse(session.updatedAt) < CLEANUP_RETRY_AFTER_MS) continue;

      const attempts = this.cleanupAttemptsFor(session.id);
      const executionId = this.cleanupExecutionIdFor(session.id);

      // Before retrying, see whether the script actually reported via stdout.
      if (executionId) {
        try {
          const execution = await this.api.getScriptExecution(executionId);
          const marker = extractResultMarker(execution.stdout);
          const parsed = marker ? cleanupReportSchema.safeParse(marker) : null;
          if (parsed?.success) {
            this.applyCleanupReport(session, parsed.data, 'stdout');
            continue;
          }
        } catch (error) {
          this.logger.debug({ err: describe(error), sessionId: session.id }, 'cleanup poll failed');
        }
      }

      if (attempts >= MAX_CLEANUP_ATTEMPTS) {
        this.logger.error(
          { sessionId: session.id, endpointId: session.endpointId, attempts },
          'cleanup never confirmed; endpoint may still have RustDesk installed',
        );
        this.repo.transition(session.id, 'closed', {
          cleanupStatus: 'failed',
          message:
            'Cleanup could not be confirmed after several attempts. Check this endpoint in Action1 — ' +
            'RustDesk may still be installed.',
        });
        this.audit.record({
          actor: 'system',
          action: 'session.cleanup_unconfirmed',
          outcome: 'failure',
          sessionId: session.id,
          endpointId: session.endpointId,
          detail: { attempts },
        });
        continue;
      }

      this.logger.warn({ sessionId: session.id, attempts }, 'cleanup unconfirmed; retrying');
      await this.dispatchCleanupScript(session, 'cleanup_retry');
    }
  }

  /**
   * Re-run cleanup on endpoints that once hosted a session and have no open
   * session now. Catches the case where a teardown was confirmed but something
   * later re-created config, and the case where this server was down when a
   * session should have been closed.
   */
  private async sweepOrphans(): Promise<void> {
    const nowMs = this.now().getTime();
    const openEndpointIds = new Set(this.repo.listOpen().map((s) => s.endpointId));

    for (const touched of this.repo.listTouchedEndpoints()) {
      if (openEndpointIds.has(touched.endpointId)) continue;
      const lastSwept = touched.lastSweptAt ? Date.parse(touched.lastSweptAt) : 0;
      const reference = Math.max(lastSwept, Date.parse(touched.lastSessionAt));
      if (nowMs - reference < SWEEP_INTERVAL_MS) continue;

      try {
        const script = this.renderer.renderCleanup({
          sessionId: `sweep-${touched.endpointId}`,
          // A sweep has no session, so no callback token exists. The script falls
          // back to stdout, which shows up in the Action1 console.
          callbackUrl: '',
          callbackToken: '',
        });
        await this.api.runScript({
          endpointId: touched.endpointId,
          name: `A1 Mobile orphan sweep (${touched.endpointName})`,
          body: script,
          language: 'powershell',
        });
        this.repo.recordSweep(touched.endpointId, 'dispatched', this.now());
        this.audit.record({
          actor: 'system',
          action: 'endpoint.orphan_sweep',
          outcome: 'success',
          endpointId: touched.endpointId,
        });
        this.logger.info({ endpointId: touched.endpointId }, 'orphan sweep dispatched');
      } catch (error) {
        this.repo.recordSweep(touched.endpointId, `failed: ${describe(error)}`, this.now());
        this.logger.warn({ err: describe(error), endpointId: touched.endpointId }, 'orphan sweep failed');
      }
    }
  }

  // --- internals ------------------------------------------------------------

  private async applyReport(
    session: Session,
    report: SessionReport,
    source: 'callback' | 'stdout',
  ): Promise<Session> {
    if (report.status === 'ready' && report.rustdeskId) {
      const updated = this.repo.transition(session.id, 'ready', {
        step: 'ready',
        rustdeskId: report.rustdeskId,
        rustdeskVersion: report.rustdeskVersion ?? null,
        message: report.message ?? null,
        reportedAt: this.now().toISOString(),
      });
      this.audit.record({
        actor: 'endpoint',
        action: 'session.ready',
        outcome: 'success',
        sessionId: session.id,
        endpointId: session.endpointId,
        detail: { source, rustdeskId: report.rustdeskId, mode: session.mode },
      });
      this.logger.info({ sessionId: session.id, source }, 'session ready');
      return updated ?? session;
    }

    const message = report.message ?? 'The endpoint reported that provisioning failed.';
    this.repo.transition(session.id, 'failed', { message, reportedAt: this.now().toISOString() });
    this.audit.record({
      actor: 'endpoint',
      action: 'session.provision_failed',
      outcome: 'failure',
      sessionId: session.id,
      endpointId: session.endpointId,
      detail: { source, message },
    });
    await this.dispatchCleanup(session.id, 'endpoint_reported_failure');
    return this.repo.get(session.id) ?? session;
  }

  private applyCleanupReport(
    session: Session,
    report: CleanupReport,
    source: 'callback' | 'stdout',
  ): Session {
    // A clean cleanup deliberately leaves the existing message alone: it usually
    // explains why the session ended (a provisioning failure, say), and that is
    // what the operator needs to read afterwards.
    const message =
      report.status === 'clean'
        ? undefined
        : report.status === 'partial'
          ? `Cleanup left something behind: ${report.message ?? 'see the Action1 console'}`
          : `Cleanup failed: ${report.message ?? 'see the Action1 console'}. RustDesk may still be installed.`;

    // A failed cleanup still closes the session — but records the failure, and the
    // orphan sweep will try that endpoint again.
    const updated = this.repo.transition(session.id, 'closed', {
      cleanupStatus: report.status,
      ...(message === undefined ? {} : { message }),
      clearPassword: true,
    });

    this.audit.record({
      actor: 'endpoint',
      action: 'session.cleanup',
      outcome: report.status === 'failed' ? 'failure' : 'success',
      sessionId: session.id,
      endpointId: session.endpointId,
      detail: { source, status: report.status, verifiedRemoved: report.verifiedRemoved ?? null },
    });

    this.logger.info({ sessionId: session.id, status: report.status, source }, 'cleanup reported');
    return updated ?? session;
  }

  /** Move the session into `closing` and dispatch the cleanup script. */
  private async dispatchCleanup(sessionId: string, reason: string): Promise<void> {
    const session = this.repo.transition(sessionId, 'closing', {
      cleanupStatus: 'pending',
      clearPassword: true,
    });
    if (!session) {
      // Someone else already closed it, or the transition is illegal from here.
      return;
    }
    await this.dispatchCleanupScript(session, reason);
  }

  private async dispatchCleanupScript(session: Session, reason: string): Promise<void> {
    const token = this.callbackTokenForCleanup(session.id);
    const script = this.renderer.renderCleanup({
      sessionId: session.id,
      callbackUrl: this.callbackUrl(session.id, 'cleanup-report'),
      callbackToken: token,
    });

    try {
      const handle = await this.api.runScript({
        endpointId: session.endpointId,
        name: `A1 Mobile cleanup ${session.id.slice(0, 8)} (${reason})`,
        body: script,
        language: 'powershell',
      });
      this.repo.transition(session.id, 'closing', {
        cleanupExecutionId: handle.executionId,
        incrementCleanupAttempts: true,
      });
      this.logger.info(
        { sessionId: session.id, executionId: handle.executionId, reason },
        'cleanup dispatched',
      );
    } catch (error) {
      this.repo.transition(session.id, 'closing', { incrementCleanupAttempts: true });
      this.audit.record({
        actor: 'system',
        action: 'session.cleanup_dispatch',
        outcome: 'failure',
        sessionId: session.id,
        endpointId: session.endpointId,
        detail: { error: describe(error), reason },
      });
      this.logger.error(
        { err: describe(error), sessionId: session.id },
        'cleanup dispatch failed; will retry',
      );
    }
  }

  private callbackUrl(sessionId: string, kind: 'report' | 'cleanup-report'): string {
    return `${this.config.publicBaseUrl}/api/sessions/${sessionId}/${kind}`;
  }

  /**
   * Cleanup gets its own token, derived rather than stored.
   *
   * The provisioning token is single-use and already consumed by the time cleanup
   * runs, and cleanup may be dispatched several times (retry, expiry, sweep), so
   * a stored single-use token would not work. Derivation is safe here because a
   * cleanup report grants nothing — the worst a replay achieves is re-recording a
   * teardown status the server already has.
   */
  private callbackTokenForCleanup(sessionId: string): string {
    return deriveCleanupToken(sessionId, this.config.auth.cookieSecret);
  }

  private executionIdFor(sessionId: string): string | null {
    return this.repo.getInternals(sessionId)?.provisionExecutionId ?? null;
  }

  private cleanupExecutionIdFor(sessionId: string): string | null {
    return this.repo.getInternals(sessionId)?.cleanupExecutionId ?? null;
  }

  private cleanupAttemptsFor(sessionId: string): number {
    return this.repo.getInternals(sessionId)?.cleanupAttempts ?? 0;
  }
}

/**
 * Pull the first `A1M_RESULT:{json}` object out of script output.
 *
 * Scans for the marker and then brace-matches, because Action1 concatenates
 * output and may append trailing lines after the JSON.
 */
export function extractResultMarker(stdout: string): unknown | null {
  const marker = 'A1M_RESULT:';
  const start = stdout.lastIndexOf(marker);
  if (start === -1) return null;

  const jsonStart = stdout.indexOf('{', start);
  if (jsonStart === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = jsonStart; i < stdout.length; i++) {
    const char = stdout[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(stdout.slice(jsonStart, i + 1)) as unknown;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

export function deriveCleanupToken(sessionId: string, secret: string): string {
  return createHmac('sha256', secret).update(`cleanup:${sessionId}`).digest('base64url');
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}
