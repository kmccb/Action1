import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { buildContext } from '../src/buildContext.ts';
import { loadConfig } from '../src/config.ts';
import { FakeAction1 } from '../src/action1/fake/server.ts';
import { silentLogger, TEST_PASSWORD_HASH, TEST_TOTP_SECRET } from './support/harness.ts';

/**
 * The installer route exists so a Synology deployment does not need Caddy — DSM
 * already owns ports 80 and 443. Endpoints download the RustDesk MSI from it
 * during provisioning, unauthenticated, so its containment matters.
 */

let app: FastifyInstance | null = null;
let fake: FakeAction1 | null = null;
let tempRoot: string;
let installerDir: string;
let pwaDir: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'a1m-static-'));
  installerDir = join(tempRoot, 'installer');
  pwaDir = join(tempRoot, 'pwa');
  mkdirSync(installerDir);
  mkdirSync(pwaDir);
  writeFileSync(join(installerDir, 'rustdesk.msi'), 'pretend-msi-bytes');
  writeFileSync(join(pwaDir, 'index.html'), '<!doctype html><title>A1 Mobile</title>');
  // A file outside the installer directory, to prove traversal cannot reach it.
  writeFileSync(join(tempRoot, 'secret.txt'), 'must not be reachable');
});

afterEach(async () => {
  await app?.close();
  await fake?.close();
  app = null;
  fake = null;
  rmSync(tempRoot, { recursive: true, force: true });
});

async function build(options: { installer: boolean }): Promise<FastifyInstance> {
  fake = new FakeAction1({ orgId: 'org-test' });
  const baseUrl = await fake.listen(0);

  const config = loadConfig({
    NODE_ENV: 'test',
    PORT: '8787',
    LOG_LEVEL: 'fatal',
    A1M_PUBLIC_BASE_URL: 'http://127.0.0.1:8787',
    A1M_DATA_DIR: tempRoot,
    A1M_SERVE_STATIC: 'true',
    A1M_STATIC_DIR: pwaDir,
    ...(options.installer ? { A1M_INSTALLER_DIR: installerDir } : {}),
    A1M_ACTION1_BASE_URL: baseUrl,
    A1M_ACTION1_CLIENT_ID: 'fake-client-id',
    A1M_ACTION1_CLIENT_SECRET: 'fake-client-secret',
    A1M_ACTION1_ORG_ID: 'org-test',
    A1M_ALLOWLIST_GROUP_ID: 'group-remote-support',
    A1M_RUSTDESK_RELAY_HOST: 'rd.test.example',
    A1M_RUSTDESK_PUBLIC_KEY: 'key=',
    A1M_RUSTDESK_MSI_URL: 'https://a1m.test.example/dist/rustdesk.msi',
    A1M_ADMIN_USERNAME: 'operator',
    A1M_ADMIN_PASSWORD_HASH: TEST_PASSWORD_HASH,
    A1M_ADMIN_TOTP_SECRET: TEST_TOTP_SECRET,
    A1M_COOKIE_SECRET: 'test-cookie-secret-at-least-32-characters-long',
    A1M_COOKIE_SECURE: 'false',
  });

  const ctx = buildContext({ config, logger: silentLogger(), dbPath: ':memory:' });
  const instance = await buildApp(ctx);
  app = instance;
  return instance;
}

describe('installer route', () => {
  it('serves the pinned installer without authentication', async () => {
    const instance = await build({ installer: true });

    // No cookie: an endpoint has no session to authenticate with at this point.
    const response = await instance.inject({ method: 'GET', url: '/dist/rustdesk.msi' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('pretend-msi-bytes');
  });

  it('does not serve anything outside the installer directory', async () => {
    const instance = await build({ installer: true });

    // Note: a URL like /dist/../secret.txt is normalized to /secret.txt by the
    // router before it ever reaches the static mount, so it lands on the SPA
    // fallback and returns the app shell — a 200, but not the file. What must
    // hold in every case is that the file's contents are never returned.
    for (const url of [
      '/dist/../secret.txt',
      '/dist/%2e%2e/secret.txt',
      '/dist/..%2fsecret.txt',
      '/dist/....//secret.txt',
      '/dist/..%252fsecret.txt',
    ]) {
      const response = await instance.inject({ method: 'GET', url });
      expect(response.body, url).not.toContain('must not be reachable');
    }
  });

  it('refuses escape attempts that stay within the /dist prefix', async () => {
    const instance = await build({ installer: true });

    // These reach the static handler with the prefix intact, so it — not the
    // router — has to reject them.
    for (const url of ['/dist/..%2fsecret.txt', '/dist/subdir/..%2f..%2fsecret.txt']) {
      const response = await instance.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(403);
    }
  });

  it('does not list the directory', async () => {
    const instance = await build({ installer: true });
    const response = await instance.inject({ method: 'GET', url: '/dist/' });
    expect(response.statusCode).not.toBe(200);
  });

  it('is absent when no installer directory is configured', async () => {
    const instance = await build({ installer: false });
    const response = await instance.inject({ method: 'GET', url: '/dist/rustdesk.msi' });
    // Falls through to the SPA handler rather than serving a file.
    expect(response.body).not.toBe('pretend-msi-bytes');
  });
});

describe('PWA serving alongside the installer route', () => {
  it('still serves the app shell at the root', async () => {
    const instance = await build({ installer: true });
    const response = await instance.inject({ method: 'GET', url: '/' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('A1 Mobile');
  });

  it('falls back to the app shell for client-side routes', async () => {
    // This is the check that catches the sendFile decoration going to the wrong
    // root: with both mounts registered, index.html must still resolve against
    // the PWA directory.
    const instance = await build({ installer: true });
    const response = await instance.inject({ method: 'GET', url: '/sessions/abc-123' });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('A1 Mobile');
  });

  it('keeps API 404s as JSON rather than the app shell', async () => {
    const instance = await build({ installer: true });
    const response = await instance.inject({ method: 'GET', url: '/api/nope' });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'not_found' } });
  });
});
