export interface OrcaRemoteLead {
  leadDeviceId: string;
  leadDeviceName: string;
  leadSessionId: string;
  leadTitle: string;
  workerLabel: string;
  releasedAt?: number;
  previousProviderDevices?: string[];
  runtimeClosed?: true;
  ownedWorktree?: 1;
}

export interface OrcaRemoteReportDelivery {
  clientId: string;
  inputClientIds: string[];
  kind: 'manual' | 'automatic';
  messageId?: string;
  previous?: OrcaRemoteReportDelivery;
}

export interface OrcaRemotePendingReport {
  clientIds: string[];
  baselineMessageId: string | null;
  delivery?: OrcaRemoteReportDelivery;
}

const MAX_TEXT = 200;

function text(value: unknown, max = MAX_TEXT): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

export function parseOrcaRemoteLead(raw: unknown): OrcaRemoteLead | null {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const leadDeviceId = text(record.leadDeviceId, 128);
  const leadSessionId = text(record.leadSessionId, 128);
  const workerLabel = text(record.workerLabel, 32);
  if (!leadDeviceId || !leadSessionId || !workerLabel) return null;
  const previous = record.previousProviderDevices;
  if (previous !== undefined && (!Array.isArray(previous) || !previous.every(id => typeof id === 'string' && id.length > 0))) {
    return null;
  }
  const releasedAt =
    typeof record.releasedAt === 'number' && Number.isFinite(record.releasedAt)
      ? record.releasedAt
      : undefined;
  return {
    leadDeviceId,
    ...(previous ? { previousProviderDevices: previous } : {}),
    leadDeviceName: text(record.leadDeviceName) ?? '',
    leadSessionId,
    leadTitle: text(record.leadTitle) ?? '',
    workerLabel,
    ...(record.ownedWorktree === 1 ? { ownedWorktree: 1 as const } : {}),
    ...(releasedAt !== undefined && record.runtimeClosed === true ? { runtimeClosed: true as const } : {}),
    ...(releasedAt !== undefined ? { releasedAt } : {}),
  };
}

export function serializeOrcaRemoteLead(lead: OrcaRemoteLead): string {
  return JSON.stringify(lead);
}
