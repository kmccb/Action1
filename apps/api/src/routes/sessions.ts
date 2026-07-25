import { ERROR_CODES, createSessionRequestSchema } from '@a1m/shared';
import type { FastifyPluginAsync } from 'fastify';
import { bearerToken, requireOperator, sendError } from './helpers.ts';
import type { AppContext } from '../context.ts';

export function sessionRoutes(ctx: AppContext): FastifyPluginAsync {
  return async (app) => {
    app.get('/api/sessions', async (request, reply) => {
      if (!requireOperator(ctx, request, reply)) return reply;
      return { sessions: ctx.orchestrator.listOpen() };
    });

    app.get('/api/sessions/recent', async (request, reply) => {
      if (!requireOperator(ctx, request, reply)) return reply;
      return { sessions: ctx.orchestrator.listRecent(50) };
    });

    app.post('/api/sessions', async (request, reply) => {
      const operator = requireOperator(ctx, request, reply);
      if (!operator) return reply;

      const parsed = createSessionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return sendError(
          reply,
          400,
          ERROR_CODES.validation,
          parsed.error.issues[0]?.message ?? 'Invalid request.',
        );
      }

      const result = await ctx.orchestrator.create({
        endpointId: parsed.data.endpointId,
        mode: parsed.data.mode,
        operator,
      });

      if (!result.ok) {
        const status =
          result.code === 'session_conflict' ? 409 : result.code === 'action1_unavailable' ? 502 : 400;
        return sendError(reply, status, ERROR_CODES[toErrorKey(result.code)], result.message);
      }

      return reply.status(201).send({ session: result.session });
    });

    app.get<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
      if (!requireOperator(ctx, request, reply)) return reply;
      const session = ctx.orchestrator.get(request.params.id);
      if (!session) return sendError(reply, 404, ERROR_CODES.notFound, 'No such session.');
      return { session };
    });

    /** Recorded when the operator actually opens the RustDesk deep link. */
    app.post<{ Params: { id: string } }>('/api/sessions/:id/connect', async (request, reply) => {
      const operator = requireOperator(ctx, request, reply);
      if (!operator) return reply;
      const session = ctx.orchestrator.markActive(request.params.id, operator);
      if (!session) return sendError(reply, 404, ERROR_CODES.notFound, 'No such session.');
      return { session };
    });

    app.post<{ Params: { id: string } }>('/api/sessions/:id/end', async (request, reply) => {
      const operator = requireOperator(ctx, request, reply);
      if (!operator) return reply;
      const session = await ctx.orchestrator.end(request.params.id, operator);
      if (!session) return sendError(reply, 404, ERROR_CODES.notFound, 'No such session.');
      return { session };
    });

    // --- endpoint callbacks --------------------------------------------------
    // Authenticated by the session's callback token, not an operator cookie.
    // These are the only routes an endpoint may reach.

    app.post<{ Params: { id: string } }>('/api/sessions/:id/report', async (request, reply) => {
      const token = bearerToken(request);
      if (!token) return sendError(reply, 401, ERROR_CODES.unauthorized, 'Missing callback token.');

      const result = await ctx.orchestrator.handleReport(request.params.id, token, request.body);
      if (!result.ok) {
        const status = result.code === 'not_found' ? 404 : result.code === 'validation' ? 400 : 401;
        return sendError(reply, status, ERROR_CODES[toErrorKey(result.code)], result.message);
      }
      return { ok: true };
    });

    app.post<{ Params: { id: string } }>('/api/sessions/:id/cleanup-report', async (request, reply) => {
      const token = bearerToken(request);
      if (!token) return sendError(reply, 401, ERROR_CODES.unauthorized, 'Missing callback token.');

      const result = await ctx.orchestrator.handleCleanupReport(request.params.id, token, request.body);
      if (!result.ok) {
        const status = result.code === 'not_found' ? 404 : result.code === 'validation' ? 400 : 401;
        return sendError(reply, status, ERROR_CODES[toErrorKey(result.code)], result.message);
      }
      return { ok: true };
    });
  };
}

type ErrorKey = keyof typeof ERROR_CODES;

function toErrorKey(code: string): ErrorKey {
  const map: Record<string, ErrorKey> = {
    endpoint_not_connectable: 'endpointNotConnectable',
    session_conflict: 'sessionConflict',
    action1_unavailable: 'action1Unavailable',
    not_found: 'notFound',
    unauthorized: 'unauthorized',
    validation: 'validation',
  };
  return map[code] ?? 'internal';
}
