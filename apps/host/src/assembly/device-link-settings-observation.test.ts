import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEVICE_LINK_SETTINGS_OBSERVATION_CHANNEL as CHANNEL, HOST_INSTANCE_HEADER, HOST_IPC_CONTRACT_HEADER, HOST_IPC_DOCUMENT_POLICY,
  HOST_IPC_ENTRIES, HOST_IPC_FAMILIES, hostIpcFingerprint, type HostIpcHandlerContext,
} from '@cindy/maker-shared/host-ipc-registry';
import { deviceLinkSettingsObservation } from '../../../desktop/src/main/device-link/settingsObservationClientCore.js';
import { DESKTOP_MAIN_PROCESS_CHANNELS, registerHostIpcProxies } from '../../../desktop/src/main/host-ipc-proxy.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { deviceLinkSettingsObservationFamily } from './device-link-settings-observation.js';
import { HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { createHostSettingsObservationLinksFor, wireDeviceLinkSettingsObservation, type HostSettingsObservationLinksPort } from './wiring/device-link-settings-observation.js';

const FAMILY = 'device-link-settings-observation';
const ctx = { caller: 'local', signal: new AbortController().signal } as unknown as HostIpcHandlerContext;
const close = [{ operation: 'close', epoch: 'none' }];
const owner = { dataOwnerId: 'synthetic-owner', ownerGeneration: 1 };

function bound(links?: HostSettingsObservationLinksPort | null) {
  return deviceLinkSettingsObservationFamily.bind(testAssemblyContext(wireDeviceLinkSettingsObservation({ settingsObservationLinks: links })))[CHANNEL]!;
}

test('the settings observation channel is one native-only local write in the shared registry', () => {
  const entries = HOST_IPC_ENTRIES.filter(entry => entry.channel === CHANNEL);
  assert.equal(entries.length, 1);
  assert.equal(entries[0], deviceLinkSettingsObservation);
  assert.deepEqual(HOST_IPC_FAMILIES[FAMILY], [deviceLinkSettingsObservation]);
  assert.equal(deviceLinkSettingsObservation.nativeOnly, true);
  assert.deepEqual(deviceLinkSettingsObservation.audience, ['local']);
  assert.equal(deviceLinkSettingsObservation.access, 'write');
  assert.equal(HOST_IPC_DOCUMENT_POLICY.documentScope(CHANNEL, close), 'connection');
});

test('the Host assembly manifest carries the family that binds the channel', () => {
  const families = HOST_FAMILY_ASSEMBLY.filter(entry => entry.family === FAMILY);
  assert.deepEqual(families, [deviceLinkSettingsObservationFamily]);
  assert.deepEqual(Object.keys(deviceLinkSettingsObservationFamily.bind(testAssemblyContext({}))), [CHANNEL]);
});

test('without attached Device Link observations the production binding refuses every operation', async () => {
  for (const links of [undefined, null, { enabled: false, binding: () => assert.fail('disabled links must not be reached') }]) {
    assert.throws(() => bound(links)(close, ctx), /PRECONDITION_FAILED/);
  }
  const services = {
    profileDir: '/nonexistent-cindy-profile', profileHolds: { subscribe: () => () => {} },
    inputQueue: { profileHoldGeneration: () => 0, isHeldForDesktop: () => false },
  } as unknown as Parameters<typeof createHostSettingsObservationLinksFor>[0];
  const disabled = createHostSettingsObservationLinksFor<object>(services, { instanceId: 'host' });
  const hooks: unknown[] = [];
  const link = disabled.start(hook => { hooks.push(hook); return {}; });
  assert.deepEqual(hooks, [{}]);
  assert.equal(disabled.enabled, false);
  assert.deepEqual(Object.keys(disabled.bindings), []);
  assert.throws(() => bound(disabled)(close, ctx), /PRECONDITION_FAILED/);
  disabled.stop(link);
  disabled.dispose();
});

test('the real route refuses peers, renderers without a native client and native calls without a live window', async () => {
  let reached = 0;
  const route = createHostIpcRoute({
    instanceId: 'host', entries: HOST_IPC_FAMILIES[FAMILY], readOwnerStamp: () => owner, assertWritable() {},
    bindings: deviceLinkSettingsObservationFamily.bind(testAssemblyContext(wireDeviceLinkSettingsObservation({
      settingsObservationLinks: { enabled: true, binding: () => { reached++; return { epoch: 'none', closed: true }; } },
    }))),
  });
  const headers = { [HOST_INSTANCE_HEADER]: 'host', [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(deviceLinkSettingsObservation) };
  const body = { args: close, owner };
  const cases = [
    { caller: 'device:peer', trustedNativeClient: true },
    { caller: 'local-api:renderer', trustedNativeClient: false },
    { caller: 'local-api:native', trustedNativeClient: true },
  ];
  for (const request of cases) {
    const reply = await route.handle({ channel: CHANNEL, headers, body, ...request });
    assert.equal(reply.status, 403, request.caller);
  }
  assert.equal(reached, 0);
});

test('Desktop never offers the settings observation channel to renderer IPC', () => {
  const handled: string[] = [];
  const ipcMain = {
    removeHandler() {}, removeAllListeners() {},
    handle(channel: string) { handled.push(channel); }, on(channel: string) { handled.push(channel); },
  };
  const admit = () => {};
  const proxy = {
    invoke: async () => assert.fail('no renderer call expected'), captureEvent: () => async () => undefined,
    invalidate() {}, retireDocument() {}, captureWindow() {}, captureShareGrantScope: () => undefined,
  } as unknown as Parameters<typeof registerHostIpcProxies>[0]['proxy'];
  const registered = registerHostIpcProxies({ ipcMain, proxy, admit: {
    'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit,
  } });
  assert.ok(DESKTOP_MAIN_PROCESS_CHANNELS.has(CHANNEL));
  assert.ok(!registered.includes(CHANNEL));
  assert.ok(!handled.includes(CHANNEL));
  assert.equal(registered.length, HOST_IPC_ENTRIES.length - DESKTOP_MAIN_PROCESS_CHANNELS.size);
});
