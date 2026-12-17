export const betaRestoreSuffix = '.beta-restore';
export const betaRecoveryActions = ['status', 'preview', 'install', 'dismiss', 'export', 'discard'] as const;
export type BetaRecoveryAction = typeof betaRecoveryActions[number];

export interface BetaRecoveryResult {
  available: boolean;
  history?: { prompt: boolean; restoredAt: number | null };
  plan?: {
    version: string;
    mode: 'current' | 'backup' | 'empty';
    restoredAt: number | null;
    multiple: boolean;
  };
  report?: string;
}
