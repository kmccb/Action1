import { ERROR_CODES, loginRequestSchema } from '@a1m/shared';
import type { FastifyPluginAsync } from 'fastify';
import { verifyPassword, safeEqual } from '../auth/password.ts';
import { verifyTotp } from '../auth/totp.ts';
import { sendError } from './helpers.ts';
import type { AppContext } from '../context.ts';

export const SESSION_COOKIE = 'a1m_session';

export function authRoutes(ctx: AppContext): FastifyPluginAsync {
  return async (app) => {
    // Login is the one unauthenticated write path, so it gets its own tighter
    // limit on top of the global one.
    await app.register(async (scoped) => {
      await scoped.register(import('@fastify/rate-limit'), {
        max: 10,
        timeWindow: '5 minutes',
        keyGenerator: (request) => request.ip,
      });

      scoped.post('/api/auth/login', async (request, reply) => {
        const parsed = loginRequestSchema.safeParse(request.body);
        if (!parsed.success) {
          return sendError(reply, 400, ERROR_CODES.validation, 'Enter a username, password, and 6-digit code.');
        }
        const { username, password, totp } = parsed.data;

        // Always run every check, so a wrong username and a wrong password take
        // the same time and reveal the same message.
        const usernameOk = safeEqual(username, ctx.config.auth.username);
        const passwordOk = await verifyPassword(password, ctx.config.auth.passwordHash);
        const totpMatch = verifyTotp(ctx.config.auth.totpSecret, totp);

        if (!usernameOk || !passwordOk || !totpMatch) {
          ctx.audit.record({
            actor: username.slice(0, 100),
            action: 'auth.login',
            outcome: 'denied',
            detail: {
              reason: !usernameOk || !passwordOk ? 'bad_credentials' : 'bad_totp',
              ip: request.ip,
            },
          });
          return sendError(
            reply,
            401,
            ERROR_CODES.invalidCredentials,
            'That username, password, or code was not right.',
          );
        }

        // Reject a code already used in this step, so capturing one code off a
        // shoulder-surf does not buy a second login inside its 90-second window.
        const replayed = ctx.db
          .prepare('SELECT 1 FROM totp_used WHERE username = ? AND step = ?')
          .get(ctx.config.auth.username, totpMatch.step);
        if (replayed) {
          ctx.audit.record({
            actor: username.slice(0, 100),
            action: 'auth.login',
            outcome: 'denied',
            detail: { reason: 'totp_replay', ip: request.ip },
          });
          return sendError(
            reply,
            401,
            ERROR_CODES.invalidCredentials,
            'That code was already used. Wait for the next one.',
          );
        }
        ctx.db
          .prepare('INSERT INTO totp_used (username, step, used_at) VALUES (?, ?, ?)')
          .run(ctx.config.auth.username, totpMatch.step, new Date().toISOString());

        const { token } = ctx.operatorSessions.create(
          ctx.config.auth.username,
          request.headers['user-agent'],
        );

        ctx.audit.record({
          actor: ctx.config.auth.username,
          action: 'auth.login',
          outcome: 'success',
          detail: { ip: request.ip },
        });

        reply.setCookie(SESSION_COOKIE, token, {
          httpOnly: true,
          sameSite: 'strict',
          secure: ctx.config.auth.cookieSecure,
          path: '/',
          maxAge: ctx.config.auth.operatorTtlMinutes * 60,
        });

        return {
          username: ctx.config.auth.username,
          sessionTtlMinutes: ctx.config.auth.operatorTtlMinutes,
        };
      });
    });

    app.post('/api/auth/logout', async (request, reply) => {
      const token = request.cookies[SESSION_COOKIE];
      if (token) ctx.operatorSessions.destroy(token);
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return { ok: true };
    });

    app.get('/api/auth/me', async (request, reply) => {
      const session = ctx.operatorSessions.verify(request.cookies[SESSION_COOKIE]);
      if (!session) {
        return sendError(reply, 401, ERROR_CODES.unauthorized, 'Sign in to continue.');
      }
      return {
        username: session.username,
        sessionTtlMinutes: ctx.config.auth.operatorTtlMinutes,
      };
    });
  };
}
