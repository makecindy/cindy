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
  documentScope(channel: string): HostIpcDocumentScope | null;
  requiresDocumentConnection(channel: string): boolean;
  requiresDocumentLifetime(channel: string): boolean;
}

export function createHostIpcDocumentPolicy(entries: readonly HostIpcEntry[]): HostIpcDocumentPolicy {
  const connection = new Set(LEGACY_DOCUMENT_CONNECTION_CHANNELS);
  const lifetime = new Set(LEGACY_DOCUMENT_LIFETIME_CHANNELS);
  for (const entry of entries) {
    const scope: unknown = entry.documentScope;
    if (scope === undefined) continue;
    if (scope === 'connection') connection.add(entry.channel);
    else if (scope === 'lifetime') lifetime.add(entry.channel);
    else throw new Error(`Host IPC entry ${entry.channel} declares an unknown document scope`);
  }
  const requiresDocumentConnection = (channel: string) => connection.has(channel);
  const requiresDocumentLifetime = (channel: string) => lifetime.has(channel) || connection.has(channel);
  return Object.freeze({
    documentScope: (channel: string) => requiresDocumentConnection(channel) ? 'connection'
      : requiresDocumentLifetime(channel) ? 'lifetime' : null,
    requiresDocumentConnection,
    requiresDocumentLifetime,
  });
}
