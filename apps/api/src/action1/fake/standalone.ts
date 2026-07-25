import { FakeAction1 } from './server.ts';

/**
 * Run the fake Action1 API on its own, so the real API process can point at it
 * over the network exactly as it would point at Action1.
 *
 * Useful when you want the fake to survive an API restart, or to poke at it with
 * curl. For ordinary development, `pnpm --filter @a1m/api dev:fake` runs it
 * in-process instead.
 */
const port = Number(process.env.A1M_FAKE_ACTION1_PORT ?? 8788);
const fake = new FakeAction1({
  orgId: process.env.A1M_ACTION1_ORG_ID ?? 'org-fake',
  clientId: process.env.A1M_ACTION1_CLIENT_ID ?? 'fake-client-id',
  clientSecret: process.env.A1M_ACTION1_CLIENT_SECRET ?? 'fake-client-secret',
  allowlistGroupId: process.env.A1M_ALLOWLIST_GROUP_ID ?? 'group-remote-support',
  logLevel: 'info',
});

const url = await fake.listen(port, '0.0.0.0');
process.stdout.write(`fake Action1 listening on ${url}\n`);
process.stdout.write(`  org: ${fake.orgId}\n`);
process.stdout.write('  point A1M_ACTION1_BASE_URL at the address above\n');

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void fake.close().then(() => process.exit(0));
  });
}
