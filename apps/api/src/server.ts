import { buildApp } from './app.ts';
import { buildContext } from './buildContext.ts';
import { loadConfig } from './config.ts';
import { FakeAction1 } from './action1/fake/server.ts';

/**
 * Process entry point. Boots the API, starts the session reaper, and shuts both
 * down cleanly — an abrupt exit mid-provision is exactly the case the reaper has
 * to recover from on the next start.
 */
async function main(): Promise<void> {
  const config = loadConfig();

  // Dev convenience: run a fake Action1 in-process and point the real client at
  // it. Refused in production by config validation.
  let fake: FakeAction1 | null = null;
  let baseUrl = config.action1.baseUrl;
  if (config.action1.useFake) {
    fake = new FakeAction1({
      orgId: config.action1.orgId,
      clientId: config.action1.clientId,
      clientSecret: config.action1.clientSecret,
      allowlistGroupId: config.action1.allowlistGroupId ?? 'group-remote-support',
      logLevel: 'warn',
    });
    baseUrl = await fake.listen(config.action1.fakePort);
  }

  const context = buildContext({
    config: { ...config, action1: { ...config.action1, baseUrl } },
    logger: consoleLogger(config.logLevel),
  });

  const app = await buildApp(context);
  context.orchestrator.start();

  if (fake) {
    app.log.warn({ baseUrl }, 'using the FAKE Action1 API — no real endpoints will be touched');
  }

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info({ signal }, 'shutting down');
    context.orchestrator.stop();
    await app.close();
    if (fake) await fake.close();
    context.db.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    {
      publicBaseUrl: config.publicBaseUrl,
      sessionTtlMinutes: config.sessions.ttlMinutes,
      allowlistGroupId: config.action1.allowlistGroupId ?? '(none — whole fleet allowed)',
    },
    'A1 Mobile API ready',
  );
}

/**
 * Minimal logger for the composition root, before Fastify's own logger exists.
 * Fastify uses its own from that point on.
 */
function consoleLogger(level: string) {
  const levels = ['fatal', 'error', 'warn', 'info', 'debug', 'trace'];
  const threshold = levels.indexOf(level);
  const emit = (name: string, index: number) => (obj: unknown, msg?: string) => {
    if (index > threshold) return;
    const line = msg ?? '';
    const detail = obj && typeof obj === 'object' ? JSON.stringify(obj) : String(obj ?? '');
    process.stdout.write(`${new Date().toISOString()} ${name.toUpperCase()} ${line} ${detail}\n`);
  };
  return {
    error: emit('error', 1),
    warn: emit('warn', 2),
    info: emit('info', 3),
    debug: emit('debug', 4),
  };
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
