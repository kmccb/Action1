import { resolve } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import { ERROR_CODES } from '@a1m/shared';
import type { AppContext } from './context.ts';
import { authRoutes } from './routes/auth.ts';
import { endpointRoutes } from './routes/endpoints.ts';
import { sessionRoutes } from './routes/sessions.ts';

function isHttpError(error: unknown): error is { statusCode?: number } {
  return typeof error === 'object' && error !== null && 'statusCode' in error;
}

export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: ctx.config.logLevel },
    // The API sits behind Caddy, so client IPs arrive in X-Forwarded-For. This is
    // what makes the login rate limit meaningful rather than limiting the proxy.
    trustProxy: true,
    bodyLimit: 256 * 1024,
  });

  app.setErrorHandler((error: unknown, request, reply) => {
    const status = (isHttpError(error) ? error.statusCode : undefined) ?? 500;
    if (status >= 500) {
      request.log.error({ err: error }, 'unhandled request error');
    }
    // Never echo internal error text to the client; the log has the detail.
    void reply.status(status).send({
      error: {
        code: status >= 500 ? ERROR_CODES.internal : ERROR_CODES.validation,
        message: status >= 500 ? 'Something went wrong on the server.' : 'That request could not be processed.',
      },
    });
  });

  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.status(404).send({
        error: { code: ERROR_CODES.notFound, message: 'No such endpoint.' },
      });
    }
    // Single-page app: unknown non-API paths fall through to index.html.
    if (ctx.config.serveStatic) {
      return reply.sendFile('index.html');
    }
    return reply.status(404).send({ error: { code: ERROR_CODES.notFound, message: 'Not found.' } });
  });

  await app.register(cookie, { secret: ctx.config.auth.cookieSecret });

  await app.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
    // Endpoint callbacks must never be rate-limited away: dropping one costs the
    // operator the whole provisioning timeout.
    allowList: (request) => /^\/api\/sessions\/[^/]+\/(report|cleanup-report)$/.test(request.url),
  });

  if (ctx.config.corsOrigins.length > 0) {
    app.addHook('onRequest', async (request, reply) => {
      const origin = request.headers.origin;
      if (origin && ctx.config.corsOrigins.includes(origin)) {
        reply.header('access-control-allow-origin', origin);
        reply.header('access-control-allow-credentials', 'true');
        reply.header('access-control-allow-headers', 'content-type');
        reply.header('access-control-allow-methods', 'GET,POST,OPTIONS');
      }
      if (request.method === 'OPTIONS') {
        return reply.status(204).send();
      }
    });
  }

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-frame-options', 'DENY');
    return payload;
  });

  app.get('/api/health', async () => ({
    ok: true,
    version: 1,
    openSessions: ctx.orchestrator.listOpen().length,
  }));

  await app.register(authRoutes(ctx));
  await app.register(endpointRoutes(ctx));
  await app.register(sessionRoutes(ctx));

  // The pinned RustDesk installer, when no separate web server is fronting this
  // deployment (Synology, where DSM already owns 80/443).
  //
  // Registered before the PWA's catch-all mount so /dist/* wins, and with
  // decorateReply:false because only the first @fastify/static registration may
  // decorate reply.sendFile.
  //
  // Deliberately unauthenticated: endpoints fetch it during provisioning, before
  // any session exists to authenticate as. That is safe because it serves one
  // public RustDesk build, and provision.ps1 verifies its SHA-256 before running
  // the installer.
  if (ctx.config.installerDir) {
    const root = resolve(ctx.config.installerDir);
    await app.register(import('@fastify/static'), {
      root,
      prefix: '/dist/',
      decorateReply: false,
      index: false,
      // No directory listing: the endpoint asks for a known filename.
      list: false,
      dotfiles: 'deny',
    });
    ctx.logger.info({ root }, 'serving the RustDesk installer at /dist/');
  }

  if (ctx.config.serveStatic) {
    const root = resolve(ctx.config.staticDir);
    // This mount is the one that decorates reply.sendFile, so the SPA fallback in
    // setNotFoundHandler resolves index.html against the PWA root.
    await app.register(import('@fastify/static'), { root, prefix: '/' });
    ctx.logger.info({ root }, 'serving the PWA from this process');
    // Long-cache hashed assets, never cache the shell.
    app.addHook('onSend', async (request, reply, payload) => {
      if (request.url.startsWith('/assets/')) {
        reply.header('cache-control', 'public, max-age=31536000, immutable');
      } else if (!request.url.startsWith('/api/')) {
        reply.header('cache-control', 'no-cache');
      }
      return payload;
    });
  }

  return app;
}
