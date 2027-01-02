import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderUseService } from '../../../desktop/src/main/provider-sync/providerUseIpcCore.js';
import type { ProviderUseView } from '../../../desktop/src/shared/providerUseView.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { providerUseFamily } from './provider-use.js';

const VIEW: ProviderUseView = {
  enabled: true, known: true, signedIn: true, forced: null, ready: true, selfDeviceId: 'host', devices: [], entries: [],
};
const CELL = { entryKey: 'relay', deviceId: 'host', choice: { mode: 'off' } };
const OWNER = { dataOwnerId: 'owner-a', ownerGeneration: 1 };

function fixture() {
  const state = { owner: { ...OWNER }, pending: false, hold: 0, held: false, service: null as ProviderUseService | null };
  const calls: string[] = [];
  let during: () => void = () => undefined;
  state.service = {
    view: () => VIEW,
    async setCell(input, assertCurrent) {
      during();
      assertCurrent?.();
      calls.push(`cell ${input.deviceId} ${input.choice.mode}`);
      return { status: 'saved' };
    },
    async setEnabled(enabled, assertCurrent) {
      during();
      assertCurrent?.();
      calls.push(`enabled ${enabled}`);
      return { ...VIEW, enabled };
    },
    async keysAct(action, assertCurrent) {
      during();
      assertCurrent?.();
      calls.push(`keys ${action.type}`);
      return VIEW;
    },
  };
  const assertWritable = () => { if (state.held) throw new Error('profile is held'); };
  const bindings = providerUseFamily.bind(testAssemblyContext({
    providerUse: () => state.service,
    assertWritable,
    profileHoldGeneration: () => state.hold,
    localDbAdmission: {
      readOwnerStamp: () => state.owner,
      isOwnerBoundaryPending: () => state.pending,
      profileHoldGeneration: () => state.hold,
      assertWritable,
    },
  }));
  const caller = { owner: OWNER, signal: new AbortController().signal } as unknown as HostIpcHandlerContext;
  const invoke = async (name: 'view' | 'set-cell' | 'set-enabled' | 'keys-act', ...args: unknown[]) =>
    (bindings as Record<string, (args: unknown[], caller: HostIpcHandlerContext) => unknown>)[`maker:provider-use:${name}`]!(args, caller);
  return { state, calls, invoke, whileSaving(change: () => void) { during = change; } };
}

test('shows the table, changes a cell and flips the account switch', async () => {
  const host = fixture();
  assert.deepEqual(await host.invoke('view'), VIEW);
  assert.deepEqual(await host.invoke('set-cell', CELL), { status: 'saved' });
  assert.deepEqual(await host.invoke('set-enabled', { enabled: false }), { ...VIEW, enabled: false });
  assert.deepEqual(await host.invoke('keys-act', { type: 'set-enabled', enabled: true }), VIEW);
  assert.deepEqual(host.calls, ['cell host off', 'enabled false', 'keys set-enabled']);
});

test('reads as off and refuses changes until the account side is up', async () => {
  const host = fixture();
  host.state.service = null;
  assert.deepEqual(await host.invoke('view'), {
    enabled: false, known: false, signedIn: false, forced: null, ready: false, selfDeviceId: null, devices: [], entries: [],
  });
  await assert.rejects(host.invoke('set-cell', CELL), /PRECONDITION_FAILED|not ready/);
  await assert.rejects(host.invoke('set-enabled', { enabled: true }), /PRECONDITION_FAILED|not ready/);
});

test('refuses malformed changes before anything is saved', async () => {
  const host = fixture();
  await assert.rejects(host.invoke('set-cell', { ...CELL, choice: { mode: 'via' } }), /INVALID_PARAMS|invalid/);
  await assert.rejects(host.invoke('set-enabled', { enabled: 'yes' }), /INVALID_PARAMS|required/);
  await assert.rejects(host.invoke('keys-act', { type: 'answer', id: 'a' }), /INVALID_PARAMS|invalid/);
  assert.deepEqual(host.calls, []);
});

test('saves nothing for a held profile, another account, or one that changes midway', async () => {
  const changes: Array<(state: ReturnType<typeof fixture>['state']) => void> = [
    state => { state.held = true; },
    state => { state.pending = true; },
    state => { state.owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 }; },
    state => { state.hold += 1; },
  ];
  for (const [index, change] of changes.entries()) {
    for (const midway of [false, true]) {
      if (!midway && index === 3) continue;
      for (const [name, input] of [['set-cell', CELL], ['set-enabled', { enabled: true }], ['keys-act', { type: 'join' }]] as const) {
        const host = fixture();
        if (midway) host.whileSaving(() => change(host.state));
        else change(host.state);
        await assert.rejects(host.invoke(name, input));
        assert.deepEqual(host.calls, []);
      }
    }
  }
});
