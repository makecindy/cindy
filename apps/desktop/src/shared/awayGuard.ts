/** Which biometry this Mac offers, as Apple names it (`LAContext.biometryType`). */
export type DesktopBiometry = 'touchid' | 'faceid' | 'opticid' | 'none';

/** Apple's user-facing names; the system prompt uses the same words. */
export function biometryLabel(type: DesktopBiometry): string {
  switch (type) {
    case 'faceid':
      return 'Face ID';
    case 'opticid':
      return 'Optic ID';
    default:
      // No biometry never shows the prompt, and an unreadable answer keeps today's copy.
      return 'Touch ID';
  }
}

export type AwayGuardFailure = 'permission' | 'unavailable';

export interface AwayGuardState {
  available: boolean;
  enabled: boolean;
  delaySeconds: AwayGuardDelaySeconds | null;
  permission: 'granted' | 'missing' | 'unknown';
  biometry: DesktopBiometry;
  permissionAppPath?: string;
  backgroundFailure?: AwayGuardFailure;
}

export const AWAY_GUARD_DELAY_OPTIONS = [30, 60, 120, 300] as const;
export type AwayGuardDelaySeconds = (typeof AWAY_GUARD_DELAY_OPTIONS)[number];
export function isAwayGuardDelaySeconds(value: unknown): value is AwayGuardDelaySeconds {
  return (AWAY_GUARD_DELAY_OPTIONS as readonly unknown[]).includes(value);
}

export const AWAY_GUARD_GET_STATE_CHANNEL = 'away-guard:get-state';
export const AWAY_GUARD_SET_DELAY_CHANNEL = 'away-guard:set-delay';
export const AWAY_GUARD_SET_ENABLED_CHANNEL = 'away-guard:set-enabled';
export const AWAY_GUARD_PREVIEW_CHANNEL = 'away-guard:preview';
export const AWAY_GUARD_PREVIEW_DELAY_MS = 3_000;

export type AwayGuardPreviewResult = { ok: true } | { ok: false; reason: AwayGuardFailure | 'checkFailed' };
