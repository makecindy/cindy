export const HOST_IM_STATUS_INVALIDATED = 'host:im-status-invalidated';
export const HOST_IM_LIST_BINDINGS = 'list-bindings';
export const IM_BINDING_CHANGED = 'binding:changed';
export const IM_BINDING_RESOLVE = 'binding:resolve-session';
export const IM_BINDING_LIST = 'binding:list-attached';

export function isNativeImBindingChange(event: { type: string; channel?: string }): boolean {
  return event.type === 'plugin_push' && event.channel === IM_BINDING_CHANGED;
}

export function isImBindingReadChannel(channel: string): boolean {
  return channel === IM_BINDING_RESOLVE || channel === IM_BINDING_LIST;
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
