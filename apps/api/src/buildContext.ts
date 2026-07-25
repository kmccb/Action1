import { join } from 'node:path';
import { Action1Client } from './action1/client.ts';
import { InventoryService } from './action1/inventory.ts';
import { UNVERIFIED_PATHS } from './action1/paths.ts';
import type { Action1Api } from './action1/types.ts';
import { AuditLog } from './audit.ts';
import { OperatorSessionStore } from './auth/operatorSessions.ts';
import type { Config } from './config.ts';
import { openDb, type Db } from './db/index.ts';
import { ScriptLibrary } from './scriptLibrary.ts';
import { SessionRepository } from './sessions/repository.ts';
import { SessionOrchestrator, type Logger } from './sessions/orchestrator.ts';
import type { AppContext } from './context.ts';

export interface BuildOptions {
  config: Config;
  logger: Logger;
  /** Override the Action1 client — used by tests and the fake-backed dev mode. */
  action1?: Action1Api;
  /** Override the database path; ':memory:' for tests. */
  dbPath?: string;
}

/**
 * Wire the application together.
 *
 * The only place that knows how the pieces fit, so tests can substitute the
 * Action1 side and an in-memory database while exercising everything else for
 * real.
 */
export function buildContext(options: BuildOptions): AppContext {
  const { config, logger } = options;
  const db: Db = openDb(options.dbPath ?? join(config.dataDir, 'a1m.sqlite'));

  const action1: Action1Api =
    options.action1 ??
    new Action1Client({
      baseUrl: config.action1.baseUrl,
      clientId: config.action1.clientId,
      clientSecret: config.action1.clientSecret,
      orgId: config.action1.orgId,
      allowlistGroupId: config.action1.allowlistGroupId,
      onRetry: ({ attempt, delayMs, reason }) =>
        logger.warn({ attempt, delayMs, reason }, 'retrying Action1 request'),
    });

  const audit = new AuditLog(db);
  const inventory = new InventoryService({
    api: action1,
    allowAllEndpoints: config.action1.allowAllEndpoints,
  });
  const operatorSessions = new OperatorSessionStore(db, config.auth.operatorTtlMinutes);
  const scriptLibrary = new ScriptLibrary();
  const repo = new SessionRepository(db);

  const orchestrator = new SessionOrchestrator({
    repo,
    api: action1,
    inventory,
    audit,
    config,
    logger,
  });

  if (!config.action1.useFake) {
    logger.warn(
      { paths: UNVERIFIED_PATHS },
      'these Action1 paths are inferred rather than confirmed — verify them against ' +
        'app.action1.com/apidocs and record the result in docs/action1-api-notes.md',
    );
  }

  return {
    config,
    db,
    logger,
    audit,
    action1,
    inventory,
    orchestrator,
    operatorSessions,
    scriptLibrary,
  };
}
