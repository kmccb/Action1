import { z } from 'zod';

export const endpointStatusSchema = z.enum(['online', 'offline', 'unknown']);
export type EndpointStatus = z.infer<typeof endpointStatusSchema>;

/** Normalized view of an Action1 managed endpoint — the list row. */
export const endpointSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  status: endpointStatusSchema,
  os: z.string().nullable(),
  /** ISO timestamp of last Action1 agent check-in, if reported. */
  lastSeen: z.string().nullable(),
  loggedOnUser: z.string().nullable(),
  /**
   * False when the endpoint is outside the configured allowlist group, or its
   * platform can't host a session. The UI disables Connect and says why.
   */
  connectable: z.boolean(),
  notConnectableReason: z.string().nullable(),
});
export type EndpointSummary = z.infer<typeof endpointSummarySchema>;

export const endpointDetailSchema = endpointSummarySchema.extend({
  manufacturer: z.string().nullable(),
  model: z.string().nullable(),
  serialNumber: z.string().nullable(),
  ipAddress: z.string().nullable(),
  osVersion: z.string().nullable(),
  cpu: z.string().nullable(),
  totalMemoryBytes: z.number().nullable(),
  /** Present when Action1 reports pending updates for this endpoint. */
  pendingUpdates: z.number().nullable(),
  rebootRequired: z.boolean().nullable(),
  /** Sessions opened against this endpoint that are not yet closed. */
  openSessionIds: z.array(z.string()),
});
export type EndpointDetail = z.infer<typeof endpointDetailSchema>;

/** Quick actions that work well on a phone, executed through Action1. */
export const quickActionSchema = z.enum(['reboot', 'refresh_inventory', 'run_script']);
export type QuickAction = z.infer<typeof quickActionSchema>;

export const quickActionRequestSchema = z
  .object({
    action: quickActionSchema,
    /** Required for run_script: id of an entry in the curated script list. */
    scriptId: z.string().min(1).max(200).optional(),
  })
  .refine((v) => v.action !== 'run_script' || !!v.scriptId, {
    message: 'scriptId is required when action is run_script',
    path: ['scriptId'],
  });
export type QuickActionRequest = z.infer<typeof quickActionRequestSchema>;

/**
 * A script the operator is allowed to run from the phone. Curated in config so
 * the app can never run arbitrary code on an endpoint.
 */
export const curatedScriptSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  /** Shown as a confirmation step for anything disruptive. */
  destructive: z.boolean(),
});
export type CuratedScript = z.infer<typeof curatedScriptSchema>;
