import { isProviderSharePeer, parseProviderSharePeer, type RemoteAgentKind } from '@cindy/device-link';
import type {
  InboundDispatchPorts,
  ProviderShareAccessPort,
  RemoteAgentHandler,
} from '../../../../desktop/src/main/device-link/dispatch.js';
import type {
  RemoteAgentHost,
  RemoteAgentHostDeps,
} from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostBuiltinRemoteHosting } from '../remote-agent-builtin-hosting.js';
import { gateShareDirectExecution, type ShareDirectGuestExecution } from './providerShareDirectInboundGateCore.js';
import type { ShareMemberEffects } from './providerShareMembershipCore.js';

type Check = () => void;
type ShareGuestAccess = { shareId: string; memberId: string; providerId: string };
type DispatchDelegationPorts = Required<Pick<
  InboundDispatchPorts,
  | 'delegatedProviderShareGuestAccess'
  | 'locallyProvenProviderShareDelegation'
  | 'delegatedProviderShareLeases'
  | 'invalidateProviderShareDelegation'
>>;
type DispatchDelegatedLeaseRow = ReturnType<DispatchDelegationPorts['delegatedProviderShareLeases']>[number];

export const HOST_SHARE_DELEGATION_PORT_CLASSES = Object.freeze({
  delegatedProviderShareGuestAccess: 'read',
  locallyProvenProviderShareDelegation: 'read',
  delegatedProviderShareLeases: 'read',
  invalidateProviderShareDelegation: 'read',
} as const satisfies Record<keyof DispatchDelegationPorts, 'read'>);

export interface ShareDelegatedLeaseRow {
  readonly peer: string;
  readonly sessionId: string;
  readonly ownerDeviceId: string;
  readonly generation: string;
  readonly cleanupEpoch: number;
  readonly nonce: string;
  readonly availability: boolean;
  readonly linkedShareAgentNet?: true;
  readonly standbyOnly: boolean;
  readonly access?: Readonly<ShareGuestAccess>;
  readonly model?: string;
  readonly wallUntil?: number;
  readonly monoUntil?: number;
  readonly standby?: Readonly<{ only?: boolean; limit: number | null; agentKind: 'claude-code' | 'codex' | 'pi' }>;
}

export interface ShareDelegationProofInput {
  readonly shareId: string;
  readonly memberId: string;
  readonly guestDeviceId: string;
  readonly executorDeviceId: string;
}

export interface ShareDelegationProof {
  readonly active: true;
  readonly generation: string;
  readonly ownerDeviceId: string;
  readonly expiresAt: number;
  readonly proofId?: string;
}

export interface ShareDelegationGuard {
  current(): void;
  check(): void;
  readonly signal: AbortSignal;
}

export interface ShareOwnerInboundDelegationPort {
  readonly signal: AbortSignal;
  guestAccess(controller: string): ShareGuestAccess | null;
  taskAccess(controller: string, sessionId: string): ShareGuestAccess | null;
  denial?(controller: string): string | null;
  fence(controller: string): 'none' | 'clean' | 'pending_cleanup' | 'unreadable';
  leases(): ReadonlyArray<ShareDelegatedLeaseRow>;
  invalidate(peer: string, sessionId: string, nonce: string, guard: ShareDelegationGuard): void;
  proof(input: ShareDelegationProofInput, generation?: string, linked?: boolean): ShareDelegationProof | null;
  prepareAvailability?(controller: string): Promise<void>;
  locallyProven?(controller: string): boolean;
}

export interface ShareOwnerInboundModelAccess {
  read(providerId: string, memberId?: string): {
    models?: readonly string[] | null;
    providerModels: readonly string[] | null;
  };
  allows(providerId: string, model: string, memberId?: string): boolean;
}

export type ShareOwnerInboundGuestExecution = Required<Pick<
  RemoteAgentHostDeps,
  'providerAccess' | 'bindGuestProviderRoute' | 'captureGuestExecution' | 'reshare'
>>;

export interface OwnerInboundShareSession {
  readonly ownerScope: string;
  readonly ownerDeviceId: string;
  runtimeKey(): string | null;
  policyRevision(): number;
  captureOwner(): Check;
  captureReadOwner?(): Check;
  captureWritable(): Check;
  readonly access: ProviderShareAccessPort;
  readonly guest: ShareOwnerInboundGuestExecution;
  readonly pruneReshares: ShareMemberEffects['pruneReshares'];
  readonly models: ShareOwnerInboundModelAccess;
  assertPluginEngineBudget(providerId: string, memberId: string): void;
  readonly delegation?: ShareOwnerInboundDelegationPort | null;
}

export interface OwnerInboundPluginRemoteUse {
  isOfferedToGuests(providerId: string): boolean;
  isModelTurnedOff(providerId: string, model?: string): boolean;
}

export interface OwnerInboundNormalPorts {
  current(): boolean;
  assertCurrent(): void;
  refuseWhileHeld(): void;
  businessWriteHold?(): boolean;
  assertAccepting?(): void;
  isControllerAuthorized(controller: string): boolean;
  remoteModels?(providerId: string): string[] | null;
  pluginEngines: {
    supportsHostToolsOnly(providerId: string): boolean;
    isOffered(providerId: string, model?: string): boolean;
    start: NonNullable<RemoteAgentHostDeps['pluginEngines']>['start'];
  };
  pluginRemoteUse: OwnerInboundPluginRemoteUse;
  builtin?: HostBuiltinRemoteHosting | null;
  startGuestHosted?: RemoteAgentHostDeps['startHosted'];
  groupRelay?: RemoteAgentHostDeps['groupRelay'];
  sharedGroupStatus?: RemoteAgentHandler['sharedGroupStatus'];
  canSwitchLocalAccount?: RemoteAgentHostDeps['canSwitchLocalAccount'];
  directGuestExecution?: ShareDirectGuestExecution;
  managedSkills?: RemoteAgentHostDeps['managedSkills'];
  now?: () => number;
}

export type OwnerInboundRunHostControl = Pick<
  RemoteAgentHost,
  'revalidateModelAccess' | 'abortControllers' | 'abortReshare'
>;

interface PinnedSession {
  readonly session: OwnerInboundShareSession;
  readonly runtimeKey: string;
  readonly policyRevision: number;
  readonly accessRevision: number | undefined;
  readonly ownerCheck: Check;
  readonly generationEpoch: number;
}

function unavailable(message = 'Shared provider inbound access is unavailable'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function expired(message = 'Shared provider inbound authorization expired'): never {
  throwIpcError('PERMISSION_DENIED', message);
}

function ready(check: Check): boolean {
  try {
    check();
    return true;
  } catch {
    return false;
  }
}

function fallbackAccess(peer: string): ShareGuestAccess {
  const parsed = parseProviderSharePeer(peer);
  return {
    shareId: parsed?.shareId ?? '',
    memberId: parsed?.role === 'guest' ? parsed.memberId : '',
    providerId: '',
  };
}

function isSessionShapeValid(session: OwnerInboundShareSession | null): session is OwnerInboundShareSession {
  return !!session
    && typeof session.ownerScope === 'string' && session.ownerScope.length > 0
    && typeof session.ownerDeviceId === 'string' && session.ownerDeviceId.length > 0
    && typeof session.runtimeKey === 'function'
    && typeof session.policyRevision === 'function'
    && typeof session.captureOwner === 'function'
    && typeof session.captureWritable === 'function'
    && typeof session.access?.guestAccess === 'function'
    && typeof session.access?.ensureKnown === 'function'
    && typeof session.access?.hasShares === 'function'
    && typeof session.guest?.providerAccess?.resolve === 'function'
    && typeof session.guest?.providerAccess?.isAllowed === 'function'
    && typeof session.guest?.bindGuestProviderRoute === 'function'
    && typeof session.guest?.captureGuestExecution === 'function'
    && typeof session.guest?.reshare?.sync === 'function'
    && typeof session.guest?.reshare?.allows === 'function'
    && typeof session.pruneReshares === 'function'
    && typeof session.models?.read === 'function'
    && typeof session.models?.allows === 'function';
}

export function createProviderShareOwnerInboundCore(
  live: () => OwnerInboundShareSession | null,
  normal: OwnerInboundNormalPorts,
) {
  const now = normal.now ?? Date.now;
  let lastSession: OwnerInboundShareSession | null = null;
  let lastRuntimeKey: string | null = null;
  let lastPolicyRevision: number | null = null;
  let lastAccessRevision: number | undefined;
  let lastOwnerCheck: Check | null = null;
  let hasObservedLive = false;
  let generationEpoch = 0;
  let observedGenerationEpoch = 0;
  let accessEpoch = 0;
  const insightReceipts = new WeakMap<object, { session: OwnerInboundShareSession; check: Check }>();

  const isHeld = () => normal.businessWriteHold?.() === true;

  function clearActiveSession(): void {
    if (lastSession === null) return;
    lastSession = null;
    lastRuntimeKey = null;
    lastPolicyRevision = null;
    lastAccessRevision = undefined;
    lastOwnerCheck = null;
    generationEpoch++;
    accessEpoch++;
  }

  function resolveActiveSession(): PinnedSession | null {
    if (!normal.current()) {
      clearActiveSession();
      return null;
    }
    try {
      const session = live();
      if (!isSessionShapeValid(session)) {
        clearActiveSession();
        return null;
      }
      const runtimeKey = session.runtimeKey();
      const policyRevision = session.policyRevision();
      if (!runtimeKey || !Number.isSafeInteger(policyRevision)) {
        clearActiveSession();
        return null;
      }
      const ownerCheck = session.captureOwner();
      ownerCheck();
      const accessRevision = session.access.revision?.();
      const ownerRotated = lastOwnerCheck !== null && !ready(lastOwnerCheck);
      const generationChanged =
        session !== lastSession
        || runtimeKey !== lastRuntimeKey
        || policyRevision !== lastPolicyRevision
        || ownerRotated;
      const accessChanged = accessRevision !== lastAccessRevision;
      if (generationChanged) {
        const initialBind = !hasObservedLive && lastSession === null;
        lastSession = session;
        lastRuntimeKey = runtimeKey;
        lastPolicyRevision = policyRevision;
        lastAccessRevision = accessRevision;
        lastOwnerCheck = ownerCheck;
        hasObservedLive = true;
        generationEpoch++;
        if (initialBind) observedGenerationEpoch = generationEpoch;
        accessEpoch++;
      } else if (accessChanged) {
        lastAccessRevision = accessRevision;
        accessEpoch++;
      }
      return {
        session,
        runtimeKey,
        policyRevision,
        accessRevision,
        ownerCheck,
        generationEpoch,
      };
    } catch {
      clearActiveSession();
      return null;
    }
  }

  function resolveLiveSessionForHoldRead(): { session: OwnerInboundShareSession; ownerCheck: Check } | null {
    if (!normal.current()) return null;
    try {
      const session = live();
      if (!isSessionShapeValid(session)) return null;
      const ownerCheck = session.captureReadOwner ? session.captureReadOwner() : session.captureOwner();
      ownerCheck();
      return { session, ownerCheck };
    } catch {
      return null;
    }
  }

  function isPinnedCurrent(pinned: PinnedSession): boolean {
    if (pinned.generationEpoch !== generationEpoch || !normal.current() || !ready(pinned.ownerCheck)) return false;
    try {
      return live() === pinned.session
        && pinned.session.runtimeKey() === pinned.runtimeKey
        && pinned.session.policyRevision() === pinned.policyRevision;
    } catch {
      return false;
    }
  }

  function ownedGuestAccess(pinned: PinnedSession, controller: string): ShareGuestAccess | null {
    if (!isProviderSharePeer(controller)) return null;
    try {
      const access = pinned.session.access.guestAccess(controller);
      return isPinnedCurrent(pinned) ? access : null;
    } catch {
      return null;
    }
  }

  function delegatedGuestAccess(pinned: PinnedSession, controller: string): ShareGuestAccess | null {
    if (!isProviderSharePeer(controller)) return null;
    const delegation = pinned.session.delegation;
    if (!delegation || delegation.signal.aborted) return null;
    try {
      const access = delegation.guestAccess(controller);
      return isPinnedCurrent(pinned) ? access : null;
    } catch {
      return null;
    }
  }

  const dispatchDelegationPorts: DispatchDelegationPorts = {
    delegatedProviderShareGuestAccess(controller: string) {
      const pinned = resolveActiveSession();
      return pinned ? delegatedGuestAccess(pinned, controller) : null;
    },
    locallyProvenProviderShareDelegation(controller: string) {
      const parsed = parseProviderSharePeer(controller);
      if (parsed?.role !== 'guest') return false;
      const pinned = resolveActiveSession();
      const delegation = pinned?.session.delegation;
      if (!pinned || !delegation || delegation.signal.aborted) return false;
      if (parsed.deviceId === pinned.session.ownerDeviceId) return false;
      try {
        if (delegation.locallyProven) return delegation.locallyProven(controller) === true && isPinnedCurrent(pinned);
        if (delegation.fence(controller) !== 'none') return false;
        const rows = delegation.leases().filter(row => row.peer === controller && !row.availability);
        if (!rows.length) return false;
        const subject: ShareDelegationProofInput = {
          shareId: parsed.shareId,
          memberId: parsed.memberId,
          guestDeviceId: parsed.deviceId,
          executorDeviceId: pinned.session.ownerDeviceId,
        };
        let nativeProof: ShareDelegationProof | null | undefined;
        let linkedProof: ShareDelegationProof | null | undefined;
        const proofFor = (linked?: true) => linked
          ? (linkedProof ??= delegation.proof(subject, undefined, true))
          : (nativeProof ??= delegation.proof(subject, undefined, false));
        const currentWall = now();
        const proven = rows.some(row => {
          const allowed = row.standbyOnly
            ? delegation.guestAccess(controller) !== null
            : delegation.taskAccess(controller, row.sessionId) !== null;
          if (!allowed) return false;
          const proof = proofFor(row.linkedShareAgentNet);
          return proof?.active === true
            && proof.ownerDeviceId === row.ownerDeviceId
            && proof.expiresAt > currentWall
            && !!proof.proofId;
        });
        return proven && isPinnedCurrent(pinned);
      } catch {
        return false;
      }
    },
    delegatedProviderShareLeases() {
      const active = resolveLiveSessionForHoldRead();
      const delegation = active?.session.delegation;
      if (!active || !delegation || delegation.signal.aborted) return [];
      try {
        const rows = delegation.leases();
        if (!normal.current() || live() !== active.session || !ready(active.ownerCheck)) return [];
        return rows.map((row): DispatchDelegatedLeaseRow => {
          const access = row.access
            ? { shareId: row.access.shareId, memberId: row.access.memberId, providerId: row.access.providerId }
            : (delegation.taskAccess(row.peer, row.sessionId)
              ?? delegation.guestAccess(row.peer)
              ?? fallbackAccess(row.peer));
          return {
            peer: row.peer,
            sessionId: row.sessionId,
            lease: {
              ownerScope: active.session.ownerScope,
              ownerDeviceId: row.ownerDeviceId,
              access,
              model: row.model ?? '',
              generation: row.generation,
              ...(row.availability ? { availability: true } : {}),
              ...(row.linkedShareAgentNet ? { linkedShareAgentNet: true as const } : {}),
              cleanupEpoch: row.cleanupEpoch,
              wallUntil: row.wallUntil ?? 0,
              monoUntil: row.monoUntil ?? 0,
              nonce: row.nonce,
            },
          };
        });
      } catch {
        return [];
      }
    },
    invalidateProviderShareDelegation(peer: string, sessionId: string, nonce: string) {
      const active = resolveLiveSessionForHoldRead();
      const delegation = active?.session.delegation;
      if (!active || !delegation || delegation.signal.aborted) return;
      const assertSession = () => {
        if (!normal.current() || live() !== active.session) expired();
        active.ownerCheck();
      };
      try {
        delegation.invalidate(peer, sessionId, nonce, {
          current: assertSession,
          check: assertSession,
          signal: delegation.signal,
        });
      } catch {
        return;
      }
    },
  };

  function isControllerAuthorized(controller: string): boolean {
    if (!isProviderSharePeer(controller)) return normal.isControllerAuthorized(controller);
    const pinned = resolveActiveSession();
    if (!pinned) return false;
    return ownedGuestAccess(pinned, controller) !== null || delegatedGuestAccess(pinned, controller) !== null;
  }

  const providerShareAccess: ProviderShareAccessPort = {
    guestAccess(controller: string) {
      const pinned = resolveActiveSession();
      if (!pinned) return null;
      return ownedGuestAccess(pinned, controller) ?? delegatedGuestAccess(pinned, controller);
    },
    catalogGuestAccess(controller: string) {
      const pinned = resolveActiveSession();
      return pinned ? ownedGuestAccess(pinned, controller) : null;
    },
    revision() {
      resolveActiveSession();
      return accessEpoch;
    },
    async ensureKnown(controller: string) {
      if (parseProviderSharePeer(controller)?.role !== 'guest') return;
      const pinned = resolveActiveSession();
      if (!pinned) return;
      if (
        ownedGuestAccess(pinned, controller)
        || dispatchDelegationPorts.locallyProvenProviderShareDelegation(controller)
        || delegatedGuestAccess(pinned, controller)
      ) {
        return;
      }
      if (pinned.session.delegation?.prepareAvailability) {
        try {
          await pinned.session.delegation.prepareAvailability(controller);
        } catch {
          if (!isPinnedCurrent(pinned)) return;
        }
        if (!isPinnedCurrent(pinned)) return;
        if (ownedGuestAccess(pinned, controller) || delegatedGuestAccess(pinned, controller)) return;
      }
      await pinned.session.access.ensureKnown(controller);
    },
    hasShares() {
      const pinned = resolveActiveSession();
      if (!pinned) return false;
      try {
        return pinned.session.access.hasShares();
      } catch {
        return false;
      }
    },
    denial(controller: string) {
      if (!isProviderSharePeer(controller)) return null;
      const pinned = resolveActiveSession();
      if (!pinned) {
        const holdRead = resolveLiveSessionForHoldRead();
        if (!holdRead) return 'host-not-running';
        try {
          return holdRead.session.access.denial?.(controller) ?? 'host-not-running';
        } catch {
          return 'host-not-running';
        }
      }
      if (ownedGuestAccess(pinned, controller) || delegatedGuestAccess(pinned, controller)) return null;
      let ownedDenial: string | null = null;
      try {
        ownedDenial = pinned.session.access.denial?.(controller) ?? null;
      } catch {
        ownedDenial = 'host-scope-stale';
      }
      if (
        ownedDenial === null
        || ownedDenial === 'share-unknown'
        || ownedDenial === 'share-on-other-device'
        || ownedDenial === 'host-not-running'
        || ownedDenial === 'snapshot-not-loaded'
      ) {
        try {
          return pinned.session.delegation?.denial?.(controller) ?? ownedDenial ?? 'share-unknown';
        } catch {
          return ownedDenial ?? 'share-unknown';
        }
      }
      return ownedDenial;
    },
    remoteModels(providerId: string) {
      const pinned = resolveActiveSession();
      if (!pinned?.session.access.remoteModels) {
        try {
          return normal.remoteModels?.(providerId) ?? null;
        } catch {
          return null;
        }
      }
      try {
        return pinned.session.access.remoteModels(providerId);
      } catch {
        return [];
      }
    },
    modelAllowed(controller: string, providerId: string, model: string) {
      const pinned = resolveActiveSession();
      if (!pinned) return false;
      return pinned.session.access.modelAllowed?.(controller, providerId, model) ?? false;
    },
    hasExplicitModelSelection(controller: string, providerId: string) {
      const pinned = resolveActiveSession();
      if (!pinned) return false;
      return pinned.session.access.hasExplicitModelSelection?.(controller, providerId) ?? false;
    },
    refreshPluginEngine(providerId: string) {
      const pinned = resolveActiveSession();
      if (!pinned) return;
      pinned.session.access.refreshPluginEngine?.(providerId);
    },
    async insights(controller: string, request: unknown) {
      const pinned = resolveActiveSession();
      if (!pinned?.session.access.insights) expired();
      const result = await pinned.session.access.insights(controller, request);
      if (!isPinnedCurrent(pinned) || pinned.session.access.revision?.() !== pinned.accessRevision) expired();
      if (result && typeof result === 'object') {
        insightReceipts.set(result, {
          session: pinned.session,
          check: () => {
            if (!isPinnedCurrent(pinned) || pinned.session.access.revision?.() !== pinned.accessRevision) expired();
          },
        });
      }
      return result;
    },
    insightsCurrent(controller: string, result: unknown) {
      if (!result || typeof result !== 'object') return false;
      const receipt = insightReceipts.get(result);
      if (!receipt || !ready(receipt.check)) return false;
      return receipt.session.access.insightsCurrent?.(controller, result) === true;
    },
    async agentNetLink(controller: string, request: unknown) {
      const pinned = resolveActiveSession();
      if (!pinned?.session.access.agentNetLink || !ownedGuestAccess(pinned, controller)) expired();
      const result = await pinned.session.access.agentNetLink(controller, request);
      if (!isPinnedCurrent(pinned) || !ownedGuestAccess(pinned, controller)) expired();
      return result;
    },
  };

  const hasPluginBudgetPort = (session: OwnerInboundShareSession): boolean =>
    typeof session.assertPluginEngineBudget === 'function';

  const pluginEngines: NonNullable<RemoteAgentHostDeps['pluginEngines']> = {
    canUse(controller: string) {
      if (!isProviderSharePeer(controller)) return normal.isControllerAuthorized(controller);
      const pinned = resolveActiveSession();
      const owned = pinned ? ownedGuestAccess(pinned, controller) : null;
      return !!pinned
        && !!owned
        && hasPluginBudgetPort(pinned.session)
        && isControllerAuthorized(controller)
        && normal.pluginRemoteUse.isOfferedToGuests(owned.providerId);
    },
    supportsHostToolsOnly: providerId => normal.pluginEngines.supportsHostToolsOnly(providerId),
    isOffered(providerId: string, controller: string, model?: string) {
      if (!isProviderSharePeer(controller)) {
        return !isHeld()
          && normal.isControllerAuthorized(controller)
          && normal.pluginEngines.isOffered(providerId, model);
      }
      if (isHeld() || !isControllerAuthorized(controller)) return false;
      if (normal.pluginRemoteUse.isModelTurnedOff(providerId, model)) return false;
      const pinned = resolveActiveSession();
      const owned = pinned ? ownedGuestAccess(pinned, controller) : null;
      if (!pinned || !owned || owned.providerId !== providerId || !hasPluginBudgetPort(pinned.session)) return false;
      if (!normal.pluginRemoteUse.isOfferedToGuests(providerId)) return false;
      if (model === undefined) return true;
      const accessAllows = pinned.session.access.modelAllowed
        ? pinned.session.access.modelAllowed(controller, providerId, model)
        : true;
      return accessAllows && pinned.session.models.allows(providerId, model, owned.memberId);
    },
    assertBudget(providerId: string, controller: string) {
      if (!isProviderSharePeer(controller)) return;
      const pinned = resolveActiveSession();
      const owned = pinned ? ownedGuestAccess(pinned, controller) : null;
      if (!pinned || !owned || owned.providerId !== providerId) {
        throw new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] Shared plugin engine access expired');
      }
      if (!hasPluginBudgetPort(pinned.session)) {
        throw new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] Shared plugin engine budget check is unavailable');
      }
      pinned.session.assertPluginEngineBudget(providerId, owned.memberId);
    },
    async start(input) {
      normal.refuseWhileHeld();
      normal.assertCurrent();
      if (!input.guest) return normal.pluginEngines.start(input);
      const pinned = resolveActiveSession();
      if (!pinned) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Shared plugin engine session is unavailable');
      if (!hasPluginBudgetPort(pinned.session)) {
        throw new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] Shared plugin engine budget check is unavailable');
      }
      const writable = pinned.session.captureWritable();
      writable();
      input.assertStartupCurrent?.();
      const handle = await normal.pluginEngines.start(input);
      if (isHeld() || !isPinnedCurrent(pinned) || !ready(writable)) {
        await handle.close().catch(() => {});
        throw new Error('[REMOTE_AGENT_UNAVAILABLE] Shared plugin engine session rotated');
      }
      try {
        input.assertStartupCurrent?.();
      } catch (error) {
        await handle.close().catch(() => {});
        throw error;
      }
      return handle;
    },
  };

  const providerAccess: Required<NonNullable<RemoteAgentHostDeps['providerAccess']>> = {
    async resolve(kind, model, providerId, controller, sessionId, context) {
      if (!isProviderSharePeer(controller)) {
        return normal.builtin?.providerAccess.resolve(kind, model, providerId, controller, sessionId, context) ?? null;
      }
      if (isHeld()) return null;
      const pinned = resolveActiveSession();
      if (!pinned) return null;
      const resolvedId = await pinned.session.guest.providerAccess.resolve(
        kind,
        model,
        providerId,
        controller,
        sessionId,
        context,
      );
      return !isHeld() && isPinnedCurrent(pinned) ? resolvedId : null;
    },
    isAllowed(providerId, controller, model, sessionId, purpose) {
      if (!isProviderSharePeer(controller)) {
        return normal.builtin?.providerAccess.isAllowed(providerId, controller, model, sessionId, purpose) ?? false;
      }
      if (isHeld()) return false;
      const pinned = resolveActiveSession();
      return !!pinned && pinned.session.guest.providerAccess.isAllowed(providerId, controller, model, sessionId, purpose);
    },
    async models(kind, providerId, controller, sessionId) {
      if (!isProviderSharePeer(controller)) {
        return normal.builtin?.providerAccess.models?.(kind, providerId, controller, sessionId) ?? [];
      }
      const pinned = resolveActiveSession();
      if (!pinned?.session.guest.providerAccess.models) return [];
      const list = await pinned.session.guest.providerAccess.models(kind, providerId, controller, sessionId);
      return isPinnedCurrent(pinned) ? list : [];
    },
    restricted(providerId, controller, sessionId) {
      if (!isProviderSharePeer(controller)) {
        return normal.builtin?.providerAccess.restricted?.(providerId, controller, sessionId) ?? true;
      }
      const pinned = resolveActiveSession();
      return pinned?.session.guest.providerAccess.restricted
        ? pinned.session.guest.providerAccess.restricted(providerId, controller, sessionId)
        : true;
    },
  };

  const bindGuestProviderRoute: NonNullable<RemoteAgentHostDeps['bindGuestProviderRoute']> = async input => {
    if (isHeld()) return null;
    const pinned = resolveActiveSession();
    if (!pinned) return null;
    let writable: Check;
    try {
      writable = pinned.session.captureWritable();
      writable();
    } catch {
      return null;
    }
    const pinnedCurrent = () => input.isCurrent() && !isHeld() && isPinnedCurrent(pinned) && ready(writable);
    if (!pinnedCurrent()) return null;
    const bound = await pinned.session.guest.bindGuestProviderRoute({ ...input, isCurrent: pinnedCurrent });
    if (!bound) return null;
    if (!pinnedCurrent()) {
      bound.release();
      return null;
    }
    return {
      ...bound,
      ...(bound.allowsModel ? {
        allowsModel: async (model: string) => pinnedCurrent()
          && await bound.allowsModel!(model) === true
          && pinnedCurrent(),
      } : {}),
    };
  };

  const captureGuestExecution: NonNullable<RemoteAgentHostDeps['captureGuestExecution']> = controller => {
    normal.refuseWhileHeld();
    normal.assertCurrent();
    const pinned = resolveActiveSession();
    if (!pinned) unavailable();
    const writable = pinned.session.captureWritable();
    writable();
    const inner = pinned.session.guest.captureGuestExecution(controller);
    return {
      current: () => normal.current() && !isHeld() && isPinnedCurrent(pinned) && ready(writable) && inner.current(),
      recordGuestUsage(peer, sample, sessionId) {
        if (peer !== controller || !normal.current() || isHeld() || !isPinnedCurrent(pinned)) expired();
        writable();
        inner.recordGuestUsage(peer, sample, sessionId);
      },
    };
  };

  const reshare: Required<NonNullable<RemoteAgentHostDeps['reshare']>> = {
    canUse(controller) {
      const pinned = resolveActiveSession();
      return !!pinned && pinned.session.guest.reshare.canUse?.(controller) === true;
    },
    async sync(controller, entries, batch) {
      normal.refuseWhileHeld();
      normal.assertCurrent();
      const pinned = resolveActiveSession();
      if (!pinned) unavailable();
      const writable = pinned.session.captureWritable();
      writable();
      const result = await pinned.session.guest.reshare.sync(controller, entries, batch);
      if (isHeld() || !isPinnedCurrent(pinned) || !ready(writable)) expired();
      return result;
    },
    allows(controller, reshareKey) {
      const pinned = resolveActiveSession();
      return !!pinned && pinned.session.guest.reshare.allows(controller, reshareKey);
    },
  };

  const startHosted: RemoteAgentHostDeps['startHosted'] = async input => {
    normal.refuseWhileHeld();
    normal.assertCurrent();
    if (!input.guest) {
      if (!normal.builtin) {
        throw new Error('[REMOTE_AGENT_UNSUPPORTED] Built-in remote agent hosting is not available on Node Host');
      }
      return normal.builtin.startHosted(input);
    }
    if (!normal.startGuestHosted) {
      throw new Error('[REMOTE_AGENT_UNSUPPORTED] Shared-provider guest hosting is not configured');
    }
    const pinned = resolveActiveSession();
    if (!pinned) throw new Error('[REMOTE_AGENT_UNAVAILABLE] Shared guest execution session is unavailable');
    const writable = pinned.session.captureWritable();
    writable();
    input.assertStartupCurrent?.();
    const handle = await normal.startGuestHosted(input);
    if (isHeld() || !isPinnedCurrent(pinned) || !ready(writable)) {
      await handle.close().catch(() => {});
      throw new Error('[REMOTE_AGENT_UNAVAILABLE] Shared guest execution session rotated');
    }
    try {
      input.assertStartupCurrent?.();
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    return handle;
  };

  const forkHosted: RemoteAgentHostDeps['forkHosted'] = normal.builtin
    ? async (kind, options) => {
      normal.refuseWhileHeld();
      normal.assertCurrent();
      return normal.builtin!.forkHosted(kind, options);
    }
    : undefined;

  const groupRelay: RemoteAgentHostDeps['groupRelay'] = normal.groupRelay ? (() => {
    const base = normal.groupRelay!;
    const active = () => !isHeld() && normal.current() && resolveActiveSession() !== null;
    const requireActive = () => { if (!active()) unavailable('Shared provider group relay is unavailable'); };
    return {
      plan: async input => {
        if (isHeld() || !normal.current()) return { kind: 'unavailable' };
        const pinned = resolveActiveSession();
        if (!pinned) return { kind: 'unavailable' };
        const result = await base.plan(input);
        if (!isHeld() && normal.current() && isPinnedCurrent(pinned)) return result;
        if (result && result.kind !== 'unavailable') { try { result.load?.release(); } catch {} }
        return { kind: 'unavailable' };
      },
      connect: device => { requireActive(); return base.connect(device); },
      ...(base.bindFastPolicy ? { bindFastPolicy: async input => { requireActive(); await base.bindFastPolicy!(input); requireActive(); } } : {}),
      ...(base.canSwitchMemberAccount ? { canSwitchMemberAccount: async input => active() && await base.canSwitchMemberAccount!(input) === true && active() } : {}),
      ...(base.isMemberAllowed ? { isMemberAllowed: (providerId, memberKey) => active() && base.isMemberAllowed!(providerId, memberKey) } : {}),
      ...(base.isSwitchMemberCurrent ? { isSwitchMemberCurrent: (providerId, member, reshareKey) => active() && base.isSwitchMemberCurrent!(providerId, member, reshareKey) } : {}),
      ...(base.noteReshareDenied ? { noteReshareDenied: (device, key) => { requireActive(); base.noteReshareDenied!(device, key); } } : {}),
      noteStartFailure: (providerId, member, error, model) => active() && base.noteStartFailure(providerId, member, error, model),
      noteRunFailure: (providerId, member, error, model) => active() && base.noteRunFailure(providerId, member, error, model),
      trackRun: (providerId, memberKey) => { requireActive(); return base.trackRun(providerId, memberKey); },
      forget: async (device, key) => { requireActive(); await base.forget(device, key); },
    };
  })() : undefined;

  const canSwitchLocalAccount: RemoteAgentHostDeps['canSwitchLocalAccount'] = normal.canSwitchLocalAccount
    ? async input => {
      if (isHeld() || !normal.current()) return false;
      const pinned = resolveActiveSession();
      if (!pinned) return false;
      const ok = await normal.canSwitchLocalAccount!(input);
      return ok === true && !isHeld() && normal.current() && isPinnedCurrent(pinned);
    }
    : undefined;

  const sharing = () => !isHeld() && normal.current() && resolveActiveSession() !== null;
  const directGuestExecution = normal.directGuestExecution && gateShareDirectExecution(normal.directGuestExecution, {
    active: sharing,
    assertActive() { if (!sharing()) unavailable('Shared execution is unavailable'); },
  });

  const remoteAgentHostDeps = {
    ...(normal.builtin ? {
      isAgentAvailable: (kind: RemoteAgentKind) => normal.builtin!.isAgentAvailable(kind),
      bindOwnerProviderRoute: normal.builtin.bindOwnerProviderRoute,
      ownerModelAllowed: normal.builtin.ownerModelAllowed,
      readHostedSessionProvider: normal.builtin.readHostedSessionProvider,
      purgeHostedTranscripts: normal.builtin.purgeHostedTranscripts,
      getTextGenerator: normal.builtin.getTextGenerator,
      textAdmission: normal.builtin.textAdmission,
      textReservePercent: normal.builtin.textReservePercent,
      ...(normal.builtin.fastPolicy ? { fastPolicy: normal.builtin.fastPolicy } : {}),
      ...(normal.builtin.settleContextWindowBudget
        ? { settleContextWindowBudget: normal.builtin.settleContextWindowBudget }
        : {}),
    } : {
      isAgentAvailable: () => false,
    }),
    startHosted,
    ...(forkHosted ? { forkHosted } : {}),
    pluginEngines,
    ...(normal.managedSkills ? { managedSkills: normal.managedSkills } : {}),
    isControllerAuthorized,
    controllerTrust: (controller: string) => (isProviderSharePeer(controller) ? 'guest' : 'owner'),
    withPollAuthorizationSnapshot: <T>(read: () => T) => read(),
    providerAccess,
    bindGuestProviderRoute,
    captureGuestExecution,
    reshare,
    ...(groupRelay ? { groupRelay } : {}),
    ...(canSwitchLocalAccount ? { canSwitchLocalAccount } : {}),
    ...(directGuestExecution ? { directGuestExecution } : {}),
  } satisfies Pick<
    RemoteAgentHostDeps,
    | 'isAgentAvailable'
    | 'startHosted'
    | 'forkHosted'
    | 'pluginEngines'
    | 'managedSkills'
    | 'isControllerAuthorized'
    | 'controllerTrust'
    | 'withPollAuthorizationSnapshot'
    | 'providerAccess'
    | 'bindGuestProviderRoute'
    | 'captureGuestExecution'
    | 'reshare'
    | 'groupRelay'
    | 'canSwitchLocalAccount'
    | 'directGuestExecution'
    | 'bindOwnerProviderRoute'
    | 'ownerModelAllowed'
    | 'readHostedSessionProvider'
    | 'purgeHostedTranscripts'
    | 'fastPolicy'
    | 'settleContextWindowBudget'
    | 'getTextGenerator'
    | 'textAdmission'
    | 'textReservePercent'
  >;

  function createRemoteAgentHandler(host: RemoteAgentHost): RemoteAgentHandler {
    return {
      handle: async (controller, raw) => {
        normal.assertCurrent();
        const request = raw && typeof raw === 'object' ? raw as { op?: unknown; action?: unknown } : undefined;
        const op = request?.op;
        const textDelivery = op === 'text' && (request?.action === 'read' || request?.action === 'release');
        if (op !== 'poll' && op !== 'push' && op !== 'close' && op !== 'reply' && !textDelivery) normal.assertAccepting?.();
        if (op !== 'caps' && op !== 'poll' && op !== 'close' && op !== 'reply') normal.refuseWhileHeld();
        return host.handle(controller, raw);
      },
      abortAll: reason => {
        void host.abortAll(reason);
      },
      abortControllers: match => host.abortControllers(match),
      purgeControllers: async (match, requireComplete) => {
        normal.refuseWhileHeld();
        normal.assertCurrent();
        const pinned = resolveActiveSession();
        if (!pinned) unavailable();
        const writable = pinned.session.captureWritable();
        writable();
        const guard = () => {
          normal.refuseWhileHeld();
          normal.assertCurrent();
          if (isHeld() || !isPinnedCurrent(pinned) || !ready(writable)) expired();
        };
        const guardedMatch = (controller: string) => {
          guard();
          return match(controller);
        };
        await host.purgeControllers(guardedMatch, requireComplete, guard);
        guard();
      },
      abortReshare: (match, reshareKey) => host.abortReshare(match, reshareKey),
      revalidateModelAccess: () => host.revalidateModelAccess(),
      activeControllers: () => host.activeControllers(),
      limitUsage: () => host.limitUsage(),
      turnRunningControllers: () => host.turnRunningControllers(),
      ...(normal.sharedGroupStatus ? {
        sharedGroupStatus: async (providerId, guestController) => {
          if (isHeld() || !normal.current()) return null;
          const pinned = resolveActiveSession();
          if (!pinned) return null;
          if (guestController !== undefined) {
            if (!isProviderSharePeer(guestController)) return null;
            const access = ownedGuestAccess(pinned, guestController);
            if (!access || access.providerId !== providerId) return null;
          }
          const result = await normal.sharedGroupStatus!(providerId, guestController);
          if (isHeld() || !normal.current() || !isPinnedCurrent(pinned)) return null;
          if (guestController !== undefined && ownedGuestAccess(pinned, guestController)?.providerId !== providerId) return null;
          return result;
        },
      } : {}),
    };
  }

  const membership: Pick<ShareMemberEffects, 'pruneReshares'> = {
    async pruneReshares(match, check) {
      normal.refuseWhileHeld();
      normal.assertCurrent();
      const pinned = resolveActiveSession();
      if (!pinned) unavailable();
      const writable = pinned.session.captureWritable();
      writable();
      const pinnedCheck = () => {
        check();
        if (isHeld() || !isPinnedCurrent(pinned) || !ready(writable)) expired();
      };
      return pinned.session.pruneReshares(match, pinnedCheck);
    },
  };

  async function enforceAccessChange(
    host: OwnerInboundRunHostControl,
    match?: (controller: string) => boolean,
  ): Promise<void> {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => host.revalidateModelAccess()),
      Promise.resolve().then(() => host.abortControllers(controller =>
        isProviderSharePeer(controller) && (match?.(controller) === true || !isControllerAuthorized(controller)))),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  }

  async function noteGenerationChange(host: OwnerInboundRunHostControl, force = false): Promise<boolean> {
    resolveActiveSession();
    const targetEpoch = generationEpoch;
    const rotated = force || targetEpoch !== observedGenerationEpoch;
    if (!rotated) return false;
    await enforceAccessChange(host, () => true);
    if (targetEpoch > observedGenerationEpoch) {
      observedGenerationEpoch = targetEpoch;
    }
    return true;
  }

  async function abortReshare(
    host: OwnerInboundRunHostControl,
    match: (controller: string) => boolean,
    reshareKey: string,
  ): Promise<void> {
    await host.abortReshare(controller => isProviderSharePeer(controller) && match(controller), reshareKey);
  }

  return {
    providerShareAccess,
    isControllerAuthorized,
    dispatchDelegationPorts,
    delegationPortHoldClasses: HOST_SHARE_DELEGATION_PORT_CLASSES,
    remoteAgentHostDeps,
    createRemoteAgentHandler,
    membership,
    enforceAccessChange,
    noteGenerationChange,
    abortReshare,
  };
}
