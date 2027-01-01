export const SESSION_ATTENTION_CLEARED_CHANNEL = 'notification:session-attention-cleared';

export const SESSION_ATTENTION_MARKED_CHANNEL = 'notification:session-attention-marked';

export const SESSION_MANUAL_UNREAD_LIST_CHANNEL = 'notification:list-manual-unread';

export const APP_ATTENTION_COUNT_CHANNEL = 'notification:set-app-attention-count';

export interface AppAttentionSnapshot {
  count: number;
  windowsHasNewAttention?: boolean;
  sessionIds: string[];
  dataOwnerId: string | null;
  ownerGeneration: number;
}

export type SessionAttentionClearIntent = 'explicit' | 'passive';

export interface MarkSessionUnreadResult {
  marked: boolean;
  completionToken?: string;
}
