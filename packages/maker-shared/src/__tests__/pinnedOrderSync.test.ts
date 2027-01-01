import { describe, expect, it } from 'vitest';
import {
  hostOwnedPinnedOrderOnly,
  isHostOwnedPinnedEntry,
  mergeMultiHostPinnedOrders,
  persistedPinnedOrderBase,
  parseSyncedPinnedOrderSnapshot,
  pinnedEntryFromProjectKey,
  pinnedProjectKeyFromEntry,
  remapControllerPinnedEntryToHost,
  remapControllerPinnedOrderToHost,
  remapHostPinnedEntryToController,
  remapHostPinnedOrderToController,
} from '../pinnedOrderSync.js';

describe('pinnedOrderSync', () => {
  it('keeps legacy pins out of the persisted reorder baseline', () => {
    const project = 'project:local:/p';
    expect(persistedPinnedOrderBase([project, 'S'], [project, 'hidden'])).toEqual([project]);
  });

  it('preserves legacy device pins when only one selected host supports sync', () => {
    const legacy = 'project:device:b:/old';
    expect(mergeMultiHostPinnedOrders({
      localOrder: ['project:local:/local', legacy],
      remoteOrdersByDevice: new Map([['a', ['S']]]),
      selectedRemoteDeviceIds: ['a', 'b'],
      reachableRemoteDeviceIds: ['a'],
      includeLocalEntries: false,
    })).toEqual(expect.arrayContaining([legacy, 'S']));
  });

  it('filters host-owned pinned entries and strips foreign project keys', () => {
    expect(isHostOwnedPinnedEntry('session-1')).toBe(true);
    expect(isHostOwnedPinnedEntry('project:local:/repo/a')).toBe(true);
    expect(isHostOwnedPinnedEntry('project:device:dev-2:/repo/b')).toBe(false);
    expect(isHostOwnedPinnedEntry('project:remote:ssh-1:/repo/c')).toBe(false);
    expect(isHostOwnedPinnedEntry('project:local:')).toBe(false);
    expect(isHostOwnedPinnedEntry('   ')).toBe(false);

    expect(
      hostOwnedPinnedOrderOnly([
        'project:local:/repo/a',
        'project:device:dev-2:/repo/b',
        'session-1',
        'project:local:/repo/a/',
        'session-1',
        'project:remote:ssh-1:/repo/c',
      ]),
    ).toEqual(['project:local:/repo/a', 'session-1']);
  });

  it('parses pinned order snapshots with ownerStamp and array legacy payloads', () => {
    expect(
      parseSyncedPinnedOrderSnapshot({
        authoritative: true,
        available: true,
        pinnedOrder: ['project:local:/repo/a', 'project:device:other:/repo/b', 's1'],
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 3 },
      }),
    ).toEqual({
      authoritative: true,
      available: true,
      pinnedOrder: ['project:local:/repo/a', 's1'],
      ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 3 },
    });

    expect(parseSyncedPinnedOrderSnapshot(['s1', 'project:local:/repo/a'])).toEqual({
      authoritative: true,
      available: true,
      pinnedOrder: ['s1', 'project:local:/repo/a'],
    });
  });

  it('remaps pinned entries cleanly between host and controller namespaces including Windows casing', () => {
    expect(pinnedEntryFromProjectKey('local:/repo/a')).toBe('project:local:/repo/a');
    expect(pinnedProjectKeyFromEntry('project:local:/repo/a')).toBe('local:/repo/a');
    expect(pinnedProjectKeyFromEntry('session-1')).toBeNull();

    expect(remapHostPinnedEntryToController('dev-a', 'project:local:/repo/a')).toBe(
      'project:device:dev-a:/repo/a',
    );
    expect(remapHostPinnedEntryToController('dev-a', 'session-1')).toBe('session-1');
    expect(remapHostPinnedEntryToController('dev-a', 'project:device:dev-b:/repo/b')).toBeNull();

    expect(
      remapHostPinnedOrderToController('dev-a', [
        'project:local:/repo/a',
        'session-1',
        'project:device:dev-b:/repo/b',
      ]),
    ).toEqual(['project:device:dev-a:/repo/a', 'session-1']);

    const knownHost = ['project:local:D:/Work/RepoA', 'session-1'];
    expect(
      remapControllerPinnedEntryToHost('dev-a', 'project:device:dev-a:d:/work/repoa', knownHost),
    ).toBe('project:local:D:/Work/RepoA');
    expect(
      remapControllerPinnedEntryToHost('dev-a', 'project:device:dev-b:/repo/b', knownHost),
    ).toBeNull();

    expect(
      remapControllerPinnedOrderToHost(
        'dev-a',
        [
          'project:local:/my-mac/repo',
          'project:device:dev-a:d:/work/repoa',
          'session-a',
          'session-b',
          'project:device:dev-b:/repo/b',
        ],
        {
          ownedSessionIds: new Set(['session-a']),
          knownHostEntries: knownHost,
        },
      ),
    ).toEqual(['project:local:D:/Work/RepoA', 'session-a']);
  });

  it('merges local and remote host pinned orders and drops stale unpinned remote projects', () => {
    expect(
      mergeMultiHostPinnedOrders({
        localOrder: ['session-old', 'project:device:dev-a:/repo/stale'],
        remoteOrdersByDevice: new Map([
          ['dev-a', ['project:device:dev-a:/repo/a', 'session-1']],
        ]),
        reachableRemoteDeviceIds: ['dev-a'],
        includeLocalEntries: false,
      }),
    ).toEqual(['project:device:dev-a:/repo/a', 'session-1']);

    expect(
      mergeMultiHostPinnedOrders({
        localOrder: [
          'project:local:/mac/a',
          'project:device:dev-a:/repo/unpinned',
          'project:device:dev-a:/repo/kept',
          'project:device:dev-old:/repo/legacy',
          'session-local',
        ],
        remoteOrdersByDevice: new Map([
          ['dev-a', ['project:device:dev-a:/repo/new', 'project:device:dev-a:/repo/kept', 'session-a']],
        ]),
        reachableRemoteDeviceIds: ['dev-a'],
        includeLocalEntries: true,
      }),
    ).toEqual([
      'project:local:/mac/a',
      'project:device:dev-a:/repo/new',
      'project:device:dev-a:/repo/kept',
      'session-a',
      'project:device:dev-old:/repo/legacy',
      'session-local',
    ]);
  });
});
