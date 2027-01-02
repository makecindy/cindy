import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import { BOT_GROUP_EXECUTION_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE } from '@cindy/maker-shared/botGroupChat';
import { BOT_GROUP_CLIENT_PRIMITIVES, botGroupChatDataFromResource } from '@/session/botGroupRemote';

import {
  MOBILE_REMOTE_RESOURCE_PRIMITIVES,
  getRemoteResource,
  invokeRemoteResourceAction,
  listRemoteCollection,
  loadRemoteResourceManifest,
  discoverRemoteHomeCollections,
  planRemoteHomeCollectionDiscovery,
  remoteResourceDiscoveryKey,
  remoteResourceDiscoveryTargets,
  isRemoteResourcesUnsupported,
  mergeRemoteCollectionHostShards,
  normalizeRemoteCollectionItems,
  parseRemoteResourceTargets,
  serializeRemoteResourceTargets,
} from '@/device-link/remoteResources';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';

const targets = [
  { deviceId: 'mac-1', deviceName: 'Studio' },
  { deviceId: 'mac-2', deviceName: 'Laptop' },
];

describe('remote resource discovery', () => {
  afterEach(() => vi.useRealTimers());

  it('forwards scoped card discovery and paging without changing legacy list requests', async () => {
    const invoke = vi.fn<RemoteInvoke>().mockResolvedValue({ collectionId: 'plugin-results', revision: '1', items: [] });
    await listRemoteCollection(invoke as RemoteInvoke, targets[0], 'plugin-results', undefined, '["s","root"]', 'root::sp1');
    expect(invoke).toHaveBeenCalledWith('mac-1', 'maker:remote-resources:list', [expect.objectContaining({
      collectionId: 'plugin-results', query: '["s","root"]', cursor: 'root::sp1', limit: 200,
    })]);
    await listRemoteCollection(invoke as RemoteInvoke, targets[0], 'plugin-results');
    expect(invoke.mock.calls[1][2]?.[0]).not.toHaveProperty('cursor');
    expect(invoke.mock.calls[1][2]?.[0]).not.toHaveProperty('query');
  });

  it('publishes healthy hosts immediately and retries only the failed host until recovery', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let failures = 0;
    const invoke = vi.fn(async (deviceId: string) => {
      if (deviceId === 'mac-2' && failures++ < 2) throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out');
      return { protocolVersion: 1, collections: [{ id: 'teammates', resourceKind: 'bot', placement: 'home-scope', title: 'Buddies' }] };
    });
    const progress = vi.fn();
    const result = discoverRemoteHomeCollections(invoke as RemoteInvoke, targets, 'en', [], progress, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(progress).toHaveBeenLastCalledWith([expect.objectContaining({ targets: [targets[0]] })],
      expect.objectContaining({ target: targets[0] }));
    await vi.advanceTimersByTimeAsync(4999);
    expect(invoke).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(invoke).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(14999);
    expect(invoke).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual([expect.objectContaining({ targets })]);
    expect(invoke.mock.calls.map(([id]) => id)).toEqual(['mac-1', 'mac-2', 'mac-2', 'mac-2']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops after three delayed retries when all manifest reads keep timing out', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async () => { throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'); });
    const result = discoverRemoteHomeCollections(invoke as RemoteInvoke, [targets[0]], 'en', [], undefined, new AbortController().signal);
    const rejected = expect(result).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(0);
    for (const delay of [5000, 15000, 60000]) {
      const calls = invoke.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(invoke).toHaveBeenCalledTimes(calls);
      await vi.advanceTimersByTimeAsync(1);
      expect(invoke).toHaveBeenCalledTimes(calls + 1);
    }
    await rejected;
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops after two delayed retries while the app on the computer is not running', async () => {
    vi.useFakeTimers();
    const invoke = vi.fn(async () => { throw Object.assign(new Error('CINDY_UPSTREAM_DISCONNECTED'), { code: 'IPC_ERROR' }); });
    const result = discoverRemoteHomeCollections(invoke as RemoteInvoke, [targets[0]], 'en', [], undefined, new AbortController().signal);
    const rejected = expect(result).rejects.toThrow('CINDY_UPSTREAM_DISCONNECTED');
    await vi.advanceTimersByTimeAsync(100_000);
    await rejected;
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it.each(['CHANNEL_NOT_ALLOWED', 'ACCESS_REVOKED', 'REMOTE_DISABLED'])('does not retry %s', async (code) => {
    vi.useFakeTimers();
    const invoke = vi.fn(async () => { throw new DeviceLinkError(code as 'CHANNEL_NOT_ALLOWED', code); });
    await discoverRemoteHomeCollections(invoke as RemoteInvoke, [targets[0]], 'en', [], undefined, new AbortController().signal).catch(() => undefined);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['before-start', 'waiting', 'in-flight'] as const)('cancels %s recovery without publishing stale entries', async (phase) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let finish!: (value: unknown) => void;
    const invoke = vi.fn(async () => {
      if (phase === 'waiting') throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out');
      return new Promise(resolve => { finish = resolve; });
    });
    const progress = vi.fn();
    if (phase === 'before-start') controller.abort();
    const result = discoverRemoteHomeCollections(invoke as RemoteInvoke, [targets[0]], 'en', [], progress, controller.signal).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    if (phase === 'waiting') expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    if (phase === 'in-flight') finish({ protocolVersion: 1, collections: [{ id: 'teammates', resourceKind: 'bot', placement: 'home-scope', title: 'Stale' }] });
    await result;
    await vi.advanceTimersByTimeAsync(100000);
    expect(invoke).toHaveBeenCalledTimes(phase === 'before-start' ? 0 : 1);
    expect(progress).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains bounded collection capability actions from the Host manifest', async () => {
    const invoke = vi.fn(async () => ({ protocolVersion: 1, collections: [{
      id: 'plugins', resourceKind: 'plugin', title: 'Plugins', actions: [{ id: 'management:snapshot', label: 'Manage' }],
    }] })) as RemoteInvoke;
    const manifest = await loadRemoteResourceManifest(invoke, targets[0]);
    expect(manifest?.collections[0].actions).toEqual([{ id: 'management:snapshot', label: 'Manage' }]);
  });
  it('omits desktop routines from live discovery and offline fallback while keeping other collections', async () => {
    const collections = [
      { id: 'routines', title: '例行任务', resourceKind: 'routine', placement: 'home-scope', targets },
      { id: 'teammates', title: 'Companions', resourceKind: 'bot', placement: 'home-scope', targets },
      { id: 'future-module', title: 'Future', resourceKind: 'future', placement: 'home-scope', targets },
    ];
    const invoke = vi.fn(async () => ({ protocolVersion: 1, collections })) as RemoteInvoke;
    const manifest = await loadRemoteResourceManifest(invoke, targets[0]);
    expect(manifest?.collections.map((item) => item.id)).toEqual(['teammates', 'future-module']);
    const live = await discoverRemoteHomeCollections(invoke, targets);
    expect(live.map((item) => item.id)).toEqual(['teammates', 'future-module']);
    const offline = vi.fn(async () => { throw new Error('offline'); }) as RemoteInvoke;
    const restored = await discoverRemoteHomeCollections(offline, targets, 'en', collections);
    expect(restored.map((item) => item.id)).toEqual(['teammates', 'future-module']);
  });

  it('does not send routine reads or actions from stale mobile links', async () => {
    const invoke = vi.fn() as RemoteInvoke;
    const ref = { collectionId: 'routines', kind: 'routine', id: 'daily' };
    await expect(listRemoteCollection(invoke, targets[0], 'routines')).rejects.toThrow('Unsupported mobile resource collection');
    await expect(getRemoteResource(invoke, targets[0], ref)).rejects.toThrow('Unsupported mobile resource collection');
    await expect(invokeRemoteResourceAction(invoke, targets[0], {
      collectionId: 'routines', actionId: 'run-now', resourceRef: ref,
    })).rejects.toThrow('Unsupported mobile resource collection');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('keeps a discovered offline host while excluding revoked and disabled hosts', async () => {
    const previous = [{ id: 'teammates', title: "Buddies", resourceKind: 'bot', placement: 'home-scope', targets }];
    const selected = remoteResourceDiscoveryTargets([
      { deviceId: 'mac-1', name: 'Studio', canOpen: false, state: 'offline' },
      { deviceId: 'mac-2', name: 'Laptop', canOpen: false, state: 'access_revoked' },
      { deviceId: 'mac-3', name: 'Disabled', canOpen: false, state: 'remote_disabled' },
    ], previous);
    expect(selected).toEqual([{ ...targets[0], offline: true }]);
    const invoke = vi.fn(async () => { throw new Error('offline'); }) as RemoteInvoke;
    const collections = await discoverRemoteHomeCollections(invoke, selected, 'en', previous);
    expect(collections[0]?.targets).toEqual([targets[0]]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(['offline', 'recent', 'removed'] as const)('reconciles unlinked hosts without network calls when survivors are %s', async (state) => {
    const remaining = { deviceId: 'mac-1', deviceName: 'Renamed Studio' };
    const visible = state === 'removed' ? [] : [{
      deviceId: remaining.deviceId,
      name: remaining.deviceName,
      canOpen: state === 'recent',
      state: state === 'offline' ? 'offline' : 'online',
    }];
    const previous = [
      { id: 'teammates', title: 'Teammates', resourceKind: 'bot', placement: 'home-scope', targets },
      { id: 'plugin-results', title: 'Results', resourceKind: 'result', placement: 'home-scope', targets: [targets[1]] },
    ];
    const planned = planRemoteHomeCollectionDiscovery(
      remoteResourceDiscoveryTargets(visible, previous), previous, new Map([['mac-1', 10_000]]), 25_000, 30_000,
    );
    expect(planned).toEqual(state === 'removed' ? [] : [{ ...remaining, offline: true }]);
    const invoke = vi.fn(async () => { throw new Error('Unexpected manifest request'); });
    const publish = vi.fn();
    const reconciled = await discoverRemoteHomeCollections(invoke, planned!, 'en', previous, publish);
    expect(reconciled).toEqual(state === 'removed' ? [] : [{ ...previous[0], targets: [remaining] }]);
    expect(publish).toHaveBeenCalledExactlyOnceWith(reconciled, null);
    expect(invoke).not.toHaveBeenCalled();
    expect(planRemoteHomeCollectionDiscovery(
      remoteResourceDiscoveryTargets(visible, reconciled), reconciled, new Map([['mac-1', 10_000]]), 25_000, 30_000,
    )).toBeNull();
  });

  it('refreshes an offline cached host when it comes online and removes an empty manifest', async () => {
    const previous = [{ id: 'teammates', title: "Buddies", resourceKind: 'bot', placement: 'home-scope', targets }];
    const selected = remoteResourceDiscoveryTargets([
      { deviceId: 'mac-1', name: 'Studio', canOpen: true, state: 'online' },
      { deviceId: 'mac-2', name: 'Laptop', canOpen: false, state: 'offline' },
    ], previous);
    const invoke = vi.fn(async () => ({ protocolVersion: 1, collections: [] })) as RemoteInvoke;
    const collections = await discoverRemoteHomeCollections(invoke, selected, 'en', previous);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('mac-1', 'maker:remote-resources:manifest', expect.any(Array));
    expect(collections).toEqual([{ ...previous[0], iconName: undefined, targets: [targets[1]] }]);
  });

  it('asks the same computers again only when the discovery targets can differ', () => {
    const previous = [{ id: 'teammates', title: 'Teammates', resourceKind: 'bot', placement: 'home-scope', targets }];
    const ready = [
      { deviceId: 'mac-1', name: 'Studio', canOpen: true, state: 'ready', statusDetail: 'now' },
      { deviceId: 'mac-2', name: 'Laptop', canOpen: false, state: 'offline', statusDetail: '1 min' },
    ];
    const busyLater = [{ ...ready[0]!, state: 'busy', statusDetail: 'working' }, { ...ready[1]!, statusDetail: '2 min' }];
    expect(remoteResourceDiscoveryKey(busyLater)).toBe(remoteResourceDiscoveryKey(ready));
    expect(remoteResourceDiscoveryTargets(busyLater, previous)).toEqual(remoteResourceDiscoveryTargets(ready, previous));
    for (const changed of [
      [{ ...ready[0]!, canOpen: false, state: 'offline' }, ready[1]!],
      [ready[0]!, { ...ready[1]!, canOpen: true, state: 'ready' }],
      [{ ...ready[0]!, name: 'Renamed' }, ready[1]!],
      [ready[0]!],
    ]) expect(remoteResourceDiscoveryKey(changed)).not.toBe(remoteResourceDiscoveryKey(ready));
  });

  it('advertises only primitives implemented by the current mobile shell', () => {
    expect(MOBILE_REMOTE_RESOURCE_PRIMITIVES).toEqual(['status', 'session-link', 'session-controls']);
  });

  it('merges host-advertised home collections without knowing their feature module', async () => {
    const invoke = vi.fn(async (deviceId: string) => ({
      protocolVersion: 1,
      collections: [{
        id: 'teammates',
        resourceKind: 'bot',
        placement: 'home-scope',
        title: {
          fallback: "Buddies",
          translations: { 'zh-CN': '所有伙伴' },
        },
        futureField: deviceId,
      }],
    })) as RemoteInvoke;

    await expect(discoverRemoteHomeCollections(invoke, targets, 'zh-CN')).resolves.toEqual([{
      id: 'teammates',
      title: '所有伙伴',
      resourceKind: 'bot',
      placement: 'home-scope',
      iconName: undefined,
      targets,
    }]);
  });

  it('surfaces an all-host transient failure so callers can retain their last manifest', async () => {
    const invoke = vi.fn(async () => {
      throw new Error('temporarily offline');
    }) as RemoteInvoke;

    await expect(discoverRemoteHomeCollections(invoke, targets, 'en'))
      .rejects.toThrow('temporarily offline');
  });

  it('commits an authoritative empty manifest even when an uncached sibling fails', async () => {
    const invoke = vi.fn(async (deviceId: string) => {
      if (deviceId === 'mac-2') throw new Error('temporarily offline');
      return { protocolVersion: 1, collections: [] };
    }) as RemoteInvoke;
    const previous = [{ id: 'teammates', title: "Buddies", resourceKind: 'bot', placement: 'home-scope', targets: [targets[0]] }];
    const progress = vi.fn();
    await expect(discoverRemoteHomeCollections(invoke, targets, 'en', previous, progress)).resolves.toEqual([]);
    expect(progress).toHaveBeenLastCalledWith([], { target: targets[0], manifest: { protocolVersion: 1, collections: [] } });
  });

  it('treats an old host as unsupported while retaining collections from newer hosts', async () => {
    const invoke = vi.fn(async (deviceId: string) => {
      if (deviceId === 'mac-1') throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'old desktop');
      return {
        protocolVersion: 1,
        collections: [{
          id: 'future-module',
          resourceKind: 'future-resource',
          placement: 'home-scope',
          title: 'Future module',
        }],
      };
    }) as RemoteInvoke;

    await expect(discoverRemoteHomeCollections(invoke, targets, 'en')).resolves.toMatchObject([{
      id: 'future-module',
      targets: [{ deviceId: 'mac-2' }],
    }]);
    expect(isRemoteResourcesUnsupported(
      Object.assign(new Error('wrapped'), { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' }),
    )).toBe(true);
  });

  it('keeps the last manifest when unsupported hosts are mixed with a transient failure', async () => {
    const invoke = vi.fn(async (deviceId: string) => {
      if (deviceId === 'mac-1') throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'old desktop');
      throw new Error('temporarily offline');
    }) as RemoteInvoke;

    await expect(discoverRemoteHomeCollections(invoke, targets, 'en'))
      .rejects.toThrow('temporarily offline');
  });

  it('retains a failed host manifest shard when another supported host returns empty', async () => {
    const invoke = vi.fn(async (deviceId: string) => {
      if (deviceId === 'mac-1') throw new Error('temporarily offline');
      return { protocolVersion: 1, collections: [] };
    }) as RemoteInvoke;
    const previous = [{
      id: 'teammates',
      title: "Buddies",
      resourceKind: 'bot',
      placement: 'home-scope',
      targets: [targets[0]],
    }];

    await expect(discoverRemoteHomeCollections(invoke, targets, 'en', previous))
      .resolves.toEqual(previous);
  });
});

describe('remote resource response boundaries', () => {
  it('retains maximum-length namespace instance refs while bounding malformed ids', () => {
    const id = '_ns__' + 'a'.repeat(128) + '__' + 'p'.repeat(32);
    const item = (value: string) => ({ ref: { collectionId: 'plugins', kind: 'plugin', id: value },
      display: { title: 'Plugin' }, links: [], revision: '1' });
    expect(normalizeRemoteCollectionItems({ items: [item(id), item('x'.repeat(257))] }, 'plugins')
      .map((entry) => entry.ref.id)).toEqual([id]);
  });
  it('keeps valid additive items and drops malformed or cross-collection items', () => {
    expect(normalizeRemoteCollectionItems({ items: [
      {
        ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
        display: { title: 'Cindy', futureDisplay: true },
        links: [],
        revision: '1',
        futureField: true,
      },
      {
        ref: { collectionId: 'other', kind: 'bot', id: 'bot-2' },
        display: { title: 'Wrong scope' },
        links: [],
        revision: '1',
      },
      { display: null },
    ] }, 'teammates')).toHaveLength(1);
  });

  it('normalizes hostile optional display and link fields before rendering', () => {
    const [item] = normalizeRemoteCollectionItems({ items: [{
      ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
      display: {
        title: 'Cindy',
        timestamp: 9e15,
        avatar: { kind: 'emoji', value: { boom: true }, fallbackText: 'C' },
        status: { label: 42 },
      },
      links: [
        { rel: 'conversation', target: { kind: 'session', sessionId: 42 } },
        { rel: 'conversation', target: { kind: 'session', sessionId: 'session-1' } },
      ],
      revision: '1',
    }] }, 'teammates');

    expect(item).toEqual({
      ref: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
      display: { title: 'Cindy' },
      links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'session-1' } }],
      revision: '1',
    });
  });

  it('replaces only successful host shards and preserves provider order', () => {
    const item = (deviceId: string, id: string) => ({
      key: `${deviceId}:${id}`,
      host: targets.find((target) => target.deviceId === deviceId)!,
      item: {
        ref: { collectionId: 'teammates', kind: 'bot', id },
        display: { title: id },
        links: [],
        revision: '1',
      },
    });
    const current = [item('mac-1', 'stale-1'), item('mac-2', 'old-2')];
    const next = [item('mac-2', 'provider-first'), item('mac-2', 'provider-second')];

    expect(mergeRemoteCollectionHostShards(
      current,
      next,
      new Set(['mac-2']),
      targets,
    ).map((entry) => entry.item.ref.id)).toEqual([
      'stale-1',
      'provider-first',
      'provider-second',
    ]);
  });
});

describe('remote resource route targets', () => {
  it('round-trips bounded host identities and rejects malformed params', () => {
    expect(parseRemoteResourceTargets(serializeRemoteResourceTargets(targets))).toEqual(targets);
    expect(parseRemoteResourceTargets('{broken')).toEqual([]);
    expect(parseRemoteResourceTargets(JSON.stringify([{ deviceId: '', deviceName: 'Nope' }])))
      .toEqual([]);
  });
});

describe('portable task controls', () => {
  it('preserves only bounded actions and known primitive data, keeping unknown blocks readable', async () => {
    const ref = { collectionId: 'workflow', kind: 'session', id: 'task' };
    const invoke = vi.fn(async () => ({
      ref, revision: '2', display: { title: 'Test' }, links: [],
      actions: [
        { id: 'start', label: 'Start' }, { id: 'continue', label: 'Continue', disabled: true },
        { id: 'form', label: 'Form', fields: [{ id: 'secret' }] },
        { id: 'confirm', label: 'Confirm', confirmation: { title: 'Sure?' } },
        { id: 'bad-confirm', label: 'Bad', confirmation: { title: '' } },
        { id: 'bad-body', label: 'Bad', confirmation: { title: 'Sure?', body: 42 } },
        { id: 'null-confirm', label: 'Bad', confirmation: null },
        { id: 'x'.repeat(161), label: 'Too long' },
      ],
      blocks: [
        { id: 'workflow', primitive: 'session-controls', fallbackMarkdown: 'Installing dependencies', data: { input: 'blocked', busy: true, path: '/private' } },
        { id: 'future', primitive: 'future-widget', fallbackMarkdown: 'Readable fallback', data: { html: '<script>' } },
      ],
    })) as RemoteInvoke;
    const card = await getRemoteResource(invoke, targets[0], ref);
    expect(card.actions).toEqual([{ id: 'start', label: 'Start', disabled: false }, { id: 'continue', label: 'Continue', disabled: true }, { id: 'confirm', label: 'Confirm', disabled: false, confirmation: { title: 'Sure?' } }]);
    expect(card.blocks?.[0].data).toEqual({ input: 'blocked', busy: true });
    expect(card.blocks?.[1]).toEqual({ id: 'future', primitive: 'future-widget', fallbackMarkdown: 'Readable fallback' });
    expect(JSON.stringify(card)).not.toContain('/private');
  });
});

it('preserves additive public generation state without interpreting unknown future phases', () => {
  const input = (generation?: unknown) => ({ items: [{ ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' },
    display: { title: 'Cindy', generation }, links: [], revision: '1' }] });
  expect(normalizeRemoteCollectionItems(input({ phase: 'replying', startedAt: 123 }), 'teammates')[0].display.generation)
    .toEqual({ phase: 'replying', startedAt: 123 });
  expect(normalizeRemoteCollectionItems(input(), 'teammates')[0].display.generation).toBeUndefined();
  expect(normalizeRemoteCollectionItems(input({ phase: {}, startedAt: Infinity }), 'teammates')[0].display.generation).toBeUndefined();
});

it('keeps a teammate conversation snooze only when every time is null or a valid date', () => {
  const input = (inboxSnooze?: unknown) => ({ items: [{ ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' },
    display: { title: 'Cindy', inboxSnooze }, links: [], revision: '1' }] });
  const read = (value?: unknown) => normalizeRemoteCollectionItems(input(value), 'teammates')[0].display.inboxSnooze;
  const none = { snoozedUntil: null, snoozedAt: null, userSendAt: null };
  const set = { snoozedUntil: '9999-12-31T23:59:59.999Z', snoozedAt: '2026-11-20T08:00:00.000Z', userSendAt: null };
  expect(read(none)).toEqual(none);
  expect(read({ ...set, extra: 1 })).toEqual(set);
  expect(read()).toBeUndefined();
  expect(read({ ...set, snoozedAt: 'soon' })).toBeUndefined();
  expect(read({ snoozedUntil: set.snoozedUntil })).toBeUndefined();
  expect(read({ ...set, userSendAt: 1 })).toBeUndefined();
});

describe('bot group chat block', () => {
  const ref = { collectionId: 'bot-groups', kind: 'bot-group', id: 'g1' };
  const response = {
    ref, revision: '1', display: { title: '官网介绍页' }, links: [],
    blocks: [{ id: 'chat', primitive: 'bot-group-chat', fallbackMarkdown: '**阿布**: 写好了', data: { id: 'g1', messages: [{ id: 'm1' }] } }],
  };

  it('keeps the structured group data only for the screen that declared the primitive', async () => {
    const invoke = vi.fn(async () => response) as RemoteInvoke;
    const resource = await getRemoteResource(invoke, targets[0], ref, 'zh-CN', ['bot-group-chat']);
    expect(resource.blocks?.[0]).toEqual(response.blocks[0]);
    const request = (invoke as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![2] as [{ client: { primitives: string[] } }];
    expect(request[0].client.primitives).toEqual([...MOBILE_REMOTE_RESOURCE_PRIMITIVES, 'bot-group-chat']);
  });

  it('never hands the group data to an ordinary resource view', async () => {
    const invoke = vi.fn(async () => response) as RemoteInvoke;
    const resource = await getRemoteResource(invoke, targets[0], ref);
    expect(resource.blocks?.[0]).toEqual({ id: 'chat', primitive: 'bot-group-chat', fallbackMarkdown: '**阿布**: 写好了' });
  });

  it('advertises G2 on group reads and actions and keeps a G1 reply read-only', async () => {
    const responseFor = (primitive: string, enabled: boolean) => ({ ...response, blocks: [{ ...response.blocks[0],
      primitive, data: { id: 'g1', name: 'Design review', supportsGroupExecution: enabled, members: [], messages: [] },
    }] });
    const transport = vi.fn(async () => responseFor(BOT_GROUP_EXECUTION_PRIMITIVE, true));
    const invoke = transport as RemoteInvoke;
    const group = await getRemoteResource(invoke, targets[0], ref, 'en', BOT_GROUP_CLIENT_PRIMITIVES);
    expect(botGroupChatDataFromResource(group)?.supportsGroupExecution).toBe(true);
    await invokeRemoteResourceAction(invoke, targets[0], { collectionId: 'bot-groups', resourceRef: ref, actionId: 'stop' });
    for (const call of transport.mock.calls as unknown as Array<[string, string, [{ client: { primitives: string[] } }]]>) {
      expect(call[2][0].client.primitives).toContain(BOT_GROUP_EXECUTION_PRIMITIVE);
    }
    transport.mockResolvedValueOnce(responseFor(BOT_GROUP_READ_ONLY_PRIMITIVE, false));
    const oldGroup = await getRemoteResource(invoke, targets[0], ref, 'en', BOT_GROUP_CLIENT_PRIMITIVES);
    expect(botGroupChatDataFromResource(oldGroup)?.supportsGroupExecution).toBe(false);
  });
});

it('preserves optional teammate activity, without interpreting unknown phases', () => {
  const input = (teammateActivity?: unknown) => ({ items: [{ ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' },
    display: { title: 'Cindy', teammateActivity }, links: [], revision: '1' }] });
  for (const phase of ['needs-interaction', 'completed', 'future-state']) {
    expect(normalizeRemoteCollectionItems(input({ phase }), 'teammates')[0].display.teammateActivity).toEqual({ phase });
  }
  expect(normalizeRemoteCollectionItems(input(), 'teammates')[0].display.teammateActivity).toBeUndefined();
  expect(normalizeRemoteCollectionItems(input({ phase: {} }), 'teammates')[0].display.teammateActivity).toBeUndefined();
});

it('skips recently validated targets during home collection discovery while probing new or stale ones', () => {
  const validatedAt = new Map([['mac-1', 10_000], ['mac-2', 5_000]]);
  expect(planRemoteHomeCollectionDiscovery(targets, [], validatedAt, 25_000, 30_000)).toBeNull();
  expect(planRemoteHomeCollectionDiscovery(targets, [], validatedAt, 35_000, 30_000)).toEqual([
    { ...targets[0], offline: true },
    targets[1],
  ]);
  expect(planRemoteHomeCollectionDiscovery(targets, [], validatedAt, 304_999)).toBeNull();
  expect(planRemoteHomeCollectionDiscovery(targets, [], validatedAt, 305_000)).toEqual([
    { ...targets[0], offline: true },
    targets[1],
  ]);
  const third = { deviceId: 'mac-3', deviceName: 'Mini' };
  expect(planRemoteHomeCollectionDiscovery(
    [...targets, third],
    [],
    validatedAt,
    25_000,
    30_000,
  )).toEqual([
    { ...targets[0], offline: true },
    { ...targets[1], offline: true },
    third,
  ]);
});

it('normalizes optional teammate pinned and pinnedAt display fields', () => {
  const row = (display: Record<string, unknown>) => normalizeRemoteCollectionItems({
    items: [{ ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, display: { title: 'Cindy', ...display }, links: [], revision: '1' }],
  }, 'teammates')[0].display;
  expect(row({})).not.toHaveProperty('pinned');
  expect(row({ pinned: false, pinnedAt: 1000 })).toMatchObject({ pinned: false });
  expect(row({ pinned: false, pinnedAt: 1000 })).not.toHaveProperty('pinnedAt');
  expect(row({ pinned: true, pinnedAt: 1_725_000_005_000 })).toMatchObject({ pinned: true, pinnedAt: 1_725_000_005_000 });
  expect(row({ pinned: 'yes', pinnedAt: 'bad' })).not.toHaveProperty('pinned');
  expect(row({ pinned: true, pinnedAt: -5 })).not.toHaveProperty('pinnedAt');
});

it('keeps topic unread fields apart from the main chat and tells a missing count from zero', () => {
  const row = (display: Record<string, unknown>) => normalizeRemoteCollectionItems({
    items: [{ ref: { collectionId: 'teammates', kind: 'bot', id: 'bot' }, display: { title: 'Cindy', ...display }, links: [], revision: '1' }],
  }, 'teammates')[0].display;
  expect(row({ unreadCount: 0, topicUnreadCount: 3, topicPreview: 'Draft two is ready', topicTimestamp: 2_000, preview: 'Main', timestamp: 1_000 }))
    .toEqual({ title: 'Cindy', preview: 'Main', timestamp: 1_000, unreadCount: 0, topicUnreadCount: 3, topicPreview: 'Draft two is ready', topicTimestamp: 2_000 });
  expect(row({})).toEqual({ title: 'Cindy' });
  for (const count of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '3', null]) {
    expect(row({ unreadCount: count, topicUnreadCount: count, topicTimestamp: 'later', topicPreview: { value: 1 } })).toEqual({ title: 'Cindy' });
  }
});
