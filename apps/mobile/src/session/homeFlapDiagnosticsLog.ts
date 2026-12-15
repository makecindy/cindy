import {
  describeAvailabilityChange,
  describeDeviceOpenability,
  homeFlapDiagnostics,
  shortDeviceId,
  type DeviceOpenabilityInput,
  type HomeFlapDiagnostics,
} from '@/device-link/homeFlapDiagnostics';

type HomeDeviceRow = DeviceOpenabilityInput & { device: DeviceOpenabilityInput['device'] & { deviceId: string } };

export function logHomeDeviceStates(
  rows: readonly HomeDeviceRow[],
  meta: { stale: boolean; complete: boolean; syncDeviceIds: ReadonlySet<string> },
  diagnostics: HomeFlapDiagnostics = homeFlapDiagnostics,
): void {
  const devices = rows.map((row) => describeDeviceOpenability(row)
    + (row.canOpen && !meta.syncDeviceIds.has(row.device.deviceId) ? ' unsynced' : ''));
  diagnostics.log('home-devices', `${meta.stale}:${meta.complete}:${devices.join('|')}`, 'info', 'recovery',
    'home device states', () => ({
      directory: meta.stale ? 'stale' : meta.complete ? 'complete' : 'partial',
      devices,
    }));
}

export function logHomeGroupRemoved(
  deviceId: string,
  reason: string,
  diagnostics: HomeFlapDiagnostics = homeFlapDiagnostics,
): void {
  const d = shortDeviceId(deviceId);
  diagnostics.log(`home-remove:${d}`, reason, 'warn', 'recovery', 'home group removed', () => ({
    d,
    reason,
    lastAvailability: describeAvailabilityChange(diagnostics.lastAvailability(deviceId), diagnostics.now()),
  }));
}

export function logHomeDeviceRosterCleared(
  reason: 'directory-display-budget-expired' | 'roster-version',
  previousCount: number,
  diagnostics: HomeFlapDiagnostics = homeFlapDiagnostics,
): void {
  diagnostics.log('home-roster-cleared', `${reason}:${previousCount}`, 'warn', 'recovery', 'home device list cleared',
    () => ({ reason, previousCount }));
}

export type CompanionDiscoveryStage = 'connection' | 'directory' | 'manifests';

function errorCode(cause: unknown): string {
  if (cause && typeof cause === 'object') {
    const row = cause as { code?: unknown; status?: unknown; name?: unknown };
    if (typeof row.code === 'string' && row.code) return row.code.slice(0, 48);
    if (typeof row.status === 'number') return `status-${row.status}`;
    if (typeof row.name === 'string' && row.name && row.name !== 'Error') return row.name.slice(0, 48);
  }
  return 'error';
}

export function describeCompanionDiscoveryFailure(
  cause: unknown,
  context: { superseded: boolean; stage: CompanionDiscoveryStage; status: string },
  diagnostics: HomeFlapDiagnostics = homeFlapDiagnostics,
): Record<string, unknown> {
  if (context.superseded) {
    const latest = describeAvailabilityChange(diagnostics.latestAvailability(), diagnostics.now());
    return { reason: 'superseded', stage: context.stage, ...(latest ? { lastAvailability: latest } : {}) };
  }
  if (context.stage === 'connection') return { reason: 'host-offline', status: context.status };
  return {
    reason: context.stage === 'directory' ? 'directory-failed' : 'all-manifests-failed',
    error: errorCode(cause),
  };
}
