import type { EndpointDetail, EndpointStatus, EndpointSummary } from '@a1m/shared';

/**
 * Action1 report/inventory rows are not strongly typed and field naming varies
 * between the managed-endpoints list and the per-endpoint detail view. Rather
 * than pin exact names we probe a small set of candidates per field, so a naming
 * surprise degrades one field to null instead of breaking the screen.
 *
 * When Phase 0 confirms the real names, put them first in each candidate list.
 */
export type RawRecord = Record<string, unknown>;

export function pickString(record: RawRecord, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

export function pickNumber(record: RawRecord, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

export function pickBoolean(record: RawRecord, ...keys: string[]): boolean | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const lowered = value.trim().toLowerCase();
      if (['true', 'yes', '1'].includes(lowered)) return true;
      if (['false', 'no', '0'].includes(lowered)) return false;
    }
  }
  return null;
}

/** Normalize to ISO-8601, accepting epoch seconds/ms and loose date strings. */
export function pickTimestamp(record: RawRecord, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      // Heuristic: values below ~1e12 are seconds, above are milliseconds.
      const ms = value < 1e12 ? value * 1000 : value;
      const date = new Date(ms);
      if (!Number.isNaN(date.getTime())) return date.toISOString();
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    }
  }
  return null;
}

export function normalizeStatus(record: RawRecord): EndpointStatus {
  const raw = pickString(record, 'status', 'state', 'connection_status', 'online_status');
  if (raw) {
    const lowered = raw.toLowerCase();
    if (lowered.includes('online') || lowered === 'connected' || lowered === 'active') return 'online';
    if (lowered.includes('offline') || lowered === 'disconnected') return 'offline';
  }
  const online = pickBoolean(record, 'online', 'is_online', 'connected');
  if (online === true) return 'online';
  if (online === false) return 'offline';
  return 'unknown';
}

export function endpointIdOf(record: RawRecord): string | null {
  return pickString(record, 'id', 'endpoint_id', 'ID', 'EndpointId', 'uuid');
}

export function normalizeSummary(record: RawRecord): EndpointSummary | null {
  const id = endpointIdOf(record);
  if (!id) return null;

  const name =
    pickString(record, 'name', 'endpoint_name', 'hostname', 'computer_name', 'device_name') ?? id;

  return {
    id,
    name,
    status: normalizeStatus(record),
    os: pickString(record, 'os', 'operating_system', 'os_name', 'platform'),
    lastSeen: pickTimestamp(record, 'last_seen', 'last_contact', 'last_checkin', 'last_seen_time'),
    loggedOnUser: pickString(record, 'logged_on_user', 'last_logged_on_user', 'user', 'username'),
    // Filled in by the caller, which knows the allowlist and platform rules.
    connectable: false,
    notConnectableReason: null,
  };
}

export function normalizeDetail(record: RawRecord, base: EndpointSummary): EndpointDetail {
  return {
    ...base,
    manufacturer: pickString(record, 'manufacturer', 'vendor', 'system_manufacturer'),
    model: pickString(record, 'model', 'system_model'),
    serialNumber: pickString(record, 'serial_number', 'serial', 'bios_serial'),
    ipAddress: pickString(record, 'ip_address', 'ip', 'ipv4', 'last_ip'),
    osVersion: pickString(record, 'os_version', 'osversion', 'os_build', 'version'),
    cpu: pickString(record, 'cpu', 'processor', 'cpu_name'),
    totalMemoryBytes: normalizeMemoryBytes(record),
    pendingUpdates: pickNumber(record, 'pending_updates', 'missing_updates', 'updates_pending'),
    rebootRequired: pickBoolean(record, 'reboot_required', 'restart_required', 'pending_reboot'),
    openSessionIds: [],
  };
}

/** Memory is reported variously in bytes, MB, or GB depending on the source. */
function normalizeMemoryBytes(record: RawRecord): number | null {
  const bytes = pickNumber(record, 'total_memory_bytes', 'memory_bytes', 'ram_bytes');
  if (bytes !== null) return bytes;
  const mb = pickNumber(record, 'total_memory_mb', 'memory_mb', 'ram_mb');
  if (mb !== null) return Math.round(mb * 1024 * 1024);
  const gb = pickNumber(record, 'total_memory_gb', 'memory_gb', 'ram_gb');
  if (gb !== null) return Math.round(gb * 1024 * 1024 * 1024);
  // Bare `memory` / `ram` are ambiguous; treat small values as GB, large as bytes.
  const loose = pickNumber(record, 'memory', 'ram', 'total_memory');
  if (loose === null) return null;
  if (loose < 4096) return Math.round(loose * 1024 * 1024 * 1024);
  return loose;
}

/**
 * Action1 list responses have appeared as a bare array, `{items: []}`, and
 * `{data: []}`. Accept all three.
 */
export function asRecordArray(payload: unknown): RawRecord[] {
  if (Array.isArray(payload)) return payload.filter(isRecord);
  if (isRecord(payload)) {
    for (const key of ['items', 'data', 'records', 'endpoints', 'results']) {
      const value = payload[key];
      if (Array.isArray(value)) return value.filter(isRecord);
    }
  }
  return [];
}

export function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
