import { describe, expect, it } from 'vitest';
import { formatBytes, relativeTime, timeUntil } from '../src/format.ts';
import { parseRoute, routeToPath, type Route } from '../src/router.ts';

const NOW = Date.parse('2026-07-25T12:00:00Z');

describe('relativeTime', () => {
  it('describes recent times in the units a person would use', () => {
    const cases: Array<[string, string]> = [
      ['2026-07-25T11:59:40Z', 'just now'],
      ['2026-07-25T11:58:50Z', '1m ago'],
      ['2026-07-25T11:45:00Z', '15m ago'],
      ['2026-07-25T09:00:00Z', '3h ago'],
      ['2026-07-22T12:00:00Z', '3d ago'],
    ];
    for (const [iso, expected] of cases) {
      expect(relativeTime(iso, NOW), iso).toBe(expected);
    }
  });

  it('treats a clock-skewed future timestamp as now, not a negative age', () => {
    expect(relativeTime('2026-07-25T12:05:00Z', NOW)).toBe('just now');
  });

  it('says "unknown" rather than "Invalid Date" for missing or bad input', () => {
    expect(relativeTime(null, NOW)).toBe('unknown');
    expect(relativeTime('not a date', NOW)).toBe('unknown');
  });
});

describe('timeUntil', () => {
  it('counts down in minutes and hours', () => {
    expect(timeUntil('2026-07-25T12:42:00Z', NOW)).toBe('42m left');
    expect(timeUntil('2026-07-25T13:30:00Z', NOW)).toBe('1h 30m left');
  });

  it('does not show a negative countdown once a session is past its TTL', () => {
    expect(timeUntil('2026-07-25T11:00:00Z', NOW)).toBe('expiring now');
  });
});

describe('formatBytes', () => {
  it('formats gigabytes and megabytes', () => {
    expect(formatBytes(16 * 1024 ** 3)).toBe('16 GB');
    expect(formatBytes(1.5 * 1024 ** 3)).toBe('1.5 GB');
    expect(formatBytes(512 * 1024 ** 2)).toBe('512 MB');
  });

  it('renders an em dash for absent or nonsense values', () => {
    expect(formatBytes(null)).toBe('—');
    expect(formatBytes(0)).toBe('—');
    expect(formatBytes(Number.NaN)).toBe('—');
  });
});

describe('router', () => {
  it('round-trips every route', () => {
    const routes: Route[] = [
      { name: 'endpoints' },
      { name: 'endpoint', endpointId: 'ep-front-desk' },
      { name: 'sessions' },
      { name: 'session', sessionId: 'abc-123' },
    ];
    for (const route of routes) {
      expect(parseRoute(routeToPath(route))).toEqual(route);
    }
  });

  it('handles ids that need escaping', () => {
    const route: Route = { name: 'endpoint', endpointId: 'ep/with spaces & slash' };
    expect(parseRoute(routeToPath(route))).toEqual(route);
  });

  it('falls back to the endpoint list for anything unrecognized', () => {
    for (const path of ['/', '', '/nope', '/deep/unknown/path']) {
      expect(parseRoute(path), path).toEqual({ name: 'endpoints' });
    }
  });

  it('tolerates trailing slashes', () => {
    expect(parseRoute('/sessions/')).toEqual({ name: 'sessions' });
    expect(parseRoute('/endpoints/abc/')).toEqual({ name: 'endpoint', endpointId: 'abc' });
  });

  it('does not throw on a malformed percent-escape', () => {
    expect(parseRoute('/endpoints/%E0%A4%A')).toEqual({
      name: 'endpoint',
      endpointId: '%E0%A4%A',
    });
  });
});
