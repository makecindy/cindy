export const HOST_IM_STATUS_INVALIDATED = 'host:im-status-invalidated';
export const HOST_IM_LIST_BINDINGS = 'list-bindings';

export interface ImBindingSnapshotRow {
  channel: string;
  botContextId: string;
  userId: string;
  scopeKey: string;
  targetSessionId: string;
  attachedAt: number;
  attachedViaCardMessageId: string | null;
}
