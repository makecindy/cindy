export type LegacyGhostRecoveryState = 'none' | 'deferred' | 'partial' | 'claimed-by-other-owner';

export interface LegacyGhostRecoveryStatus {
  state: LegacyGhostRecoveryState;
  legacyPluginCount: number;
  canRetry: boolean;
  deferredReason?: 'legacy-discovery-incomplete';
}

export const NO_LEGACY_GHOST_RECOVERY: LegacyGhostRecoveryStatus = {
  state: 'none',
  legacyPluginCount: 0,
  canRetry: false,
};
