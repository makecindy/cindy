import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';

const m = vi.hoisted(() => ({
  patchLocal: vi.fn(),
  patchMeta: vi.fn(),
  findById: vi.fn(),
}));
vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: { patchLocal: m.patchLocal, findById: m.findById },
}));
vi.mock('@/lib/sessionService', () => ({ patchMeta: m.patchMeta }));

import { setSessionNotificationsMuted } from '../sessionNotificationMute';

const session = { id: 'task', title: 'Task' } as Session;

let stored: Session;

beforeEach(() => {
  vi.clearAllMocks();
  stored = { ...session };
  m.patchMeta.mockResolvedValue(session);
  m.patchLocal.mockImplementation((_id: string, patch: Partial<Session>) => {
    stored = { ...stored, ...patch };
  });
  m.findById.mockImplementation(() => stored);
});

describe('setSessionNotificationsMuted', () => {
  it('flips the row before the write and persists the same value', async () => {
    await setSessionNotificationsMuted(session, true);

    expect(m.patchLocal).toHaveBeenCalledWith('task', { notificationsMuted: true });
    expect(m.patchMeta).toHaveBeenCalledWith('task', { notificationsMuted: true });
  });

  it('rolls the row back and rethrows when the write fails', async () => {
    m.patchMeta.mockRejectedValue(new Error('write failed'));

    await expect(
      setSessionNotificationsMuted({ ...session, notificationsMuted: true }, false),
    ).rejects.toThrow('write failed');

    expect(m.patchLocal).toHaveBeenCalledWith('task', { notificationsMuted: false });
    expect(m.patchLocal).toHaveBeenLastCalledWith('task', { notificationsMuted: true });
  });

  it('does not roll back over a newer value another window wrote meanwhile', async () => {
    m.patchMeta.mockImplementation(async () => {
      stored = { ...stored, notificationsMuted: false };
      throw new Error('write failed');
    });

    await expect(setSessionNotificationsMuted(session, true)).rejects.toThrow('write failed');

    expect(m.patchLocal).toHaveBeenCalledTimes(1);
    expect(m.patchLocal).toHaveBeenCalledWith('task', { notificationsMuted: true });
  });

  it('does not roll back over a newer same-direction write that is still in flight', async () => {
    let failFirst: (error: Error) => void = () => {};
    m.patchMeta
      .mockImplementationOnce(
        () => new Promise((_resolve, reject) => { failFirst = reject; }),
      )
      .mockImplementationOnce(async () => ({}));

    const first = setSessionNotificationsMuted({ ...session, notificationsMuted: true }, false);
    const second = setSessionNotificationsMuted({ ...session, notificationsMuted: true }, false);
    await second;
    failFirst(new Error('write failed'));
    await expect(first).rejects.toThrow('write failed');

    expect(m.patchLocal).toHaveBeenCalledTimes(2);
    expect(m.patchLocal).not.toHaveBeenLastCalledWith('task', { notificationsMuted: true });
  });
});
