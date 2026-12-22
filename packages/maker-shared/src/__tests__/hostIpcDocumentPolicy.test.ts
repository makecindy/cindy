import { describe, expect, it } from 'vitest';

import {
  HOST_IPC_DOCUMENT_POLICY,
  HOST_IPC_ENTRIES,
  LEGACY_DOCUMENT_CONNECTION_CHANNELS,
  LEGACY_DOCUMENT_LIFETIME_CHANNELS,
  createHostIpcDocumentPolicy,
  hostIpcFingerprint,
  type HostIpcEntry,
} from '../hostIpcRegistry.js';

const previousLifetime = new Set(['maker:input:set-edit-lock', 'maker:input:set-interaction-lock',
  'maker:input:update-text', 'maker:input:update-content', 'maker:set-writable-dirs']);
const previousConnection = new Set(['maker:apply-new-maker-worktree-branch-pref',
  'maker:worker-permission-preference', 'plugin-market:list-sources']);
const previous = {
  connection: (channel: string) => previousConnection.has(channel),
  lifetime: (channel: string) => previousLifetime.has(channel) || previousConnection.has(channel),
};

const entry = (channel: string, extra: Partial<HostIpcEntry> = {}): HostIpcEntry => ({
  channel, contractVersion: 1, audience: ['local'], access: 'write', sender: 'trusted-app-renderer',
  params: [{ type: 'string' }], result: { type: 'boolean' }, ...extra,
});

describe('contract document policy', () => {
  const probes = [...previousLifetime, ...previousConnection, ...HOST_IPC_ENTRIES.map(item => item.channel),
    'internal:document-lifetime', '', 'maker:input:update-text:v2', 'MAKER:SET-WRITABLE-DIRS', 'plugin-market:list-sources '];

  it('keeps every previous lifetime and connection decision for the registered contracts', () => {
    expect([...LEGACY_DOCUMENT_LIFETIME_CHANNELS].sort()).toEqual([...previousLifetime].sort());
    expect([...LEGACY_DOCUMENT_CONNECTION_CHANNELS].sort()).toEqual([...previousConnection].sort());
    const declared = HOST_IPC_ENTRIES.filter(item => item.documentScope !== undefined);
    for (const channel of probes) {
      const scope = declared.find(item => item.channel === channel)?.documentScope;
      expect([channel, HOST_IPC_DOCUMENT_POLICY.requiresDocumentConnection(channel)])
        .toEqual([channel, previous.connection(channel) || scope === 'connection']);
      expect([channel, HOST_IPC_DOCUMENT_POLICY.requiresDocumentLifetime(channel)])
        .toEqual([channel, previous.lifetime(channel) || scope !== undefined]);
    }
  });

  it('adds declared invoke and event channels to the same static union without dropping legacy keys', () => {
    const entries = [
      entry('slot:connection-invoke', { documentScope: 'connection' }),
      entry('slot:connection-event', { documentScope: 'connection', ipcKind: 'event', result: { type: 'void' } }),
      entry('slot:lifetime-invoke', { documentScope: 'lifetime' }),
      entry('slot:lifetime-event', { documentScope: 'lifetime', ipcKind: 'event', result: { type: 'void' } }),
      entry('slot:plain-invoke'),
      entry('maker:input:update-text', { documentScope: 'connection' }),
      entry('plugin-market:list-sources', { documentScope: 'lifetime' }),
    ];
    const policy = createHostIpcDocumentPolicy(entries);
    expect(Object.isFrozen(policy)).toBe(true);
    const scopes = Object.fromEntries([...probes, ...entries.map(item => item.channel)]
      .map(channel => [channel, policy.documentScope(channel)]).filter(([, scope]) => scope !== null));
    expect(scopes).toEqual({
      'maker:apply-new-maker-worktree-branch-pref': 'connection',
      'maker:worker-permission-preference': 'connection',
      'plugin-market:list-sources': 'connection',
      'maker:input:update-text': 'connection',
      'maker:input:set-edit-lock': 'lifetime',
      'maker:input:set-interaction-lock': 'lifetime',
      'maker:input:update-content': 'lifetime',
      'maker:set-writable-dirs': 'lifetime',
      'slot:connection-invoke': 'connection',
      'slot:connection-event': 'connection',
      'slot:lifetime-invoke': 'lifetime',
      'slot:lifetime-event': 'lifetime',
    });
    for (const channel of Object.keys(scopes)) expect(policy.requiresDocumentLifetime(channel)).toBe(true);
    expect(policy.requiresDocumentConnection('slot:lifetime-event')).toBe(false);
    expect(policy.requiresDocumentLifetime('slot:plain-invoke')).toBe(false);
    expect(createHostIpcDocumentPolicy([]).documentScope('slot:connection-invoke')).toBeNull();
  });

  it('rejects an undeclared scope value instead of silently skipping document authentication', () => {
    const forged = { ...entry('slot:typo'), documentScope: 'window' } as unknown as HostIpcEntry;
    expect(() => createHostIpcDocumentPolicy([forged])).toThrow('slot:typo');
  });

  it('leaves every registered contract fingerprint independent of the declared document scope', () => {
    for (const item of HOST_IPC_ENTRIES) {
      for (const documentScope of ['connection', 'lifetime'] as const) {
        expect(hostIpcFingerprint({ ...item, documentScope })).toBe(hostIpcFingerprint(item));
      }
    }
  });
});
