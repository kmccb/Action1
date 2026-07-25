import { ERROR_CODES, type ErrorCode } from '@a1m/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.ts';
import { SESSION_COOKIE } from './auth.ts';

export function sendError(
  reply: FastifyReply,
  status: number,
  code: ErrorCode,
  message: string,
): FastifyReply {
  return reply.status(status).send({ error: { code, message } });
}

/**
 * Require a signed-in operator. Returns the username, or replies 401 and returns
 * null — callers must return immediately when they get null.
 */
export function requireOperator(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
): string | null {
  const session = ctx.operatorSessions.verify(request.cookies[SESSION_COOKIE]);
  if (!session) {
    void sendError(reply, 401, ERROR_CODES.unauthorized, 'Sign in to continue.');
    return null;
  }
  return session.username;
}

/** Extract a bearer token, for endpoint callbacks. */
export function bearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token === '' ? null : token;
}
