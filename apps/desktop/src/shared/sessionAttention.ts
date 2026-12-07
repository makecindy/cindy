export const SESSION_ATTENTION_CLEARED_CHANNEL = 'notification:session-attention-cleared';

export const APP_ATTENTION_COUNT_CHANNEL = 'notification:set-app-attention-count';

export interface AppAttentionSnapshot {
  count: number;
  windowsHasNewAttention?: boolean;
  sessionIds: string[];
  dataOwnerId: string | null;
  ownerGeneration: number;
}

export type SessionAttentionClearIntent = 'explicit' | 'passive';
