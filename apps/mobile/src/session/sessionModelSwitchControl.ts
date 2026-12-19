import type { MobileSessionAgentSwitchResult } from '@cindy/maker-shared/device-link-contract';
import { mobileAgentVendor, sessionAgentSwitchIntentPatch, type MobileSessionAgentKind } from './sessionAgentSwitch';
import type { LatestWriteGuard, PendingWriteTracker } from './swipeRowRegistry';
import type { RemoteSession } from './types';

export const SESSION_MODEL_SELECTION_FIELDS = [
  'agentKind',
  'model',
  'providerId',
  'effort',
  'fastMode',
  'agentDeviceId',
  'agentSwitchIntent',
  'pluginEngineSwitchIntent',
  'modelGroupBinding',
] as const;

export interface SessionModelSwitchStorePort {
  applySessionPatch(deviceId: string, sessionId: string, patch: Partial<RemoteSession>): void;
  requestReseed(deviceId: string): void;
}

export interface SessionModelSwitchMakerPort {
  getSession(sessionId: string): Promise<RemoteSession>;
  getSessionAgentSwitchIntent(sessionId: string): Promise<unknown>;
}

export function isModelSetSuperseded(
  result: { deferred?: boolean; superseded?: boolean } | null | undefined,
): boolean {
  return result?.superseded === true;
}

export function isAgentSwitchSuperseded(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const candidate = result as { sameEngineSuperseded?: unknown; superseded?: unknown };
  return candidate.sameEngineSuperseded === true || candidate.superseded === true;
}

export function sameEngineReselectionRevision(
  result: MobileSessionAgentSwitchResult,
  session: RemoteSession | undefined,
  target: NonNullable<RemoteSession['agentSwitchIntent']>,
): number | undefined {
  const revision = result.sameEngineRevision;
  if (result.switched !== false || result.deferred || isAgentSwitchSuperseded(result)
    || revision === undefined || !Number.isSafeInteger(revision) || revision < 0) return undefined;
  if (!session || session.agentKind !== mobileAgentVendor(target.targetAgentKind)
    || (target.agentDeviceId !== undefined && target.agentDeviceId !== (session.agentDeviceId ?? null))) return undefined;
  const returningToCurrent = target.model === session.model
    && target.providerId === (session.providerId ?? null)
    && (!target.effort || target.effort === session.effort)
    && (target.fastMode === undefined || target.fastMode === session.fastMode);
  return returningToCurrent ? undefined : revision;
}

const AUTHORITATIVE_MODEL_SNAPSHOT_KEYS = [
  'agentKind',
  'model',
  'providerId',
  'effort',
  'fastMode',
  'agentDeviceId',
  'modelGroupBinding',
  'runtimeGeneration',
  'runtimeBaseline',
  'runtimeEffective',
  'runtimePending',
] as const;

function pickAuthoritativeModelSnapshotPatch(session: RemoteSession): Partial<RemoteSession> {
  const out: Record<string, unknown> = {};
  for (const key of AUTHORITATIVE_MODEL_SNAPSHOT_KEYS) {
    if (key === 'modelGroupBinding') {
      out[key] = session.modelGroupBinding ?? null;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(session, key)) {
      out[key] = session[key];
    }
  }
  return out as Partial<RemoteSession>;
}

export async function recoverOptimisticControlPatch(args: {
  deviceId: string;
  sessionId: string;
  optimisticPatch: Partial<RemoteSession>;
  rollbackPatch: Partial<RemoteSession>;
  recover?: 'rollback' | 'refetch';
  maker: SessionModelSwitchMakerPort;
  store: Pick<SessionModelSwitchStorePort, 'applySessionPatch'>;
  isCurrent?: () => boolean;
}): Promise<void> {
  const { deviceId, sessionId, optimisticPatch, rollbackPatch, recover, maker, store, isCurrent } = args;
  let recovered = false;
  if (recover === 'refetch') {
    const readsAgentSwitchIntent = Object.prototype.hasOwnProperty.call(
      optimisticPatch,
      'agentSwitchIntent',
    ) || Object.prototype.hasOwnProperty.call(optimisticPatch, 'pluginEngineSwitchIntent');
    const [freshResult, freshIntentResult] = await Promise.allSettled([
      maker.getSession(sessionId),
      readsAgentSwitchIntent
        ? maker.getSessionAgentSwitchIntent(sessionId)
        : Promise.resolve(undefined),
    ]);
    if (isCurrent && !isCurrent()) return;
    const fresh = freshResult.status === 'fulfilled' && freshResult.value ? freshResult.value : null;
    const hasFreshIntent = readsAgentSwitchIntent && freshIntentResult.status === 'fulfilled';
    if (fresh || hasFreshIntent) {
      const reconcile: Record<string, unknown> = {};
      for (const key of Object.keys(optimisticPatch)) {
        if (key === 'agentSwitchIntent' || key === 'pluginEngineSwitchIntent') {
          if (hasFreshIntent) {
            Object.assign(reconcile, sessionAgentSwitchIntentPatch(freshIntentResult.value));
          } else {
            reconcile[key] = rollbackPatch[key as keyof RemoteSession];
          }
          continue;
        }
        if (fresh) {
          if (key === 'modelGroupBinding') {
            reconcile[key] = fresh.modelGroupBinding ?? null;
          } else {
            reconcile[key] = fresh[key as keyof RemoteSession];
          }
        } else {
          reconcile[key] = rollbackPatch[key as keyof RemoteSession];
        }
      }
      store.applySessionPatch(deviceId, sessionId, reconcile as Partial<RemoteSession>);
      recovered = true;
    }
  }
  if (!recovered && (!isCurrent || isCurrent())) {
    store.applySessionPatch(deviceId, sessionId, rollbackPatch);
  }
}

export interface ImmediateAgentSwitchTarget {
  targetAgentKind: MobileSessionAgentKind | 'acp';
  model: string;
  providerId: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  agentDeviceId?: string | null;
}

export async function reconcileImmediateAgentSwitch(args: {
  deviceId: string;
  sessionId: string;
  target: ImmediateAgentSwitchTarget;
  preserveModelGroupBinding?: boolean;
  deferReseed?: boolean;
  maker: SessionModelSwitchMakerPort;
  store: SessionModelSwitchStorePort;
  isCurrent: () => boolean;
}): Promise<{ needsReseed: boolean }> {
  const { deviceId, sessionId, target, preserveModelGroupBinding, deferReseed, maker, store, isCurrent } = args;
  const [freshSessionResult, freshIntentResult] = await Promise.allSettled([
    maker.getSession(sessionId),
    maker.getSessionAgentSwitchIntent(sessionId),
  ]);
  if (!isCurrent()) return { needsReseed: false };

  let needsReseed = false;
  let intentPatch: ReturnType<typeof sessionAgentSwitchIntentPatch> = {
    agentSwitchIntent: null,
    pluginEngineSwitchIntent: null,
  };
  if (freshIntentResult.status === 'fulfilled') {
    intentPatch = sessionAgentSwitchIntentPatch(freshIntentResult.value);
  } else {
    needsReseed = true;
  }

  let runtimePatch: Partial<RemoteSession>;
  if (freshSessionResult.status === 'fulfilled' && freshSessionResult.value) {
    runtimePatch = pickAuthoritativeModelSnapshotPatch(freshSessionResult.value);
  } else {
    needsReseed = true;
    runtimePatch = {
      agentKind: target.targetAgentKind === 'acp' ? 'acp' : mobileAgentVendor(target.targetAgentKind),
      model: target.model,
      providerId: target.providerId,
      ...(target.effort !== undefined ? { effort: target.effort } : {}),
      ...(target.fastMode !== undefined ? { fastMode: target.fastMode } : {}),
      ...(target.agentDeviceId !== undefined ? { agentDeviceId: target.agentDeviceId } : {}),
      ...(preserveModelGroupBinding !== true ? { modelGroupBinding: null } : {}),
    };
  }

  if (needsReseed && !deferReseed) {
    store.requestReseed(deviceId);
  }
  store.applySessionPatch(deviceId, sessionId, {
    ...runtimePatch,
    ...intentPatch,
  });
  return { needsReseed };
}

const AUTHORITATIVE_RUNTIME_DESCRIPTOR_KEYS = [
  'runtimeGeneration',
  'runtimeBaseline',
  'runtimeEffective',
  'runtimePending',
] as const;

export async function refreshAuthoritativeSessionModelState(args: {
  deviceId: string;
  sessionId: string;
  maker: SessionModelSwitchMakerPort;
  store: Pick<SessionModelSwitchStorePort, 'applySessionPatch'>;
  guard: Pick<LatestWriteGuard, 'captureSnapshot'>;
  pendingWrites: Pick<PendingWriteTracker, 'pendingFields'>;
  isCurrent?: () => boolean;
}): Promise<void> {
  const { deviceId, sessionId, maker, store, guard, pendingWrites, isCurrent } = args;
  const fence = guard.captureSnapshot(sessionId, SESSION_MODEL_SELECTION_FIELDS);
  const [freshSessionResult, freshIntentResult] = await Promise.allSettled([
    maker.getSession(sessionId),
    maker.getSessionAgentSwitchIntent(sessionId),
  ]);
  if (isCurrent && !isCurrent()) return;

  const patch: Partial<RemoteSession> = {};
  if (freshSessionResult.status === 'fulfilled' && freshSessionResult.value) {
    Object.assign(patch, pickAuthoritativeModelSnapshotPatch(freshSessionResult.value));
  }
  if (freshIntentResult.status === 'fulfilled') {
    Object.assign(patch, sessionAgentSwitchIntentPatch(freshIntentResult.value));
  }
  if (Object.keys(patch).length === 0) return;

  const blocked = new Set<string>([
    ...fence.staleFields(),
    ...pendingWrites.pendingFields(sessionId),
  ]);
  if (blocked.size > 0) {
    for (const key of AUTHORITATIVE_RUNTIME_DESCRIPTOR_KEYS) blocked.add(key);
  }
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!blocked.has(key)) filtered[key] = value;
  }
  if (Object.keys(filtered).length > 0) {
    store.applySessionPatch(deviceId, sessionId, filtered as Partial<RemoteSession>);
  }
}

export async function reconcileFailedAgentSwitch(args: {
  deviceId: string;
  sessionId: string;
  fallbackPatch: Partial<RemoteSession>;
  maker: SessionModelSwitchMakerPort;
  store: Pick<SessionModelSwitchStorePort, 'applySessionPatch'>;
  isCurrent: () => boolean;
}): Promise<void> {
  const { deviceId, sessionId, fallbackPatch, maker, store, isCurrent } = args;
  const [freshSessionResult, freshIntentResult] = await Promise.allSettled([
    maker.getSession(sessionId),
    maker.getSessionAgentSwitchIntent(sessionId),
  ]);
  if (!isCurrent()) return;

  const patch: Partial<RemoteSession> = { ...fallbackPatch };
  if (freshSessionResult.status === 'fulfilled' && freshSessionResult.value) {
    Object.assign(patch, pickAuthoritativeModelSnapshotPatch(freshSessionResult.value));
  }
  if (freshIntentResult.status === 'fulfilled') {
    Object.assign(patch, sessionAgentSwitchIntentPatch(freshIntentResult.value));
  }
  store.applySessionPatch(deviceId, sessionId, patch);
}
