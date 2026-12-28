import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE } from '@cindy/maker-shared/device-link-contract';

const { storage, asyncStorageMock } = vi.hoisted(() => {
  const storage = new Map<string, string>();
  const asyncStorageMock = {
    getItem: vi.fn(async (key: string) => storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      storage.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      storage.delete(key);
    }),
    getAllKeys: vi.fn(async () => [...storage.keys()]),
    multiRemove: vi.fn(async (keys: string[]) => {
      for (const k of keys) storage.delete(k);
    }),
  };
  return { storage, asyncStorageMock };
});
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: asyncStorageMock,
}));

import {
  __testing,
  beginOnlineInboxWrite,
  captureSentReminders,
  clearAllMobileOfflineInboxIntents,
  getMobileOfflineInboxIntent,
  getMobileOfflineInboxIntentsForDevice,
  hydrateMobileOfflineInboxIntents,
  queueMobileOfflineInboxComplete,
  queueMobileOfflineInboxSnooze,
  removeMobileOfflineInboxIntent,
  replayMobileOfflineInboxIntentsForDevice,
  subscribeMobileOfflineInboxIntents,
} from '@/session/offlineInboxIntents';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';

function makeSession(overrides: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id: 'sess-1',
    title: 'Mobile offline task',
    status: 'active',
    source: 'desktop',
    createdAt: '2026-11-26T09:00:00.000Z',
    updatedAt: '2026-11-26T10:00:00.000Z',
    lastActivityAt: '2026-11-26T10:00:00.000Z',
    userSendAt: '2026-11-26T09:55:00.000Z',
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    agentKind: 'codex',
    workspaceKind: 'project',
    workingDir: '/repo/app',
    deviceLinkDeviceId: 'dev-1',
    deviceLinkDeviceName: 'Studio',
    imAttached: false,
    ...overrides,
  } as RemoteSession;
}

describe('mobile offlineInboxIntents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storage.clear();
    __testing.reset();
    remoteSessionStore.clear();
  });

  describe('replay across device clocks and concurrent notifications', () => {
    const scope = ['user-a', 'dev-1', 'sess-1'] as const;
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    function setup() {
      const row = makeSession({ snoozedAt: at(30_000), snoozedUntil: at(86_400_000) });
      const patchMeta = vi.fn(async (_device: string, id: string, patch: Partial<RemoteSession>) =>
        makeSession({ id, ...patch }));
      const deps = {
        userId: scope[0], deviceId: scope[1],
        getIntents: getMobileOfflineInboxIntentsForDevice, getCurrentIntent: getMobileOfflineInboxIntent,
        removeIntent: removeMobileOfflineInboxIntent, isStillCurrent: () => true,
        getCachedFreshSession: (_device: string, _id: string): RemoteSession | undefined => undefined,
        fetchFreshSession: async () => row, isRunning: () => false,
        checkActiveBoundAutomation: async () => 'none' as const,
        checkActiveOwnedSharedTask: async () => 'inactive' as const, preflightWorktree: async () => 'clean' as const,
        patchMeta, applyPatchedSession: vi.fn(), markAutomationTaskRead: vi.fn(),
        notifyRejected: vi.fn(), notifySnoozeFailed: vi.fn(),
      };
      return { row, deps, patchMeta, replay: () => replayMobileOfflineInboxIntentsForDevice(deps) };
    }

    it.each(['wake', 'reschedule', 'archive'])('replays %s once after reload when an ahead clock did not change the reminder', async action => {
      const { row, replay, patchMeta } = setup();
      const snoozedUntil = action === 'wake' ? null : at(172_800_000);
      if (action === 'archive') await queueMobileOfflineInboxComplete(...scope, row);
      else await queueMobileOfflineInboxSnooze(...scope, row, snoozedUntil);
      __testing.reset();
      await hydrateMobileOfflineInboxIntents(scope[0]);
      await replay();
      await replay();
      expect(patchMeta).toHaveBeenCalledOnce();
      expect(patchMeta).toHaveBeenCalledWith(scope[1], row.id, action === 'archive' ? { status: 'archived' } : { snoozedUntil });
      expect(getMobileOfflineInboxIntent(scope[1], row.id)).toBeUndefined();
    });

    it('does not infer a conflict from the phone clock for a legacy record without a reminder baseline', async () => {
      const { row, replay, patchMeta } = setup();
      const legacy = {
        deviceId: scope[1], sessionId: row.id, kind: 'snooze', snoozedUntil: null,
        createdAt: at(0), basedOnActivityAt: row.lastActivityAt, basedOnUserSendAt: row.userSendAt,
      };
      asyncStorageMock.getItem.mockResolvedValueOnce(JSON.stringify({ intents: [legacy] }));
      await hydrateMobileOfflineInboxIntents(scope[0]);
      await replay();
      expect(patchMeta).toHaveBeenCalledOnce();
      expect(patchMeta).toHaveBeenCalledWith(scope[1], row.id, { snoozedUntil: null });
    });

    it('keeps a changed reminder when both computer timestamps precede the phone clock', async () => {
      const { row, replay, patchMeta } = setup();
      await queueMobileOfflineInboxSnooze(...scope, { ...row, snoozedAt: at(-60_000), snoozedUntil: at(172_800_000) }, null);
      __testing.reset();
      await hydrateMobileOfflineInboxIntents(scope[0]);
      row.snoozedAt = at(-30_000);
      await replay();
      expect(patchMeta).not.toHaveBeenCalled();
      expect(getMobileOfflineInboxIntent(scope[1], row.id)).toBeUndefined();
    });

    it.each(['wake', 'reschedule'])('rechecks the list before %s when a stale detail returns late', async action => {
      const { row, deps, replay, patchMeta } = setup();
      row.snoozedAt = at(-60_000);
      await queueMobileOfflineInboxSnooze(...scope, row, action === 'wake' ? null : at(172_800_000));
      deps.fetchFreshSession = async () => {
        deps.getCachedFreshSession = () => ({ ...row, snoozedAt: at(1000), snoozedUntil: at(259_200_000) });
        return row;
      };
      await replay();
      expect(patchMeta).not.toHaveBeenCalled();
      expect(getMobileOfflineInboxIntent(scope[1], row.id)).toBeUndefined();
    });

    it('coalesces replay when removing the first entry synchronously triggers another replay', async () => {
      const { row, deps, replay, patchMeta } = setup();
      const next = makeSession({ id: 'sess-2' });
      const until = at(172_800_000);
      await queueMobileOfflineInboxSnooze(...scope, makeSession(), until);
      await queueMobileOfflineInboxSnooze(scope[0], scope[1], next.id, next, until);
      deps.getCachedFreshSession = (_dev, id) => id === row.id ? row : next;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      patchMeta.mockImplementation(async () => { await gate; return { ...next, snoozedUntil: until }; });
      const nested: Promise<void>[] = [];
      const off = subscribeMobileOfflineInboxIntents(() => { nested.push(replay()); });
      const running = replay();
      try {
        await vi.waitFor(() => expect(asyncStorageMock.setItem).toHaveBeenCalledTimes(4));
        expect(patchMeta).toHaveBeenCalledOnce();
        expect(patchMeta).toHaveBeenCalledWith(scope[1], next.id, { snoozedUntil: until });
        expect(nested).toHaveLength(1);
        expect(nested[0]).toBe(running);
      } finally {
        off();
        release();
        await Promise.all([running, ...nested]);
      }
    });

    it('keeps a pending online write paused and confirms it across hydration of another device', async () => {
      const { row, replay, patchMeta } = setup();
      row.snoozedAt = at(-60_000);
      await queueMobileOfflineInboxSnooze(...scope, row, null);
      const finish = beginOnlineInboxWrite(...scope);
      const other = { ...getMobileOfflineInboxIntent(scope[1], row.id), deviceId: 'dev-2' };
      asyncStorageMock.getItem.mockResolvedValueOnce(JSON.stringify({ intents: [other] }));
      await hydrateMobileOfflineInboxIntents(scope[0]);
      await replay();
      await finish!(true);
      expect(patchMeta).not.toHaveBeenCalled();
      expect(getMobileOfflineInboxIntent(scope[1], row.id)).toBeUndefined();
      expect(getMobileOfflineInboxIntent('dev-2', row.id)).toMatchObject(other);
    });
  });

  describe('a follow-up queued before the computer confirmed the reminder', () => {
    const scope = ['user-a', 'dev-1', 'sess-1'] as const;
    const pending = () => getMobileOfflineInboxIntent('dev-1', 'sess-1');
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    const HOUR = 3_600_000;
    function computer(skew: number) {
      const first = at(24 * HOUR);
      const second = at(48 * HOUR);
      const phone = makeSession({ snoozedUntil: at(12 * HOUR), snoozedAt: at(skew - HOUR) });
      let host: RemoteSession = { ...phone };
      let tick = 0;
      let next: 'ok' | 'lost' | 'late' | 'unsent' = 'ok';
      let release: (() => void) | undefined;
      const patchMeta = vi.fn(async (_device: string, _id: string, patch: Partial<RemoteSession>) => {
        const mode = next;
        next = 'ok';
        if (mode === 'unsent') throw new Error('NOT_CONNECTED');
        const stamp = patch.status !== undefined || patch.snoozedUntil === null ? null : at(skew + (tick += 1000));
        host = { ...host, ...patch, snoozedAt: stamp, ...(patch.status !== undefined ? { snoozedUntil: null } : {}) };
        const reply = { ...host };
        if (mode === 'lost') throw new Error('TIMEOUT');
        if (mode === 'late') await new Promise<void>(resolve => { release = resolve; });
        return reply;
      });
      const replay = () => replayMobileOfflineInboxIntentsForDevice({
        userId: scope[0], deviceId: scope[1],
        getIntents: getMobileOfflineInboxIntentsForDevice, getCurrentIntent: getMobileOfflineInboxIntent,
        removeIntent: removeMobileOfflineInboxIntent, isStillCurrent: () => true,
        getCachedFreshSession: () => undefined, fetchFreshSession: async () => ({ ...host }),
        isRunning: () => false, checkActiveBoundAutomation: async () => 'none',
        checkActiveOwnedSharedTask: async () => 'inactive', preflightWorktree: async () => 'clean',
        patchMeta, applyPatchedSession: vi.fn(), markAutomationTaskRead: vi.fn(),
        notifyRejected: vi.fn(), notifySnoozeFailed: vi.fn(),
      });
      const act = async (action: 'archive' | 'reschedule' | 'cancel') => {
        if (action === 'archive') await queueMobileOfflineInboxComplete(...scope, phone);
        else await queueMobileOfflineInboxSnooze(...scope, phone, action === 'cancel' ? null : second);
      };
      const expected = (action: 'archive' | 'reschedule' | 'cancel') => action === 'archive'
        ? { status: 'archived', snoozedUntil: null }
        : { status: 'active', snoozedUntil: action === 'cancel' ? null : second };
      return {
        phone, first, second, patchMeta, replay, act, expected,
        host: () => host,
        change: (patch: Partial<RemoteSession>) => { host = { ...host, ...patch }; },
        send: (mode: 'lost' | 'late' | 'unsent') => { next = mode; },
        waiting: () => vi.waitFor(() => expect(release).toBeDefined()),
        answer: () => release!(),
      };
    }
    const restart = async () => {
      __testing.reset();
      await hydrateMobileOfflineInboxIntents(scope[0]);
    };

    it.each(
      (['archive', 'reschedule', 'cancel'] as const).flatMap(action =>
        (['late', 'lost'] as const).flatMap(reply =>
          [-600_000, 600_000].map(skew => ({ action, reply, skew })))),
    )('still applies $action when the reply is $reply and the computer clock is off by $skew ms', async ({ action, reply, skew }) => {
      const { phone, first, replay, act, expected, host, send, waiting, answer } = computer(skew);
      await queueMobileOfflineInboxSnooze(...scope, phone, first);
      send(reply);
      const running = replay();
      if (reply === 'late') await waiting();
      else await running;
      await act(action);
      if (reply === 'late') answer();
      await running;
      await replay();
      expect(host()).toMatchObject(expected(action));
      expect(pending()).toBeUndefined();
    });

    it.each(['before', 'after'] as const)('recognizes its own reminder when the app restarts %s the follow-up', async when => {
      const { phone, first, replay, act, expected, host, send } = computer(0);
      await queueMobileOfflineInboxSnooze(...scope, phone, first);
      send('lost');
      await replay();
      if (when === 'before') await restart();
      await act('archive');
      if (when === 'after') await restart();
      await replay();
      expect(host()).toMatchObject(expected('archive'));
    });

    it.each(['lost', 'unsent'] as const)('keeps the third action when the second send is %s', async reply => {
      const { phone, first, replay, act, expected, host, send } = computer(0);
      await queueMobileOfflineInboxSnooze(...scope, phone, first);
      send('lost');
      await replay();
      await act('reschedule');
      send(reply);
      await replay();
      await restart();
      await act('archive');
      await replay();
      expect(host()).toMatchObject(expected('archive'));
      expect(pending()).toBeUndefined();
    });

    it.each(['archive', 'reschedule', 'cancel'] as const)('remembers the sent reminder across an undone completion before %s', async action => {
      const { phone, first, replay, act, expected, host, send } = computer(0);
      await queueMobileOfflineInboxSnooze(...scope, phone, first);
      send('lost');
      await replay();
      await act('archive');
      await removeMobileOfflineInboxIntent(...scope, { keepSent: true });
      expect(pending()).toBeUndefined();
      await act(action);
      await replay();
      expect(host()).toMatchObject(expected(action));
    });

    it.each(['archive', 'reschedule', 'cancel'] as const)('still drops %s when the computer set a newer reminder', async action => {
      const { phone, first, patchMeta, replay, act, host, change, send } = computer(0);
      await queueMobileOfflineInboxSnooze(...scope, phone, first);
      send('lost');
      await replay();
      await act(action);
      const newer = { snoozedUntil: at(72 * HOUR), snoozedAt: at(60_000) };
      change(newer);
      await replay();
      expect(patchMeta).toHaveBeenCalledOnce();
      expect(host()).toMatchObject({ status: 'active', ...newer });
      expect(pending()).toBeUndefined();
    });

    it('does not carry a sent reminder to another computer or account', async () => {
      const { phone, first, replay, send } = computer(0);
      await queueMobileOfflineInboxSnooze(...scope, phone, first);
      send('lost');
      await replay();
      expect(pending()?.sentSnoozedUntil).toEqual([first]);
      await queueMobileOfflineInboxComplete(scope[0], 'dev-2', scope[2], phone);
      expect(getMobileOfflineInboxIntent('dev-2', scope[2])).not.toHaveProperty('sentSnoozedUntil');
      await removeMobileOfflineInboxIntent(...scope, { keepSent: true });
      await hydrateMobileOfflineInboxIntents('user-b');
      await queueMobileOfflineInboxComplete('user-b', scope[1], scope[2], phone);
      expect(pending()).not.toHaveProperty('sentSnoozedUntil');
    });
  });

  it('keeps a reminder in flight to its own account, computer and task until the request ends', async () => {
    const until = new Date(Date.now() + 86_400_000).toISOString();
    const raw = makeSession();
    const sentFor = async (userId: string, deviceId: string, sessionId: string) => {
      await hydrateMobileOfflineInboxIntents(userId);
      await queueMobileOfflineInboxComplete(userId, deviceId, sessionId, makeSession({ id: sessionId }));
      const sent = getMobileOfflineInboxIntent(deviceId, sessionId)?.sentSnoozedUntil;
      await removeMobileOfflineInboxIntent(userId, deviceId, sessionId);
      return sent;
    };
    await hydrateMobileOfflineInboxIntents('user-a');
    const settle = beginOnlineInboxWrite('user-a', 'dev-1', raw.id, until);
    expect(await sentFor('user-a', 'dev-1', raw.id)).toEqual([until]);
    expect(await sentFor('user-a', 'dev-1', 'sess-2')).toBeUndefined();
    expect(await sentFor('user-a', 'dev-2', raw.id)).toBeUndefined();
    expect(await sentFor('user-b', 'dev-1', raw.id)).toBeUndefined();
    await settle?.(false);
    expect(await sentFor('user-a', 'dev-1', raw.id)).toBeUndefined();
  });

  describe('sending a reminder while its sent time is still being saved', () => {
    const scope = ['user-a', 'dev-1', 'sess-1'] as const;
    const pending = () => getMobileOfflineInboxIntent('dev-1', 'sess-1');
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    const HOUR = 3_600_000;
    const saved = (userId: string = scope[0]) => [...storage].find(([key]) => key.endsWith(userId))?.[1] ?? '';

    async function setup() {
      const target = at(10 * HOUR);
      const phone = makeSession();
      let cached: RemoteSession = { ...phone };
      await queueMobileOfflineInboxSnooze(...scope, phone, target);
      let reply!: () => void;
      const patchMeta = vi.fn((_device: string, _id: string, patch: Record<string, unknown>) =>
        new Promise<RemoteSession>(resolve => { reply = () => resolve(makeSession({ ...patch, snoozedAt: at(0) })); }));
      const replay = () => replayMobileOfflineInboxIntentsForDevice({
        userId: scope[0], deviceId: scope[1],
        getIntents: getMobileOfflineInboxIntentsForDevice, getCurrentIntent: getMobileOfflineInboxIntent,
        removeIntent: removeMobileOfflineInboxIntent, isStillCurrent: () => true,
        getCachedFreshSession: () => cached, fetchFreshSession: async () => ({ ...cached }),
        isRunning: () => false, checkActiveBoundAutomation: async () => 'none',
        checkActiveOwnedSharedTask: async () => 'inactive', preflightWorktree: async () => 'clean',
        patchMeta, applyPatchedSession: vi.fn(), markAutomationTaskRead: vi.fn(),
        notifyRejected: vi.fn(), notifySnoozeFailed: vi.fn(),
      });
      const stall = () => {
        let release: (() => void) | undefined;
        asyncStorageMock.setItem.mockImplementationOnce((key: string, value: string) => new Promise<void>(resolve => {
          release = () => { storage.set(key, value); resolve(); };
        }));
        return () => release!();
      };
      return {
        target, phone, patchMeta, replay, stall, reply: () => reply(),
        change: (patch: Partial<RemoteSession>) => { cached = { ...cached, ...patch }; },
      };
    }

    it('sends once without waiting for the save', async () => {
      const { target, patchMeta, replay, stall, reply } = await setup();
      const release = stall();
      const running = replay();
      await vi.waitFor(() => expect(patchMeta).toHaveBeenCalledOnce());
      expect(patchMeta).toHaveBeenCalledWith(scope[1], scope[2], { snoozedUntil: target });
      expect(saved()).not.toContain('sentSnoozedUntil');
      expect(pending()?.sentSnoozedUntil).toEqual([target]);
      reply();
      release();
      await running;
      expect(patchMeta).toHaveBeenCalledOnce();
      expect(pending()).toBeUndefined();
      expect(saved()).toBe('');
    });

    it('sends once per replay and warns once when saving the sent reminder repeatedly fails', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        for (let i = 0; i < 2; i++) {
          const { target, patchMeta, replay, reply } = await setup();
          asyncStorageMock.setItem.mockRejectedValueOnce(new Error('private failure /private/task'));
          const running = replay();
          await vi.waitFor(() => expect(patchMeta).toHaveBeenCalledOnce());
          expect(patchMeta).toHaveBeenCalledWith(scope[1], scope[2], { snoozedUntil: target });
          reply();
          await running;
          expect(patchMeta).toHaveBeenCalledOnce();
          expect(pending()).toBeUndefined();
        }
        expect(warn).toHaveBeenCalledExactlyOnceWith('[offline-inbox] replay', { phase: 'persist-sent-reminder', code: 'STORAGE_WRITE_FAILED' });
      } finally {
        warn.mockRestore();
      }
    });

    it('does not send when the computer already has a newer reminder', async () => {
      const { patchMeta, replay, change } = await setup();
      change({ snoozedUntil: at(18 * HOUR), snoozedAt: at(60_000) });
      await replay();
      expect(patchMeta).not.toHaveBeenCalled();
      expect(pending()).toBeUndefined();
    });

    it.each(['complete', 'reschedule'] as const)('keeps a newer %s when the earlier save finishes late', async action => {
      const { phone, patchMeta, replay, stall, reply } = await setup();
      const later = at(20 * HOUR);
      const release = stall();
      const running = replay();
      await vi.waitFor(() => expect(patchMeta).toHaveBeenCalledOnce());
      const changed = action === 'complete'
        ? queueMobileOfflineInboxComplete(...scope, phone)
        : queueMobileOfflineInboxSnooze(...scope, phone, later);
      release();
      await changed;
      reply();
      await running;
      expect(pending()?.kind).toBe(action === 'complete' ? 'complete' : 'snooze');
      expect(saved()).toContain(action === 'complete' ? '"kind":"complete"' : `"snoozedUntil":"${later}"`);
      __testing.reset();
      await hydrateMobileOfflineInboxIntents(scope[0]);
      expect(pending()?.kind).toBe(action === 'complete' ? 'complete' : 'snooze');
      if (action === 'reschedule') expect(pending()?.snoozedUntil).toBe(later);
    });

    it('leaves nothing saved when the save finishes after the queue was cleared', async () => {
      const { patchMeta, replay, stall, reply } = await setup();
      const release = stall();
      const running = replay();
      await vi.waitFor(() => expect(patchMeta).toHaveBeenCalledOnce());
      await clearAllMobileOfflineInboxIntents();
      await hydrateMobileOfflineInboxIntents('user-b');
      release();
      reply();
      await running;
      expect(saved()).toBe('');
      expect(saved('user-b')).toBe('');
      expect(pending()).toBeUndefined();
    });

    async function loaded() {
      const context = await setup();
      __testing.reset();
      await hydrateMobileOfflineInboxIntents(scope[0]);
      return context;
    }

    type Context = Awaited<ReturnType<typeof setup>>;

    const followUp = (action: 'complete' | 'reschedule', phone: RemoteSession, later: string) => action === 'complete'
      ? queueMobileOfflineInboxComplete(...scope, phone)
      : queueMobileOfflineInboxSnooze(...scope, phone, later);

    async function expectFollowUpSent(action: 'complete' | 'reschedule', later: string, { target, patchMeta, replay, reply, change }: Context) {
      change({ snoozedUntil: target, snoozedAt: at(60_000) });
      const again = replay();
      await vi.waitFor(() => expect(patchMeta).toHaveBeenCalledTimes(2));
      reply();
      await again;
      expect(patchMeta).toHaveBeenLastCalledWith(scope[1], scope[2], action === 'complete' ? { status: 'archived' } : { snoozedUntil: later });
      expect(pending()).toBeUndefined();
    }

    it.each([
      ['complete', 'failed'], ['reschedule', 'failed'], ['complete', 'pending'], ['reschedule', 'pending'],
      ['complete', 'saved'], ['reschedule', 'saved'],
    ] as const)('sends a follow-up %s queued after the queue reloads while the sent reminder is %s', async (action, save) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const context = await loaded();
        const { phone, patchMeta, replay, stall, reply } = context;
        const later = at(20 * HOUR);
        const release = save === 'pending' ? stall() : undefined;
        if (save === 'failed') asyncStorageMock.setItem.mockRejectedValueOnce(new Error('disk full'));
        const running = replay();
        await vi.waitFor(() => expect(patchMeta).toHaveBeenCalledOnce());
        await hydrateMobileOfflineInboxIntents(scope[0]);
        const changed = followUp(action, phone, later);
        release?.();
        await changed;
        reply();
        await running;
        await expectFollowUpSent(action, later, context);
      } finally {
        warn.mockRestore();
      }
    });

    it.each(['complete', 'reschedule'] as const)('sends a follow-up %s when an older read of the same account returns late', async action => {
      const context = await loaded();
      const { phone, patchMeta, replay, reply } = context;
      const later = at(20 * HOUR);
      const older = saved();
      let deliver!: () => void;
      asyncStorageMock.getItem.mockImplementationOnce(() => new Promise<string>(resolve => { deliver = () => resolve(older); }));
      const reloading = hydrateMobileOfflineInboxIntents(scope[0]);
      const running = replay();
      await vi.waitFor(() => expect(patchMeta).toHaveBeenCalledOnce());
      deliver();
      await reloading;
      await followUp(action, phone, later);
      reply();
      await running;
      await expectFollowUpSent(action, later, context);
    });

    it('still clears a confirmed record after the same account reloads', async () => {
      await loaded();
      const settle = beginOnlineInboxWrite(...scope);
      await hydrateMobileOfflineInboxIntents(scope[0]);
      await settle?.(true);
      expect(pending()).toBeUndefined();
      expect(saved()).toBe('');
    });

    it.each(['signed out', 'switched'] as const)('carries no sent reminder into another account after it is %s', async how => {
      const { patchMeta, replay, reply } = await loaded();
      const running = replay();
      await vi.waitFor(() => expect(patchMeta).toHaveBeenCalledOnce());
      if (how === 'signed out') await clearAllMobileOfflineInboxIntents();
      await hydrateMobileOfflineInboxIntents('user-b');
      expect(pending()).toBeUndefined();
      expect(captureSentReminders('user-b', scope[1], scope[2])).toEqual([]);
      reply();
      await running;
      expect(saved('user-b')).toBe('');
    });

    async function undone() {
      const context = await setup();
      const running = context.replay();
      await vi.waitFor(() => expect(context.patchMeta).toHaveBeenCalledOnce());
      await queueMobileOfflineInboxComplete(...scope, context.phone);
      await removeMobileOfflineInboxIntent(...scope, { keepSent: true });
      return { ...context, running };
    }

    it.each(['complete', 'reschedule'] as const)('sends a %s retried after the save that followed an undo failed', async action => {
      const context = await undone();
      const { target, phone, reply, running } = context;
      const later = at(20 * HOUR);
      asyncStorageMock.setItem.mockRejectedValueOnce(new Error('disk full'));
      await expect(followUp(action, phone, later)).rejects.toThrow('disk full');
      expect(pending()).toBeUndefined();
      expect(captureSentReminders(...scope)).toEqual([target]);
      await followUp(action, phone, later);
      reply();
      await running;
      await expectFollowUpSent(action, later, context);
    });

    it.each(['undo', 'reschedule', 'sign-out', 'account switch'] as const)('does not undo a later %s when the failed save returns', async next => {
      const { target, phone, reply, running } = await undone();
      const later = at(20 * HOUR);
      let fail: (() => void) | undefined;
      asyncStorageMock.setItem.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = () => reject(new Error('disk full')); }));
      const failing = expect(followUp('complete', phone, later)).rejects.toThrow('disk full');
      await vi.waitFor(() => expect(fail).toBeDefined());
      const after = next === 'undo' ? removeMobileOfflineInboxIntent(...scope, { keepSent: true })
        : next === 'reschedule' ? followUp('reschedule', phone, later)
          : next === 'sign-out' ? clearAllMobileOfflineInboxIntents()
            : hydrateMobileOfflineInboxIntents('user-b');
      fail!();
      await failing;
      await after;
      if (next === 'reschedule') expect(pending()?.snoozedUntil).toBe(later);
      else expect(pending()).toBeUndefined();
      expect(captureSentReminders(...scope)).toEqual(next === 'undo' || next === 'reschedule' ? [target] : []);
      reply();
      await running;
    });
  });

  it('persists per account, notifies subscribers on hydration, and clears on logout', async () => {
    const raw = makeSession();
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [raw]);

    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-1', raw);
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('archived');
    expect(remoteSessionStore.getSessions()[0]?.status).toBe('active');

    __testing.reset();
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('active');
    const onChange = vi.fn();
    const off = subscribeMobileOfflineInboxIntents(onChange);
    await hydrateMobileOfflineInboxIntents('user-a');
    off();
    expect(onChange).toHaveBeenCalled();
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-1')?.kind).toBe('complete');
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('archived');

    await hydrateMobileOfflineInboxIntents('user-b');
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('active');

    await clearAllMobileOfflineInboxIntents();
    expect([...storage.keys()]).toEqual([]);
  });

  it('does not restore a resolved completion from a late storage read', async () => {
    const raw = makeSession();
    const other = makeSession({ id: 'sess-other' });
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', raw.id, raw);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', other.id, other);
    const snapshot = [...storage.values()][0]!;
    __testing.reset();
    await hydrateMobileOfflineInboxIntents('user-a');
    let finish!: (value: string) => void;
    const delayed = new Promise<string>(resolve => { finish = resolve; });
    asyncStorageMock.getItem.mockReturnValueOnce(delayed);
    const hydration = hydrateMobileOfflineInboxIntents('user-a');
    await removeMobileOfflineInboxIntent('user-a', 'dev-1', raw.id);
    finish(snapshot);
    await hydration;
    expect(getMobileOfflineInboxIntentsForDevice('dev-1').map(item => item.sessionId)).toEqual([other.id]);
  });

  it.each(['current', 'stale', 'switched'] as const)(
    'protects new activity on reconnect with a %s home snapshot', async state => {
      const raw = makeSession({ inboxHandledAt: null });
      const fresh = { ...raw, lastActivityAt: '2026-11-26T10:15:00.000Z' };
      await queueMobileOfflineInboxComplete('user-a', 'dev-1', raw.id, raw);
      remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [fresh]);
      expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('archived');
      const notifyRejected = vi.fn();
      const requestReseed = vi.fn();
      let current = true;
      const deps = {
        userId: 'user-a',
        deviceId: 'dev-1',
        getIntents: getMobileOfflineInboxIntentsForDevice,
        getCurrentIntent: getMobileOfflineInboxIntent,
        removeIntent: async (...args: Parameters<typeof removeMobileOfflineInboxIntent>) => {
          await removeMobileOfflineInboxIntent(...args);
          if (state === 'switched') current = false;
        },
        isStillCurrent: () => current,
        getCachedFreshSession: () => state === 'current' ? fresh : raw,
        requestReseed,
        fetchFreshSession: vi.fn(async () => fresh),
        isRunning: () => false,
        checkActiveBoundAutomation: vi.fn(),
        checkActiveOwnedSharedTask: vi.fn(),
        preflightWorktree: vi.fn(),
        patchMeta: vi.fn(),
        applyPatchedSession: vi.fn(),
        markAutomationTaskRead: vi.fn(),
        notifyRejected,
        notifySnoozeFailed: vi.fn(),
      };
      await Promise.all([replayMobileOfflineInboxIntentsForDevice(deps), replayMobileOfflineInboxIntentsForDevice(deps)]);
      await replayMobileOfflineInboxIntentsForDevice(deps);
      expect(deps.fetchFreshSession).toHaveBeenCalledOnce();
      expect(deps.patchMeta).not.toHaveBeenCalled();
      expect(deps.markAutomationTaskRead).not.toHaveBeenCalled();
      expect(requestReseed).toHaveBeenCalledTimes(state === 'stale' ? 1 : 0);
      if (state === 'switched') {
        expect(notifyRejected).not.toHaveBeenCalled();
        return;
      }
      expect(notifyRejected).toHaveBeenCalledOnce();
      expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: raw.id }), 'new-activity');
      expect(remoteSessionStore.getHomeSessions()[0]).toMatchObject({
        status: 'active', lastActivityAt: fresh.lastActivityAt, inboxHandledAt: null,
      });
    },
  );

  it('rolls back optimistic UI state and rejects when AsyncStorage write or undo fails', async () => {
    const raw = makeSession();
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [raw]);

    asyncStorageMock.setItem.mockRejectedValueOnce(new Error('disk full'));
    await expect(queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-1', raw)).rejects.toThrow('disk full');
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-1')).toBeUndefined();
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('active');

    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-1', raw);
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('archived');

    asyncStorageMock.removeItem.mockRejectedValueOnce(new Error('io error'));
    await expect(removeMobileOfflineInboxIntent('user-a', 'dev-1', 'sess-1')).rejects.toThrow('io error');
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-1')?.kind).toBe('complete');
    expect(remoteSessionStore.getHomeSessions()[0]?.status).toBe('archived');
  });

  it.each([
    { error: null, queued: false },
    { error: 'TIMEOUT', queued: true },
    { error: 'PRECONDITION_FAILED', queued: false },
    { error: '[IPC_ERROR] [PRECONDITION_FAILED] Inbox activity changed before completion', queued: false, changed: true },
  ])('replays snooze and enforces fail-closed host checks on reconnect complete ($error)', async ({ error, queued, changed = false }) => {
    const raw1 = makeSession({ id: 'sess-1' });
    const raw2 = makeSession({ id: 'sess-2', title: 'Dirty task' });
    const raw3 = makeSession({ id: 'sess-3', title: 'Shared task' });
    const raw4 = makeSession({ id: 'sess-4', title: 'Unknown preflight task' });
    const raw5 = makeSession({ id: 'sess-5', title: 'Automation task' });
    const raw6 = makeSession({ id: 'sess-6', title: 'Automation task, current host', inboxHandledAt: null });
    const raws = [raw1, raw2, raw3, raw4, raw5, raw6];
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', raws);

    const until = '2026-11-27T09:00:00.000Z';
    await queueMobileOfflineInboxSnooze('user-a', 'dev-1', 'sess-1', raw1, until);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-2', raw2);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-3', raw3);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-4', raw4);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-5', raw5);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-6', raw6);

    const handledAt = '2026-11-26T11:00:00.000Z';
    const patchMeta = vi.fn(async (_dev: string, id: string, patch: Record<string, unknown>) => {
      if (id === raw6.id && error) throw new Error(error);
      return makeSession({ id, ...(id === raw6.id ? { inboxHandledAt: handledAt } : patch as Partial<RemoteSession>) });
    });
    const requestReseed = vi.fn();
    const markAutomationTaskRead = vi.fn(async () => undefined);
    const notifyRejected = vi.fn();

    await replayMobileOfflineInboxIntentsForDevice({
      userId: 'user-a',
      deviceId: 'dev-1',
      getIntents: getMobileOfflineInboxIntentsForDevice,
      getCurrentIntent: getMobileOfflineInboxIntent,
      removeIntent: removeMobileOfflineInboxIntent,
      isStillCurrent: () => true,
      getCachedFreshSession: (_dev, id) => raws.find((s) => s.id === id),
      fetchFreshSession: async (_dev, id) => raws.find((s) => s.id === id) ?? null,
      isRunning: () => false,
      checkActiveBoundAutomation: async (_dev, session) => (session.id === 'sess-5' || session.id === 'sess-6' ? 'active' : 'none'),
      checkActiveOwnedSharedTask: async (_dev, id) => (id === 'sess-3' ? 'active' : 'inactive'),
      preflightWorktree: async (_dev, id) => (id === 'sess-2' ? 'dirty' : 'unknown'),
      patchMeta,
      applyPatchedSession: (dev, id, patch) => remoteSessionStore.applySessionPatch(dev, id, patch),
      markAutomationTaskRead,
      requestReseed,
      notifyRejected,
      notifySnoozeFailed: vi.fn(),
      nowMs: () => Date.parse('2026-11-26T11:00:00.000Z'),
    });

    expect(patchMeta).toHaveBeenCalledTimes(2);
    expect(patchMeta).toHaveBeenCalledWith('dev-1', 'sess-1', { snoozedUntil: until });
    expect(markAutomationTaskRead).toHaveBeenCalledWith('dev-1', raw5);
    expect(markAutomationTaskRead.mock.calls).toEqual(error ? [['dev-1', raw5]] : [['dev-1', raw5], ['dev-1', raw6]]);
    expect(requestReseed).toHaveBeenCalledTimes(changed ? 1 : 0);
    expect(patchMeta).toHaveBeenCalledWith('dev-1', 'sess-6', { inboxHandled: raw6.lastActivityAt });
    const home = remoteSessionStore.getHomeSessions();
    if (!queued) {
      expect(home.find((s) => s.id === 'sess-6')).toMatchObject({ status: 'active', inboxHandledAt: error ? null : handledAt });
    }
    expect(home.find((s) => s.id === 'sess-5')?.inboxHandledAt).toBeUndefined();
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-2' }), 'dirty-worktree');
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-3' }), 'attached');
    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-4' }), 'preflight-unknown');
    expect(getMobileOfflineInboxIntentsForDevice('dev-1').map(intent => intent.sessionId)).toEqual(queued ? [raw6.id] : []);
    if (error && !queued) expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: raw6.id }), changed ? 'new-activity' : 'complete-failed');
    else expect(notifyRejected).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: raw6.id }), expect.anything());
  });

  it('reports running rejection when patchMeta fails with busy-archive precondition', async () => {
    const raw = makeSession({ id: 'sess-busy', title: 'Busy background task' });
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [raw]);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-busy', raw);

    const notifyRejected = vi.fn();
    await replayMobileOfflineInboxIntentsForDevice({
      userId: 'user-a',
      deviceId: 'dev-1',
      getIntents: getMobileOfflineInboxIntentsForDevice,
      getCurrentIntent: getMobileOfflineInboxIntent,
      removeIntent: removeMobileOfflineInboxIntent,
      isStillCurrent: () => true,
      getCachedFreshSession: () => raw,
      fetchFreshSession: async () => raw,
      isRunning: () => false,
      checkActiveBoundAutomation: async () => 'none',
      checkActiveOwnedSharedTask: async () => 'inactive',
      preflightWorktree: async () => 'clean',
      patchMeta: async () => {
        throw new Error(`[PRECONDITION_FAILED] ${TASK_BUSY_ARCHIVE_BLOCKED_MESSAGE}`);
      },
      applyPatchedSession: (dev, id, patch) => remoteSessionStore.applySessionPatch(dev, id, patch),
      markAutomationTaskRead: vi.fn(async () => undefined),
      notifyRejected,
      notifySnoozeFailed: vi.fn(),
      nowMs: () => Date.parse('2026-11-26T11:00:00.000Z'),
    });

    expect(notifyRejected).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-busy' }), 'running');
    expect(getMobileOfflineInboxIntentsForDevice('dev-1')).toEqual([]);
  });

  it('persists and replays captured completionToken on offline complete without adopting a newer desktop manual unread token', async () => {
    const pinned = makeSession({
      id: 'sess-pinned',
      title: 'Pinned task',
      pinnedAt: '2026-11-26T08:00:00.000Z',
    });
    const legacy = makeSession({
      id: 'sess-legacy',
      title: 'Legacy offline complete',
      pinnedAt: '2026-11-26T08:00:00.000Z',
    });
    remoteSessionStore.setDeviceSessions('dev-1', 'Studio', [pinned, legacy]);
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-pinned', pinned, {
      expectedCompletionToken: 'turn-before-offline',
    });
    await queueMobileOfflineInboxComplete('user-a', 'dev-1', 'sess-legacy', legacy);

    await hydrateMobileOfflineInboxIntents('user-a');
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-pinned')?.expectedCompletionToken).toBe(
      'turn-before-offline',
    );
    expect(getMobileOfflineInboxIntent('dev-1', 'sess-legacy')?.expectedCompletionToken).toBeUndefined();

    remoteSessionStore.applySessionActivity('dev-1', {
      sessionId: 'sess-pinned',
      phase: 'completed',
      attention: true,
      compactDetail: '',
      completionToken: 'manual:desktop-new-1',
      completionNotification: 'silent',
    });
    remoteSessionStore.applySessionActivity('dev-1', {
      sessionId: 'sess-legacy',
      phase: 'completed',
      attention: true,
      compactDetail: '',
      completionToken: 'manual:desktop-new-2',
      completionNotification: 'silent',
    });

    const received: Array<{ id: string; token?: string }> = [];
    await replayMobileOfflineInboxIntentsForDevice({
      userId: 'user-a',
      deviceId: 'dev-1',
      getIntents: getMobileOfflineInboxIntentsForDevice,
      getCurrentIntent: getMobileOfflineInboxIntent,
      removeIntent: removeMobileOfflineInboxIntent,
      isStillCurrent: () => true,
      getCachedFreshSession: (_dev, id) => (id === 'sess-pinned' ? pinned : legacy),
      fetchFreshSession: async (_dev, id) => (id === 'sess-pinned' ? pinned : legacy),
      isRunning: () => false,
      checkActiveBoundAutomation: async () => 'active',
      checkActiveOwnedSharedTask: async () => 'inactive',
      preflightWorktree: async () => 'clean',
      patchMeta: async (_dev, id) => (id === 'sess-pinned' ? pinned : legacy),
      applyPatchedSession: () => undefined,
      markAutomationTaskRead: async (_dev, session, token) => {
        received.push({ id: session.id, token });
      },
      notifyRejected: vi.fn(),
      notifySnoozeFailed: vi.fn(),
      nowMs: () => Date.parse('2026-11-26T11:00:00.000Z'),
    });

    expect(received).toEqual(
      expect.arrayContaining([
        { id: 'sess-pinned', token: 'turn-before-offline' },
        { id: 'sess-legacy', token: undefined },
      ]),
    );
  });
});
