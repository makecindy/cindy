import { afterEach, describe, expect, it, vi } from 'vitest';
import { firstRemoteTaskPage, readEarlierTaskPages, type RemoteTaskPages } from '@/session/remoteTaskPages';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';

const row = (id: string, workingDir = '/elsewhere') => ({
  id, title: id, status: 'active', workingDir, userId: 'test', model: 'test', agentKind: 'cc',
  createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
} as RemoteSession);
const cursor = (id: string) => ({ id, updatedAt: Date.parse(row(id).updatedAt) });
const batch = (id: string) => ({ sessions: [row(id)], nextCursor: cursor(id) });
const initial = (): RemoteTaskPages => ({ filter: 'all', cursors: [], legacy: false });
const input = (pages: RemoteTaskPages) => ({ pages, deviceId: 'mac', current: () => true, limit: 200 });
afterEach(() => remoteSessionStore.clear());

describe('remote task pages', () => {
  it('keeps independent continuations for active and archived, ignoring extra pins', async () => {
    const pages = initial();
    const active = { ...batch('z'), sessions: [row('z'), { ...row('pin'), pinnedAt: row('z').updatedAt }] };
    expect(firstRemoteTaskPage(active, 'active', pages, 200)).toEqual(active.sessions);
    firstRemoteTaskPage(batch('w'), 'archived', pages, 200);
    const invoke = vi.fn().mockResolvedValueOnce(batch('y'))
      .mockResolvedValueOnce({ sessions: [{ ...row('v'), status: 'archived' }], nextCursor: null });
    const next = await readEarlierTaskPages({ ...input(pages), invoke });
    expect(invoke.mock.calls).toEqual(['active', 'archived'].map((status, i) => [
      'mac', 'local-db:sessions:list', [200, status, { taskPage: true, fresh: true, before: cursor(i ? 'w' : 'z') }],
    ]));
    expect(next?.sessions.map(s => s.id)).toEqual(['y', 'v']);
    expect(next?.pages.cursors).toEqual([{ status: 'active', before: cursor('y') }]);
    expect(pages.cursors).toHaveLength(2);
  });

  it('advances past other projects and hidden bots and retains rows for the device', async () => {
    const pages = initial();
    firstRemoteTaskPage(batch('z'), 'all', pages, 200);
    const invoke = vi.fn().mockResolvedValueOnce(batch('y'))
      .mockResolvedValueOnce({ sessions: [{ ...row('x', '/mine'), source: 'bot' }], nextCursor: cursor('x') })
      .mockResolvedValueOnce({ sessions: [row('w', '/mine')], nextCursor: null });
    const next = await readEarlierTaskPages({ ...input(pages), invoke, projectWorkingDir: '/mine' });
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(next?.sessions.map(s => s.id)).toEqual(['y', 'w']);
    expect(next?.pages.cursors).toEqual([]);
    expect(next?.pages.legacy).toBe(false);
  });

  it('bounds a sparse project scan per tap and continues from the last completed page', async () => {
    const pages = initial();
    firstRemoteTaskPage(batch('z'), 'all', pages, 200);
    const invoke = vi.fn();
    for (const id of ['y', 'x', 'w', 'v', 'u']) invoke.mockResolvedValueOnce(batch(id));
    invoke.mockResolvedValueOnce({ sessions: [row('t', '/mine')], nextCursor: null });
    const request = { ...input(pages), invoke, projectWorkingDir: '/mine' };
    const first = await readEarlierTaskPages(request);
    expect(invoke).toHaveBeenCalledTimes(5);
    expect(first?.sessions.map(s => s.id)).toEqual(['y', 'x', 'w', 'v', 'u']);
    expect(first?.pages.cursors).toEqual([{ status: 'all', before: cursor('u') }]);
    const final = await readEarlierTaskPages({ ...request, pages: first!.pages });
    expect(final?.sessions.map(s => s.id)).toEqual(['t']);
    expect(final?.pages.cursors).toEqual([]);
  });

  it('keeps the same cursor on failure and discards responses invalidated in flight', async () => {
    const pages = initial();
    firstRemoteTaskPage(batch('z'), 'all', pages, 200);
    const invoke = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(batch('z'));
    await expect(readEarlierTaskPages({ ...input(pages), invoke })).rejects.toThrow('offline');
    await expect(readEarlierTaskPages({ ...input(pages), invoke })).rejects.toThrow();
    let valid = true;
    invoke.mockImplementationOnce(async () => { valid = false; return batch('a'); });
    expect(await readEarlierTaskPages({ ...input(pages), invoke, current: () => valid })).toBeNull();
    expect(pages.cursors).toEqual([{ status: 'all', before: cursor('z') }]);
    expect(invoke.mock.calls[0]).toEqual(invoke.mock.calls[2]);
  });

  it('recognizes older clients without losing data or replaying the first page after reconnect', async () => {
    const pages = initial();
    expect(firstRemoteTaskPage([row('z')], 'active', pages, 2)).toHaveLength(1);
    expect(pages.legacy).toBe(false);
    firstRemoteTaskPage([row('y'), row('x')], 'archived', pages, 2);
    expect(pages).toMatchObject({ legacy: true, cursors: [] });
    const fresh = initial();
    firstRemoteTaskPage(batch('z'), 'all', fresh, 200);
    const next = await readEarlierTaskPages({ ...input(fresh), invoke: vi.fn().mockResolvedValue([row('z')]) });
    expect(next).toMatchObject({ sessions: [], pages: { legacy: true, cursors: [] } });
    expect(() => firstRemoteTaskPage({ sessions: [] }, 'all', fresh, 200)).toThrow();
  });

  it('reconciles only the count on a continuation already opened via detail, including equal confirmations', () => {
    const pages = initial();
    remoteSessionStore.setDeviceSessions('mac', 'Mac', [], undefined, pages);
    remoteSessionStore.upsertDeviceSession('mac', 'Mac', row('parent'));
    const append = (count: number, order: number) => {
      const current = remoteSessionStore.getDeviceTaskPages('mac')!;
      expect(remoteSessionStore.appendDeviceTaskPage('mac', current, initial(), [
        { ...row('parent'), title: 'older title', sideChatCount: count },
      ], order)).toBe(true);
    };
    append(2, remoteSessionStore.captureSideChatCountOrder());
    expect(remoteSessionStore.getHomeSessions()).toMatchObject([{ title: 'parent', sideChatCount: 2 }]);
    const stale = remoteSessionStore.captureSideChatCountOrder();
    const guard = remoteSessionStore.captureSideChatCountGuard('parent');
    append(2, remoteSessionStore.captureSideChatCountOrder());
    expect(guard()).toBe(false);
    append(9, stale);
    expect(remoteSessionStore.getHomeSessions()[0]?.sideChatCount).toBe(2);
    append(0, remoteSessionStore.captureSideChatCountOrder());
    expect(remoteSessionStore.getHomeSessions()).toMatchObject([{ title: 'parent', sideChatCount: 0 }]);
  });

  it('rejects old continuations after an identical refresh or logout and preserves newer fields on duplicates', () => {
    const pages = initial();
    const refreshed = initial();
    const end = initial();
    const first = row('z');
    remoteSessionStore.setDeviceSessions('mac', 'Mac', [first], undefined, pages);
    remoteSessionStore.setDeviceSessions('mac', 'Mac', [first], undefined, refreshed);
    expect(remoteSessionStore.getDeviceTaskPages('mac')).toBe(refreshed);
    expect(remoteSessionStore.appendDeviceTaskPage('mac', pages, end, [row('a')])).toBe(false);
    expect(remoteSessionStore.appendDeviceTaskPage('mac', refreshed, end, [
      { ...first, title: 'stale' }, row('y'), row('y'),
    ])).toBe(true);
    const sessions = remoteSessionStore.getHomeSessions();
    expect(sessions.map(s => s.title).sort()).toEqual(['y', 'z']);
    expect(sessions.find(s => s.id === 'y')).toMatchObject({ deviceLinkDeviceId: 'mac', deviceLinkDeviceName: 'Mac' });
    remoteSessionStore.markDevicesOffline(['mac']);
    expect(remoteSessionStore.getDeviceTaskPages('mac')).toBeUndefined();
    expect(remoteSessionStore.appendDeviceTaskPage('mac', end, initial(), [row('x')])).toBe(false);
    expect(remoteSessionStore.getHomeSessions()).toHaveLength(2);
    remoteSessionStore.setDeviceSessions('mac', 'Mac', [first], undefined, end);
    remoteSessionStore.clear();
    expect(remoteSessionStore.appendDeviceTaskPage('mac', end, initial(), [row('x')])).toBe(false);
    expect(remoteSessionStore.getDeviceTaskPages('mac')).toBeUndefined();
  });
});
