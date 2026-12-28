import { describe, expect, it, vi } from 'vitest';
import {
  performSessionAgentSwitch,
  type AgentSwitchSessionRow,
  type MakerSessionAgentSwitchHandlerDeps,
} from '../../maker-ipc/sessionAgentSwitchHandler';

import type { ProviderGroupConfig, ProviderGroupCoolingInfo, ProviderGroupMember, ProviderGroupView } from '../../../shared/providerGroup';
import type { ProviderGroupBinding, ProviderGroupRef } from '../bindings.desktop';
import type { ProviderGroupDirectory, ResolvedMemberState } from '../directory';
import { ProviderGroupLocalCapacityError } from '../localCapacity';
import { createProviderGroupRouter } from '../router';
import { createProviderGroupGuestSwitch } from '../guestSwitch';
import {
  createProviderGroupService,
  PROVIDER_GROUP_ADOPT_TIMEOUT_MS,
  PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS,
  PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS,
  PROVIDER_GROUP_UNAVAILABLE_ERROR,
  type ProviderGroupRemoteGroups,
  type ProviderGroupServiceDeps,
  type ProviderGroupSessionRow,
} from '../service';

const MODEL = 'claude-opus-5-5';
const OWNER = 'mac-mini';
const ME = 'my-laptop';

function member(key: string, kind: ProviderGroupMember['kind'], agentDeviceId: string | null, providerId: string, label: string): ProviderGroupMember {
  return { key, kind, agentDeviceId, providerId, label, limit: 4, weight: 1, paused: false };
}

const OWNER_LOCAL = member('local', 'local', null, 'anthropic', 'Mac Mini');
const SELF = member(`device:${ME}:anthropic`, 'device', ME, 'anthropic', 'My Laptop');
const STUDIO = member('device:studio:anthropic-1a2b3c4d', 'device', 'studio', 'anthropic-1a2b3c4d', 'Studio');
const SHARED = member('share:s1:anthropic', 'share', 'share:s1', 'anthropic', 'Friend PC');

function harness(options: {
  row?: Partial<ProviderGroupSessionRow>;
  config?: ProviderGroupConfig | null | undefined;
  picks?: Array<
    | ProviderGroupMember
    | 'unavailable'
    | 'none'
    | Error
    | { kind: 'unavailable'; usageLimit: { resetAtMs: number | null } }
    | { kind: 'unavailable'; cooling: ProviderGroupCoolingInfo }
  >;
  view?: Partial<Record<string, ProviderGroupView['members'][number]['state']>>;
  live?: boolean;
} = {}) {
  const config: ProviderGroupConfig | null | undefined = 'config' in options
    ? options.config
    : { strategy: 'expiring', autoSwitch: true, members: [OWNER_LOCAL, SELF, STUDIO, SHARED] };
  const picks = [...(options.picks ?? [STUDIO])];
  const bindings = new Map<string, ProviderGroupBinding>();
  const released = new Map<string, ProviderGroupRef>();
  const probe = vi.fn(async (_agentDeviceId: string, _providerId: string): Promise<ResolvedMemberState> => 'offline');
  const directory: ProviderGroupDirectory = {
    resolveMembers: async () => [],
    listCandidates: async () => [],
    readDeviceCatalog: async () => [],
    probe,
    memberLabel: (m) => m.label ?? m.key,
    invalidate: vi.fn(),
  };
  const router = createProviderGroupRouter({
    directory,
    readGroup: () => null,
    listBindings: () => ({}),
    isTurnRunning: () => false,
    now: () => 1_000,
  });
  const remote = {
    readGroup: vi.fn<ProviderGroupRemoteGroups['readGroup']>(async () => config),
    readSnapshotGroup: vi.fn<NonNullable<ProviderGroupRemoteGroups['readSnapshotGroup']>>(async () => null),
    pick: vi.fn(async () => {
      const next = picks.shift() ?? 'unavailable';
      if (next instanceof Error) throw next;
      if (next === 'unavailable' || next === 'none') return { kind: next };
      if (next.kind === 'unavailable') return next;
      const { key, kind, agentDeviceId, providerId } = next;
      return { kind: 'member' as const, member: { key, kind, agentDeviceId, providerId }, label: next.label! };
    }),
    cool: vi.fn(async () => undefined),
    view: vi.fn(async (_ownerDeviceId: string, _providerId: string, model?: string): Promise<ProviderGroupView> => ({
      providerId: 'anthropic',
      config: config ?? null,
      ...(model ? { model } : {}),
      members: (config?.members ?? []).map((m) => ({
        key: m.key,
        kind: m.kind,
        label: m.label ?? m.key,
        state: options.view?.[m.key] ?? 'available',
        running: 0,
        limit: m.limit,
        weight: m.weight,
        paused: m.paused,
      })),
    })),
    invalidate: vi.fn(),
  } satisfies ProviderGroupRemoteGroups;
  const row: ProviderGroupSessionRow = {
    agentKind: 'claude-code',
    model: MODEL,
    providerId: 'anthropic',
    agentDeviceId: OWNER,
    remoteHostId: null,
    sdkSessionId: null,
    ...options.row,
  };
  const deps = {
    router,
    directory,
    readGroup: () => null,
    remote,
    localDeviceId: () => ME,
    readBinding: (id: string) => bindings.get(id) ?? null,
    writeBinding: vi.fn(async (id: string, binding: { providerId: string; memberKey: string; groupDeviceId?: string | null } | null) => {
      if (binding) bindings.set(id, { providerId: binding.providerId, memberKey: binding.memberKey, ...(binding.groupDeviceId ? { groupDeviceId: binding.groupDeviceId } : {}), at: 1 });
      else bindings.delete(id);
    }),
    isReleased: (id: string, group: ProviderGroupRef) => {
      const entry = released.get(id);
      return entry?.providerId === group.providerId && (entry.groupDeviceId ?? null) === (group.groupDeviceId ?? null);
    },
    markReleased: vi.fn(async (id: string, group: ProviderGroupRef) => {
      released.set(id, group);
    }),
    readSessionRow: vi.fn<ProviderGroupServiceDeps['readSessionRow']>(async () => row),
    resolveImplicitProvider: vi.fn<ProviderGroupServiceDeps['resolveImplicitProvider']>(async () => 'anthropic'),
    persistRoute: vi.fn(async (_id: string, route: { agentDeviceId: string | null; providerId: string | null }) => {
      row.agentDeviceId = route.agentDeviceId;
      row.providerId = route.providerId;
    }),
    hasAssistantHistory: vi.fn(async () => false),
    isFailoverEligible: vi.fn(async () => true),
    leaseRecovery: vi.fn((): object | null => ({})),
    isLeaseCurrent: vi.fn(() => true),
    rearmContinue: vi.fn((): number | null => 7),
    cancelContinue: vi.fn(),
    switchAgentLocation: vi.fn(async (_id: string, route: { agentDeviceId: string | null; providerId: string | null }) => {
      row.agentDeviceId = route.agentDeviceId;
      row.providerId = route.providerId;
    }),
    isTurnRunning: vi.fn(() => false),
    hasLiveSession: vi.fn(() => options.live ?? true),
    continueSession: vi.fn(async () => 'resumed' as const),
    fallback: vi.fn(),
    readResetAt: vi.fn((): number | null => 5_000),
    now: () => 1_000,
    sleep: vi.fn(async (_ms: number) => {}),
    log: { info: vi.fn(), warn: vi.fn() },
  } satisfies ProviderGroupServiceDeps;
  return { service: createProviderGroupService(deps), deps, remote, row, bindings, released, probe, config };
}

async function flush() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

const START = { sessionId: 's1', agentKind: 'claude-code' as const, model: MODEL };

describe('assigning through a group on another computer', () => {
  it('assigns an implicit remote source using the target default, not the local default', async () => {
    const providerId = 'remote-subscription';
    const h = harness({ row: { providerId: null }, config: {
      strategy: 'expiring', autoSwitch: true, members: [{ ...OWNER_LOCAL, providerId }, STUDIO],
    } });
    h.deps.resolveImplicitProvider.mockImplementation(async (_agent, _model, device) => device === OWNER ? providerId : 'local-subscription');
    const context = await h.service.assignBeforeStart(START);
    expect(context?.route).toEqual({ agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId });
    expect(h.bindings.get('s1')).toMatchObject({ providerId, groupDeviceId: OWNER });
    expect(h.remote.pick).toHaveBeenCalledWith(OWNER, expect.objectContaining({ providerId }));
  });

  it('adopts an already running implicit source and switches after a limit', async () => {
    const h = harness({ row: { providerId: null, sdkSessionId: 'native-1' } });
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    expect(h.row).toMatchObject({ agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId });
    expect(h.bindings.get('s1')).toMatchObject({ groupDeviceId: OWNER, memberKey: STUDIO.key });
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'disabled', 'unavailable', 'released', 'all-limited'] as const)(
    'hands an implicit route back without moving it when %s', async (state) => {
      const h = harness({ row: { providerId: null, sdkSessionId: 'native-1' },
        ...(state === 'unavailable' ? { config: undefined } : {}),
        ...(state === 'all-limited' ? { picks: ['unavailable' as const] } : {}) });
      if (state === 'unknown') h.deps.resolveImplicitProvider.mockResolvedValue(null);
      if (state === 'disabled') h.config!.autoSwitch = false;
      if (state === 'released') h.released.set('s1', { providerId: 'anthropic', groupDeviceId: OWNER });
      await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
      expect(h.row).toMatchObject({ agentDeviceId: OWNER, providerId: null });
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
      expect(h.deps.continueSession).not.toHaveBeenCalled();
      expect(h.deps.fallback).toHaveBeenCalledOnce();
      if (state === 'unknown' || state === 'released') expect(h.bindings.size).toBe(0);
    },
  );

  it('does not adopt a late implicit route after the user takes over', async () => {
    const h = harness({ row: { providerId: null, sdkSessionId: 'native-1' } });
    let resolve!: (provider: string) => void;
    h.deps.resolveImplicitProvider.mockReturnValue(new Promise(r => { resolve = r; }));
    const pending = h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    await flush();
    h.deps.isLeaseCurrent.mockReturnValue(false);
    resolve('anthropic');
    await pending;
    expect(h.bindings.size).toBe(0);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
  });

  it('does not bind after the implicit route lookup exceeded the adoption deadline', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ row: { providerId: null, sdkSessionId: 'native-1' } });
      let resolve!: (provider: string) => void;
      h.deps.resolveImplicitProvider.mockReturnValue(new Promise(r => { resolve = r; }));
      const pending = h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_ADOPT_TIMEOUT_MS);
      await pending;
      resolve('anthropic');
      await flush();
      expect(h.bindings.size).toBe(0);
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('preserves an existing binding when the implicit target route cannot be resolved', async () => {
    const h = harness({ row: { providerId: null, sdkSessionId: 'native-1' } });
    const binding = { providerId: 'anthropic', memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER, at: 1 };
    h.bindings.set('s1', binding);
    h.deps.resolveImplicitProvider.mockResolvedValue(null);
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    expect(h.bindings.get('s1')).toEqual(binding);
    expect(h.released.size).toBe(0);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
  });

  it('releases a deleted group even when its implicit provider cannot be resolved', async () => {
    const h = harness({ row: { providerId: null, sdkSessionId: 'native-1' } });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER, at: 1 });
    h.remote.readGroup.mockResolvedValue(null);
    h.deps.resolveImplicitProvider.mockResolvedValue(null);
    expect(await h.service.assignBeforeStart(START)).toBeNull();
    expect(h.bindings.size).toBe(0);
    expect(h.released.get('s1')).toEqual({ providerId: 'anthropic', groupDeviceId: OWNER });

    h.remote.readGroup.mockResolvedValue(h.config!);
    h.deps.resolveImplicitProvider.mockResolvedValue('anthropic');
    expect(await h.service.assignBeforeStart(START)).toBeNull();
    expect(h.bindings.size).toBe(0);
    expect(h.remote.pick).not.toHaveBeenCalled();
  });

  it('asks the group computer and connects straight to the chosen computer', async () => {
    const h = harness();
    const context = await h.service.assignBeforeStart(START);
    expect(h.remote.pick).toHaveBeenCalledWith(OWNER, expect.objectContaining({ sessionId: 's1', providerId: 'anthropic', exclude: [] }));
    expect(h.remote.pick).toHaveBeenCalledWith(OWNER, expect.objectContaining({ allowOffline: true }));
    expect(h.remote.readGroup).toHaveBeenCalledWith(OWNER, 'anthropic', { allowSnapshot: true });
    expect(context).toMatchObject({
      groupDeviceId: OWNER,
      overrideRoute: true,
      route: { agentDeviceId: 'studio', providerId: 'anthropic-1a2b3c4d' },
    });
    expect(h.deps.persistRoute).toHaveBeenCalledWith('s1', { agentDeviceId: 'studio', providerId: 'anthropic-1a2b3c4d' });
    expect(h.bindings.get('s1')).toMatchObject({ providerId: 'anthropic', memberKey: STUDIO.key, groupDeviceId: OWNER });
  });

  it('maps the group computer itself, this computer and shares to the right place', async () => {
    const cases: Array<[ProviderGroupMember, { agentDeviceId: string | null; providerId: string }]> = [
      [OWNER_LOCAL, { agentDeviceId: OWNER, providerId: 'anthropic' }],
      [SELF, { agentDeviceId: null, providerId: 'anthropic' }],
      [SHARED, { agentDeviceId: 'share:s1', providerId: 'anthropic' }],
    ];
    for (const [picked, route] of cases) {
      const h = harness({ picks: [picked] });
      const context = await h.service.assignBeforeStart(START);
      expect(context?.route).toEqual(route);
    }
  });

  it('runs straight on the group computer when it cannot answer or has no group', async () => {
    for (const options of [{ config: undefined }, { config: null }, { picks: ['none' as const] }, { picks: [new Error('link down')] }]) {
      const h = harness(options);
      expect(await h.service.assignBeforeStart(START)).toBeNull();
      expect(h.deps.persistRoute).not.toHaveBeenCalled();
      expect(h.bindings.size).toBe(0);
    }
  });

  it('reports a clear error when no computer in the group can take the task', async () => {
    const h = harness({ picks: ['unavailable'] });
    await expect(h.service.assignBeforeStart(START)).rejects.toThrow(PROVIDER_GROUP_UNAVAILABLE_ERROR);
  });

  it('preserves the quota error before starting an agent', async () => {
    const h = harness({ picks: [{ kind: 'unavailable', usageLimit: { resetAtMs: 5_000_000 } }] });
    await expect(h.service.assignBeforeStart(START)).rejects.toMatchObject({
      message: expect.stringContaining('REMOTE_AGENT_GROUP_USAGE_LIMIT'), limit: { resetAtMs: 5_000_000 },
    });
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
  });

  it.each(['available', 'cooling', 'offline'])('rechecks a cooling group once before first dispatch (%s)', async state => {
    const blocked = { kind: 'unavailable' as const, cooling: { model: MODEL, resetAtMs: 1_900_000_000_000 } };
    const h = harness({ picks: [blocked, state === 'available' ? SHARED : state === 'offline' ? new Error('offline') : blocked] });
    const start = h.service.assignBeforeStart(START);
    if (state === 'available') {
      expect(await start).toMatchObject({ member: SHARED });
      expect(h.deps.persistRoute).toHaveBeenCalledTimes(1);
    } else {
      await expect(start).rejects.toMatchObject({ cooling: blocked.cooling });
      expect(h.deps.persistRoute).not.toHaveBeenCalled();
    }
    expect(h.remote.pick).toHaveBeenCalledTimes(2);
  });

  it('retries from the supplied start row before the new task is persisted', async () => {
    const cooling = { model: MODEL, resetAtMs: 1_900_000_000_000 };
    const h = harness({ picks: [{ kind: 'unavailable', cooling }, SHARED] });
    h.deps.readSessionRow.mockResolvedValue(null);
    const context = await h.service.assignBeforeStart({ ...START, startRow: { ...h.row } });
    expect(context).toMatchObject({ member: SHARED, overrideRoute: true });
    expect(h.remote.pick).toHaveBeenCalledTimes(2);
    expect(h.deps.persistRoute).toHaveBeenCalledTimes(1);
  });

  it.each(['removed', 'moved'])('does not fall back to the start row after the task is %s', async change => {
    const cooling = { model: MODEL, resetAtMs: 1_900_000_000_000 };
    const h = harness({ picks: [{ kind: 'unavailable', cooling }, SHARED] });
    h.deps.readSessionRow.mockResolvedValueOnce(change === 'removed' ? h.row : null)
      .mockResolvedValueOnce(change === 'removed' ? null : { ...h.row, agentDeviceId: 'other' });
    await expect(h.service.assignBeforeStart({ ...START, startRow: { ...h.row } })).rejects.toMatchObject({ cooling });
    expect(h.remote.pick).toHaveBeenCalledTimes(1);
    expect(h.deps.writeBinding).not.toHaveBeenCalled();
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
  });

  it('abandons the pending group retry when the user changes computers', async () => {
    const cooling = { model: MODEL, resetAtMs: 1_900_000_000_000 };
    const h = harness({ picks: [{ kind: 'unavailable', cooling }, SHARED] });
    vi.mocked(h.deps.sleep!).mockImplementationOnce(async () => { h.row.agentDeviceId = 'other'; });
    await expect(h.service.assignBeforeStart(START)).rejects.toMatchObject({ cooling });
    expect(h.remote.pick).toHaveBeenCalledTimes(1);
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
  });

  it('preserves the cooling model and recovery time before starting an agent', async () => {
    const cooling = { model: 'claude-fable-5-2', resetAtMs: 1_900_000_000_000 };
    const h = harness({ picks: [{ kind: 'unavailable', cooling }] });
    await expect(h.service.assignBeforeStart(START)).rejects.toMatchObject({
      message: expect.stringMatching(/\[REMOTE_AGENT_GROUP_COOLING\][\s\S]*model=claude-fable-5-2[\s\S]*resetAtMs=1900000000000/),
      cooling,
    });
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
  });

  it('takes in a task that already ran on the group computer without moving it, and leaves shares alone', async () => {
    const ran = harness({ row: { sdkSessionId: 'native-1' } });
    expect(await ran.service.assignBeforeStart(START)).toBeNull();
    expect(ran.remote.pick).not.toHaveBeenCalled();
    expect(ran.deps.persistRoute).not.toHaveBeenCalled();
    expect(ran.bindings.get('s1')).toMatchObject({ providerId: 'anthropic', memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER });

    const switchedIn = harness();
    switchedIn.deps.hasAssistantHistory.mockResolvedValue(true);
    expect(await switchedIn.service.assignBeforeStart(START)).toBeNull();
    expect(switchedIn.remote.pick).not.toHaveBeenCalled();
    expect(switchedIn.bindings.get('s1')).toMatchObject({ memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER });

    for (const row of [{ agentDeviceId: 'share:s9' }]) {
      const h = harness({ row });
      expect(await h.service.assignBeforeStart(START)).toBeNull();
      expect(h.remote.pick).not.toHaveBeenCalled();
      expect(h.bindings.size).toBe(0);
    }
  });

  it('leaves an old task alone when the computer has no group, cannot answer, or the task was released from it', async () => {
    for (const options of [{ config: null }, { config: undefined }]) {
      const h = harness({ ...options, row: { sdkSessionId: 'native-1' } });
      expect(await h.service.assignBeforeStart(START)).toBeNull();
      expect(h.bindings.size).toBe(0);
    }
    const released = harness({ row: { sdkSessionId: 'native-1' } });
    released.released.set('s1', { providerId: 'anthropic', groupDeviceId: OWNER });
    expect(await released.service.assignBeforeStart(START)).toBeNull();
    expect(released.bindings.size).toBe(0);
    expect(released.remote.readGroup).not.toHaveBeenCalled();
    const otherGroup = harness({ row: { sdkSessionId: 'native-1' } });
    otherGroup.released.set('s1', { providerId: 'anthropic', groupDeviceId: null });
    await otherGroup.service.assignBeforeStart(START);
    expect(otherGroup.bindings.get('s1')).toMatchObject({ groupDeviceId: OWNER });
  });

  it('starts as usual without waiting when the group computer does not answer in time for an old task', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ row: { sdkSessionId: 'native-1' } });
      h.remote.readGroup.mockImplementation(() => new Promise(() => undefined));
      const done = vi.fn();
      void h.service.assignBeforeStart(START).then(done);
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_ADOPT_TIMEOUT_MS);
      expect(done).toHaveBeenCalledWith(null);
      expect(h.bindings.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares one startup adoption deadline between the implicit directory and group reads', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ row: { providerId: null, sdkSessionId: 'native-1' }, live: false });
      h.deps.now = () => Date.now();
      h.deps.resolveImplicitProvider.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve('anthropic'), 2_000)));
      let finishGroup!: (config: ProviderGroupConfig) => void;
      h.remote.readGroup.mockImplementation(() => new Promise(resolve => { finishGroup = resolve; }));
      const done = vi.fn();
      void h.service.assignBeforeStart(START).then(done);
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_ADOPT_TIMEOUT_MS - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledWith(expect.objectContaining({ pendingGroupAdoption: true }));
      finishGroup(h.config!);
      await flush();
      expect(h.bindings.size).toBe(0);
      expect(h.deps.persistRoute).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('keeps the binding while the group computer is unreachable and drops it once the group is gone', async () => {
    const unreachable = harness({ config: undefined, row: { agentDeviceId: 'studio', providerId: STUDIO.providerId } });
    unreachable.bindings.set('s1', { providerId: 'anthropic', memberKey: STUDIO.key, groupDeviceId: OWNER, at: 1 });
    expect(await unreachable.service.assignBeforeStart(START)).toBeNull();
    expect(unreachable.bindings.has('s1')).toBe(true);

    const gone = harness({ config: null, row: { agentDeviceId: 'studio', providerId: STUDIO.providerId } });
    gone.bindings.set('s1', { providerId: 'anthropic', memberKey: STUDIO.key, groupDeviceId: OWNER, at: 1 });
    gone.remote.readSnapshotGroup.mockResolvedValueOnce(harness().config!);
    expect(await gone.service.assignBeforeStart(START)).toBeNull();
    expect(gone.bindings.has('s1')).toBe(false);
    expect(gone.remote.readSnapshotGroup).not.toHaveBeenCalled();
  });

  it('uses a still-valid prepared config for a never-run bound task after the owner directory is unavailable', async () => {
    const h = harness({ live: false });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER, at: 1 });
    h.remote.readGroup.mockResolvedValue(undefined);
    h.remote.readSnapshotGroup.mockResolvedValueOnce(h.config!);
    const context = await h.service.assignBeforeStart(START);
    expect(context).toMatchObject({ member: { key: OWNER_LOCAL.key }, offlineRouting: true, config: h.config });
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: OWNER_LOCAL.key });
    const next = await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'));
    expect(next?.route).toEqual({ agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId });
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: STUDIO.key });
    expect(h.remote.pick).toHaveBeenLastCalledWith(OWNER, expect.objectContaining({ allowOffline: true }));
  });

  it('keeps a never-run binding when an older snapshot cannot prove the live-picked member was removed', async () => {
    const older = { strategy: 'expiring' as const, autoSwitch: true,
      members: [OWNER_LOCAL, SELF, SHARED] };
    const h = harness({ live: false });
    expect(await h.service.assignBeforeStart(START)).toMatchObject({ member: { key: STUDIO.key },
      route: { agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId } });
    h.remote.readGroup.mockResolvedValue(undefined);
    h.remote.readSnapshotGroup.mockResolvedValueOnce(older);

    const context = await h.service.assignBeforeStart(START);

    expect(h.bindings.get('s1')).toMatchObject({ providerId: 'anthropic',
      memberKey: STUDIO.key, groupDeviceId: OWNER });
    expect(h.deps.markReleased).not.toHaveBeenCalled();
    expect(context).toMatchObject({ groupProviderId: 'anthropic', groupDeviceId: OWNER,
      pendingGroupAdoption: true, member: { key: STUDIO.key },
      route: { agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId } });
    expect(context?.offlineRouting).toBeUndefined();
  });

  it('still treats a fresh null or live member removal as authoritative', async () => {
    const older = { strategy: 'expiring' as const, autoSwitch: true,
      members: [OWNER_LOCAL, SELF, SHARED] };
    const row = { agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId };
    const gone = harness({ config: null, live: false, row });
    gone.bindings.set('s1', { providerId: 'anthropic', memberKey: STUDIO.key, groupDeviceId: OWNER, at: 1 });
    expect(await gone.service.assignBeforeStart(START)).toBeNull();
    expect(gone.bindings.has('s1')).toBe(false);
    expect(gone.deps.markReleased).toHaveBeenCalled();

    const removed = harness({ config: older, live: false, row });
    removed.bindings.set('s1', { providerId: 'anthropic', memberKey: STUDIO.key, groupDeviceId: OWNER, at: 1 });
    expect(await removed.service.assignBeforeStart(START)).toBeNull();
    expect(removed.bindings.has('s1')).toBe(false);
    expect(removed.deps.markReleased).toHaveBeenCalled();
  });

  it('does not use a prepared config for an already-run task', async () => {
    const h = harness({ row: { sdkSessionId: 'native-1' }, live: false });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER, at: 1 });
    h.remote.readGroup.mockResolvedValue(undefined);
    h.remote.readSnapshotGroup.mockResolvedValueOnce(h.config!);
    const context = await h.service.assignBeforeStart(START);
    expect(context).toMatchObject({ pendingGroupAdoption: true });
    expect(context?.offlineRouting).toBeUndefined();
    expect(h.remote.readSnapshotGroup).not.toHaveBeenCalled();
    expect(await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'))).toBeNull();
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: OWNER_LOCAL.key });
    expect(h.remote.pick).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'local Codex', route: { agentDeviceId: null, providerId: 'openai' },
      agentKind: 'codex' as const, model: 'gpt-fixture', expectedMember: null },
    { name: 'another group member', route: { agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId },
      agentKind: 'claude-code' as const, model: MODEL, expectedMember: STUDIO.key },
  ])('keeps the user-selected $name route when the old group cannot be read', async ({ route, agentKind, model, expectedMember }) => {
    const h = harness({ live: false, row: { ...route, agentKind, model } });
    h.deps.hasAssistantHistory.mockResolvedValue(true);
    const binding = { providerId: 'anthropic', memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER, at: 1 };
    h.bindings.set('s1', binding);
    h.remote.readGroup.mockResolvedValue(undefined);

    expect(await h.service.assignBeforeStart({ ...START, agentKind, model })).toBeNull();
    expect(h.row).toMatchObject(route);
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
    expect(h.remote.pick).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')).toEqual(binding);
    expect(h.deps.markReleased).not.toHaveBeenCalled();

    h.remote.readGroup.mockResolvedValue(h.config);
    const restored = await h.service.assignBeforeStart({ ...START, agentKind, model });
    if (expectedMember) {
      expect(restored?.route).toEqual(route);
      expect(h.bindings.get('s1')?.memberKey).toBe(expectedMember);
    } else {
      expect(restored).toBeNull();
      expect(h.bindings.has('s1')).toBe(false);
    }
  });

  it('does not bind or route when the verified config is refused at admission', async () => {
    const h = harness();
    h.remote.readGroup.mockResolvedValueOnce(h.config!);
    h.remote.pick.mockRejectedValueOnce(new Error('[ACCESS_REVOKED] provider removed'));
    expect(await h.service.assignBeforeStart(START)).toBeNull();
    expect(h.bindings.size).toBe(0);
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
  });

  it('does not fall through to the group owner when local routing capacity is full', async () => {
    const h = harness({ config: { strategy: 'expiring', autoSwitch: true, members: [STUDIO] } });
    h.remote.pick.mockRejectedValueOnce(new ProviderGroupLocalCapacityError());
    await expect(h.service.assignBeforeStart(START)).rejects.toThrow('Group routing capacity is temporarily exhausted');
    expect(h.bindings.size).toBe(0);
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
    expect(h.row.agentDeviceId).toBe(OWNER);
  });

  it('does not replace a task route with the owner when local capacity blocks a group move', async () => {
    const h = harness({ config: { strategy: 'expiring', autoSwitch: true, members: [STUDIO] } });
    h.remote.pick.mockRejectedValueOnce(new ProviderGroupLocalCapacityError());
    await expect(h.service.resolveSwitchTarget('s1', {
      agentKind: 'claude-code', model: MODEL, providerId: 'anthropic', agentDeviceId: OWNER,
      current: { agentDeviceId: 'elsewhere', providerId: 'anthropic' },
    })).rejects.toThrow('Group routing capacity is temporarily exhausted');
    expect(h.bindings.size).toBe(0);
  });

  it('binds a prepared executor when the directory is unavailable but its verified config is still valid', async () => {
    const h = harness();
    h.remote.readGroup.mockImplementation(async (_owner, _provider, options) =>
      options?.allowSnapshot ? h.config! : undefined);
    const context = await h.service.assignBeforeStart(START);
    expect(context?.route).toEqual({ agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId });
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: STUDIO.key, groupDeviceId: OWNER });
    expect(h.deps.persistRoute).toHaveBeenCalledWith('s1', {
      agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId,
    });
    expect(h.remote.pick).toHaveBeenCalledWith(OWNER, expect.objectContaining({ allowOffline: true }));
  });

  it('uses the acknowledged config when the owner directory hangs instead of throwing', async () => {
    const h = harness();
    h.remote.readGroup.mockImplementationOnce(() => new Promise<ProviderGroupConfig | null | undefined>(() => {}));
    h.remote.readSnapshotGroup.mockResolvedValueOnce(h.config!);
    vi.useFakeTimers();
    try {
      const pending = h.service.assignBeforeStart(START);
      const raced = Promise.race([
        pending.then(context => context ?? 'missing'),
        new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 5_000)),
      ]);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await raced;
      expect(result).not.toBe('timeout');
      expect(result).toMatchObject({
        route: { agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId },
      });
      expect(h.remote.readSnapshotGroup).toHaveBeenCalledWith(OWNER, 'anthropic');
    } finally {
      vi.useRealTimers();
    }
  });

  it('tries the next computer when the chosen one does not start', async () => {
    const h = harness({ picks: [STUDIO, SHARED] });
    const context = await h.service.assignBeforeStart(START);
    const next = await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'));
    expect(h.remote.pick).toHaveBeenLastCalledWith(OWNER, expect.objectContaining({ exclude: [STUDIO.key] }));
    expect(h.remote.pick).toHaveBeenLastCalledWith(OWNER, expect.objectContaining({ allowOffline: true }));
    expect(h.remote.cool).not.toHaveBeenCalled();
    expect(next?.route).toEqual({ agentDeviceId: 'share:s1', providerId: 'anthropic' });
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: SHARED.key, groupDeviceId: OWNER });
  });

  it('keeps the last known group config for offline start failover after the owner catalog is unavailable', async () => {
    const h = harness({ picks: [STUDIO, SELF, SHARED] });
    const context = await h.service.assignBeforeStart(START);
    const first = await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'));
    expect(first?.member.key).toBe(SELF.key);
    h.remote.readGroup.mockResolvedValue(undefined);
    const second = await h.service.nextAfterStartFailure(first!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'));
    expect(second?.member.key).toBe(SHARED.key);
  });

  it('drops the binding when the group is deleted before the agent starts', async () => {
    const h = harness({ picks: [STUDIO] });
    const context = await h.service.assignBeforeStart(START);
    expect(h.bindings.size).toBe(1);
    h.remote.readGroup.mockResolvedValue(null);
    expect(await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'))).toBeNull();
    expect(h.bindings.size).toBe(0);
  });
});

describe('shared account recovery within a group on another computer', () => {
  function sharedTask() {
    const h = harness({ row: { agentDeviceId: SHARED.agentDeviceId, providerId: SHARED.providerId, sdkSessionId: 'native-1' },
      picks: [STUDIO], live: false });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: SHARED.key, groupDeviceId: OWNER, at: 1 });
    const guestSwitch = createProviderGroupGuestSwitch();
    const service = createProviderGroupService({ ...h.deps, guestSwitch });
    return { ...h, service, guestSwitch };
  }

  it('accepts the sharer’s replacement before excluding the whole computer on an existing turn', async () => {
    const h = sharedTask();
    h.guestSwitch.offer('s1', 'replacement-offer');
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    expect(h.remote.cool).not.toHaveBeenCalled();
    expect(h.remote.pick).not.toHaveBeenCalled();
    expect(h.guestSwitch.takeForOpen('s1')).toBe('replacement-offer');
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith('s1', expect.objectContaining({
      agentDeviceId: SHARED.agentDeviceId, providerId: SHARED.providerId, model: MODEL,
    }), expect.objectContaining({ relocate: true }));
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: SHARED.key, groupDeviceId: OWNER });
  });

  it('leaves a shared replacement for the history transfer when reopening an old session', async () => {
    const h = sharedTask();
    const start = await h.service.assignBeforeStart(START);
    h.guestSwitch.offer('s1', 'replacement-offer');
    expect(await h.service.nextAfterStartFailure(start!, new Error('usage_limit_reached'), { resuming: true })).toBeNull();
    const recovery = await h.service.prepareGuestStartSwitch('s1', { offerOnly: true });
    expect(recovery?.isCurrent()).toBe(true);
    recovery?.dispose();
    expect(h.remote.cool).not.toHaveBeenCalled();
    expect(h.remote.pick).not.toHaveBeenCalled();
  });

  it('tries another computer if the sharer offers no replacement', async () => {
    const h = sharedTask();
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    expect(h.remote.pick).toHaveBeenCalledWith(OWNER, expect.objectContaining({ exclude: [SHARED.key] }));
    expect(h.bindings.get('s1')?.memberKey).toBe(STUDIO.key);
  });

  it.each(['disabled', 'paused', 'removed', 'unreachable'])('does not reopen a shared task when its group is %s', async reason => {
    const h = sharedTask();
    if (reason === 'disabled') h.config!.autoSwitch = false;
    if (reason === 'paused') h.config!.members = [{ ...SHARED, paused: true }];
    if (reason === 'removed') h.config!.members = [STUDIO];
    if (reason === 'unreachable') h.remote.readGroup.mockResolvedValue(undefined);
    h.guestSwitch.offer('s1', 'replacement-offer');
    expect(await h.service.prepareGuestStartSwitch('s1', { offerOnly: true })).toBeNull();
    expect(h.guestSwitch.takeForOpen('s1')).toBeUndefined();
  });

  it('uses a shared replacement once on a new start and then falls back to another computer', async () => {
    const h = harness({ picks: [SHARED, STUDIO] });
    const guestSwitch = createProviderGroupGuestSwitch();
    const service = createProviderGroupService({ ...h.deps, guestSwitch });
    const start = await service.assignBeforeStart(START);
    guestSwitch.offer('s1', 'replacement-offer');
    const retry = await service.nextAfterStartFailure(start!, new Error('usage_limit_reached'), { resuming: false });
    expect(retry?.member.key).toBe(SHARED.key);
    expect(guestSwitch.takeForOpen('s1')).toBe('replacement-offer');
    expect(h.remote.cool).not.toHaveBeenCalled();
    const next = await service.nextAfterStartFailure(retry!, new Error('usage_limit_reached'), { resuming: false });
    expect(next?.member.key).toBe(STUDIO.key);
    expect(guestSwitch.takeForOpen('s1')).toBeUndefined();
  });

  it.each(['disabled', 'paused', 'ineligible', 'cancelled'])('does not take a replacement when %s', async reason => {
    const h = sharedTask();
    if (reason === 'disabled') h.config!.autoSwitch = false;
    if (reason === 'paused') h.config!.members = [{ ...SHARED, paused: true }, STUDIO];
    if (reason === 'ineligible') h.deps.isFailoverEligible.mockResolvedValue(false);
    h.guestSwitch.offer('s1', 'replacement-offer');
    if (reason === 'cancelled') h.service.noteUserAction('s1');
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    expect(h.guestSwitch.takeForOpen('s1')).toBeUndefined();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalledWith('s1',
      expect.objectContaining({ agentDeviceId: SHARED.agentDeviceId }), expect.anything());
  });
});

describe('switching computers within a group on another computer', () => {
  function bound(options: Parameters<typeof harness>[0] = {}) {
    const h = harness({ row: { agentDeviceId: 'studio', providerId: STUDIO.providerId, sdkSessionId: 'native-1' }, ...options });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: STUDIO.key, groupDeviceId: OWNER, at: 1 });
    return h;
  }

  it('reports the usage limit to the group computer, moves the task and continues with names', async () => {
    const h = bound({ picks: [OWNER_LOCAL] });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    await flush();
    expect(h.remote.cool).toHaveBeenCalledWith(OWNER, { providerId: 'anthropic', memberKey: STUDIO.key, cause: 'usage-limit', resetAt: 5_000, model: MODEL });
    expect(h.remote.pick).toHaveBeenCalledWith(OWNER, expect.objectContaining({ exclude: expect.arrayContaining([STUDIO.key]) }));
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith('s1', expect.objectContaining({ agentDeviceId: OWNER, providerId: 'anthropic' }), expect.anything());
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 7, expect.objectContaining({
      agentSwitch: { from: 'Studio', to: 'Mac Mini', cause: 'usage-limit' },
    }));
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: 'local', groupDeviceId: OWNER });
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('reports the affected model to the group computer on overload, while keeping auth cooldowns account-wide', async () => {
    const overload = bound({ picks: [OWNER_LOCAL] });
    overload.service.onTurnError('s1', { reason: 'upstream-overload', codexErrorInfo: 'serverOverloaded' }, 3);
    await flush();
    expect(overload.remote.cool).toHaveBeenCalledWith(OWNER, {
      providerId: 'anthropic',
      memberKey: STUDIO.key,
      cause: 'overload',
      resetAt: 5_000,
      model: MODEL,
    });

    const auth = bound({ picks: [OWNER_LOCAL] });
    auth.service.onTurnError('s1', { sdkError: 'authentication_failed' }, 4);
    await flush();
    expect(auth.remote.cool).toHaveBeenCalledWith(OWNER, {
      providerId: 'anthropic',
      memberKey: STUDIO.key,
      cause: 'auth',
      resetAt: 5_000,
    });
  });

  it('tells the model list which group the task is in only while it runs on the bound computer', async () => {
    const h = bound();
    expect(await h.service.sessionGroup('s1')).toEqual({ groupDeviceId: OWNER, providerId: 'anthropic' });
    h.row.agentDeviceId = 'elsewhere';
    expect(await h.service.sessionGroup('s1')).toBeNull();
    h.row.agentDeviceId = null;
    h.row.providerId = 'anthropic';
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: SELF.key, groupDeviceId: OWNER, at: 1 });
    expect(await h.service.sessionGroup('s1')).toEqual({ groupDeviceId: OWNER, providerId: 'anthropic' });
    expect(await h.service.sessionGroup('no-binding')).toBeNull();
    expect(h.remote.readGroup).not.toHaveBeenCalled();
  });

  it('still switches when the task was just moved to another computer in the group', async () => {
    const h = bound({ row: { agentDeviceId: OWNER, providerId: 'anthropic', sdkSessionId: 'native-2' }, picks: [STUDIO] });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    await flush();
    expect(h.remote.cool).toHaveBeenCalledWith(OWNER, expect.objectContaining({ memberKey: 'local', cause: 'usage-limit' }));
    expect(h.remote.pick).toHaveBeenCalledWith(OWNER, expect.objectContaining({ exclude: expect.arrayContaining(['local']) }));
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith('s1', expect.objectContaining({ agentDeviceId: 'studio' }), expect.anything());
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: STUDIO.key, groupDeviceId: OWNER });
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('only avoids an unreachable computer itself instead of cooling it for the whole group', async () => {
    const h = bound({ picks: [SELF] });
    await h.service.onTurnError('s1', { message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] gone' }, 3);
    expect(h.probe).toHaveBeenCalledWith('studio', STUDIO.providerId);
    expect(h.deps.sleep).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(h.remote.cool).not.toHaveBeenCalled();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith('s1', expect.objectContaining({ agentDeviceId: null, providerId: 'anthropic' }), expect.anything());
  });

  it('continues on the same computer when it comes back, without asking the group computer for another', async () => {
    const h = bound({ picks: [SELF] });
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    await h.service.onTurnError('s1', { message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] gone' }, 3);
    expect(h.remote.pick).not.toHaveBeenCalled();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: STUDIO.key, groupDeviceId: OWNER });
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 7, expect.objectContaining({
      agentReconnect: { computer: 'Studio' },
    }));
  });

  it('still waits for its own computer when the group computer cannot be read, but cannot switch', async () => {
    const back = bound({ config: undefined });
    back.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    await back.service.onTurnError('s1', { message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] gone' }, 3);
    expect(back.probe).toHaveBeenCalledWith('studio', STUDIO.providerId);
    expect(back.deps.continueSession).toHaveBeenCalledWith('s1', 7, expect.objectContaining({
      agentReconnect: { computer: '' },
    }));
    expect(back.deps.fallback).not.toHaveBeenCalled();
    expect(back.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(back.bindings.has('s1')).toBe(true);

    const gone = bound({ config: undefined });
    await gone.service.onTurnError('s1', { message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] gone' }, 3);
    expect(gone.deps.sleep).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(gone.deps.fallback).toHaveBeenCalledTimes(1);
    expect(gone.deps.switchAgentLocation).not.toHaveBeenCalled();
  });

  it('keeps the retry entry when the session closes while the task record is read (#5880)', async () => {
    const h = bound({ config: undefined });
    h.probe.mockResolvedValueOnce('offline').mockResolvedValueOnce('ok');
    h.deps.readSessionRow.mockImplementation(async () => {
      h.deps.leaseRecovery.mockReturnValue(null);
      return h.row;
    });
    await h.service.onTurnError('s1', { message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] gone' }, 3);
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 7, expect.objectContaining({
      agentReconnect: { computer: '' },
    }));
  });

  it('waits before sending for its own computer when the group computer cannot be read and the session must be reopened', async () => {
    const reopen = bound({ config: undefined });
    Object.assign(reopen.deps, { hasLiveSession: () => false });
    const progress = vi.fn();
    await reopen.service.beforeSend('s1', { progress });
    expect(reopen.probe).toHaveBeenCalledWith('studio', STUDIO.providerId);
    expect(progress).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(progress).not.toHaveBeenCalledWith('switching');
    expect(reopen.deps.switchAgentLocation).not.toHaveBeenCalled();

    const live = bound({ config: undefined });
    await live.service.beforeSend('s1');
    expect(live.probe).not.toHaveBeenCalled();
  });

  it('hands the error back when the group computer cannot be reached', async () => {
    const h = bound({ config: undefined });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    await flush();
    expect(h.deps.fallback).toHaveBeenCalled();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.bindings.has('s1')).toBe(true);
  });

  it('does not hang running-turn failover on a slow group read', async () => {
    const h = bound();
    h.remote.readGroup.mockImplementation(() => new Promise<ProviderGroupConfig | null | undefined>(() => {}));
    vi.useFakeTimers();
    try {
      const pending = h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
      let settled = false;
      const observed = pending.then(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_ADOPT_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      expect(settled).toBe(true);
      await observed;
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
      expect(h.deps.fallback).toHaveBeenCalled();
      expect(h.bindings.has('s1')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the task as soon as the group computer confirms the group was deleted', async () => {
    const failing = bound({ config: null });
    failing.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    await flush();
    expect(failing.bindings.has('s1')).toBe(false);
    expect(failing.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(failing.deps.fallback).toHaveBeenCalled();
    expect(failing.released.get('s1')).toEqual({ providerId: 'anthropic', groupDeviceId: OWNER });
    failing.remote.readGroup.mockResolvedValue({ strategy: 'expiring', autoSwitch: true, members: [OWNER_LOCAL, STUDIO] });
    Object.assign(failing.row, { agentDeviceId: OWNER, providerId: 'anthropic' });
    failing.service.onTurnError('s1', { sdkError: 'rate_limit' }, 4);
    await flush();
    expect(failing.bindings.has('s1')).toBe(false);
    expect(failing.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(failing.deps.fallback).toHaveBeenCalledTimes(2);

    const sending = bound({ config: null });
    await sending.service.beforeSend('s1');
    expect(sending.bindings.has('s1')).toBe(false);
    expect(sending.deps.switchAgentLocation).not.toHaveBeenCalled();
  });

  it('sends as usual without waiting when the group computer does not answer in time', async () => {
    vi.useFakeTimers();
    try {
      const h = bound();
      h.remote.readGroup.mockImplementation(() => new Promise(() => undefined));
      const done = vi.fn();
      void h.service.beforeSend('s1').then(done);
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_BEFORE_SEND_TIMEOUT_MS);
      expect(done).toHaveBeenCalled();
      expect(h.bindings.has('s1')).toBe(true);
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops following the group once the user moved the task elsewhere', async () => {
    const h = bound({ row: { agentDeviceId: 'elsewhere', providerId: 'openai', sdkSessionId: 'native-1' } });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    await flush();
    expect(h.bindings.has('s1')).toBe(false);
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalled();
    expect(h.released.has('s1')).toBe(false);
  });

  it('does not take a task back once its computer was removed from the group', async () => {
    const h = bound({ config: { strategy: 'expiring', autoSwitch: true, members: [OWNER_LOCAL, SELF] } });
    h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    await flush();
    expect(h.bindings.has('s1')).toBe(false);
    expect(h.released.get('s1')).toEqual({ providerId: 'anthropic', groupDeviceId: OWNER });
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
    expect(h.deps.fallback).toHaveBeenCalled();
  });

  it('moves the task before sending when the group computer says its computer is offline', async () => {
    const h = bound({ view: { [STUDIO.key]: 'offline' }, picks: [SHARED] });
    await h.service.beforeSend('s1');
    expect(h.probe).toHaveBeenCalledWith('studio', STUDIO.providerId);
    expect(h.deps.sleep).toHaveBeenCalledTimes(PROVIDER_GROUP_RECONNECT_MAX_ATTEMPTS);
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ agentDeviceId: 'share:s1', providerId: 'anthropic' }),
      { beforeSend: true, isCurrent: expect.any(Function) },
    );
    const healthy = bound();
    await healthy.service.beforeSend('s1');
    expect(healthy.deps.switchAgentLocation).not.toHaveBeenCalled();
  });

  it('asks the group computer for the bound model when checking before send', async () => {
    const h = bound();
    await h.service.beforeSend('s1');
    expect(h.remote.view).toHaveBeenCalledWith(OWNER, 'anthropic', MODEL, 'claude-code');
  });

  it('moves or blocks a remote-group task before send when the owner pauses its local member', async () => {
    const pausedConfig: ProviderGroupConfig = {
      strategy: 'expiring',
      autoSwitch: true,
      members: [{ ...OWNER_LOCAL, paused: true }, STUDIO],
    };
    const movable = bound({
      config: pausedConfig,
      picks: [STUDIO],
      row: { agentDeviceId: OWNER, providerId: 'anthropic', sdkSessionId: 'native-1' },
    });
    movable.bindings.set('s1', { providerId: 'anthropic', groupDeviceId: OWNER, memberKey: OWNER_LOCAL.key, at: 1 });
    await movable.service.beforeSend('s1');
    expect(movable.deps.switchAgentLocation).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ agentDeviceId: 'studio', providerId: STUDIO.providerId }),
      { beforeSend: true, isCurrent: expect.any(Function) },
    );

    const blocked = bound({
      config: pausedConfig,
      picks: [],
      row: { agentDeviceId: OWNER, providerId: 'anthropic', sdkSessionId: 'native-1' },
    });
    blocked.bindings.set('s1', { providerId: 'anthropic', groupDeviceId: OWNER, memberKey: OWNER_LOCAL.key, at: 1 });
    await expect(blocked.service.beforeSend('s1')).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
    expect(blocked.deps.switchAgentLocation).not.toHaveBeenCalled();
    blocked.remote.pick.mockRejectedValueOnce(new Error('group computer disconnected during replacement selection'));
    await expect(blocked.service.beforeSend('s1')).rejects.toThrow('[SUBSCRIPTION_ACCOUNT_UNAVAILABLE]');
    expect(blocked.bindings.get('s1')?.memberKey).toBe(OWNER_LOCAL.key);
    expect(blocked.deps.switchAgentLocation).not.toHaveBeenCalled();
  });
});

describe('old tasks already running on the group computer', () => {
  it('takes the task in when it hits the usage limit there, then moves it and continues', async () => {
    const h = harness({ row: { sdkSessionId: 'native-1' }, picks: [STUDIO] });
    await h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
    await flush();
    expect(h.remote.cool).toHaveBeenCalledWith(OWNER, { providerId: 'anthropic', memberKey: OWNER_LOCAL.key, cause: 'usage-limit', resetAt: 5_000, model: MODEL });
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ agentDeviceId: 'studio', providerId: STUDIO.providerId }),
      expect.anything(),
    );
    expect(h.deps.continueSession).toHaveBeenCalledWith('s1', 7, expect.objectContaining({
      agentSwitch: { from: 'Mac Mini', to: 'Studio', cause: 'usage-limit' },
    }));
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: STUDIO.key, groupDeviceId: OWNER });
    expect(h.deps.fallback).not.toHaveBeenCalled();
  });

  it('retries group adoption after a startup failure when the initial group read timed out', async () => {
    const h = harness({ live: false });
    h.deps.hasAssistantHistory.mockResolvedValue(true);
    h.remote.readGroup.mockResolvedValueOnce(undefined);

    const context = await h.service.assignBeforeStart(START);
    expect(context).toMatchObject({
      pendingGroupAdoption: true,
      member: { key: 'local' },
      route: { agentDeviceId: OWNER, providerId: OWNER_LOCAL.providerId },
    });
    expect(h.bindings.size).toBe(0);

    const next = await h.service.nextAfterStartFailure(
      context!,
      new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] group computer is gone'),
    );
    expect(next?.member.key).toBe(STUDIO.key);
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: STUDIO.key, groupDeviceId: OWNER });
  });

  it('releases a bound task when the group is confirmed deleted after an unreadable startup read', async () => {
    const h = harness({ row: { sdkSessionId: 'native-1' }, live: false });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER, at: 1 });
    h.remote.readGroup.mockResolvedValueOnce(undefined);
    const context = await h.service.assignBeforeStart(START);
    expect(context?.pendingGroupAdoption).toBe(true);

    h.remote.readGroup.mockResolvedValue(null);
    expect(await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'))).toBeNull();
    expect(h.bindings.has('s1')).toBe(false);
    expect(h.released.get('s1')).toEqual({ providerId: 'anthropic', groupDeviceId: OWNER });
  });

  it('releases a task adopted by a startup-failure retry when the group is later confirmed deleted', async () => {
    const h = harness({ row: { sdkSessionId: 'native-1' }, live: false, picks: [STUDIO] });
    h.remote.readGroup.mockResolvedValueOnce(undefined);
    const context = await h.service.assignBeforeStart(START);
    expect(context).toMatchObject({ pendingGroupAdoption: true });
    expect(h.bindings.size).toBe(0);

    h.remote.readGroup.mockResolvedValue(null);
    expect(await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'))).toBeNull();
    expect(h.bindings.size).toBe(0);
    expect(h.released.size).toBe(0);

    h.remote.readGroup.mockResolvedValue(h.config!);
    const next = await h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'));
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: STUDIO.key, groupDeviceId: OWNER });
    expect(next).not.toBeNull();

    h.remote.readGroup.mockResolvedValue(null);
    expect(await h.service.nextAfterStartFailure(next!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'))).toBeNull();
    expect(h.bindings.has('s1')).toBe(false);
    expect(h.released.get('s1')).toEqual({ providerId: 'anthropic', groupDeviceId: OWNER });
  });

  it('does not release a bound task when the group computer is merely slow to answer (timeout is not "group deleted")', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({ live: true });
      h.bindings.set('s1', { providerId: 'anthropic', memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER, at: 1 });
      h.remote.readGroup.mockImplementation(() => new Promise(() => {}));
      const assigned = h.service.assignBeforeStart(START);
      await vi.advanceTimersByTimeAsync(3_100);
      expect(await assigned).toBeNull();
      expect(h.bindings.get('s1')).toMatchObject({ memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER });
      expect(h.deps.markReleased).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an existing bound task pending when its group read times out before reopening', async () => {
    const h = harness({ live: false });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER, at: 1 });
    h.remote.readGroup.mockResolvedValueOnce(undefined);

    const context = await h.service.assignBeforeStart(START);
    expect(context).toMatchObject({
      pendingGroupAdoption: true,
      member: { key: OWNER_LOCAL.key },
      route: { agentDeviceId: OWNER, providerId: OWNER_LOCAL.providerId },
    });

    const next = await h.service.nextAfterStartFailure(
      context!,
      new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] group computer is gone'),
    );
    expect(next?.member.key).toBe(STUDIO.key);
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: STUDIO.key, groupDeviceId: OWNER });
  });

  it('does not wait for a hung owner read before using the verified config for start failover', async () => {
    const h = harness({ picks: [STUDIO, SHARED] });
    const context = await h.service.assignBeforeStart(START);
    h.remote.readGroup.mockImplementation(() => new Promise<ProviderGroupConfig | null | undefined>(() => {}));
    vi.useFakeTimers();
    try {
      const pending = h.service.nextAfterStartFailure(context!, new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] gone'));
      let settled = false;
      const observed = pending.then(next => { settled = true; return next; });
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_ADOPT_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      expect(settled).toBe(true);
      const next = await observed;
      expect(next).toMatchObject({ member: { key: SHARED.key } });
      expect(h.remote.pick).toHaveBeenLastCalledWith(OWNER, expect.objectContaining({ allowOffline: true }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a failed reopen move an old task whose native session must be resumed (register hands it off first)', async () => {
    const h = harness({ row: { sdkSessionId: 'native-1' }, live: false, picks: [STUDIO] });
    h.deps.hasAssistantHistory.mockResolvedValue(true);
    const context = await h.service.assignBeforeStart(START);
    expect(context).toMatchObject({ member: { key: OWNER_LOCAL.key }, groupDeviceId: OWNER });
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER });

    const next = await h.service.nextAfterStartFailure(
      context!,
      new Error('[REMOTE_AGENT_UNAVAILABLE] group computer is gone'),
    );
    expect(next?.route).toEqual({ agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId });
  });

  it('returns a start context for an old task whose live session is gone, so startup failure can move it', async () => {
    const h = harness({ live: false, picks: [STUDIO] });
    h.deps.hasAssistantHistory.mockResolvedValue(true);
    const context = await h.service.assignBeforeStart(START);

    expect(context).toMatchObject({
      member: { key: OWNER_LOCAL.key },
      route: { agentDeviceId: OWNER, providerId: OWNER_LOCAL.providerId },
      groupDeviceId: OWNER,
    });
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER });

    const next = await h.service.nextAfterStartFailure(
      context!,
      new Error('[REMOTE_AGENT_UNAVAILABLE] group computer is gone'),
    );
    expect(next?.member.key).toBe(STUDIO.key);
    expect(next?.route).toEqual({ agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId });
  });

  it('hands the error back when the task is not on the group, was released, or is not eligible', async () => {
    const noGroup = harness({ config: null, row: { sdkSessionId: 'native-1' } });
    const released = harness({ row: { sdkSessionId: 'native-1' } });
    released.released.set('s1', { providerId: 'anthropic', groupDeviceId: OWNER });
    const ineligible = harness({ row: { sdkSessionId: 'native-1' } });
    ineligible.deps.isFailoverEligible.mockResolvedValue(false);
    for (const h of [noGroup, released, ineligible]) {
      h.service.onTurnError('s1', { sdkError: 'rate_limit' }, 3);
      await flush();
      expect(h.bindings.size).toBe(0);
      expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
      expect(h.deps.fallback).toHaveBeenCalledWith('s1', { sdkError: 'rate_limit' }, 3);
    }
  });

  it('does not take the task in for failures any computer would hit', async () => {
    const h = harness({ row: { sdkSessionId: 'native-1' } });
    h.service.onTurnError('s1', { message: 'prompt is too long', sdkError: 'invalid_request' }, 3);
    await flush();
    expect(h.remote.readGroup).not.toHaveBeenCalled();
    expect(h.bindings.size).toBe(0);
    expect(h.deps.fallback).toHaveBeenCalledTimes(1);
  });
});

describe('a group on another computer whose state shows a computer cannot be used (2026-10-11)', () => {
  it('switches at once when the group computer shows the computer cooling down', async () => {
    const h = harness({ row: { agentDeviceId: 'studio', providerId: STUDIO.providerId, sdkSessionId: 'native-1' }, view: { [STUDIO.key]: 'cooling' }, picks: [SELF] });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: STUDIO.key, groupDeviceId: OWNER, at: 1 });
    h.probe.mockResolvedValue('offline');
    await h.service.onTurnError('s1', { message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] gone' }, 3);
    expect(h.deps.sleep).not.toHaveBeenCalled();
    expect(h.remote.cool).not.toHaveBeenCalled();
    expect(h.deps.switchAgentLocation).toHaveBeenCalledWith(
      's1', expect.objectContaining({ agentDeviceId: null, providerId: 'anthropic' }), expect.anything(),
    );
  });
});

describe('moving a task into a group on another computer from the model list (2026-10-11)', () => {
  const CURRENT = { agentDeviceId: 'elsewhere', providerId: 'openai' };
  const target = { agentKind: 'claude-code' as const, model: MODEL, providerId: 'anthropic', agentDeviceId: OWNER, current: CURRENT };

  it('asks the group computer which computer to use instead of going to the group computer itself', async () => {
    const h = harness({ picks: [STUDIO] });
    const route = await h.service.resolveSwitchTarget('s1', target);
    expect(h.remote.pick).toHaveBeenCalledWith(OWNER, expect.objectContaining({ providerId: 'anthropic', exclude: [] }));
    expect(route).toMatchObject({ agentDeviceId: 'studio', providerId: 'anthropic-1a2b3c4d' });
    expect(h.bindings.get('s1')).toBeUndefined();
    await route?.commitBinding();
    expect(h.bindings.get('s1')).toMatchObject({ memberKey: STUDIO.key, groupDeviceId: OWNER });

    const self = harness({ picks: [SELF] });
    expect(await self.service.resolveSwitchTarget('s1', target)).toMatchObject({ agentDeviceId: null, providerId: 'anthropic' });
  });

  it('says at once when no computer in the group can run it', async () => {
    const h = harness({ picks: ['unavailable'] });
    await expect(h.service.resolveSwitchTarget('s1', target)).rejects.toThrow(PROVIDER_GROUP_UNAVAILABLE_ERROR);
    expect(h.bindings.size).toBe(0);
  });

  it('preserves an unknown group quota reset without adopting the requested route', async () => {
    const h = harness({ picks: [{ kind: 'unavailable', usageLimit: { resetAtMs: null } }] });
    await expect(h.service.resolveSwitchTarget('s1', target)).rejects.toMatchObject({
      message: expect.stringContaining('REMOTE_AGENT_GROUP_USAGE_LIMIT'), limit: { resetAtMs: null },
    });
    expect(h.bindings.size).toBe(0);
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
  });

  it('preserves group cooling metadata when switching into a cooled remote group', async () => {
    const cooling = { model: 'claude-fable-5-2', resetAtMs: 1_900_000_000_000 };
    const h = harness({ picks: [{ kind: 'unavailable', cooling }] });
    await expect(h.service.resolveSwitchTarget('s1', target)).rejects.toMatchObject({
      message: expect.stringMatching(/\[REMOTE_AGENT_GROUP_COOLING\][\s\S]*model=claude-fable-5-2[\s\S]*resetAtMs=1900000000000/),
      cooling,
    });
    expect(h.bindings.size).toBe(0);
    expect(h.deps.persistRoute).not.toHaveBeenCalled();
  });

  it('keeps the chosen place when it is not a group or the group computer cannot be read', async () => {
    expect(await harness({ config: null }).service.resolveSwitchTarget('s1', target)).toBeNull();
    expect(await harness({ config: undefined }).service.resolveSwitchTarget('s1', target)).toBeNull();
    expect(await harness({ picks: ['none'] }).service.resolveSwitchTarget('s1', target)).toBeNull();
    expect(await harness().service.resolveSwitchTarget('s1', { ...target, agentDeviceId: 'share:s9' })).toBeNull();
  });

  it('detaches from a remote group with paused self member when explicitly switched to local standalone provider', async () => {
    const pausedSelfConfig: ProviderGroupConfig = {
      strategy: 'expiring',
      autoSwitch: true,
      members: [OWNER_LOCAL, { ...SELF, paused: true }],
    };
    const h = harness({
      config: pausedSelfConfig,
      picks: ['unavailable'],
      row: { agentKind: 'claude-code', model: MODEL, agentDeviceId: OWNER, providerId: 'anthropic', sdkSessionId: 'native-remote' },
    });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER, at: 1 });
    let dbRow: AgentSwitchSessionRow = {
      id: 's1',
      agentKind: 'cc',
      model: MODEL,
      providerId: 'anthropic',
      status: 'active',
      remoteHostId: null,
      orcaRole: null,
      sdkSessionId: 'native-remote',
      contextTokens: null,
      planModeEnabled: false,
      workingDir: '/workspace',
      source: 'desktop',
      agentDeviceId: OWNER,
      permissionMode: 'ask',
    };
    const switchDeps: MakerSessionAgentSwitchHandlerDeps = {
      resolveProviderGroupTarget: (sessionId, t) => h.service.resolveSwitchTarget(sessionId, t),
      clearProviderGroupBinding: async (sessionId, options) => {
        const existing = h.bindings.get(sessionId);
        if (!existing) return;
        const keep = options?.keepLocalBinding;
        if (keep && existing.memberKey === 'local' && existing.providerId === keep.providerId && (existing.groupDeviceId ?? null) === keep.agentDeviceId) {
          return;
        }
        h.bindings.delete(sessionId);
      },
      getSessionRow: async () => ({ ...dbRow }),
      getLiveSession: () => undefined,
      closeSession: async () => undefined,
      listMessagesForHandoff: async () => ({ messages: [{ role: 'user', content: 'continue', createdAt: 1 }], truncated: false }),
      applyAgentSwitchToDb: async (_id, patch) => {
        dbRow = { ...dbRow, ...patch, providerId: patch.providerId ?? null, agentDeviceId: patch.agentDeviceId === undefined ? dbRow.agentDeviceId : patch.agentDeviceId };
        h.row.agentDeviceId = dbRow.agentDeviceId ?? null;
        h.row.providerId = dbRow.providerId;
        h.row.sdkSessionId = dbRow.sdkSessionId;
      },
      setSessionProvider: () => undefined,
      insertBoundaryMessage: async () => 'boundary-1',
      applyResumeFallbackAtomically: async () => undefined,
      setPendingHandoff: () => undefined,
      bootstrapSwitchedSession: async (sessionId) => {
        const startCtx = await h.service.assignBeforeStart({ sessionId, agentKind: 'claude-code', model: MODEL });
        expect(startCtx).toBeNull();
      },
      withCloseSuppressed: (_id, fn) => fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    };

    const switched = await performSessionAgentSwitch(switchDeps, {
      sessionId: 's1',
      targetAgentKind: 'claude-code',
      model: MODEL,
      providerId: 'anthropic',
      agentDeviceId: null,
      applyNow: true,
    });
    expect(switched).toMatchObject({ switched: true, engineReady: true });
    expect(h.bindings.get('s1')).toBeUndefined();
    await expect(h.service.beforeSend('s1')).resolves.toBeUndefined();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();
  });

  it('clears a stale remote group binding instead of migrating it onto a paused member', async () => {
    const pausedStudioConfig: ProviderGroupConfig = {
      strategy: 'expiring',
      autoSwitch: true,
      members: [OWNER_LOCAL, { ...STUDIO, paused: true }],
    };
    const h = harness({
      config: pausedStudioConfig,
      picks: ['unavailable'],
      row: { agentKind: 'claude-code', model: MODEL, agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId, sdkSessionId: 'native-studio' },
    });
    h.bindings.set('s1', { providerId: 'anthropic', memberKey: OWNER_LOCAL.key, groupDeviceId: OWNER, at: 1 });

    await expect(h.service.beforeSend('s1')).resolves.toBeUndefined();
    expect(h.bindings.get('s1')).toBeUndefined();
    await expect(h.service.assignBeforeStart({ sessionId: 's1', agentKind: 'claude-code', model: MODEL })).resolves.toBeNull();
    expect(h.deps.switchAgentLocation).not.toHaveBeenCalled();

    const boundPaused = harness({
      config: pausedStudioConfig,
      picks: ['unavailable'],
      row: { agentKind: 'claude-code', model: MODEL, agentDeviceId: STUDIO.agentDeviceId, providerId: STUDIO.providerId, sdkSessionId: 'native-studio' },
    });
    boundPaused.bindings.set('s2', { providerId: 'anthropic', memberKey: STUDIO.key, groupDeviceId: OWNER, at: 1 });
    await expect(boundPaused.service.beforeSend('s2')).rejects.toMatchObject({
      code: 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
      reason: 'paused',
    });
  });
});
