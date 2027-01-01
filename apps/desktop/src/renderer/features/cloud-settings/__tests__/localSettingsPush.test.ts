// @vitest-environment jsdom

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useRemoteModelGroupsStore } from '../remoteModelGroupsTarget';
import { refreshModelGroups, saveModelGroups } from '@/features/model-groups/modelGroupsClient';
import { resetRemoteDataOwnerPushFence } from '@/lib/remoteDataOwnerPushFence';
import { modelGroupSourceKey } from '../../../../shared/modelGroups';
import { setBroadcastTapListener } from '../../../../main/device-link/broadcast-tap';
import { createModelGroupsChannel } from '../../../../main/instance-runtime/modelGroupsChannel';
import { createModelGroupHandlers } from '../../../../main/model-groups/handlersCore';
import type { ModelGroupRouteNotePorts } from '../../../../main/model-groups/routeNote';
import type { ModelGroupRuntime } from '../../../../main/model-groups/runtimeCore';
import { onModelGroupsStoredChanged, readStoredModelGroupsConfig, writeModelGroupsConfig } from '../../../../main/model-groups/store';

const host = vi.hoisted(() => ({ file: '', generation: 5, pending: false }));
vi.mock('../../../../main/ownerContext.js', () => ({ ownerScopedPath: () => host.file }));
vi.mock('../../../../main/appSessionState.js', () => ({
  activeOwnerScopeKey: () => `account:${host.generation}`,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: 'account', ownerGeneration: host.generation }),
  isAppSessionBoundaryPending: () => host.pending,
}));

const source = { providerId: 'openai' };
const route = { id: 'pool', name: 'Original', strategy: 'order' as const, sources: [source] };
const handlers = createModelGroupHandlers({
  runtime: () => ({ refreshAutoModelGroupRoutes: async () => {}, autoModelPriorities: async () => undefined }) as unknown as ModelGroupRuntime,
  isDeviceLink: () => false,
  deviceLinkOrigin: () => undefined,
  readSessionTarget: async () => null,
  readTaskAccount: () => undefined,
  routeNotePorts: {} as ModelGroupRouteNotePorts,
});

beforeEach(() => {
  host.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'routing-push-')), 'model-groups.json');
  host.generation = 5;
  host.pending = false;
  writeModelGroupsConfig({ routes: [], sourceRoutes: [route] });
});

afterEach(() => {
  cleanup();
  setBroadcastTapListener(null);
  resetRemoteDataOwnerPushFence();
  setDataOwnerGeneration(null, 0);
  vi.unstubAllGlobals();
  fs.rmSync(path.dirname(host.file), { recursive: true, force: true });
});

it('reloads an active remote page after local rename and source edits using only a scoped invalidation', async () => {
  const ownerStamp = { dataOwnerId: 'account', ownerGeneration: 5 };
  const channel = createModelGroupsChannel({
    isInstanceOwner: () => true, owner: () => ownerStamp, read: handlers.readForSettings, save: handlers.saveForSettings,
  });
  const invoke = vi.fn((device: string, name: string, [request]: unknown[]) => {
    expect([device, name]).toEqual(['host', channel.channel]);
    return channel.handle('controller', request);
  });
  type Push = { deviceId: string; channel: string; ownerStamp: typeof ownerStamp };
  const listeners = new Set<(push: Push) => void>();
  const emit = (push: Push) => listeners.forEach(listener => listener(push));
  const push = vi.fn((name, _payload, stamp) => emit({ deviceId: 'host', channel: name, ownerStamp: stamp }));
  setBroadcastTapListener(push);
  setDataOwnerGeneration('account', 3);
  vi.stubGlobal('electronAPI', {
    modelGroups: { get: handlers.get, set: handlers.set },
    deviceLink: { invoke, onRemotePush: (listener: (push: Push) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    } },
  });
  await refreshModelGroups();
  const { result, rerender } = renderHook((active) => useRemoteModelGroupsStore({
    deviceId: 'host', online: true, active, refresh: 0,
  }), { initialProps: true });
  const current = () => result.current.store.snapshot().config.sourceRoutes?.[0];
  await waitFor(() => expect(current()?.name).toBe('Original'));
  await act(async () => {
    await saveModelGroups(config => ({ ...config, sourceRoutes: [{ ...config.sourceRoutes![0]!, name: 'Local' }] }));
  });
  expect(push.mock.calls).toEqual([['maker:provider:changed', {}, ownerStamp]]);
  await waitFor(() => expect(current()?.name).toBe('Local'));
  await act(async () => {
    await saveModelGroups(config => ({ ...config, sourceRoutes: [{ ...config.sourceRoutes![0]!, sources: [{ ...source, off: true }] }] }),
      { id: route.id, change: 'setting', key: modelGroupSourceKey(source), field: 'off' });
  });
  await waitFor(() => expect(current()?.sources[0]?.off).toBe(true));
  expect(push).toHaveBeenCalledTimes(2);
  const event = { deviceId: 'host', channel: 'maker:provider:changed', ownerStamp };
  await act(async () => {
    emit({ ...event, deviceId: 'other' });
    emit({ ...event, ownerStamp: { ...ownerStamp, ownerGeneration: 4 } });
  });
  rerender(false);
  await act(async () => emit(event));
  expect(invoke).toHaveBeenCalledTimes(3);
});

it('never announces a rejected write or one whose owner changed before publication', () => {
  const push = vi.fn();
  setBroadcastTapListener(push);
  const update = { routes: [], sourceRoutes: [{ ...route, name: 'Saved' }] };
  expect(() => handlers.set(update, () => { throw new Error('untrusted'); })).toThrow('untrusted');
  expect(() => handlers.set({ ...update, sourceRouteEdits: [null] })).toThrow();
  const off = onModelGroupsStoredChanged(() => { host.generation++; });
  try { handlers.set(update); } finally { off(); }
  expect(readStoredModelGroupsConfig().sourceRoutes?.[0]?.name).toBe('Saved');
  host.pending = true;
  handlers.set({ routes: [], sourceRoutes: [] });
  expect(push).not.toHaveBeenCalled();
});

it('only signals after persistence and does not fail the save if a peer disconnects', async () => {
  const push = vi.fn(() => { throw new Error('disconnected'); });
  setBroadcastTapListener(push);
  const update = { routes: [], sourceRoutes: [{ ...route, name: 'Saved' }] };
  const file = host.file;
  host.file = path.join(file, 'not-a-directory');
  try {
    expect(() => handlers.set(update)).toThrow();
    expect(push).not.toHaveBeenCalled();
  } finally {
    host.file = file;
  }
  expect((await handlers.set(update)).sourceRoutes?.[0]?.name).toBe('Saved');
  expect(push).toHaveBeenCalledTimes(1);
});
