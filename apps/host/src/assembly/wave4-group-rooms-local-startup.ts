import { inheritedSessionSpeed } from '../../../desktop/src/shared/pluginEngines.js';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import { connectedProvidersForAgent, isModelSelectableForNewRoute, type AgentKind, type ProviderView } from '@cindy/model-providers';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getRemoteNewMakerDefaults, getSelectedNewMakerRoute } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { createBotGroupPlanDecider } from '../../../desktop/src/main/maker-ipc/botGroupPlanDecider.js';
import { SessionModelUnavailableError } from '../../../desktop/src/main/maker-ipc/sessionExecutionSelection.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { bindHostGroupExecutionRuntime } from '../agent/group-execution-runtime.js';
import type { HostGroupExecutionBindings, HostGroupExecutionScope } from '../agent/group-execution-entry.js';
import { createLocalGroupRoomsRuntime, type LocalGroupRoomsSources } from '../agent/wave4/localGroupRoomsRuntime.js';
import type { Wave4OwnerSources } from '../agent/wave4/runtimeOwners.js';
import {
  completeProductionOwnerStartup,
  startHostProductionOwner,
  type HostProductionOwnerStartup,
  type ProductionOwnerStartupInputs,
} from './production-owner-startup.js';

type ExecutionRuntimePorts = Parameters<typeof bindHostGroupExecutionRuntime>[1];
type UtilityTextRequester = Parameters<typeof createBotGroupPlanDecider>[0];

export type HostGroupExecutionBinderPorts = Omit<ExecutionRuntimePorts, 'worktree' | 'decidePlan' | 'openDefaults'> & {
  worktree(): ExecutionRuntimePorts['worktree'];
  requestUtilityText: UtilityTextRequester;
  activeOwnerScopeKey(): string;
  readAgents(): readonly AgentKind[];
  readProviders(): Promise<ProviderView[]>;
};

export function createHostGroupExecutionBinder(ports: HostGroupExecutionBinderPorts) {
  const decidePlan = createBotGroupPlanDecider(ports.requestUtilityText);
  const openDefaults: ExecutionRuntimePorts['openDefaults'] = async fallback => {
    const selected = fallback ? undefined : getSelectedNewMakerRoute(ports.activeOwnerScopeKey());
    if (selected && !selected.agentDeviceId) {
      const agentKind = selected.harness === 'claude' ? 'claude-code' : selected.harness;
      return {
        agentKind: agentKind === 'claude-code' ? 'cc' : agentKind,
        model: selected.model,
        providerId: selected.providerId,
        effort: selected.effort ?? '',
        ...inheritedSessionSpeed(agentKind, selected.fastMode),
        permissionMode: permissionModeOrAsk(getRemoteNewMakerDefaults(agentKind).permissionMode),
      };
    }
    if (!fallback && selected?.agentDeviceId) throw new SessionModelUnavailableError('MODEL_UNAVAILABLE');
    const providers = await ports.readProviders();
    for (const agentKind of ports.readAgents()) {
      for (const provider of connectedProvidersForAgent(providers, agentKind)) {
        const model = provider.models[agentKind]?.find(candidate =>
          isModelSelectableForNewRoute(candidate, { userProvider: provider.source === 'user' }));
        if (model) {
          return {
            agentKind: agentKind === 'claude-code' ? 'cc' : agentKind,
            model: model.id,
            providerId: provider.id,
            permissionMode: permissionModeOrAsk(getRemoteNewMakerDefaults(agentKind).permissionMode),
          };
        }
      }
    }
    throw new SessionModelUnavailableError('MODEL_UNAVAILABLE');
  };
  return (scope: HostGroupExecutionScope): HostGroupExecutionBindings => bindHostGroupExecutionRuntime(scope, {
    input: ports.input,
    maker: ports.maker,
    worktree: ports.worktree(),
    decidePlan,
    companionCanClaim: ports.companionCanClaim,
    readPrimaryRoute: ports.readPrimaryRoute,
    authority: ports.authority,
    translate: ports.translate,
    log: ports.log,
    sessionCreated: ports.sessionCreated,
    sessionPatched: ports.sessionPatched,
    pendingInteraction: ports.pendingInteraction,
    acknowledgeAttention: ports.acknowledgeAttention,
    readLocalActivity: ports.readLocalActivity,
    openDefaults,
  });
}

export type LocalGroupRoomsStartupInput = Omit<LocalGroupRoomsSources, 'canWrite' | 'canDeliver' | 'holdGeneration' | 'publish'>;

export type LocalGroupRoomsHostEntry = Omit<LocalGroupRoomsStartupInput, 'bind'> & {
  deviceId(): string | null | undefined;
  bindExecution(): ((scope: HostGroupExecutionScope) => HostGroupExecutionBindings) | undefined;
};

function passes(check: () => void): boolean {
  try {
    check();
    return true;
  } catch {
    return false;
  }
}

function wrapOwnerRegistration(
  register: ProductionOwnerStartupInputs['registerWave4OwnerPorts'],
  drain: () => Promise<void>,
): ProductionOwnerStartupInputs['registerWave4OwnerPorts'] {
  return (owner, lease, extra) => {
    const binding = extra.binding;
    return register(owner, lease, !binding ? extra : {
      ...extra,
      binding: {
        assertCurrent: binding.assertCurrent,
        async close() {
          const [closed] = await Promise.allSettled([binding.close(), drain()]);
          if (closed.status === 'rejected') throw closed.reason;
        },
      },
    });
  };
}

export function completeProductionOwnerWithLocalGroupRooms(
  complete: (sources: Wave4OwnerSources) => void,
  sources: Wave4OwnerSources,
  input: ProductionOwnerStartupInputs,
  localGroupRooms?: LocalGroupRoomsStartupInput,
) {
  if (!localGroupRooms) {
    return { ...completeProductionOwnerStartup(complete, sources, input), settleLocalGroupTurn: undefined };
  }
  const second = sources.second;
  if (!second) {
    return { ...completeProductionOwnerStartup(complete, sources, input), settleLocalGroupTurn: undefined };
  }
  const { originalLease, database, current, queue, assertWritable } = input;
  const sameWriter = () => sources.current() && current()?.originalLease === originalLease && current()?.database === database
    && getCurrentDbClientSnapshot() === database;
  const rooms = createLocalGroupRoomsRuntime({
    ...localGroupRooms,
    publish: second.publish,
    holdGeneration: () => queue.profileHoldGeneration(),
    canWrite: () => sameWriter() && passes(() => { assertWritable(); originalLease.assertCurrent(); }),
    canDeliver: () => sameWriter() && passes(() => typeof originalLease.assertDeliveryCurrent === 'function'
      ? originalLease.assertDeliveryCurrent() : originalLease.assertCurrent()),
  });
  try {
    const handle = completeProductionOwnerStartup(complete, sources, {
      ...input,
      localRooms: rooms.local,
      registerWave4OwnerPorts: wrapOwnerRegistration(input.registerWave4OwnerPorts, rooms.drain),
    });
    return { ...handle, settleLocalGroupTurn: rooms.settle };
  } catch (error) {
    void rooms.drain();
    throw error;
  }
}

export function startHostProductionOwnerWithLocalGroupRooms(
  complete: (sources: Wave4OwnerSources) => void,
  sources: Wave4OwnerSources,
  input: HostProductionOwnerStartup,
  localGroupRooms: LocalGroupRoomsHostEntry,
) {
  const { startupLease, originalDatabase, originalGraph, queue, assertWritable } = input;
  if (!startupLease || !originalDatabase) {
    startHostProductionOwner(complete, sources, input);
    return undefined;
  }
  const second = sources.second;
  if (!second) {
    startHostProductionOwner(complete, sources, input);
    return undefined;
  }
  const sameWriter = () => {
    const live = input.readCurrent();
    return sources.current() && live.graph === originalGraph && live.lease === startupLease
      && getCurrentDbClientSnapshot() === originalDatabase;
  };
  const rooms = createLocalGroupRoomsRuntime({
    translate: localGroupRooms.translate,
    log: localGroupRooms.log,
    drainTimeoutMs: localGroupRooms.drainTimeoutMs,
    publish: second.publish,
    bind: current => (localGroupRooms.bindExecution()
      ?? throwIpcError('UNSUPPORTED_CAPABILITY', 'Group executor unavailable'))({
      owner: originalDatabase,
      endpoint: 'local',
      deviceId: localGroupRooms.deviceId() ?? 'local',
      actorId: input.ownerId,
      current,
      request: () => throwIpcError('UNSUPPORTED_CAPABILITY', 'Local group rooms have no server'),
    }),
    holdGeneration: () => queue.profileHoldGeneration(),
    canWrite: () => sameWriter() && passes(() => { assertWritable(); startupLease.assertCurrent(); }),
    canDeliver: () => sameWriter() && passes(() => typeof startupLease.assertDeliveryCurrent === 'function'
      ? startupLease.assertDeliveryCurrent() : startupLease.assertCurrent()),
  });
  try {
    const handle = startHostProductionOwner(complete, sources, {
      ...input,
      localRooms: rooms.local,
      registerWave4OwnerPorts: wrapOwnerRegistration(input.registerWave4OwnerPorts, rooms.drain),
    });
    if (!handle) {
      void rooms.drain();
      return undefined;
    }
    return { ...handle, settleLocalGroupTurn: rooms.settle };
  } catch (error) {
    void rooms.drain();
    throw error;
  }
}
