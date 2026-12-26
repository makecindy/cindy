import { describe, expect, it, vi } from 'vitest';
import { DeviceLinkError, REMOTE_RESOURCE_LIST_CHANNEL } from '@cindy/device-link';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { readTeammateTasks } from '@/session/readTeammateTasks';
import { normalizeTaskTeammateSelection, taskTeammateKey, taskTeammateOptions, parseTaskCompanion, isTeammateTask } from '@/session/teammateTaskSource';
import type { RemoteSession } from '@/session/types';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';

const task = (id: string, patch: Partial<RemoteSession> = {}) => ({ id, title: id, status: 'active', source: 'cc', ...patch } as RemoteSession);
const bot = (id = 'cindy-default') => ({ ref: { collectionId: 'teammates', kind: 'bot', id },
  revision: '1', display: { title: 'Cindy', avatar: { kind: 'asset', value: 'cindy://avatar/preset/cindy', fallbackText: 'C' } },
  links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'canonical' } },
    { rel: 'following', target: { kind: 'session', sessionId: 'followed' } }] });
const input = { deviceId: 'mac', deviceName: 'Mac', scope: 'owner/mac', status: 'all', limit: 200, current: () => true };

describe('mobile teammate task list', () => {
  it('loads old-host lanes across pages, keeps exact ownership and marks archived delegated tasks', async () => {
    const routine = task('routine', { source: 'bot', companion: { id: 'cindy-default', role: 'routine' } });
    const channel = task('channel', { source: 'bot', companion: { id: 'cindy-default', role: 'channel' } });
    const invoke = vi.fn(async (_device: string, api: string, args: any[]) => {
      if (api === 'local-db:history:query') return args[0].args.cursor
        ? { ok: true, sessions: [channel] }
        : { ok: true, sessions: [routine, task('canonical', { source: 'bot', companion: { id: 'cindy-default', role: 'canonical' } })], hasMore: true, nextCursor: 'page2' };
      if (api === 'local-db:sessions:get-many') return args[0].map((id: string) => task(id, { source: 'bot' }));
      if (api === REMOTE_RESOURCE_LIST_CHANNEL) return { collectionId: 'teammates', items: [bot()] };
      if (api === 'maker:bot-delegations:list') return { ok: true, delegations: [
        { requestingBotId: 'cindy-default', childSessionId: 'created' },
        { requestingBotId: 'other', childSessionId: 'followed' },
      ] };
      throw new Error(api);
    });
    const rows = await readTeammateTasks({ ...input, invoke: invoke as RemoteInvoke,
      sessions: [task('created', { status: 'archived' }), task('followed')] });
    expect(rows.map(row => row.id)).toEqual(['created', 'followed', 'routine', 'channel']);
    expect(rows.filter(row => row.taskTeammate).map(row => row.id)).toEqual(['created', 'routine', 'channel']);
    expect(rows[0].taskTeammate?.avatar?.value).toBe('cindy://avatar/preset/cindy');
    expect(invoke.mock.calls.filter(call => call[1] === 'local-db:sessions:get-many')).toHaveLength(1);
    expect(invoke.mock.calls.find(call => call[1] === 'maker:bot-delegations:list')?.[2]).toEqual(['canonical']);
  });

  it('preserves cached host attribution on optional failure, but clears successful removal', async () => {
    const previous = [task('created', { deviceLinkDeviceId: 'mac', taskTeammate: { id: 'cindy-default', name: 'Cindy' } }),
      task('lane', { deviceLinkDeviceId: 'mac', source: 'bot', companion: { id: 'cindy-default', role: 'channel' } })];
    const failed = vi.fn(async () => { throw new Error('CHANNEL_NOT_ALLOWED'); });
    const retained = await readTeammateTasks({ ...input, invoke: failed as RemoteInvoke, sessions: [task('created')], previous });
    expect(retained.map(row => row.id)).toEqual(['created', 'lane']);
    expect(retained[0].taskTeammate?.id).toBe('cindy-default');
    const empty = vi.fn(async (_device: string, api: string) => api === 'local-db:history:query'
      ? { ok: true, sessions: [] } : { collectionId: 'teammates', items: [] });
    const cleared = await readTeammateTasks({ ...input, invoke: empty as RemoteInvoke, sessions: [task('created')], previous });
    expect(cleared).toHaveLength(1);
    expect(cleared[0].taskTeammate).toBeNull();
  });

  it.each([false, true])('keeps confirmed teammate tasks when a later detail batch times out (cached: %s)', async cached => {
    const lanes = Array.from({ length: 10 }, (_, index) => task('lane-' + index, {
      source: 'bot', companion: { id: 'cindy-default', role: 'channel' }, deviceLinkDeviceId: 'mac',
    }));
    const batches: string[][] = [];
    const invoke = vi.fn(async (_device: string, api: string, args: string[][]) => {
      if (api === 'local-db:history:query') return { ok: true, sessions: lanes };
      if (api === 'local-db:sessions:get-many') {
        batches.push(args[0]);
        if (batches.length === 2) throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out');
        return [
          task('lane-0', { source: 'bot', title: 'Fresh title' }),
          task('lane-2', { source: 'bot', status: 'archived' }),
          ...lanes.slice(3, 8),
        ];
      }
      if (api === REMOTE_RESOURCE_LIST_CHANNEL) return { collectionId: 'teammates', items: [bot()] };
      if (api === 'maker:bot-delegations:list') return { ok: true, delegations: [] };
      throw new Error(api);
    });
    const rows = await readTeammateTasks({
      ...input, status: 'active', invoke: invoke as RemoteInvoke, sessions: [task('ordinary')],
      previous: cached ? [lanes[0], lanes[1], lanes[2], lanes[8]] : [],
    });

    expect(batches).toEqual([lanes.slice(0, 8), lanes.slice(8)].map(batch => batch.map(row => row.id)));
    expect(rows.find(row => row.id === 'lane-0')).toMatchObject({
      title: 'Fresh title', companion: lanes[0].companion, taskTeammate: { name: 'Cindy' },
    });
    expect(rows.map(row => row.id).sort()).toEqual([
      'lane-0', 'lane-3', 'lane-4', 'lane-5', 'lane-6', 'lane-7', ...(cached ? ['lane-8'] : []), 'ordinary',
    ]);
  });

  it.each(['NOT_CONNECTED', 'ACCESS_REVOKED'] as const)('does not merge partial task details on %s', async code => {
    const lanes = Array.from({ length: 9 }, (_, index) => task('lane-' + index, {
      source: 'bot', companion: { id: 'cindy-default', role: 'channel' }, deviceLinkDeviceId: 'mac',
    }));
    const failure = new DeviceLinkError(code, 'remote read stopped');
    const invoke = vi.fn(async (_device: string, api: string, args: string[][]) => {
      if (api === 'local-db:history:query') return { ok: true, sessions: lanes };
      if (api === 'local-db:sessions:get-many') {
        if (args[0].includes('lane-8')) throw failure;
        return lanes.slice(0, 8);
      }
      if (api === REMOTE_RESOURCE_LIST_CHANNEL) return { collectionId: 'teammates', items: [] };
      throw new Error(api);
    });
    const pending = readTeammateTasks({ ...input, invoke: invoke as RemoteInvoke, sessions: [], previous: [lanes[8]] });
    if (code === 'ACCESS_REVOKED') await expect(pending).rejects.toBe(failure);
    else expect((await pending).map(row => row.id)).toEqual(['lane-8']);
  });

  it('stops after account/query invalidation and propagates access revocation', async () => {
    let current = true;
    const stale = vi.fn(async () => { current = false; return { ok: true, sessions: [] }; });
    expect(await readTeammateTasks({ ...input, invoke: stale as RemoteInvoke, sessions: [task('normal')], current: () => current })).toEqual([]);
    expect(stale).toHaveBeenCalledTimes(1);
    const revoked = vi.fn(async () => { throw new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked'); });
    await expect(readTeammateTasks({ ...input, invoke: revoked as RemoteInvoke, sessions: [] })).rejects.toThrow('REVOKED');
  });

  it('merges cloud and preset Cindy devices without conflating unrelated names', () => {
    const rows = ['mac', 'mbp'].map(deviceId => ({ key: deviceId, host: { deviceId, deviceName: deviceId }, item: bot('cloud-cindy') } as HostedRemoteCollectionItem));
    const cloud = new Set(['cloud-cindy']);
    const options = taskTeammateOptions(rows, cloud, 'en');
    expect(options).toEqual([{ key: taskTeammateKey('cloud-cindy', 'mac', cloud), title: 'Cindy' }]);
    expect(taskTeammateKey('cloud-cindy', 'mac', cloud)).toBe(taskTeammateKey('cloud-cindy', 'mbp', cloud));
    expect(taskTeammateKey('cindy-default', 'mac', cloud)).toBe(taskTeammateKey('cindy-default', 'mbp', cloud));
    expect(taskTeammateOptions(rows, new Set(), 'en')).toHaveLength(2);
    const selections = rows.map(row => taskTeammateKey(row.item.ref.id, row.host.deviceId, new Set()));
    expect(normalizeTaskTeammateSelection(selections, cloud)).toEqual([options[0].key]);
    const cindyIds = new Set(['cloud-cindy', 'other-cindy']);
    expect(normalizeTaskTeammateSelection([...selections, taskTeammateKey('other-cindy', 'other', cloud)], cloud, cindyIds))
      .toEqual([JSON.stringify(['teammate', 'cindy'])]);
    expect(taskTeammateOptions(rows, cloud, 'en', cindyIds)[0].key).toBe(JSON.stringify(['teammate', 'cindy']));
  });
});

it('publishes ordinary rows and cached lane ownership before optional history completes', async () => {
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const lane = task('lane', { deviceLinkDeviceId: 'mac', source: 'bot', companion: { id: 'cindy-default', role: 'channel' } });
  const owned = task('ordinary', { deviceLinkDeviceId: 'mac', taskTeammate: { id: 'cindy-default', name: 'Cindy' } });
  const publishInitial = vi.fn();
  const invoke = vi.fn(async (_device: string, api: string) => api === 'local-db:history:query'
    ? pending : { collectionId: 'teammates', items: [] });
  const reading = readTeammateTasks({ ...input, invoke: invoke as RemoteInvoke, sessions: [task('ordinary')], previous: [owned, lane], publishInitial });
  const initial = publishInitial.mock.calls[0]?.[0];
  finish({ ok: true, sessions: [] });
  await reading;
  expect(initial?.map((row: RemoteSession) => row.id)).toEqual(['ordinary', 'lane']);
  expect(initial?.[0].taskTeammate?.id).toBe('cindy-default');
});

it('reads bot delegations with bounded concurrency while keeping deterministic attribution and current fencing', async () => {
  let active = 0;
  let peak = 0;
  const releases: Array<() => void> = [];
  const bots = Array.from({ length: 6 }, (_, index) => ({
    ...bot(`bot-${index}`),
    display: { title: `Bot ${index}` },
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: `canon-${index}` } }],
  }));
  const invoke = vi.fn(async (_device: string, api: string, args: any[]) => {
    if (api === 'local-db:history:query') return { ok: true, sessions: [] };
    if (api === REMOTE_RESOURCE_LIST_CHANNEL) return { collectionId: 'teammates', items: bots };
    if (api === 'maker:bot-delegations:list') {
      const idx = Number(String(args[0]).replace('canon-', ''));
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>(resolve => releases.push(resolve));
      active -= 1;
      return { ok: true, delegations: [{ requestingBotId: `bot-${idx}`, childSessionId: `child-${idx}` }] };
    }
    throw new Error(api);
  });

  const sessions = bots.map((_, idx) => task(`child-${idx}`));
  let settled = false;
  const reading = readTeammateTasks({ ...input, invoke: invoke as RemoteInvoke, sessions }).finally(() => {
    settled = true;
  });
  await vi.waitFor(() => expect(active).toBe(4));
  expect(peak).toBe(4);
  for (let pass = 0; pass < 20 && !settled; pass += 1) {
    releases.splice(0).forEach(release => release());
    await Promise.resolve();
  }
  const rows = await reading;
  expect(peak).toBe(4);
  expect(rows.map(row => row.taskTeammate?.id)).toEqual(bots.map((_, idx) => `bot-${idx}`));
});

it('propagates delegation revocation before slow peers finish and skips queued reads', async () => {
  const bots = Array.from({ length: 5 }, (_, index) => ({
    ...bot(`bot-${index}`),
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: String(index) } }],
  }));
  const revoked = new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked');
  const firstReply = Promise.withResolvers<never>();
  const slowReplies = Promise.withResolvers<{ ok: boolean; delegations: never[] }>();
  const requests: string[] = [];
  const poolStarted = Promise.withResolvers<void>();
  const invoke = vi.fn(async (_device: string, api: string, args: string[]) => {
    if (api === 'local-db:history:query') return { ok: true, sessions: [] };
    if (api === REMOTE_RESOURCE_LIST_CHANNEL) return { collectionId: 'teammates', items: bots };
    if (api === 'maker:bot-delegations:list') {
      requests.push(args[0]);
      if (requests.length === 4) poolStarted.resolve();
      return args[0] === '0' ? firstReply.promise : slowReplies.promise;
    }
    throw new Error(api);
  });
  const rejected = vi.fn();
  const reading = readTeammateTasks({ ...input, invoke: invoke as RemoteInvoke, sessions: [] }).catch(rejected);
  await poolStarted.promise;
  firstReply.reject(revoked);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(rejected).toHaveBeenCalledWith(revoked);
  } finally {
    slowReplies.resolve({ ok: true, delegations: [] });
    await reading;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  expect(requests).toEqual(['0', '1', '2', '3']);
});

it('keeps owner-project membership across mobile parsing and rejects unresolved ownership', () => {
  const companion = parseTaskCompanion({ id: 'buddy', role: 'group', taskProjectDir: '/buddy/workspace' });
  expect(companion?.taskProjectDir).toBe('/buddy/workspace');
  expect(isTeammateTask(task('group', { source: 'bot', companion }))).toBe(true);
  expect(isTeammateTask(task('dialogue', { source: 'bot', companion: { id: 'buddy', role: 'group' } }))).toBe(true);
});

it('keeps the legacy routine identity through mobile parsing so routine runs can be grouped', async () => {
  const { automationGroupKey } = await import('@cindy/maker-shared/session-list');
  const companion = parseTaskCompanion({ id: 'cindy', role: 'routine', routineId: 'memory' });
  expect(companion).toEqual({ id: 'cindy', role: 'routine', routineId: 'memory' });
  const item = { session: { id: 'r1', source: 'bot', companion }, title: 'Review memory' } as never;
  expect(automationGroupKey(item)).toBe('routine:cindy:memory');
  expect(parseTaskCompanion({ id: 'cindy', role: 'routine', routineId: '' })).toEqual({ id: 'cindy', role: 'routine' });
});
