import type { ProviderView } from '@cindy/model-providers';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import { GhostHandoffStore } from '../handoffStore.js';
import { GHOST_HANDOFF_TTL_MS, type InstalledGhost } from '../../../shared/ghost.js';
import { createGhostNewTaskRouter, createScopedGhostNewTaskRoute } from '../ghostNewTaskRouteCore.js';

it('keeps expired files on a read-only listing and rechecks an enqueued deletion', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-handoff-'));
  let now = 1;
  const store = new GhostHandoffStore({ root: () => root, now: () => now });
  try {
    const [file] = await store.import('art', [{ name: 'a.txt', bytes: Buffer.from('a') }], () => {});
    const directory = path.join(root, 'art');
    const initial = await fs.readdir(directory);
    now += GHOST_HANDOFF_TTL_MS;
    expect(await store.list('art', root, { assertCurrent() {} })).toEqual([]);
    expect(await fs.readdir(directory)).toEqual(initial);
    let writable = true;
    const deleting = store.delete('art', file.ref, root, () => {
      if (!writable) throw new Error('write lease expired');
    });
    writable = false;
    await expect(deleting).rejects.toThrow('write lease expired');
    expect(await fs.readdir(directory)).toEqual(initial);
    await expect(store.list('art', root, { assertCurrent() {}, assertWritable() { throw Error('sweep expired'); } }))
      .rejects.toThrow('sweep expired');
    expect(await fs.readdir(directory)).toEqual(initial);
    expect(await store.list('art', root, { assertCurrent() {}, assertWritable() {} })).toEqual([]);
    expect(await store.delete('art', file.ref, root, () => {})).toBe(false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('rejects navigation in the dispatch queue before model probes and usage', async () => {
  const localViews = vi.fn(async () => []), remoteViews = vi.fn(async () => []), recordUsage = vi.fn(), dispatch = vi.fn();
  const document = new AbortController();
  const ghost = { manifest: { id: 'art', name: 'Art', subscribe: { hooks: ['will-start-task'] } },
    approval: { state: 'approved', revision: 'one' }, enabled: true,
    approvedControlPoints: ['will-start-task'] } as InstalledGhost;
  const router = createGhostNewTaskRouter({
    findPlugin: () => ghost, readPublishedModels: () => [{ id: 'm' }], ownerScope: () => 'owner',
    async screen(_data, target) {
      await Promise.resolve();
      document.abort();
      if (!target.newTaskScope || target.newTaskScope.dispatchCurrent()) dispatch();
      return { action: 'allow' };
    },
    localViews, remoteViews, localAgents: () => [], recordUsage, harnessInstalled: vi.fn(), warn: vi.fn(),
  });
  const route = createScopedGhostNewTaskRoute(router);
  const scope = { signal: document.signal, isAuthorized: () => !document.signal.aborted,
    assertWritable() { if (document.signal.aborted) throw Error('document changed'); } };
  const result = await route('art', { modelId: 'm', text: '', route: { agentKind: 'pi', providerId: 'p', model: 'm' } }, scope)
    .catch((error: Error) => error);
  for (const operation of [dispatch, localViews, remoteViews, recordUsage]) expect(operation).not.toHaveBeenCalled();
  expect(result).toMatchObject({ message: 'document changed' });
});

it.each([false, true])('rechecks the document after the model probe (navigation=%s)', async navigate => {
  const scope = new AbortController(), usage = vi.fn();
  const ghost = { enabled: true, approval: { state: 'approved', revision: 'approved' },
    approvedControlPoints: ['will-start-task'], manifest: { id: 'art', name: 'Art', subscribe: { hooks: ['will-start-task'] } } } as InstalledGhost;
  const model = { agentKind: 'pi', providerId: 'mine', model: 'm' } as const;
  const provider = { id: 'mine', source: 'user', connected: true, agents: ['pi'], routing: { pi: { enabled: true } },
    models: { pi: [{ id: 'm', name: 'Model', mode: 'chat', efforts: ['high'] }] } } as unknown as ProviderView;
  const route = createScopedGhostNewTaskRoute(createGhostNewTaskRouter({
    ownerScope: () => 'a', findPlugin: () => ghost, readPublishedModels: () => [{ id: 'auto' }],
    screen: async () => ({ action: 'route', route: model, ghostId: 'art', ghostName: 'Art', reason: 'configured' }),
    localViews: async () => [provider], localAgents: () => ['pi'], remoteViews: async () => [],
    harnessInstalled: async () => { if (navigate) scope.abort(); return true; }, warn() {}, recordUsage: usage,
  }));
  const result = route('art', { modelId: 'auto', text: '', route: model }, {
    signal: scope.signal, isAuthorized: () => !scope.signal.aborted,
    assertWritable() { if (scope.signal.aborted) throw Error('document changed'); },
  });
  if (navigate) await expect(result).rejects.toThrow('document changed');
  else await expect(result).resolves.toMatchObject({ outcome: 'routed', route: model });
  expect(usage).toHaveBeenCalledTimes(navigate ? 0 : 1);
});

it.each([false, true])('keeps the requested route when the remote catalog fails (aborted=%s)', async aborted => {
  const ghost = { manifest: { id: 'art', name: 'Art' } } as InstalledGhost;
  const model = { agentKind: 'pi', providerId: 'mine', model: 'm' } as const;
  const warn = vi.fn(), usage = vi.fn();
  const failure = aborted ? new DOMException('fake-private-abort', 'AbortError')
    : Object.assign(new Error('fake-private-response'), { code: 'ENOTFOUND' });
  const route = createGhostNewTaskRouter({
    ownerScope: () => 'owner', findPlugin: () => ghost, readPublishedModels: () => [{ id: 'auto' }],
    screen: async () => ({ action: 'route', route: { ...model, agentDeviceId: 'remote' }, ghostId: 'art', ghostName: 'Art', reason: 'configured' }),
    localViews: async () => [], localAgents: () => ['pi'], remoteViews: async () => { throw failure; },
    harnessInstalled: async () => true, warn, recordUsage: usage,
  });

  await expect(route('art', { modelId: 'auto', text: '', attachmentCount: 0, route: model }))
    .resolves.toEqual({ outcome: 'kept', pluginName: 'Art', why: 'unavailable-route', modelName: 'm' });
  expect(usage).not.toHaveBeenCalled();
  expect(warn.mock.calls).toEqual(aborted ? [] : [['plugin task route model catalog lookup failed', { code: 'ENOTFOUND' }]]);
});
