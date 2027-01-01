import { AdmissionError, isHostProfileAdopted, type AdmissionRestartReason } from '@cindy/maker-core/handover-gate';
import { keepStartupRecord, startupRecordFile } from '../../../desktop/src/main/profileStartupDiagnostics.js';

const ALLOWED_REASONS = new Set<AdmissionRestartReason>([
  'recheck-shm',
  'recheck-fingerprint',
  'inventory-incomplete',
  'fingerprint-changed',
  'witness-missing-or-same-boot',
  'await-quiet-timeout',
  'registration-changed',
  'quiet-since-boot',
  'windows-modified-since-boot',
  'windows-reboot-window',
  'linux-same-boot',
  'linux-registry-modified',
]);

export type ManagedCutoverRestartReason = AdmissionRestartReason | 'unknown';

export function formatManagedCutoverRestartLine(input: {
  phase: 'preflight' | 'start';
  adopted: 'true' | 'false' | 'unknown';
  reason: ManagedCutoverRestartReason;
}): string {
  return `[cindy] host-cutover exit=75 phase=${input.phase} adopted=${input.adopted} reason=${input.reason}\n`;
}

export function managedCutoverRestartReason(error: unknown): ManagedCutoverRestartReason {
  if (error instanceof AdmissionError && error.reason && ALLOWED_REASONS.has(error.reason)) {
    return error.reason;
  }
  return 'unknown';
}

export function recordManagedCutoverRestart(
  appData: string,
  region: string,
  profileDir: string,
  phase: 'preflight' | 'start' | undefined,
  error: unknown,
  now = new Date(),
  isAdopted: (profile: string) => boolean = isHostProfileAdopted,
): void {
  if (phase !== 'preflight' && phase !== 'start') return;
  if (region !== 'global' && region !== 'cn') return;
  let adopted: 'true' | 'false' | 'unknown' = 'unknown';
  try {
    adopted = isAdopted(profileDir) ? 'true' : 'false';
  } catch {
    adopted = 'unknown';
  }
  const reason = managedCutoverRestartReason(error);
  const line = formatManagedCutoverRestartLine({ phase, adopted, reason });
  keepStartupRecord(startupRecordFile(appData, region), line, now);
}
