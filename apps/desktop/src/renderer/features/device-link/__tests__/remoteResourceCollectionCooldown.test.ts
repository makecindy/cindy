import { afterEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_RESOURCE_LIST_CHANNEL } from '@cindy/device-link';
import { createIpcError } from '../../../../shared/ipc-errors';
import { extractRemoteResourceCollectionMiss } from '@/utils/ipcError';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  __resetRemoteResourceCollectionCooldownForTests,
  createRemoteResourceCollectionCooldown,
  getRemoteResourcePeerEpoch,
  noteRemoteResourcePeerVersion,
  REMOTE_RESOURCE_COLLECTION_COOLDOWN_TTL_MS,
  remoteResourceCollectionCooldown,
  subscribeRemoteResourcePeerEvents,
} from '../remoteResourceCollectionCooldown';

describe('remoteResourceCollectionCooldown', () => {
  afterEach(() => {
    __resetRemoteResourceCollectionCooldownForTests();
    setDataOwnerGeneration(null);
  });

  it('matches only deterministic collection-missing and remote-list channel capability misses', () => {
    expect(
      extractRemoteResourceCollectionMiss(
        new Error(
          `Error invoking remote method 'device-link:invoke': Error: [NOT_FOUND] remote resource collection 'bot-groups' does not exist`,
        ),
        REMOTE_RESOURCE_LIST_CHANNEL,
        'bot-groups',
      ),
    ).toBe("[NOT_FOUND] remote resource collection 'bot-groups' does not exist");

    expect(
      extractRemoteResourceCollectionMiss(
        createIpcError('NOT_FOUND', "remote resource collection 'bot-groups' does not exist"),
        REMOTE_RESOURCE_LIST_CHANNEL,
        'bot-groups',
      ),
    ).toBe("[NOT_FOUND] remote resource collection 'bot-groups' does not exist");

    expect(
      extractRemoteResourceCollectionMiss(
        new Error(`[IPC_ERROR] [NOT_FOUND] remote resource collection 'teammates' does not exist`),
        REMOTE_RESOURCE_LIST_CHANNEL,
        'teammates',
      ),
    ).toBe("[NOT_FOUND] remote resource collection 'teammates' does not exist");

    expect(
      extractRemoteResourceCollectionMiss(
        new Error(`[NOT_FOUND] no local IPC handler for channel '${REMOTE_RESOURCE_LIST_CHANNEL}'`),
        REMOTE_RESOURCE_LIST_CHANNEL,
        'bot-groups',
      ),
    ).toBe(`[NOT_FOUND] no local IPC handler for channel '${REMOTE_RESOURCE_LIST_CHANNEL}'`);

    expect(
      extractRemoteResourceCollectionMiss(
        new Error(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${REMOTE_RESOURCE_LIST_CHANNEL}' not allowed remotely`),
        REMOTE_RESOURCE_LIST_CHANNEL,
        'bot-groups',
      ),
    ).toBe(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${REMOTE_RESOURCE_LIST_CHANNEL}' not allowed remotely`);

    expect(
      extractRemoteResourceCollectionMiss(
        new Error(`[CHANNEL_NOT_ALLOWED] channel '${REMOTE_RESOURCE_LIST_CHANNEL}' not allowed remotely`),
        REMOTE_RESOURCE_LIST_CHANNEL,
        'bot-groups',
      ),
    ).toBe(`[CHANNEL_NOT_ALLOWED] channel '${REMOTE_RESOURCE_LIST_CHANNEL}' not allowed remotely`);

    for (const nonMiss of [
      new Error("[NOT_FOUND] remote resource collection 'teammates' does not exist"),
      new Error('[NOT_FOUND] Session does not exist'),
      new Error('[DEVICE_LINK_TIMEOUT] no result within 30000ms'),
      new Error('[DEVICE_LINK_DEVICE_OFFLINE] device offline'),
      new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] unresponsive'),
      new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Transport disabled by current host policy'),
      new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] Untrusted transport mode'),
      new Error(`[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${REMOTE_RESOURCE_LIST_CHANNEL}' not allowed`),
      new Error('[PERMISSION_DENIED] denied'),
      new Error('[INTERNAL] remote resource provider failed'),
      new Error('[INVALID_PARAMS] invalid remote resource list request'),
      new Error('CHANNEL_NOT_ALLOWED'),
      null,
    ]) {
      expect(
        extractRemoteResourceCollectionMiss(nonMiss, REMOTE_RESOURCE_LIST_CHANNEL, 'bot-groups'),
      ).toBeNull();
    }
  });

  it('bounds entries by LRU, isolates by owner/device/collection/epoch, enforces TTL, and blocks late refusals via begin/since', () => {
    const cooldown = createRemoteResourceCollectionCooldown(REMOTE_RESOURCE_LIST_CHANNEL, {
      maxEntries: 2,
    });
    const missGroups = new Error("[NOT_FOUND] remote resource collection 'bot-groups' does not exist");
    const missTeammates = new Error("[NOT_FOUND] remote resource collection 'teammates' does not exist");
    const peerAGroups = { ownerScope: 'owner-1', deviceId: 'dev-a', collectionId: 'bot-groups', epoch: 1 };
    const peerATeammates = { ownerScope: 'owner-1', deviceId: 'dev-a', collectionId: 'teammates', epoch: 1 };
    const peerBGroups = { ownerScope: 'owner-1', deviceId: 'dev-b', collectionId: 'bot-groups', epoch: 1 };

    expect(cooldown.recordMiss(peerAGroups, missGroups, 1_000)).toBe(true);
    expect(cooldown.active(peerAGroups, 1_001)).toBe(true);
    expect(cooldown.active(peerATeammates, 1_001)).toBe(false);
    expect(cooldown.active({ ...peerAGroups, ownerScope: 'owner-2' }, 1_001)).toBe(false);
    expect(cooldown.active({ ...peerAGroups, epoch: 2 }, 1_001)).toBe(false);

    expect(cooldown.recordMiss(peerAGroups, missGroups, 1_000)).toBe(true);
    expect(cooldown.recordMiss(peerATeammates, missTeammates, 1_002)).toBe(true);
    expect(cooldown.active(peerAGroups, 1_003)).toBe(true);
    expect(cooldown.recordMiss(peerBGroups, missGroups, 1_004)).toBe(true);
    expect(cooldown.active(peerATeammates, 1_005)).toBe(false);
    expect(cooldown.active(peerAGroups, 1_005)).toBe(true);

    expect(cooldown.active(peerBGroups, 1_004 + REMOTE_RESOURCE_COLLECTION_COOLDOWN_TTL_MS - 1)).toBe(true);
    expect(cooldown.active(peerBGroups, 1_004 + REMOTE_RESOURCE_COLLECTION_COOLDOWN_TTL_MS)).toBe(false);

    const lateSince = cooldown.begin();
    const newerSince = cooldown.begin();
    cooldown.clearScope(peerAGroups);
    expect(cooldown.recordMiss(peerAGroups, missGroups, 2_000, lateSince)).toBe(false);
    expect(cooldown.recordMiss(peerAGroups, missGroups, 2_000, newerSince)).toBe(false);
    expect(cooldown.active(peerAGroups, 2_001)).toBe(false);

    const freshSince = cooldown.begin();
    expect(cooldown.recordMiss(peerAGroups, missGroups, 2_002, freshSince)).toBe(true);
    expect(cooldown.active(peerAGroups, 2_003)).toBe(true);

    const preClearSince = cooldown.begin();
    cooldown.clear();
    expect(cooldown.recordMiss(peerAGroups, missGroups, 2_004, preClearSince)).toBe(false);
    expect(cooldown.recordMiss(peerAGroups, missGroups, 2_005, cooldown.begin())).toBe(true);

    const peerCGroups = { ownerScope: 'owner-1', deviceId: 'dev-c', collectionId: 'bot-groups', epoch: 1 };
    const beforeEvictedClears = cooldown.begin();
    cooldown.clearScope(peerAGroups);
    cooldown.clearScope(peerATeammates);
    cooldown.clearScope(peerBGroups);
    expect(cooldown.recordMiss(peerBGroups, missGroups, 2_006, beforeEvictedClears)).toBe(false);
    expect(cooldown.recordMiss(peerCGroups, missGroups, 2_006, beforeEvictedClears)).toBe(true);
    expect(cooldown.active(peerCGroups, 2_007)).toBe(true);
    expect(cooldown.recordMiss(peerAGroups, missGroups, 2_007, cooldown.begin())).toBe(true);
  });

  it('keeps the epoch of a never-bumped peer stable while unrelated peers are evicted', () => {
    expect(noteRemoteResourcePeerVersion('dev-stable', '0.1.190')).toBe(false);
    const before = getRemoteResourcePeerEpoch('dev-stable');
    for (let i = 0; i < 300; i += 1) {
      noteRemoteResourcePeerVersion(`dev-noise-${i}`, '1');
      noteRemoteResourcePeerVersion(`dev-noise-${i}`, '2');
    }
    expect(getRemoteResourcePeerEpoch('dev-stable')).toBe(before);
    expect(getRemoteResourcePeerEpoch('dev-noise-299')).toBeGreaterThan(before);
  });

  it('asks consumers to re-read after an online peer link reset but waits for presence recovery after an offline reset', () => {
    const cbs: {
      reset: ((payload: { deviceId: string; offline?: boolean }) => void) | null;
      presence: ((payload: { deviceId: string; online: boolean; remoteControlEnabled?: boolean; appVersion?: string }) => void) | null;
    } = { reset: null, presence: null };
    const api = {
      onPeerLinkReset: vi.fn((cb) => { cbs.reset = cb; return () => { cbs.reset = null; }; }),
      onPresenceChanged: vi.fn((cb) => { cbs.presence = cb; return () => { cbs.presence = null; }; }),
    };
    const onReopen = vi.fn();
    const off = subscribeRemoteResourcePeerEvents(api, { onStatus: vi.fn(), onPeerReopen: onReopen });

    const epoch0 = getRemoteResourcePeerEpoch('dev-a');
    cbs.reset?.({ deviceId: 'dev-a' });
    expect(getRemoteResourcePeerEpoch('dev-a')).toBeGreaterThan(epoch0);
    expect(onReopen).toHaveBeenCalledTimes(1);
    expect(onReopen).toHaveBeenLastCalledWith('dev-a');

    cbs.reset?.({ deviceId: 'dev-a', offline: true });
    expect(onReopen).toHaveBeenCalledTimes(1);
    cbs.presence?.({ deviceId: 'dev-a', online: true, remoteControlEnabled: true });
    expect(onReopen).toHaveBeenCalledTimes(2);
    off();
  });

  it('dispatches shared deviceLink peer invalidation events once across multiple consumers and resets on owner switch', () => {
    const cbs: {
      status: ((payload: { status: 'stopped' | 'connecting' | 'online'; dataPathChangedDeviceId?: string }) => void) | null;
      reopen: ((payload: { deviceId: string }) => void) | null;
      reset: ((payload: { deviceId: string; offline?: boolean }) => void) | null;
      presence: ((payload: { deviceId: string; online: boolean; remoteControlEnabled?: boolean; appVersion?: string }) => void) | null;
    } = {
      status: null,
      reopen: null,
      reset: null,
      presence: null,
    };
    const api = {
      onStatusChanged: vi.fn((cb) => { cbs.status = cb; return () => { cbs.status = null; }; }),
      onPeerLinkReopened: vi.fn((cb) => { cbs.reopen = cb; return () => { cbs.reopen = null; }; }),
      onPeerLinkReset: vi.fn((cb) => { cbs.reset = cb; return () => { cbs.reset = null; }; }),
      onPresenceChanged: vi.fn((cb) => { cbs.presence = cb; return () => { cbs.presence = null; }; }),
    };
    const onStatusA = vi.fn();
    const onStatusB = vi.fn();
    const onReopenA = vi.fn();
    const onReopenB = vi.fn();
    const offA = subscribeRemoteResourcePeerEvents(api, { onStatus: onStatusA, onPeerReopen: onReopenA });
    const offB = subscribeRemoteResourcePeerEvents(api, { onStatus: onStatusB, onPeerReopen: onReopenB });
    expect(api.onStatusChanged).toHaveBeenCalledTimes(1);

    const ownerScope = 'owner-1';
    const miss = new Error("[NOT_FOUND] remote resource collection 'bot-groups' does not exist");
    expect(noteRemoteResourcePeerVersion('dev-a', '0.1.190')).toBe(false);
    const epoch0 = getRemoteResourcePeerEpoch('dev-a');
    remoteResourceCollectionCooldown.recordMiss(
      { ownerScope, deviceId: 'dev-a', collectionId: 'bot-groups', epoch: epoch0 },
      miss,
      1_000,
    );

    expect(noteRemoteResourcePeerVersion('dev-a', '0.1.198')).toBe(true);
    expect(noteRemoteResourcePeerVersion('dev-a', '0.1.198')).toBe(false);
    const epoch1 = getRemoteResourcePeerEpoch('dev-a');
    expect(epoch1).toBe(epoch0 + 1);
    expect(
      remoteResourceCollectionCooldown.active(
        { ownerScope, deviceId: 'dev-a', collectionId: 'bot-groups', epoch: epoch1 },
        1_001,
      ),
    ).toBe(false);

    cbs.status?.({ status: 'online', dataPathChangedDeviceId: 'dev-a' });
    expect(getRemoteResourcePeerEpoch('dev-a')).toBe(epoch1 + 1);
    expect(onStatusA).toHaveBeenCalledTimes(1);
    expect(onStatusB).toHaveBeenCalledTimes(1);

    cbs.reopen?.({ deviceId: 'dev-a' });
    expect(onReopenA).toHaveBeenCalledWith('dev-a');
    expect(onReopenB).toHaveBeenCalledWith('dev-a');

    cbs.presence?.({ deviceId: 'dev-a', online: false, remoteControlEnabled: true });
    cbs.presence?.({ deviceId: 'dev-a', online: true, remoteControlEnabled: true, appVersion: '0.1.198' });
    expect(onReopenA).toHaveBeenCalledTimes(2);
    expect(onReopenB).toHaveBeenCalledTimes(2);

    const epochBeforeReset = getRemoteResourcePeerEpoch('dev-a');
    cbs.reset?.({ deviceId: 'dev-a' });
    expect(getRemoteResourcePeerEpoch('dev-a')).toBeGreaterThan(epochBeforeReset);

    const epochBeforeOwnerSwitch = getRemoteResourcePeerEpoch('dev-a');
    setDataOwnerGeneration('owner-2', 2);
    expect(getRemoteResourcePeerEpoch('dev-a')).toBeGreaterThan(epochBeforeOwnerSwitch);

    offA();
    expect(cbs.status).not.toBeNull();
    offB();
    expect(cbs.status).toBeNull();
  });

  it('preserves unexpired negative cooldown and known appVersion across transient link churn and clears immediately on semantic invalidation', () => {
    const cbs: {
      status: ((payload: { status: 'stopped' | 'connecting' | 'online'; dataPathChangedDeviceId?: string }) => void) | null;
      reopen: ((payload: { deviceId: string }) => void) | null;
      reset: ((payload: { deviceId: string; offline?: boolean }) => void) | null;
      accessRevoked: ((payload: { deviceId: string }) => void) | null;
      controlTarget: ((payload: { deviceId: string; enabled: boolean }) => void) | null;
      presence: ((payload: { deviceId: string; online: boolean; remoteControlEnabled?: boolean; appVersion?: string | null }) => void) | null;
      ownership: ((payload: { standby: boolean }) => void) | null;
    } = {
      status: null,
      reopen: null,
      reset: null,
      accessRevoked: null,
      controlTarget: null,
      presence: null,
      ownership: null,
    };
    const api = {
      onStatusChanged: vi.fn((cb) => { cbs.status = cb; return () => { cbs.status = null; }; }),
      onPeerLinkReopened: vi.fn((cb) => { cbs.reopen = cb; return () => { cbs.reopen = null; }; }),
      onPeerLinkReset: vi.fn((cb) => { cbs.reset = cb; return () => { cbs.reset = null; }; }),
      onAccessRevoked: vi.fn((cb) => { cbs.accessRevoked = cb; return () => { cbs.accessRevoked = null; }; }),
      onControlTargetChanged: vi.fn((cb) => { cbs.controlTarget = cb; return () => { cbs.controlTarget = null; }; }),
      onPresenceChanged: vi.fn((cb) => { cbs.presence = cb; return () => { cbs.presence = null; }; }),
      onOwnershipChanged: vi.fn((cb) => { cbs.ownership = cb; return () => { cbs.ownership = null; }; }),
    };
    const onReopen = vi.fn();
    const onOwnershipResume = vi.fn();
    const off = subscribeRemoteResourcePeerEvents(api, {
      onStatus: vi.fn(),
      onPeerReopen: onReopen,
      onOwnershipResume,
    });
    const ownerScope = 'owner-1';
    const miss = new Error("[NOT_FOUND] remote resource collection 'bot-groups' does not exist");
    const scopeFor = (deviceId: string) => ({
      ownerScope,
      deviceId,
      collectionId: 'bot-groups',
      epoch: getRemoteResourcePeerEpoch(deviceId),
    });

    expect(noteRemoteResourcePeerVersion('dev-a', '0.1.190')).toBe(false);
    expect(noteRemoteResourcePeerVersion('dev-b', '0.1.190')).toBe(false);
    expect(remoteResourceCollectionCooldown.recordMiss(scopeFor('dev-a'), miss, 1_000)).toBe(true);
    expect(remoteResourceCollectionCooldown.recordMiss(scopeFor('dev-b'), miss, 1_000)).toBe(true);

    let prevEpochA = getRemoteResourcePeerEpoch('dev-a');
    for (let i = 1; i <= 10; i += 1) {
      const now = 1_000 + i * 20_000;
      cbs.status?.({ status: 'connecting' });
      cbs.status?.({ status: 'online' });
      const nextEpochA = getRemoteResourcePeerEpoch('dev-a');
      expect(nextEpochA).toBeGreaterThan(prevEpochA);
      prevEpochA = nextEpochA;
      expect(remoteResourceCollectionCooldown.remainingMs(scopeFor('dev-a'), now)).toBe(
        1_000 + REMOTE_RESOURCE_COLLECTION_COOLDOWN_TTL_MS - now,
      );
      expect(remoteResourceCollectionCooldown.active(scopeFor('dev-a'), now)).toBe(true);
      expect(remoteResourceCollectionCooldown.active(scopeFor('dev-b'), now)).toBe(true);
    }

    cbs.status?.({ status: 'online', dataPathChangedDeviceId: 'dev-a' });
    expect(getRemoteResourcePeerEpoch('dev-a')).toBeGreaterThan(prevEpochA);
    expect(remoteResourceCollectionCooldown.remainingMs(scopeFor('dev-a'), 220_000)).toBe(
      1_000 + REMOTE_RESOURCE_COLLECTION_COOLDOWN_TTL_MS - 220_000,
    );

    cbs.reset?.({ deviceId: 'dev-a' });
    cbs.reset?.({ deviceId: 'dev-a', offline: true });
    cbs.reopen?.({ deviceId: 'dev-a' });
    cbs.presence?.({ deviceId: 'dev-a', online: false, remoteControlEnabled: false });
    cbs.presence?.({ deviceId: 'dev-a', online: true, remoteControlEnabled: true });
    cbs.presence?.({ deviceId: 'dev-a', online: true, remoteControlEnabled: true, appVersion: '0.1.190' });
    expect(noteRemoteResourcePeerVersion('dev-a', null)).toBe(false);
    expect(noteRemoteResourcePeerVersion('dev-a', '0.1.190')).toBe(false);
    expect(remoteResourceCollectionCooldown.remainingMs(scopeFor('dev-a'), 250_000)).toBe(
      1_000 + REMOTE_RESOURCE_COLLECTION_COOLDOWN_TTL_MS - 250_000,
    );
    expect(remoteResourceCollectionCooldown.remainingMs(scopeFor('dev-a'), 1_000 + REMOTE_RESOURCE_COLLECTION_COOLDOWN_TTL_MS)).toBe(0);

    expect(remoteResourceCollectionCooldown.recordMiss(scopeFor('dev-a'), miss, 400_000)).toBe(true);
    expect(remoteResourceCollectionCooldown.recordMiss(scopeFor('dev-b'), miss, 400_000)).toBe(true);
    cbs.presence?.({ deviceId: 'dev-a', online: true, remoteControlEnabled: false });
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-a'), 400_001)).toBe(false);
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-b'), 400_001)).toBe(true);

    expect(remoteResourceCollectionCooldown.recordMiss(scopeFor('dev-a'), miss, 401_000)).toBe(true);
    cbs.accessRevoked?.({ deviceId: 'dev-a' });
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-a'), 401_001)).toBe(false);
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-b'), 401_001)).toBe(true);

    expect(remoteResourceCollectionCooldown.recordMiss(scopeFor('dev-a'), miss, 402_000)).toBe(true);
    cbs.presence?.({ deviceId: 'dev-a', online: true, remoteControlEnabled: true });
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-a'), 402_001)).toBe(true);
    cbs.presence?.({ deviceId: 'dev-a', online: true, remoteControlEnabled: true, appVersion: '0.1.198' });
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-a'), 402_002)).toBe(false);
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-b'), 402_002)).toBe(true);

    expect(remoteResourceCollectionCooldown.recordMiss(scopeFor('dev-a'), miss, 403_000)).toBe(true);
    const reopensBeforeControl = onReopen.mock.calls.length;
    cbs.controlTarget?.({ deviceId: 'dev-a', enabled: true });
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-a'), 403_001)).toBe(false);
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-b'), 403_001)).toBe(true);
    expect(onReopen.mock.calls.length).toBe(reopensBeforeControl + 1);

    expect(remoteResourceCollectionCooldown.recordMiss(scopeFor('dev-a'), miss, 404_000)).toBe(true);
    cbs.ownership?.({ standby: false });
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-a'), 404_001)).toBe(false);
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-b'), 404_001)).toBe(false);
    expect(onOwnershipResume).toHaveBeenCalledTimes(1);

    off();
  });

  it('blocks late device-scoped misses after clearDevice without raising the global cleared floor for unrelated peers', () => {
    const cooldown = createRemoteResourceCollectionCooldown(REMOTE_RESOURCE_LIST_CHANNEL, { maxEntries: 2 });
    const miss = new Error("[NOT_FOUND] remote resource collection 'bot-groups' does not exist");
    const devA = { ownerScope: 'owner-1', deviceId: 'dev-a', collectionId: 'bot-groups', epoch: 1 };
    const devB = { ownerScope: 'owner-1', deviceId: 'dev-b', collectionId: 'bot-groups', epoch: 1 };
    const devC = { ownerScope: 'owner-1', deviceId: 'dev-c', collectionId: 'bot-groups', epoch: 1 };

    const sinceBeforeClear = cooldown.begin();
    cooldown.clearDevice('dev-a');
    expect(cooldown.recordMiss(devA, miss, 1_000, sinceBeforeClear)).toBe(false);
    expect(cooldown.recordMiss(devB, miss, 1_000, sinceBeforeClear)).toBe(true);
    expect(cooldown.active(devB, 1_001)).toBe(true);

    const sinceBeforeEviction = cooldown.begin();
    const devD = { ownerScope: 'owner-1', deviceId: 'dev-d', collectionId: 'bot-groups', epoch: 1 };
    cooldown.clearDevice('dev-a');
    cooldown.clearDevice('dev-b');
    cooldown.clearDevice('dev-c');
    expect(cooldown.recordMiss(devC, miss, 2_000, sinceBeforeEviction)).toBe(false);
    expect(cooldown.recordMiss(devD, miss, 2_000, sinceBeforeEviction)).toBe(true);
    expect(cooldown.active(devD, 2_001)).toBe(true);

    const sinceBeforeGlobalClear = cooldown.begin();
    cooldown.clear();
    expect(cooldown.recordMiss(devD, miss, 3_000, sinceBeforeGlobalClear)).toBe(false);

    expect(cooldown.recordMiss(devA, miss, 4_000)).toBe(true);
    cooldown.rebindDeviceEpoch('dev-a', 99, 100);
    expect(cooldown.active({ ...devA, epoch: 100 }, 4_001)).toBe(false);
    expect(cooldown.active(devA, 4_001)).toBe(false);
  });

  it('invalidates cooldown when an initially unknown appVersion first reports a non-empty version while keeping null-only churn cooled', () => {
    const cbs: {
      status: ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | null;
      presence: ((payload: { deviceId: string; online: boolean; remoteControlEnabled?: boolean; appVersion?: string | null }) => void) | null;
    } = { status: null, presence: null };
    const api = {
      onStatusChanged: vi.fn((cb) => { cbs.status = cb; return () => { cbs.status = null; }; }),
      onPresenceChanged: vi.fn((cb) => { cbs.presence = cb; return () => { cbs.presence = null; }; }),
    };
    const onReopen = vi.fn();
    const off = subscribeRemoteResourcePeerEvents(api, { onStatus: vi.fn(), onPeerReopen: onReopen });
    const ownerScope = 'owner-1';
    const miss = new Error("[NOT_FOUND] remote resource collection 'bot-groups' does not exist");
    const scopeFor = (deviceId: string) => ({
      ownerScope,
      deviceId,
      collectionId: 'bot-groups',
      epoch: getRemoteResourcePeerEpoch(deviceId),
    });

    expect(noteRemoteResourcePeerVersion('dev-null', null)).toBe(false);
    expect(remoteResourceCollectionCooldown.recordMiss(scopeFor('dev-null'), miss, 1_000)).toBe(true);
    cbs.status?.({ status: 'connecting' });
    cbs.status?.({ status: 'online' });
    expect(noteRemoteResourcePeerVersion('dev-null', null)).toBe(false);
    expect(noteRemoteResourcePeerVersion('dev-null', '')).toBe(false);
    cbs.presence?.({ deviceId: 'dev-null', online: true, remoteControlEnabled: true, appVersion: null });
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-null'), 2_000)).toBe(true);

    const epochBeforeReport = getRemoteResourcePeerEpoch('dev-null');
    cbs.presence?.({ deviceId: 'dev-null', online: true, remoteControlEnabled: true, appVersion: '0.1.199' });
    expect(getRemoteResourcePeerEpoch('dev-null')).toBeGreaterThan(epochBeforeReport);
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-null'), 2_001)).toBe(false);
    expect(onReopen).toHaveBeenCalledWith('dev-null');

    expect(remoteResourceCollectionCooldown.recordMiss(scopeFor('dev-null'), miss, 3_000)).toBe(true);
    expect(noteRemoteResourcePeerVersion('dev-null', null)).toBe(false);
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-null'), 3_001)).toBe(true);
    expect(noteRemoteResourcePeerVersion('dev-null', '0.1.199')).toBe(false);
    expect(remoteResourceCollectionCooldown.active(scopeFor('dev-null'), 3_002)).toBe(true);

    off();
  });
});
