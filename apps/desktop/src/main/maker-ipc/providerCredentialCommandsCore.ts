import { onceWebContentsEvent } from '../webContentsEventHubCore.js';
import type { ProviderAccountUsageRequest, ProviderAccountUsageResult } from '../../shared/providerAccountUsage.js';
import { QIANFAN_PERSONAL_DASHBOARD } from '../../shared/qianfanPersonalUsage.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { ProviderModelMemorySnapshot } from '../maker-host/newMakerDefaultsCache.js';

export type ProviderOAuthRendererSender = {
  readonly id: number;
  send?: (channel: string, payload: unknown) => void;
  once?: (event: 'destroyed', listener: () => void) => unknown;
  removeListener?: (event: 'destroyed', listener: () => void) => unknown;
};

export function createProviderOAuthOwners(ops: {
  current(id: string, generation: symbol): boolean;
  begin(id: string): symbol;
  finish(id: string, generation: symbol): void;
  cancel(id: string): void;
  cancelFailed(id: string): void;
}) {
  const acceptingOAuthGenerations = new Set<symbol>();
  type ProviderOAuthOwner = {
    providerId: string;
    generation: symbol;
    sender: ProviderOAuthRendererSender;
    ownerCurrent: () => boolean;
  };
  const providerOAuthOwners = new Map<string, ProviderOAuthOwner>();
  const providerOAuthSenderOwners = new Map<
    ProviderOAuthRendererSender,
    { ownerIds: Set<string>; dispose: () => void }
  >();
  const removeProviderOAuthOwner = (
    ownerId: string,
    expectedSender?: ProviderOAuthRendererSender,
    expectedOwner?: ProviderOAuthOwner,
  ): ProviderOAuthOwner | null => {
    const owner = providerOAuthOwners.get(ownerId);
    if (
      !owner ||
      (expectedSender && owner.sender !== expectedSender) ||
      (expectedOwner && owner !== expectedOwner)
    ) {
      return null;
    }
    providerOAuthOwners.delete(ownerId);
    const subscription = providerOAuthSenderOwners.get(owner.sender);
    subscription?.ownerIds.delete(ownerId);
    if (subscription && subscription.ownerIds.size === 0) {
      subscription.dispose();
      providerOAuthSenderOwners.delete(owner.sender);
    }
    return owner;
  };
  const cancelOwnedProviderOAuth = (owner: ProviderOAuthOwner): void => {
    if (!owner.ownerCurrent()) return;
    if (!ops.current(owner.providerId, owner.generation)) return;
    if (acceptingOAuthGenerations.has(owner.generation)) return;
    const cancellationGeneration = ops.begin(owner.providerId);
    try {
      ops.cancel(owner.providerId);
    } catch {
      ops.cancelFailed(owner.providerId);
    } finally {
      ops.finish(owner.providerId, cancellationGeneration);
    }
  };
  const handleProviderOAuthRendererDestroyed = (sender: ProviderOAuthRendererSender): void => {
    const subscription = providerOAuthSenderOwners.get(sender);
    if (!subscription) return;
    for (const ownerId of [...subscription.ownerIds]) {
      const owner = removeProviderOAuthOwner(ownerId, sender);
      if (owner) cancelOwnedProviderOAuth(owner);
    }
  };
  const registerProviderOAuthOwner = (
    providerId: string,
    generation: symbol,
    sender: ProviderOAuthRendererSender,
    ownerId: string,
    ownerCurrent: () => boolean,
  ): ProviderOAuthOwner => {
    if (providerOAuthOwners.has(ownerId)) {
      throwIpcError('INVALID_PARAMS', 'ownerId is already bound to another OAuth operation');
    }
    let subscription = providerOAuthSenderOwners.get(sender);
    if (!subscription) {
      const onDestroyed = (): void => handleProviderOAuthRendererDestroyed(sender);
      subscription = { ownerIds: new Set(), dispose: onceWebContentsEvent(sender, 'destroyed', onDestroyed) };
      providerOAuthSenderOwners.set(sender, subscription);
    }
    const owner = { providerId, generation, sender, ownerCurrent };
    subscription.ownerIds.add(ownerId);
    providerOAuthOwners.set(ownerId, owner);
    return owner;
  };
  const clearProviderOAuthOwners = (providerId: string): void => {
    for (const [ownerId, owner] of [...providerOAuthOwners]) {
      if (owner.providerId === providerId) removeProviderOAuthOwner(ownerId);
    }
  };
  return { acceptingOAuthGenerations, providerOAuthOwners, removeProviderOAuthOwner, cancelOwnedProviderOAuth,
    registerProviderOAuthOwner, clearProviderOAuthOwners };
}

export function applyProviderMemoryCommand(snapshot: ProviderModelMemorySnapshot, assertDocument: () => void,
  write: (snapshot: ProviderModelMemorySnapshot) => void) {
  assertDocument();
  write(snapshot);
}

export async function runProviderQuotaAction<T>(assertCurrent: () => void, trustedLocal: boolean, work: () => Promise<T>) {
  if (!trustedLocal) throwIpcError('PERMISSION_DENIED', 'local renderer required');
  assertCurrent();
  const result = await work();
  assertCurrent();
  return result;
}

export function mergeProviderMemory(
  snapshot: ProviderModelMemorySnapshot, pinnedThinkingIntents: Map<string, Map<string, boolean>>,
): ProviderModelMemorySnapshot {
  if (pinnedThinkingIntents.size === 0) return snapshot;
  let next: ProviderModelMemorySnapshot | null = null;
  for (const [key, pinned] of pinnedThinkingIntents) {
    const incoming = snapshot[key]?.thinkingByModel ?? {};
    let merged: Record<string, boolean> | null = null;
    for (const [model, value] of pinned) {
      if (incoming[model] === value) {
        pinned.delete(model);
        continue;
      }
      merged ??= { ...incoming };
      merged[model] = value;
    }
    if (pinned.size === 0) pinnedThinkingIntents.delete(key);
    if (merged) {
      next ??= { ...snapshot };
      next[key] = {
        effortByModel: snapshot[key]?.effortByModel ?? {},
        fastByModel: snapshot[key]?.fastByModel ?? {},
        thinkingByModel: merged,
      };
    }
  }
  return next ?? snapshot;
}

export type PartitionQuotaAdapter = {
  read(owner: string, providerId: string, force: boolean): Promise<ProviderAccountUsageResult>;
  connect(owner: string, providerId: string): Promise<ProviderAccountUsageResult>;
  disconnect(owner: string, providerId: string): Promise<ProviderAccountUsageResult>;
};

export async function runPartitionQuotaAction(adapter: PartitionQuotaAdapter, request: ProviderAccountUsageRequest,
  action: 'connect' | 'disconnect' | undefined, owner: string, current: () => boolean): Promise<ProviderAccountUsageResult> {
  if (!current()) return { status: 'unsupported' };
  const result = action ? await adapter[action](owner, request.providerId)
    : await adapter.read(owner, request.providerId, request.forceRefresh === true);
  if (!current()) return { status: 'unsupported' };
  return { ...result, dashboardUrl: QIANFAN_PERSONAL_DASHBOARD };
}
