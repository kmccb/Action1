import { z } from 'zod';
import { endpointDetailSchema, endpointSummarySchema, curatedScriptSchema } from './endpoint.js';
import { sessionSchema } from './session.js';

export const loginRequestSchema = z.object({
  username: z.string().min(1).max(200),
  password: z.string().min(1).max(400),
  /** 6-digit TOTP code. Whitespace is stripped before validation. */
  totp: z.string().regex(/^[0-9]{6}$/, 'expected a 6-digit code'),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const meResponseSchema = z.object({
  username: z.string(),
  /** Server's session TTL in minutes, so the UI can show the expiry honestly. */
  sessionTtlMinutes: z.number(),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

export const endpointListResponseSchema = z.object({
  endpoints: z.array(endpointSummarySchema),
  /** When the underlying Action1 inventory snapshot was taken. */
  fetchedAt: z.string(),
  /** True when served from cache rather than a fresh Action1 call. */
  cached: z.boolean(),
});
export type EndpointListResponse = z.infer<typeof endpointListResponseSchema>;

export const endpointDetailResponseSchema = z.object({
  endpoint: endpointDetailSchema,
  fetchedAt: z.string(),
});
export type EndpointDetailResponse = z.infer<typeof endpointDetailResponseSchema>;

export const sessionResponseSchema = z.object({ session: sessionSchema });
export type SessionResponse = z.infer<typeof sessionResponseSchema>;

export const sessionListResponseSchema = z.object({ sessions: z.array(sessionSchema) });
export type SessionListResponse = z.infer<typeof sessionListResponseSchema>;

export const scriptListResponseSchema = z.object({ scripts: z.array(curatedScriptSchema) });
export type ScriptListResponse = z.infer<typeof scriptListResponseSchema>;

export const quickActionResponseSchema = z.object({
  accepted: z.boolean(),
  /** Action1's execution id, for correlating in the Action1 console. */
  executionId: z.string().nullable(),
  message: z.string(),
});
export type QuickActionResponse = z.infer<typeof quickActionResponseSchema>;

/** Uniform error body. `code` is stable; `message` is operator-facing text. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

export const ERROR_CODES = {
  unauthorized: 'unauthorized',
  invalidCredentials: 'invalid_credentials',
  rateLimited: 'rate_limited',
  notFound: 'not_found',
  validation: 'validation',
  endpointNotConnectable: 'endpoint_not_connectable',
  sessionConflict: 'session_conflict',
  action1Unavailable: 'action1_unavailable',
  internal: 'internal',
} as const;
export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
