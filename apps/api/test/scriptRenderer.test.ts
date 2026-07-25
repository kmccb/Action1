import { describe, expect, it } from 'vitest';
import { ScriptRenderer, quoteForPowerShell } from '../src/sessions/scriptRenderer.ts';
import { parseScriptParams } from '../src/action1/fake/server.ts';
import { ScriptLibrary } from '../src/scriptLibrary.ts';
import { AuditLog } from '../src/audit.ts';
import { openDb } from '../src/db/index.ts';

const baseParams = {
  sessionId: 'session-123',
  callbackUrl: 'https://a1m.example/api/sessions/session-123/report',
  callbackToken: 'token-abc',
  relayHost: 'rd.example.com',
  relayPublicKey: 'abc123=',
  msiUrl: 'https://files.example/rustdesk.msi',
  msiSha256: undefined,
} as const;

describe('script rendering', () => {
  it('produces a script the endpoint can parse its parameters out of', () => {
    const script = new ScriptRenderer().renderProvision({
      ...baseParams,
      mode: 'unattended',
      password: 'Abcd2345Efgh67',
    });

    const params = parseScriptParams(script);
    expect(params).toMatchObject({
      kind: 'provision',
      sessionId: 'session-123',
      callbackUrl: baseParams.callbackUrl,
      callbackToken: 'token-abc',
      mode: 'unattended',
    });
    // The body must still be there, not just the header.
    expect(script).toContain('function Send-Result');
    expect(script).toContain('Install-RustDesk');
  });

  it('includes the MSI hash only when one is configured', () => {
    const renderer = new ScriptRenderer();
    const withHash = renderer.renderProvision({
      ...baseParams,
      mode: 'attended',
      password: '',
      msiSha256: 'a'.repeat(64),
    });
    const without = renderer.renderProvision({ ...baseParams, mode: 'attended', password: '' });

    expect(withHash).toContain(`$A1MMsiSha256 = '${'a'.repeat(64)}'`);
    expect(without).toContain("$A1MMsiSha256 = ''");
  });

  it('renders a cleanup script distinguishable from provisioning', () => {
    const script = new ScriptRenderer().renderCleanup({
      sessionId: 'session-123',
      callbackUrl: 'https://a1m.example/api/sessions/session-123/cleanup-report',
      callbackToken: 'token-abc',
    });

    expect(parseScriptParams(script).kind).toBe('cleanup');
    expect(script).toContain('Uninstall-RustDesk');
    expect(script).toContain('Test-RustDeskGone');
  });
});

describe('PowerShell value escaping', () => {
  it('doubles single quotes, which is the correct escape inside single quotes', () => {
    expect(quoteForPowerShell("O'Brien", 'name')).toBe("O''Brien");
  });

  it('refuses newlines and null bytes rather than escaping them', () => {
    // A newline cannot be escaped inside a single-quoted PowerShell string, so
    // accepting one would mean injecting a new statement onto an endpoint.
    for (const hostile of ['a\nb', 'a\r\nb', 'a\0b']) {
      expect(() => quoteForPowerShell(hostile, 'field')).toThrow(/newline or null byte/);
    }
  });

  it('refuses to render a script when a value would break out of its quotes', () => {
    expect(() =>
      new ScriptRenderer().renderProvision({
        ...baseParams,
        sessionId: "x'\n$(Remove-Item C:\\ -Recurse)",
        mode: 'attended',
        password: '',
      }),
    ).toThrow(/A1MSessionId/);
  });

  it('keeps a quote-bearing value inside its string when it is escapable', () => {
    const script = new ScriptRenderer().renderProvision({
      ...baseParams,
      relayPublicKey: "key'with'quotes",
      mode: 'attended',
      password: '',
    });
    expect(script).toContain("$A1MRelayKey = 'key''with''quotes'");
  });
});

describe('curated script library', () => {
  it('loads every script listed in the manifest', () => {
    const library = new ScriptLibrary();
    const scripts = library.list();

    expect(scripts.length).toBeGreaterThanOrEqual(5);
    expect(scripts.map((s) => s.id)).toContain('flush-dns');
    // Anything the user will notice must be flagged for a confirmation step.
    expect(scripts.find((s) => s.id === 'restart-explorer')?.destructive).toBe(true);
    expect(scripts.find((s) => s.id === 'flush-dns')?.destructive).toBe(false);
  });

  it('exposes a body for each script and nothing for unknown ids', () => {
    const library = new ScriptLibrary();
    expect(library.get('flush-dns')?.body).toContain('flushdns');
    expect(library.get('../../../etc/passwd')).toBeNull();
    expect(library.get('no-such-script')).toBeNull();
  });
});

describe('audit log', () => {
  it('redacts secret-shaped fields', () => {
    const db = openDb(':memory:');
    const audit = new AuditLog(db);

    audit.record({
      actor: 'operator',
      action: 'session.create',
      outcome: 'success',
      sessionId: 's1',
      detail: {
        mode: 'unattended',
        password: 'super-secret',
        nested: { callbackToken: 'also-secret', endpointName: 'PC-1' },
      },
    });

    const [entry] = audit.recent();
    expect(entry?.detail).toEqual({
      mode: 'unattended',
      password: '[redacted]',
      nested: { callbackToken: '[redacted]', endpointName: 'PC-1' },
    });
    db.close();
  });

  it('returns entries newest first and can filter by session', () => {
    const db = openDb(':memory:');
    const audit = new AuditLog(db);
    audit.record({ actor: 'a', action: 'first', outcome: 'success', sessionId: 's1' });
    audit.record({ actor: 'a', action: 'second', outcome: 'success', sessionId: 's2' });

    expect(audit.recent()[0]?.action).toBe('second');
    expect(audit.forSession('s1').map((e) => e.action)).toEqual(['first']);
    db.close();
  });
});
