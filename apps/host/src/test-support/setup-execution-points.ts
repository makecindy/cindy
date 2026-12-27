export type SetupExecutionMode = 'normal' | 'kill-before-summary' | 'kill-after-summary' | 'kill-after-item'
  | 'kill-in-transfer' | 'kill-after-transfer' | 'kill-before-second' | 'fail-transfer' | 'revoke-at-lookup' | 'appear-at-lookup'
  | 'revoke-at-summary' | 'hold-at-summary' | 'pause-at-summary';
export type SetupExecutionCatalog = 'market' | 'local';

export const SETUP_KILL_POINTS: Partial<Record<SetupExecutionMode, string>> = {
  'kill-before-summary': 'before-summary',
  'kill-after-summary': 'after-summary',
  'kill-after-item': 'after-item',
  'kill-in-transfer': 'in-transfer',
  'kill-after-transfer': 'after-transfer',
  'kill-before-second': 'before-second',
};
