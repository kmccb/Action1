import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SessionMode } from '@a1m/shared';

/**
 * Renders the PowerShell that Action1 dispatches to an endpoint.
 *
 * Values are inlined as PowerShell variable assignments prepended to the script
 * body, rather than passed as Action1 script parameters. Two reasons:
 *
 *  1. Whether Action1 supports per-run parameters is unconfirmed (see
 *     docs/action1-api-notes.md). Inlining works either way.
 *  2. It keeps the script self-contained, so it can be pasted into the Action1
 *     console by hand when debugging a specific endpoint.
 *
 * Every inlined value is single-quote escaped. Any value that could contain a
 * quote is rejected outright rather than escaped-and-hoped — a broken quote here
 * would mean arbitrary PowerShell on someone's machine.
 */

const scriptsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../endpoint-scripts');

export interface ProvisionParams {
  sessionId: string;
  callbackUrl: string;
  callbackToken: string;
  mode: SessionMode;
  /** Unattended only. Empty string for attended sessions. */
  password: string;
  relayHost: string;
  relayPublicKey: string;
  msiUrl: string;
  msiSha256: string | undefined;
}

export interface CleanupParams {
  sessionId: string;
  callbackUrl: string;
  callbackToken: string;
}

export class ScriptRenderer {
  private readonly cache = new Map<string, string>();

  constructor(private readonly baseDir: string = scriptsDir) {}

  renderProvision(params: ProvisionParams): string {
    return this.render('provision.ps1', {
      A1MKind: 'provision',
      A1MSessionId: params.sessionId,
      A1MCallbackUrl: params.callbackUrl,
      A1MCallbackToken: params.callbackToken,
      A1MMode: params.mode,
      A1MPassword: params.password,
      A1MRelayHost: params.relayHost,
      A1MRelayKey: params.relayPublicKey,
      A1MMsiUrl: params.msiUrl,
      A1MMsiSha256: params.msiSha256 ?? '',
    });
  }

  renderCleanup(params: CleanupParams): string {
    return this.render('cleanup.ps1', {
      A1MKind: 'cleanup',
      A1MSessionId: params.sessionId,
      A1MCallbackUrl: params.callbackUrl,
      A1MCallbackToken: params.callbackToken,
    });
  }

  private render(filename: string, values: Record<string, string>): string {
    const body = this.load(filename);
    const header = [
      '# --- injected by A1 Mobile; do not edit by hand ---',
      ...Object.entries(values).map(([name, value]) => `$${name} = '${quoteForPowerShell(value, name)}'`),
      '# --- end injected values ---',
      '',
    ].join('\n');
    return `${header}${body}`;
  }

  private load(filename: string): string {
    const cached = this.cache.get(filename);
    if (cached !== undefined) return cached;
    const contents = readFileSync(join(this.baseDir, filename), 'utf8');
    this.cache.set(filename, contents);
    return contents;
  }
}

/**
 * Escape for a PowerShell single-quoted string, and refuse anything containing a
 * newline. Doubling `'` is the correct escape inside single quotes; a newline
 * cannot be escaped that way at all, so it is a hard error.
 */
export function quoteForPowerShell(value: string, fieldName: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Refusing to inline ${fieldName}: value contains a newline or null byte`);
  }
  return value.replace(/'/g, "''");
}
