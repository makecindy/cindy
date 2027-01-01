import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
  type HostProjectAliasesSnapshot,
} from '@cindy/maker-shared/project-alias-sync';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  refreshRemoteProjectAliases,
  remoteProjectAliasesSnapshot,
  setRemoteProjectAliasesAccount,
} from '@/session/remoteProjectAliases';
import { setRemoteProjectNotificationsMuted } from '@/session/remoteProjectNotificationMute';

let generation = 0;

function makeSnapshot(
  mutedProjects: string[] = [],
): HostProjectAliasesSnapshot {
  return {
    aliases: [{ projectKey: 'local:/repo/app', alias: '项目' }],
    icons: {},
    directories: {},
    mutedProjects,
    settingsSupported: true,
    settingsVersion: 12,
    creationRoot: '/repo',
    platform: 'darwin',
    ownerStamp: { dataOwnerId: 'user-a', ownerGeneration: 1 },
  };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

describe('remote project notification mute', () => {
  beforeEach(() => {
    setMobileAuthOwner('user-a', 'global');
    setRemoteProjectAliasesAccount('user-a', ++generation);
  });

  it('applies the returned snapshot immediately when all read slots are occupied', async () => {
    const initial = makeSnapshot();
    const saved = makeSnapshot(['local:/repo/app']);
    await refreshRemoteProjectAliases('mac-1', async () => initial);

    const blockers: Array<(value: unknown) => void> = [];
    const slotReads = Array.from({ length: 6 }, (_, index) =>
      refreshRemoteProjectAliases(
        `slot-${index}`,
        () => new Promise((resolve) => { blockers.push(resolve); }),
      ),
    );
    await vi.waitFor(() => expect(blockers).toHaveLength(6));

    let finishGet!: (value: unknown) => void;
    const getReply = new Promise((resolve) => { finishGet = resolve; });
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return Promise.resolve(saved);
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return getReply;
      return Promise.resolve(null);
    });

    let settled = false;
    const pending = setRemoteProjectNotificationsMuted(invoke, {
      deviceId: 'mac-1',
      hostKey: 'local:/repo/app',
      nextMuted: true,
    }).then((ok) => {
      settled = true;
      return ok;
    });
    try {
      await flushMicrotasks();

      expect(settled).toBe(true);
      expect(remoteProjectAliasesSnapshot().get('mac-1')?.mutedProjects).toEqual([
        'local:/repo/app',
      ]);
      expect(invoke).toHaveBeenCalledWith('mac-1', PROJECT_SETTINGS_SET_CHANNEL, [
        {
          projectKey: 'local:/repo/app',
          field: 'notificationsMuted',
          value: true,
          dataOwnerId: 'user-a',
          ownerGeneration: 1,
        },
      ]);
    } finally {
      for (const resolve of blockers) resolve(makeSnapshot());
      await Promise.all(slotReads);
      await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('mac-1', PROJECT_ALIASES_GET_CHANNEL, []));
      finishGet(saved);
      await flushMicrotasks();
      expect(await pending).toBe(true);
    }
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.mutedProjects).toEqual([
      'local:/repo/app',
    ]);
  });

  it('waits for the follow-up read when an older host returns an incomplete reply', async () => {
    const initial = makeSnapshot();
    const saved = makeSnapshot(['local:/repo/app']);
    await refreshRemoteProjectAliases('mac-1', async () => initial);

    let finishGet!: (value: unknown) => void;
    const getReply = new Promise((resolve) => { finishGet = resolve; });
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return Promise.resolve({});
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return getReply;
      return Promise.resolve(null);
    });

    let settled = false;
    const pending = setRemoteProjectNotificationsMuted(invoke, {
      deviceId: 'mac-1',
      hostKey: 'local:/repo/app',
      nextMuted: true,
    }).then((ok) => {
      settled = true;
      return ok;
    });
    await flushMicrotasks();
    expect(settled).toBe(false);
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.mutedProjects).toBeUndefined();

    finishGet(saved);
    await flushMicrotasks();
    expect(settled).toBe(true);
    expect(await pending).toBe(true);
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.mutedProjects).toEqual([
      'local:/repo/app',
    ]);
  });

  it('reports failure when the write is rejected and leaves the snapshot unchanged', async () => {
    const initial = makeSnapshot();
    await refreshRemoteProjectAliases('mac-1', async () => initial);
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return Promise.reject(new Error('denied'));
      return Promise.resolve(null);
    });

    await expect(setRemoteProjectNotificationsMuted(invoke, {
      deviceId: 'mac-1',
      hostKey: 'local:/repo/app',
      nextMuted: true,
    })).resolves.toBe(false);
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.mutedProjects).toBeUndefined();
  });
});
