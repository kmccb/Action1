import { ERROR_CODES, quickActionRequestSchema } from '@a1m/shared';
import type { FastifyPluginAsync } from 'fastify';
import { requireOperator, sendError } from './helpers.ts';
import type { AppContext } from '../context.ts';

export function endpointRoutes(ctx: AppContext): FastifyPluginAsync {
  return async (app) => {
    app.get<{ Querystring: { refresh?: string } }>('/api/endpoints', async (request, reply) => {
      if (!requireOperator(ctx, request, reply)) return reply;
      try {
        const snapshot = await ctx.inventory.list({ force: request.query.refresh === 'true' });
        return snapshot;
      } catch (error) {
        ctx.logger.error({ err: String(error) }, 'endpoint list failed');
        return sendError(
          reply,
          502,
          ERROR_CODES.action1Unavailable,
          'Could not reach Action1. Check the server logs and your API credentials.',
        );
      }
    });

    app.get<{ Params: { id: string } }>('/api/endpoints/:id', async (request, reply) => {
      if (!requireOperator(ctx, request, reply)) return reply;
      try {
        const endpoint = await ctx.inventory.get(request.params.id);
        if (!endpoint) return sendError(reply, 404, ERROR_CODES.notFound, 'No such endpoint.');

        // Surface open sessions here so the detail screen can offer "resume" or
        // "end" instead of a Connect button that would 409.
        const openSessionIds = ctx.orchestrator
          .listOpen()
          .filter((session) => session.endpointId === endpoint.id)
          .map((session) => session.id);

        return {
          endpoint: { ...endpoint, openSessionIds },
          fetchedAt: new Date().toISOString(),
        };
      } catch (error) {
        ctx.logger.error({ err: String(error), endpointId: request.params.id }, 'endpoint detail failed');
        return sendError(reply, 502, ERROR_CODES.action1Unavailable, 'Could not reach Action1.');
      }
    });

    app.get('/api/scripts', async (request, reply) => {
      if (!requireOperator(ctx, request, reply)) return reply;
      return { scripts: ctx.scriptLibrary.list() };
    });

    app.post<{ Params: { id: string } }>('/api/endpoints/:id/actions', async (request, reply) => {
      const operator = requireOperator(ctx, request, reply);
      if (!operator) return reply;

      const parsed = quickActionRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        return sendError(
          reply,
          400,
          ERROR_CODES.validation,
          parsed.error.issues[0]?.message ?? 'Invalid request.',
        );
      }
      const { action, scriptId } = parsed.data;
      const endpointId = request.params.id;

      // Quick actions are bounded by the same allowlist as sessions: the phone
      // must not be able to touch endpoints outside the configured group.
      const check = await ctx.inventory.assertConnectable(endpointId).catch(() => null);
      if (!check) {
        return sendError(reply, 502, ERROR_CODES.action1Unavailable, 'Could not reach Action1.');
      }
      if (!check.ok) {
        ctx.audit.record({
          actor: operator,
          action: `endpoint.${action}`,
          outcome: 'denied',
          endpointId,
          detail: { reason: check.reason, scriptId: scriptId ?? null },
        });
        return sendError(reply, 403, ERROR_CODES.endpointNotConnectable, check.reason);
      }

      try {
        const handle = await dispatch();
        ctx.audit.record({
          actor: operator,
          action: `endpoint.${action}`,
          outcome: 'success',
          endpointId,
          detail: { scriptId: scriptId ?? null, executionId: handle.executionId },
        });
        return {
          accepted: true,
          executionId: handle.executionId,
          message: describeAction(action, scriptId),
        };
      } catch (error) {
        ctx.logger.error({ err: String(error), endpointId, action }, 'quick action failed');
        ctx.audit.record({
          actor: operator,
          action: `endpoint.${action}`,
          outcome: 'failure',
          endpointId,
          detail: { scriptId: scriptId ?? null, error: String(error) },
        });
        return sendError(
          reply,
          502,
          ERROR_CODES.action1Unavailable,
          'Action1 would not accept that request.',
        );
      }

      async function dispatch(): Promise<{ executionId: string }> {
        if (action === 'reboot') return ctx.action1.rebootEndpoint(endpointId);
        if (action === 'refresh_inventory') {
          const handle = await ctx.action1.refreshInventory(endpointId);
          ctx.inventory.invalidate();
          return handle;
        }
        const script = scriptId ? ctx.scriptLibrary.get(scriptId) : null;
        if (!script) throw new Error(`unknown script '${scriptId}'`);
        return ctx.action1.runScript({
          endpointId,
          name: `A1 Mobile: ${script.name}`,
          body: script.body,
          language: 'powershell',
        });
      }
    });
  };
}

function describeAction(action: string, scriptId: string | undefined): string {
  if (action === 'reboot') return 'Reboot requested. The endpoint will restart shortly.';
  if (action === 'refresh_inventory') return 'Inventory refresh requested.';
  return `Script '${scriptId}' dispatched. Check the Action1 console for its output.`;
}
