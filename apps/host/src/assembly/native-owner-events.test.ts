import assert from 'node:assert/strict';
import test from 'node:test';

import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { HOST_IM_STATUS_INVALIDATED, IM_BINDING_CHANGED } from '../../../desktop/src/shared/imClientControl.js';
import type { HostAssemblyEvent, HostFamilyAssembly } from './context.ts';
import { createHostNativeOwnerEvents, HOST_FAMILY_ASSEMBLY } from './manifest.ts';

const GITHUB_CONNECTED = 'git-context:github-connected';
const LEARN_EVENT = 'learn:event';

const nativeChannels = [GITHUB_CONNECTED, IM_BINDING_CHANGED, LEARN_EVENT];
const expected = (event: HostAssemblyEvent) =>
  event.type === 'plugin_push' && typeof event.channel === 'string' && nativeChannels.includes(event.channel);

test('the composed predicate admits only the declared native owner pushes', () => {
  assert.deepEqual(HOST_FAMILY_ASSEMBLY.filter(entry => entry.nativeOwnerPushChannels)
    .map(entry => [entry.family, entry.nativeOwnerPushChannels]),
    [['git-github', [GITHUB_CONNECTED]], ['im-bindings', [IM_BINDING_CHANGED]], ['learn', [LEARN_EVENT]]]);
  const requiresNativeOwnerEvent = createHostNativeOwnerEvents();
  const channels = [
    ...nativeChannels, 'maker:bot-group:outbox-changed', HOST_IM_STATUS_INVALIDATED,
    ...Object.values(HOST_IPC_FAMILIES).flat().map(entry => entry.channel),
  ];
  const events: HostAssemblyEvent[] = [{ type: 'plugin_push' }, { type: 'plugin_push', channel: 7 }];
  for (const channel of channels) {
    for (const type of ['plugin_push', 'session_update', 'host_status']) events.push({ type, channel });
  }
  const admitted = events.filter(requiresNativeOwnerEvent);
  assert.deepEqual(events.map(requiresNativeOwnerEvent), events.map(expected));
  assert.deepEqual(admitted.map(event => event.channel), nativeChannels);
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
  const plain: HostFamilyAssembly = { family: 'bot-im-settings', resultFields: {}, bind: () => ({}) };
  assert.equal(createHostNativeOwnerEvents([plain])({ type: 'plugin_push', channel: IM_BINDING_CHANGED }), false);
});
