/*
 * Production entries: createHostNativeOwnerEvents, the requiresNativeOwnerEvent main.ts hands the
 * event stream (server.mjs), composed from each manifest family's nativeOwnerPushChannels, and the
 * IM binding family built from the context ports (batch5e1b-im-binding-reads.test.ts drives them).
 * Coverage gap: the predicate was one hand-chained `||` in main.ts serverDeps; nothing failed when a
 * family's private push channel was dropped from it or claimed twice.
 * Minimal failures: a family's declaration dropped from the composition, a second claim silently
 * accepted, or an event of another type admitted.
 * Tier: runner, in-process.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { HOST_IM_STATUS_INVALIDATED, IM_BINDING_CHANGED } from '../../../desktop/src/shared/imClientControl.js';
import type { HostAssemblyEvent, HostFamilyAssembly } from './context.ts';
import { createHostNativeOwnerEvents, HOST_FAMILY_ASSEMBLY } from './manifest.ts';

const GITHUB_CONNECTED = 'git-context:github-connected';

// The main.ts predicate before the move (d69c4767abfb), written out: GitHub connected or IM binding changed.
const before = (event: HostAssemblyEvent) => (event.type === 'plugin_push' && event.channel === GITHUB_CONNECTED)
  || (event.type === 'plugin_push' && event.channel === IM_BINDING_CHANGED);

test('the composed predicate answers every event as the main.ts predicate before the move did', () => {
  assert.deepEqual(HOST_FAMILY_ASSEMBLY.filter(entry => entry.nativeOwnerPushChannels)
    .map(entry => [entry.family, entry.nativeOwnerPushChannels]),
  [['git-github', [GITHUB_CONNECTED]], ['im-bindings', [IM_BINDING_CHANGED]]]);
  const requiresNativeOwnerEvent = createHostNativeOwnerEvents();
  const channels = [
    GITHUB_CONNECTED, IM_BINDING_CHANGED, 'maker:bot-group:outbox-changed', HOST_IM_STATUS_INVALIDATED,
    ...Object.values(HOST_IPC_FAMILIES).flat().map(entry => entry.channel),
  ];
  const events: HostAssemblyEvent[] = [{ type: 'plugin_push' }, { type: 'plugin_push', channel: 7 }];
  for (const channel of channels) {
    for (const type of ['plugin_push', 'session_update', 'host_status']) events.push({ type, channel });
  }
  const admitted = events.filter(requiresNativeOwnerEvent);
  assert.deepEqual(events.map(requiresNativeOwnerEvent), events.map(before));
  assert.deepEqual(admitted.map(event => event.channel), [GITHUB_CONNECTED, IM_BINDING_CHANGED]);
});

test('a push channel declared by two families, or an empty declaration, stops startup', () => {
  const im = HOST_FAMILY_ASSEMBLY.find(entry => entry.family === 'im-bindings')!;
  const again: HostFamilyAssembly = { family: 'bot-im-settings', resultFields: {}, bind: () => ({}), nativeOwnerPushChannels: [IM_BINDING_CHANGED] };
  assert.throws(() => createHostNativeOwnerEvents([...HOST_FAMILY_ASSEMBLY, again]),
    new RegExp(`${IM_BINDING_CHANGED} is declared native-owner twice \\(im-bindings, bot-im-settings\\)`));
  const twice: HostFamilyAssembly = { ...im, nativeOwnerPushChannels: [IM_BINDING_CHANGED, IM_BINDING_CHANGED] };
  assert.throws(() => createHostNativeOwnerEvents([twice]), /declared native-owner twice \(im-bindings, im-bindings\)/);
  const empty = { ...im, nativeOwnerPushChannels: [] } as unknown as HostFamilyAssembly;
  assert.throws(() => createHostNativeOwnerEvents([empty]), /im-bindings declares no native owner push channel/);
  // A family declaring none keeps its pushes visible as before.
  const plain: HostFamilyAssembly = { family: 'bot-im-settings', resultFields: {}, bind: () => ({}) };
  assert.equal(createHostNativeOwnerEvents([plain])({ type: 'plugin_push', channel: IM_BINDING_CHANGED }), false);
});
