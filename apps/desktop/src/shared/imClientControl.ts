export const HOST_IM_STATUS_INVALIDATED = 'host:im-status-invalidated';
export const HOST_IM_LIST_BINDINGS = 'list-bindings';
export const IM_BINDING_CHANGED = 'binding:changed';
export const IM_BINDING_RESOLVE = 'binding:resolve-session';
export const IM_BINDING_LIST = 'binding:list-attached';
export const IM_BINDING_REVOKE = 'binding:revoke';

export function isNativeImBindingChannel(channel: string): boolean {
  return channel === IM_BINDING_RESOLVE || channel === IM_BINDING_LIST || channel === IM_BINDING_REVOKE;
}

export function isHostImProvider(provider: unknown): provider is 'telegram' | 'feishu' | 'discord' {
  return provider === 'telegram' || provider === 'feishu' || provider === 'discord';
}

export interface ImBindingSnapshotRow {
  channel: string;
  botContextId: string;
  userId: string;
  scopeKey: string;
  targetSessionId: string;
  attachedAt: number;
  attachedViaCardMessageId: string | null;
}
