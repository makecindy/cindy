import { describe, expect, it, vi } from 'vitest';

import type { CloudModelGroupsRequest } from '../../../../shared/cloudModelGroups';
import type { ModelGroupRoute, ModelGroupsConfig } from '../../../../shared/modelGroups';
import { createRemoteModelGroupsStore } from '../remoteModelGroupsStore';

const route = (id: string, name: string, extra: Partial<ModelGroupRoute> = {}): ModelGroupRoute => ({
  id, name, strategy: 'order', candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt' }], ...extra,
});

function instance(initial: ModelGroupsConfig, options: { ownerGeneration?: () => number } = {}) {
  let config = initial;
  let revision = 1;
  const state = () => ({
    status: 'ready', ownerGeneration: options.ownerGeneration?.() ?? 4, revision: `r${revision}`, config, supportedOps: ['read', 'save'],
  });
  const invoke = vi.fn(async (request: CloudModelGroupsRequest) => {
    if (request.op === 'read') return state();
    if (request.revision !== `r${revision}`) throw new Error("Error invoking remote method 'device-link:invoke': Error: [REVISION_CONFLICT] smart routing changed; reload before saving");
    config = { routes: request.update.routes as ModelGroupRoute[] };
    revision += 1;
    return state();
  });
  return {
    invoke,
    changeOnInstance(next: ModelGroupsConfig) {
      config = next;
      revision += 1;
    },
    get config() {
      return config;
    },
  };
}

describe('remote smart routing store', () => {
  it('reads the instance routes and hides hidden ones from the visible view', async () => {
    const remote = instance({ routes: [route('a', 'Fast'), route('b', 'Old', { hidden: true })] });
    const store = createRemoteModelGroupsStore(remote.invoke);
    await store.load();
    expect(store.snapshot()).toMatchObject({ status: 'ready', revision: 'r1', ownerGeneration: 4 });
    expect(store.snapshot().config.routes.map((item) => item.id)).toEqual(['a', 'b']);
    expect(store.snapshot().visible.routes.map((item) => item.id)).toEqual(['a']);
  });

  it('saves against the revision it read, with the owner generation and source route edits', async () => {
    const remote = instance({ routes: [route('a', 'Fast')] });
    const store = createRemoteModelGroupsStore(remote.invoke);
    await store.load();
    const saved = await store.save((latest) => ({ ...latest, routes: latest.routes.map((item) => ({ ...item, name: 'Quick' })) }));
    expect(saved.routes[0]?.name).toBe('Quick');
    expect(remote.invoke).toHaveBeenLastCalledWith({
      op: 'save', ownerGeneration: 4, revision: 'r1',
      update: expect.objectContaining({ routes: [expect.objectContaining({ name: 'Quick' })], sourceRouteEdits: [] }),
    });
    expect(store.snapshot().revision).toBe('r2');
  });

  it('reapplies a change once onto a configuration changed on the instance meanwhile', async () => {
    const remote = instance({ routes: [route('a', 'Fast')] });
    const store = createRemoteModelGroupsStore(remote.invoke);
    await store.load();
    remote.changeOnInstance({ routes: [route('a', 'Fast'), route('b', 'Added there')] });
    await store.save((latest) => ({ ...latest, routes: latest.routes.map((item) => (item.id === 'a' ? { ...item, name: 'Quick' } : item)) }));
    expect(remote.config.routes.map((item) => [item.id, item.name])).toEqual([['a', 'Quick'], ['b', 'Added there']]);
  });

  it('does not carry a change over to another account on the instance', async () => {
    let generation = 4;
    const remote = instance({ routes: [route('a', 'Fast')] }, { ownerGeneration: () => generation });
    const store = createRemoteModelGroupsStore(remote.invoke);
    await store.load();
    remote.changeOnInstance({ routes: [route('z', 'Theirs')] });
    generation = 5;
    await expect(store.save((latest) => ({ ...latest, routes: [] }))).rejects.toThrow('REVISION_CONFLICT');
    expect(remote.config.routes.map((item) => item.id)).toEqual(['z']);
  });

  it('rejects queued edits if the preceding conflict refresh switches owners', async () => {
    let generation = 4;
    const remote = instance({ routes: [route('a', 'Fast')] }, { ownerGeneration: () => generation });
    const store = createRemoteModelGroupsStore(async (request) => {
      try {
        return await remote.invoke(request);
      } catch (error) {
        generation = 5;
        remote.changeOnInstance({ routes: [route('z', 'Theirs')] });
        throw error;
      }
    });
    await store.load();
    remote.changeOnInstance({ routes: [route('a', 'Local')] });
    const first = store.save((latest) => ({ ...latest, autoName: { codex: 'Fast' } }));
    const queued = store.save((latest) => ({ ...latest, routes: [...latest.routes, route('b', 'Mine')] }));
    await expect(first).rejects.toThrow('REVISION_CONFLICT');
    await expect(queued).rejects.toThrow('OWNER_CHANGED');
    expect(remote.config.routes.map((item) => item.id)).toEqual(['z']);
    expect(remote.invoke).toHaveBeenCalledTimes(3);
  });

  it('does not replay a change whose save landed on the instance but whose reply timed out', async () => {
    const remote = instance({ routes: [route('a', 'Fast')] });
    let dropReply = false;
    const store = createRemoteModelGroupsStore(async (request) => {
      const reply = await remote.invoke(request);
      if (dropReply && request.op === 'save') throw new Error('[DEVICE_LINK_TIMEOUT] timeout');
      return reply;
    });
    await store.load();
    dropReply = true;
    await expect(store.save((latest) => ({ ...latest, routes: [...latest.routes, route(`n${latest.routes.length}`, 'New')] })))
      .rejects.toThrow('DEVICE_LINK_TIMEOUT');
    expect(remote.config.routes.map((item) => item.id)).toEqual(['a', 'n1']);
  });

  it('drops a read sent before a save that replies after it, then reads the instance again', async () => {
    const remote = instance({ routes: [route('a', 'Fast')] });
    let holdRead: ((value: unknown) => void) | null = null;
    const store = createRemoteModelGroupsStore(async (request) => {
      if (request.op === 'read' && remote.config.routes[0]?.name === 'Fast' && store.snapshot().status === 'ready') {
        const stale = await remote.invoke(request);
        return new Promise((resolve) => { holdRead = () => resolve(stale); });
      }
      return remote.invoke(request);
    });
    await store.load();
    const pending = store.load();
    await vi.waitFor(() => expect(holdRead).not.toBeNull());
    await store.save((latest) => ({ ...latest, routes: latest.routes.map((item) => ({ ...item, name: 'Quick' })) }));
    remote.changeOnInstance({ routes: [{ ...remote.config.routes[0]!, name: 'Renamed there' }] });
    holdRead!(null);
    await pending;
    expect(store.snapshot()).toMatchObject({ revision: 'r3', config: { routes: [expect.objectContaining({ name: 'Renamed there' })] } });
  });

  it('coalesces invalidations during a save and keeps a newer local rename when the save reply is delayed', async () => {
    const remote = instance({ routes: [route('a', 'Fast')] });
    const committed = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    const store = createRemoteModelGroupsStore(async request => {
      const state = await remote.invoke(request);
      if (request.op === 'save') {
        committed.resolve();
        await reply.promise;
      }
      return state;
    });
    await store.load();
    const saving = store.save(() => ({ routes: [route('a', 'Remote')] }));
    await committed.promise;
    remote.changeOnInstance({ routes: [route('a', 'Local')] });
    const first = store.load();
    const second = store.load();
    const callsBeforeReply = remote.invoke.mock.calls.length;
    reply.resolve();
    await Promise.all([saving, first, second]);
    expect(callsBeforeReply).toBe(2);
    expect(store.snapshot()).toMatchObject({ revision: 'r3', config: { routes: [{ name: 'Local' }] } });
    expect(remote.invoke).toHaveBeenCalledTimes(3);
  });

  it('marks an instance without the channel as unsupported and refuses to save', async () => {
    const store = createRemoteModelGroupsStore(async () => {
      throw new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed");
    });
    await store.load();
    expect(store.snapshot().status).toBe('unsupported');
    await expect(store.save((latest) => ({ ...latest, routes: [] }))).rejects.toThrow('[UNAVAILABLE]');
  });

  it('keeps the last routes when a later read fails', async () => {
    let fail = false;
    const remote = instance({ routes: [route('a', 'Fast')] });
    const store = createRemoteModelGroupsStore(async (request) => {
      if (fail) throw new Error('[DEVICE_LINK_TIMEOUT] timeout');
      return remote.invoke(request);
    });
    await store.load();
    fail = true;
    await store.load();
    expect(store.snapshot()).toMatchObject({ status: 'ready', revision: 'r1' });
  });

  it('transitions back to loading when retrying after unavailable or unreadable', async () => {
    let mode: 'timeout' | 'unreadable' | 'pending' = 'timeout';
    let gate = Promise.withResolvers<void>();
    const remote = instance({ routes: [route('a', 'Fast')] });
    const store = createRemoteModelGroupsStore(async (request) => {
      if (mode === 'timeout') throw new Error('[DEVICE_LINK_TIMEOUT] timeout');
      if (mode === 'unreadable') return { status: 'unreadable', ownerGeneration: 4, supportedOps: ['read', 'save'] };
      await gate.promise;
      return remote.invoke(request);
    });

    await store.load();
    expect(store.snapshot().status).toBe('unavailable');

    mode = 'pending';
    const retryFromUnavailable = store.load();
    expect(store.snapshot().status).toBe('loading');
    gate.resolve();
    await retryFromUnavailable;
    expect(store.snapshot()).toMatchObject({ status: 'ready', revision: 'r1' });

    gate = Promise.withResolvers<void>();
    mode = 'unreadable';
    const store2 = createRemoteModelGroupsStore(async (request) => {
      if (mode === 'unreadable') return { status: 'unreadable', ownerGeneration: 4, supportedOps: ['read', 'save'] };
      await gate.promise;
      return remote.invoke(request);
    });
    await store2.load();
    expect(store2.snapshot().status).toBe('unreadable');

    mode = 'pending';
    const retryFromUnreadable = store2.load();
    expect(store2.snapshot().status).toBe('loading');
    gate.resolve();
    await retryFromUnreadable;
    expect(store2.snapshot()).toMatchObject({ status: 'ready', revision: 'r1' });
  });
});
