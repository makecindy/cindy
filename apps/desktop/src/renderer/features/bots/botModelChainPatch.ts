import type { BotModelRoute } from '../../../shared/botModelChain';
import type { BotCapabilities } from './botStore';

export function modelSelectionPatch(previous: BotCapabilities, next: BotCapabilities) {
  const { modelChain, modelChainOverride, modelOverride, harness, model, providerId, effort, fastMode } = next;
  return {
    modelChain, modelChainOverride, modelOverride, harness, model, providerId, effort, fastMode,
    ...(previous.agentDeviceId != null || next.agentDeviceId != null ? { agentDeviceId: next.agentDeviceId ?? null } : {}),
  };
}

function scalarMirror(primary: BotModelRoute) {
  const { modelGroup: _group, ...scalar } = primary;
  return scalar;
}

function withoutTopLevelModelGroup(current: BotCapabilities): BotCapabilities {
  if (!('modelGroup' in current)) return current;
  const { modelGroup: _dropped, ...rest } = current as BotCapabilities & { modelGroup?: unknown };
  return rest;
}

export function capabilitiesWithModelChain(current: BotCapabilities, modelChain: BotModelRoute[]): BotCapabilities | null {
  const primary = modelChain[0];
  if (!primary) return null;
  const base = withoutTopLevelModelGroup(current);
  return {
    ...base,
    ...scalarMirror(primary),
    ...((base.agentDeviceId != null || primary.agentDeviceId != null)
      ? { agentDeviceId: primary.agentDeviceId ?? null } : {}),
    modelChain,
    modelChainOverride: modelChain,
    modelOverride: {
      model: primary.model,
      providerId: primary.providerId,
      effort: primary.effort,
      fastMode: primary.fastMode,
    },
  };
}

export function capabilitiesFollowingDefault(current: BotCapabilities, defaultChain: BotModelRoute[]): BotCapabilities {
  const primary = defaultChain[0];
  const base = withoutTopLevelModelGroup(current);
  return {
    ...base,
    ...(primary ? scalarMirror(primary) : { model: '', providerId: null, effort: '', fastMode: false }),
    ...((base.agentDeviceId != null || primary?.agentDeviceId != null)
      ? { agentDeviceId: primary?.agentDeviceId ?? null } : {}),
    modelOverride: null,
    modelChain: defaultChain,
    modelChainOverride: null,
  };
}

export function followsDefaultModel(capabilities: Pick<BotCapabilities, 'modelChainOverride'>): boolean {
  return capabilities.modelChainOverride === null;
}

export function displayedModelChain(capabilities: BotCapabilities, defaultChain: BotModelRoute[]): BotModelRoute[] {
  return capabilities.modelChainOverride === null ? defaultChain : capabilities.modelChain;
}

export function createBuddyModelSaveQueue(options: {
  save(id: string, chain: BotModelRoute[] | null): Promise<void>;
  onError(): void;
  onBusyChange?(busy: boolean): void;
}) {
  const pending = new Map<string, BotModelRoute[] | null>();
  const inFlight = new Set<string>();
  let disposed = false;
  const flush = async (id: string) => {
    if (disposed || inFlight.has(id)) return;
    inFlight.add(id);
    if (inFlight.size === 1) options.onBusyChange?.(true);
    try {
      await Promise.resolve();
      while (!disposed && pending.has(id)) {
        const chain = pending.get(id) ?? null;
        pending.delete(id);
        try {
          await options.save(id, chain);
        } catch {
          if (!disposed && !pending.has(id)) options.onError();
        }
      }
    } finally {
      inFlight.delete(id);
      if (!disposed && inFlight.size === 0) options.onBusyChange?.(false);
    }
  };
  return {
    enqueue(id: string, chain: BotModelRoute[] | null) {
      if (disposed) return;
      pending.set(id, chain);
      void flush(id);
    },
    dispose() {
      disposed = true;
      pending.clear();
    },
  };
}
