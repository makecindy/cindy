import { describe, expect, it, vi } from 'vitest';
import { companionSnapshot, createCompanionHomeRegistry } from '../homes.js';
import { watchCompanionRemoteSessionProjection } from '../remoteSessionProjection.js';
import { createBroadcastTap } from '../../device-link/broadcastTapCore.js';
import { projectRemoteBotPush } from '../../device-link/remoteBotSessionBoundary.js';
import { topicForPush } from '@cindy/device-link';

describe('companion remote session projection invalidation', () => {
  it('notifies session subscribers on migration away and back, without publishing shadowed session identities', async () => {
    const homes = createCompanionHomeRegistry();
    const stamp = { dataOwnerId: 'fixture-owner', ownerGeneration: 1 };
    const tap = createBroadcastTap({ activeOwnerScopeKey: () => 'fixture-owner',
      getActiveDataOwnerPushStamp: () => stamp, isAppSessionBoundaryPending: () => false });
    const delivery = vi.fn();
    tap.setBroadcastTapListener(delivery);
    const stop = watchCompanionRemoteSessionProjection(homes, tap.tapWindowBroadcast);
    const move = (homeDeviceId: string, name = 'Fixture') => homes.update(companionSnapshot({
      enabled: true, selfDeviceId: 'self', humanActorId: 'human', actors: [
        { id: 'actor', kind: 'bot', externalId: 'bot', name, homeDeviceId },
      ],
    }));
    move('self');
    expect(delivery).not.toHaveBeenCalled();
    move('other');
    expect(delivery).toHaveBeenCalledExactlyOnceWith('local-db:sessions:created', {}, stamp);
    expect(topicForPush('local-db:sessions:created', {})).toBe('sessions');
    expect(await projectRemoteBotPush({}, 'local-db:sessions:created')).toEqual({});
    move('other', 'Renamed');
    expect(delivery).toHaveBeenCalledTimes(1);
    move('self');
    expect(delivery).toHaveBeenCalledTimes(2);
    stop();
    move('other');
    expect(delivery).toHaveBeenCalledTimes(2);
  });

  it('tracks persisted shadows and owner switching using the current owner stamp', () => {
    const homes = createCompanionHomeRegistry();
    let owner = 'a';
    homes.bindOwner(() => owner, () => owner === 'b' ? ['persisted-b'] : []);
    const publish = vi.fn();
    const stop = watchCompanionRemoteSessionProjection(homes, publish);
    homes.setPersistedShadows(['persisted-a']);
    expect(publish).toHaveBeenCalledExactlyOnceWith('local-db:sessions:created', {});
    owner = 'b';
    homes.snapshot();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(homes.isShadowed('persisted-a')).toBe(false);
    expect(homes.isShadowed('persisted-b')).toBe(true);
    homes.setPersistedShadows([]);
    expect(publish).toHaveBeenCalledTimes(3);
    stop();
  });
});
