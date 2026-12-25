import type { HostIpcEntry } from './hostIpcRegistry.js';

export type HostIpcDocumentScope = 'connection' | 'lifetime';

export const LEGACY_DOCUMENT_LIFETIME_CHANNELS: readonly string[] = Object.freeze([
  'maker:input:set-edit-lock',
  'maker:input:set-interaction-lock',
  'maker:input:update-text',
  'maker:input:update-content',
  'maker:set-writable-dirs',
]);

export const LEGACY_DOCUMENT_CONNECTION_CHANNELS: readonly string[] = Object.freeze([
  'maker:apply-new-maker-worktree-branch-pref',
  'maker:worker-permission-preference',
  'plugin-market:list-sources',
]);

export interface HostIpcDocumentPolicy {
  documentScope(channel: string, args?: readonly unknown[]): HostIpcDocumentScope | null;
  requiresDocumentConnection(channel: string, args?: readonly unknown[]): boolean;
  requiresDocumentLifetime(channel: string, args?: readonly unknown[]): boolean;
}

export function createHostIpcDocumentPolicy(entries: readonly HostIpcEntry[]): HostIpcDocumentPolicy {
  const connection = new Set(LEGACY_DOCUMENT_CONNECTION_CHANNELS);
  const lifetime = new Set(LEGACY_DOCUMENT_LIFETIME_CHANNELS);
  const scopedEntries = new Map<string, HostIpcEntry>();
  for (const entry of entries) {
    const scope: unknown = entry.documentScope;
    if (scope === undefined) continue;
    if (scope !== 'connection' && scope !== 'lifetime')
      throw new Error(`Host IPC entry ${entry.channel} declares an unknown document scope`);
    scopedEntries.set(entry.channel, entry);
  }
  const documentScope: HostIpcDocumentPolicy['documentScope'] = (channel, args) => {
    const entry = scopedEntries.get(channel);
    const scope = args && entry?.documentScopeWhen?.(args) === false ? undefined : entry?.documentScope;
    if (connection.has(channel) || scope === 'connection') return 'connection';
    return lifetime.has(channel) || scope === 'lifetime' ? 'lifetime' : null;
  };
  return Object.freeze<HostIpcDocumentPolicy>({
    documentScope,
    requiresDocumentConnection: (channel, args) => documentScope(channel, args) === 'connection',
    requiresDocumentLifetime: (channel, args) => documentScope(channel, args) !== null,
  });
}
