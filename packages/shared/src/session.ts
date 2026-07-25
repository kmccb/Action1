import { z } from 'zod';

/**
 * How a remote session is authorized.
 *
 * RustDesk always attaches to the endpoint's console session, so these are two
 * authorization models rather than two different desktops:
 *
 * - `attended`   the person at the machine taps Accept. No password exists.
 * - `unattended` password-gated with a per-session one-time password, no prompt.
 */
export const sessionModeSchema = z.enum(['attended', 'unattended']);
export type SessionMode = z.infer<typeof sessionModeSchema>;

/**
 * Session lifecycle. Forward-only; see `SESSION_TRANSITIONS` for legal moves.
 *
 *   created -> provisioning -> ready -> active -> closing -> closed
 *                    |           |        |         |
 *                    +-----------+--------+---------+--> failed (then closing)
 */
export const sessionStateSchema = z.enum([
  /** Row exists, provisioning script not yet dispatched to Action1. */
  'created',
  /** Script dispatched. Waiting for the endpoint to report its RustDesk ID. */
  'provisioning',
  /** RustDesk ID known. Operator can connect. */
  'ready',
  /** Operator opened the deep link at least once. */
  'active',
  /** Cleanup dispatched, waiting for confirmation. */
  'closing',
  /** Terminal. Cleanup confirmed, or the reaper gave up after retries. */
  'closed',
  /** Terminal-ish: provisioning failed. Always followed by cleanup. */
  'failed',
]);
export type SessionState = z.infer<typeof sessionStateSchema>;

export const SESSION_TRANSITIONS: Record<SessionState, readonly SessionState[]> = {
  // `created -> ready` covers a fast endpoint reporting in before the dispatch
  // response has been recorded. Rare, but it does happen on a warm agent.
  created: ['provisioning', 'ready', 'failed', 'closing'],
  provisioning: ['ready', 'failed', 'closing'],
  ready: ['active', 'closing', 'failed'],
  active: ['closing', 'failed'],
  closing: ['closed'],
  closed: [],
  // A failed session still has to be cleaned up: the provisioning script may
  // have installed RustDesk before whatever step failed.
  failed: ['closing', 'closed'],
};

export function canTransition(from: SessionState, to: SessionState): boolean {
  return SESSION_TRANSITIONS[from].includes(to);
}

/** States where the endpoint may still have RustDesk installed. */
export const OPEN_SESSION_STATES: readonly SessionState[] = [
  'created',
  'provisioning',
  'ready',
  'active',
  'closing',
  'failed',
];

export function isOpen(state: SessionState): boolean {
  return OPEN_SESSION_STATES.includes(state);
}

/** Coarse progress for the connecting screen. Keep in step with the UI copy. */
export const provisioningStepSchema = z.enum([
  'queued',
  'dispatched',
  'agent_picked_up',
  'installing',
  'ready',
]);
export type ProvisioningStep = z.infer<typeof provisioningStepSchema>;

export const createSessionRequestSchema = z.object({
  endpointId: z.string().min(1).max(200),
  mode: sessionModeSchema,
});
export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>;

/**
 * What the endpoint POSTs back to /api/sessions/:id/report.
 *
 * Authenticated with the session's single-use callback token, so it carries no
 * identity of its own.
 */
export const sessionReportSchema = z.object({
  status: z.enum(['ready', 'failed']),
  /** RustDesk ID, 9-10 digits in practice. Required when status is ready. */
  rustdeskId: z
    .string()
    .regex(/^[0-9]{6,16}$/, 'expected a numeric RustDesk ID')
    .optional(),
  rustdeskVersion: z.string().max(64).optional(),
  /** Short, operator-facing failure reason. Never include secrets. */
  message: z.string().max(2000).optional(),
  step: provisioningStepSchema.optional(),
});
export type SessionReport = z.infer<typeof sessionReportSchema>;

/** What cleanup.ps1 POSTs back to /api/sessions/:id/cleanup-report. */
export const cleanupReportSchema = z.object({
  status: z.enum(['clean', 'partial', 'failed']),
  message: z.string().max(2000).optional(),
  /** True when the script verified no RustDesk service/install/config remains. */
  verifiedRemoved: z.boolean().optional(),
});
export type CleanupReport = z.infer<typeof cleanupReportSchema>;

export const sessionSchema = z.object({
  id: z.string(),
  endpointId: z.string(),
  endpointName: z.string(),
  mode: sessionModeSchema,
  state: sessionStateSchema,
  step: provisioningStepSchema,
  /** Present once the endpoint has reported in. */
  rustdeskId: z.string().nullable(),
  /**
   * One-time connection password. Unattended sessions only, and only returned
   * while the session is connectable — never after it closes.
   */
  password: z.string().nullable(),
  /** rustdesk://<id> — pre-fills the ID; the scheme cannot carry a password. */
  deepLink: z.string().nullable(),
  /** Operator-facing message, e.g. why provisioning failed. */
  message: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
  closedAt: z.string().nullable(),
  cleanupStatus: z.enum(['pending', 'clean', 'partial', 'failed']).nullable(),
});
export type Session = z.infer<typeof sessionSchema>;
