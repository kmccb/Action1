import type { Config } from './config.ts';
import type { Db } from './db/index.ts';
import type { AuditLog } from './audit.ts';
import type { InventoryService } from './action1/inventory.ts';
import type { Action1Api } from './action1/types.ts';
import type { OperatorSessionStore } from './auth/operatorSessions.ts';
import type { SessionOrchestrator, Logger } from './sessions/orchestrator.ts';
import type { ScriptLibrary } from './scriptLibrary.ts';

/** Everything the routes need, assembled once at startup. */
export interface AppContext {
  config: Config;
  db: Db;
  logger: Logger;
  audit: AuditLog;
  action1: Action1Api;
  inventory: InventoryService;
  orchestrator: SessionOrchestrator;
  operatorSessions: OperatorSessionStore;
  scriptLibrary: ScriptLibrary;
}
