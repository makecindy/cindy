import type { LogUploadReason } from '../../shared/logUpload';

export type GateVerdict =
  | { kind: 'allowed' }
  | { kind: 'denied'; reason: 'not-configured' | 'no-consent' | 'crash-auto-off' }
  | { kind: 'unknown' };

export interface ConsentGateDeps {
  isTargetConfigured(): boolean;
  refreshFromDisk(): void;
  readPrivacyConsentAccepted(): boolean;
  readCrashAutoUploadEnabled(): boolean;
}

export function evaluateGate(deps: ConsentGateDeps, reason: LogUploadReason): GateVerdict {
  if (!deps.isTargetConfigured()) return { kind: 'denied', reason: 'not-configured' };

  let consented: boolean;
  try {
    deps.refreshFromDisk();
    consented = deps.readPrivacyConsentAccepted();
  } catch {
    return { kind: 'unknown' };
  }
  if (!consented) return { kind: 'denied', reason: 'no-consent' };

  if (reason === 'manual') return { kind: 'allowed' };

  let crashAutoEnabled: boolean;
  try {
    crashAutoEnabled = deps.readCrashAutoUploadEnabled();
  } catch {
    return { kind: 'unknown' };
  }
  if (!crashAutoEnabled) return { kind: 'denied', reason: 'crash-auto-off' };
  return { kind: 'allowed' };
}

export function isManualUploadAvailable(deps: ConsentGateDeps): boolean {
  return evaluateGate(deps, 'manual').kind === 'allowed';
}
