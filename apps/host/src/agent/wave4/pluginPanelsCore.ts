import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getAppCapabilities } from '../../../../desktop/src/main/appCapabilities.js';
import { activeOwnerScopeKey } from '../../../../desktop/src/main/appSessionState.js';
import { isReservedConnectionPluginSlug } from '../../../../desktop/src/main/cindy-brain/connectionAudienceResolver.js';
import { ghostBrokerRedirectPortInstallError } from '../../../../desktop/src/main/cindy-brain/ghostBrokerRedirectPort.js';
import {
  GhostPanelGuestRegistry,
  type GhostPanelGuestRegistryLogger,
  type GhostPanelSlotAcquireResult,
} from '../../../../desktop/src/main/cindy-brain/ghostPanelSlotCore.js';
import { ghostTokenBrokerInstallError } from '../../../../desktop/src/main/cindy-brain/ghostTokenBrokerInstallError.js';
import {
  acquireDocumentPanelSlot,
  panelSlotToken,
  releaseDocumentPanelSlot,
} from '../../../../desktop/src/main/cindy-brain/pluginWindowRepliesCore.js';
import {
  parseGhostPanelMediaUrl,
  resolveGhostPanelMedia,
  type GhostPanelMediaResolved,
} from '../../../../desktop/src/main/cindy-brain/previewGate.js';
import * as ledger from '../../../../desktop/src/main/cindy-media/ledger.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import {
  ghostRequiresCindyAccount,
  isGhostInstallApprovalToken,
  isValidGhostId,
  type GhostManifest,
  type GhostTrustInfo,
  type InstalledGhost,
} from '../../../../desktop/src/shared/ghost.js';
import {
  findInstalledGhostForLocalUpdate,
  installedGhostMutationTargetToken,
  installedGhostStoragePart,
  isGhostInstanceId,
  isPluginInstanceKey,
  resolveInstalledGhost,
} from '../../../../desktop/src/shared/pluginIdentity.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { hostBlobStore } from '../../media-store.js';
import { throwHostPluginInstallError } from '../../plugins/remote-mutation-errors.js';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import { assertHostTaskOwner, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import { createPluginHandoffSource, type PluginHandoffListing } from './plugin43/handoff.js';

type Plugins = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Runtime = Pick<
  Plugins,
  | 'ownerId'
  | 'profileDir'
  | 'current'
  | 'manager'
  | 'handoff'
  | 'getGhostReadOnly'
  | 'getHostToolGhost'
  | 'availableGhostsReadOnly'
  | 'isAvailableForSessionReadOnly'
  | 'bindPanelActivity'
  | 'localUpdateSource'
>;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };

export interface GhostPackageInspectResult {
  manifest: GhostManifest;
  trust: GhostTrustInfo;
  packageSha256: string;
  unsupportedSlots: string[];
  iconDataUrl?: string;
}

export interface Wave4PluginPanelsPorts {
  profileDir: string;
  admission: HostTaskWriteAdmissionDeps;
  lease(): Lease | null;
  plugins(): Runtime | null;
  captureDocument(caller: HostIpcHandlerContext, replyLease: { assertCurrent(): void }): RequestDocumentScope | null;
  log?: GhostPanelGuestRegistryLogger;
  panelSlotTimeoutMs?: number;
}

interface HeldSlot {
  id: string;
  scope: string | undefined;
  revision: string;
  document: string;
  requestId?: string;
}

interface RuntimePanelState {
  registry: GhostPanelGuestRegistry;
  ownerIds: WeakMap<DocumentRegistration, number>;
  slots: WeakMap<DocumentRegistration, Map<string, HeldSlot>>;
  queued: WeakMap<DocumentRegistration, Map<string, HeldSlot>>;
  watched: WeakSet<DocumentRegistration>;
  nextOwnerId: number;
}

export const WAVE4_PLUGIN_PANEL_CHANNELS = [
  'ghosts:inspect',
  'ghosts:acquire-panel-slot',
  'ghosts:release-panel-slot',
  'ghosts:resolve-panel-media',
  'ghosts:handoff-list',
  'ghosts:open-retirement',
] as const;

export type Wave4PluginPanelChannel = typeof WAVE4_PLUGIN_PANEL_CHANNELS[number];

const MAX_PANEL_SCOPE_LENGTH = 512;

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Plugin operation scope changed');
}

function installedPanelTarget(runtime: Runtime, id: string) {
  const ghost = runtime.getHostToolGhost(id);
  if (!ghost || !ghost.enabled || ghost.approval.state !== 'approved' || !ghost.approval.revision ||
      installedGhostStoragePart(ghost) !== id) return null;
  return { id, manifestId: ghost.manifest.id, revision: ghost.approval.revision };
}

function readMediaTargetToken(runtime: Runtime, id: string): string | null {
  const ghost = runtime.manager.readInstalledInstanceTarget(id) ?? runtime.getGhostReadOnly(id);
  if (!ghost) return null;
  if (!getAppCapabilities().canUseCindyAccountServices && ghostRequiresCindyAccount(ghost.manifest)) return null;
  if (!runtime.isAvailableForSessionReadOnly(installedGhostStoragePart(ghost), [ghost])) return null;
  return installedGhostMutationTargetToken(ghost, activeOwnerScopeKey());
}

export function createWave4PluginPanels(ports: Wave4PluginPanelsPorts) {
  let activeRuntime: Runtime | null = null;
  let activePanelState: RuntimePanelState | null = null;

  const handoff = createPluginHandoffSource({
    profileDir: ports.profileDir,
    admission: ports.admission,
    lease: ports.lease,
    plugins: ports.plugins,
    captureDocument: ports.captureDocument,
    open: async () => 'Desktop open required',
  });

  function panelStateFor(runtime: Runtime): RuntimePanelState {
    if (activeRuntime === runtime && activePanelState) return activePanelState;
    activePanelState?.registry.dispose();
    activeRuntime = runtime;
    activePanelState = {
      registry: new GhostPanelGuestRegistry({
        ...(ports.panelSlotTimeoutMs !== undefined ? { timeoutMs: ports.panelSlotTimeoutMs } : {}),
        ...(ports.log ? { log: ports.log } : {}),
      }),
      ownerIds: new WeakMap(),
      slots: new WeakMap(),
      queued: new WeakMap(),
      watched: new WeakSet(),
      nextOwnerId: 0,
    };
    const { registry } = activePanelState;
    runtime.bindPanelActivity(id => registry.hasActiveHolderForInstance(id));
    return activePanelState;
  }

  function registerPanelOwner(state: RuntimePanelState, registration: DocumentRegistration): number {
    let ownerId = state.ownerIds.get(registration);
    if (ownerId === undefined) {
      ownerId = ++state.nextOwnerId;
      state.ownerIds.set(registration, ownerId);
    }
    if (!state.watched.has(registration)) {
      state.watched.add(registration);
      const id = ownerId;
      registration.signal.addEventListener('abort', () => {
        state.slots.delete(registration);
        state.queued.delete(registration);
        state.registry.releaseOwner(id);
      }, { once: true });
    }
    return ownerId;
  }

  function capture(caller: HostIpcHandlerContext, requireDb: boolean) {
    const { callerDocument, signal, assertCallerAuthorized, registerReplyCheck, owner } = caller;
    if (!callerDocument || caller.caller !== 'local' || !assertCallerAuthorized || !registerReplyCheck ||
        !caller.onReplyFinished || getDeviceLinkInvokeContext() || !owner?.dataOwnerId) {
      throwIpcError('PERMISSION_DENIED', 'Original plugin document required');
    }
    const admission = ports.admission;
    const lease = ports.lease() ?? changed();
    const runtime = ports.plugins() ?? changed();
    const db = requireDb ? (getCurrentDbClientSnapshot() ?? changed()) : getCurrentDbClientSnapshot();
    if (requireDb && db!.userId !== owner.dataOwnerId) changed();
    const ownerScope = activeOwnerScopeKey();
    const profilePath = realpathSync.native(ports.profileDir);
    const runtimePath = realpathSync.native(runtime.profileDir);
    if (profilePath !== lease.profile || runtimePath !== lease.profile) changed();

    function deliver() {
      signal.throwIfAborted();
      assertHostTaskOwner(admission, owner);
      if (caller.caller !== 'local' || caller.callerDocument !== callerDocument || caller.signal !== signal ||
          caller.assertCallerAuthorized !== assertCallerAuthorized || !matchesHostIpcOwnerStamp(owner, caller.owner) ||
          getDeviceLinkInvokeContext() || ports.admission !== admission || ports.lease() !== lease ||
          ports.plugins() !== runtime || !runtime.current() || runtime.ownerId !== owner.dataOwnerId ||
          activeOwnerScopeKey() !== ownerScope ||
          realpathSync.native(ports.profileDir) !== lease.profile || realpathSync.native(runtime.profileDir) !== lease.profile ||
          (requireDb && (getCurrentDbClientSnapshot() !== db || db!.userId !== owner.dataOwnerId))) {
        changed();
      }
      assertCallerAuthorized!();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }

    deliver();
    const document = ports.captureDocument(caller, { assertCurrent: deliver }) ?? changed();
    const { registration } = document;

    function current() {
      deliver();
      document.assertCurrent();
      if (document.registration !== registration || registration.document !== callerDocument ||
          registration.signal.aborted || document.signal.aborted ||
          !matchesHostIpcOwnerStamp(owner, registration.owner)) {
        changed();
      }
    }

    current();
    return { runtime, db, registration, signal, current, registerReplyCheck };
  }

  async function inspect(
    caller: HostIpcHandlerContext,
    lizFilePath: unknown,
    opts?: unknown,
  ): Promise<GhostPackageInspectResult> {
    const scope = capture(caller, true);
    if (typeof lizFilePath !== 'string' || lizFilePath.trim().length === 0) {
      throwIpcError('INVALID_PARAMS', 'lizFilePath must be a non-empty string');
    }
    let updateOpts: { expectedInstalledInstanceId: string; expectedInstalledApproval: string } | undefined;
    if (opts !== undefined) {
      const candidate = opts as {
        expectedInstalledInstanceId?: unknown;
        expectedInstalledApproval?: unknown;
      } | null;
      if (!candidate || typeof candidate !== 'object' ||
          typeof candidate.expectedInstalledInstanceId !== 'string' ||
          !isGhostInstanceId(candidate.expectedInstalledInstanceId) ||
          !isGhostInstallApprovalToken(candidate.expectedInstalledApproval)) {
        throwIpcError('INVALID_PARAMS', 'inspect target must come from ghosts:list');
      }
      updateOpts = {
        expectedInstalledInstanceId: candidate.expectedInstalledInstanceId,
        expectedInstalledApproval: candidate.expectedInstalledApproval,
      };
    }
    const probe = await scope.runtime.manager.inspect(lizFilePath);
    scope.current();
    if ('rejection' in probe) throwHostPluginInstallError(probe.rejection);
    let target: InstalledGhost | undefined;
    if (updateOpts) {
      target = findInstalledGhostForLocalUpdate(
        scope.runtime.manager.listReadOnly(),
        probe.manifest.id,
        updateOpts.expectedInstalledInstanceId,
        updateOpts.expectedInstalledApproval,
      );
      if (!target) throwIpcError('PRECONDITION_FAILED', '目标插件实例已变化，请刷新后重试');
    }
    if (isReservedConnectionPluginSlug(probe.manifest.id)) {
      throwIpcError('GHOST_ID_RESERVED', 'This plugin ID is reserved');
    }
    const redirectPortError = ghostBrokerRedirectPortInstallError(probe.manifest);
    if (redirectPortError) throwIpcError(redirectPortError.code, redirectPortError.reason);
    if (target) {
      scope.runtime.localUpdateSource(target, probe);
    } else if (probe.canonicalManifest.network?.secrets?.some(s => s.oauth?.tokenBroker !== undefined)) {
      const error = ghostTokenBrokerInstallError();
      throwIpcError(error.code, error.reason);
    }
    scope.current();
    scope.registerReplyCheck(() => { try { scope.current(); return true; } catch { return false; } });
    return {
      manifest: probe.manifest,
      trust: probe.trust,
      packageSha256: probe.packageSha256,
      unsupportedSlots: probe.unsupportedLegacySlots,
      ...(probe.iconDataUrl !== undefined ? { iconDataUrl: probe.iconDataUrl } : {}),
    };
  }

  async function acquirePanelSlot(
    caller: HostIpcHandlerContext,
    rawInstanceKey: unknown,
    rawRequestId?: unknown,
    rawScope?: unknown,
  ): Promise<GhostPanelSlotAcquireResult> {
    const captured = capture(caller, false);
    if (!isPluginInstanceKey(rawInstanceKey)) {
      throwIpcError('INVALID_PARAMS', 'instanceKey must be a valid plugin instance key');
    }
    const instanceKey = rawInstanceKey;
    const requestId = rawRequestId === undefined || rawRequestId === null
      ? undefined
      : panelSlotToken(rawRequestId, 'requestId');
    const slotScope = rawScope === undefined || rawScope === null
      ? undefined
      : panelSlotToken(rawScope, 'scope', MAX_PANEL_SCOPE_LENGTH);
    const target = installedPanelTarget(captured.runtime, instanceKey);
    if (!target) throwIpcError('PRECONDITION_FAILED', 'Original plugin operation unavailable');
    const state = panelStateFor(captured.runtime);
    const ownerId = registerPanelOwner(state, captured.registration);
    let slots = state.slots.get(captured.registration);
    if (!slots) {
      slots = new Map();
      state.slots.set(captured.registration, slots);
    }
    let queued = state.queued.get(captured.registration);
    if (!queued) {
      queued = new Map();
      state.queued.set(captured.registration, queued);
    }
    const isValid = () => {
      try {
        captured.current();
        if (activePanelState !== state) return false;
        return installedPanelTarget(captured.runtime, instanceKey)?.revision === target.revision;
      } catch {
        return false;
      }
    };
    const waiting: HeldSlot = {
      id: instanceKey,
      scope: slotScope,
      revision: target.revision,
      document: captured.registration.document,
    };
    if (requestId !== undefined) queued.set(requestId, waiting);
    const combinedSignal = AbortSignal.any([captured.registration.signal, captured.signal]);
    const grant = await acquireDocumentPanelSlot(
      isValid,
      () => state.registry.acquire(instanceKey, {
        ...(requestId !== undefined ? { requestId } : {}),
        ...(slotScope !== undefined ? { scope: slotScope } : {}),
        ownerId,
        signal: combinedSignal,
      }),
      token => { state.registry.release(instanceKey, token, ownerId, slotScope); },
    ).finally(() => {
      if (requestId !== undefined && queued.get(requestId) === waiting) queued.delete(requestId);
    });
    captured.current();
    if (grant.acquired && grant.token) {
      slots.set(grant.token, {
        id: instanceKey,
        scope: slotScope,
        revision: target.revision,
        document: captured.registration.document,
        ...(requestId !== undefined ? { requestId } : {}),
      });
      const grantedToken = grant.token;
      captured.registerReplyCheck(() => {
        if (isValid()) return true;
        if (slots.get(grantedToken)?.document === captured.registration.document) slots.delete(grantedToken);
        state.registry.release(instanceKey, grantedToken, ownerId, slotScope);
        return false;
      });
    } else {
      captured.registerReplyCheck(() => { try { captured.current(); return true; } catch { return false; } });
    }
    return grant;
  }

  async function releasePanelSlot(
    caller: HostIpcHandlerContext,
    rawInstanceKey: unknown,
    rawToken: unknown,
    rawScope?: unknown,
  ): Promise<{ released: boolean }> {
    const captured = capture(caller, false);
    if (!isPluginInstanceKey(rawInstanceKey)) {
      throwIpcError('INVALID_PARAMS', 'instanceKey must be a valid plugin instance key');
    }
    const instanceKey = rawInstanceKey;
    const token = panelSlotToken(rawToken, 'token');
    const slotScope = rawScope === undefined || rawScope === null
      ? undefined
      : panelSlotToken(rawScope, 'scope', MAX_PANEL_SCOPE_LENGTH);
    const state = panelStateFor(captured.runtime);
    const ownerId = state.ownerIds.get(captured.registration);
    const slots = state.slots.get(captured.registration);
    const queued = state.queued.get(captured.registration);
    let heldKey: string | undefined;
    let held = slots?.get(token);
    if (held) {
      heldKey = token;
    } else if (slots) {
      for (const [slotToken, slotEntry] of slots) {
        if (slotEntry.requestId === token && slotEntry.id === instanceKey && slotEntry.scope === slotScope) {
          held = slotEntry;
          heldKey = slotToken;
          break;
        }
      }
    }
    const entry = held ?? queued?.get(token);
    if (ownerId === undefined || !entry || entry.id !== instanceKey || entry.scope !== slotScope ||
        entry.document !== captured.registration.document) {
      captured.registerReplyCheck(() => { try { captured.current(); return true; } catch { return false; } });
      return { released: false };
    }
    if (heldKey !== undefined) slots?.delete(heldKey);
    else queued?.delete(token);
    const currentRevision = installedPanelTarget(captured.runtime, instanceKey)?.revision;
    const result = releaseDocumentPanelSlot(
      () => { try { captured.current(); return activePanelState === state; } catch { return false; } },
      () => state.registry.release(instanceKey, token, ownerId, slotScope),
    );
    if (currentRevision !== entry.revision) {
      throwIpcError('PRECONDITION_FAILED', 'Original plugin operation unavailable');
    }
    captured.registerReplyCheck(() => { try { captured.current(); return true; } catch { return false; } });
    return result;
  }

  async function resolvePanelMedia(
    caller: HostIpcHandlerContext,
    uri: unknown,
    purpose?: unknown,
    instanceId?: unknown,
  ): Promise<GhostPanelMediaResolved> {
    const captured = capture(caller, true);
    if (typeof uri !== 'string') throwIpcError('INVALID_PARAMS', 'uri must be a string');
    if (purpose !== undefined && purpose !== null && purpose !== 'attach' && purpose !== 'menu') {
      throwIpcError('INVALID_PARAMS', 'purpose must be attach or menu');
    }
    if (instanceId !== undefined && (typeof instanceId !== 'string' || !isGhostInstanceId(instanceId))) {
      throwIpcError('INVALID_PARAMS', 'instanceId must be a valid Plugin instance');
    }
    const parsed = parseGhostPanelMediaUrl(uri);
    let ghost: InstalledGhost | null = null;
    if (instanceId === undefined) {
      if (parsed) {
        const resolved = resolveInstalledGhost(captured.runtime.availableGhostsReadOnly(), parsed.ghostId);
        ghost = resolved.status === 'unique' ? resolved.ghost : null;
      }
    } else {
      const candidate = captured.runtime.getGhostReadOnly(instanceId);
      if (candidate && captured.runtime.isAvailableForSessionReadOnly(instanceId, [candidate])) {
        ghost = candidate;
      }
    }
    if (!ghost) throwIpcError('NOT_FOUND', '目标插件实例已变化，请刷新后重试');
    const storagePart = installedGhostStoragePart(ghost);
    const expectedTarget = readMediaTargetToken(captured.runtime, storagePart);
    if (expectedTarget === null) throwIpcError('NOT_FOUND', '目标插件实例暂不可用，请稍后重试');
    const db = captured.db!;
    const resolved = await resolveGhostPanelMedia(
      uri,
      purpose === 'menu' ? 'menu' : 'attach',
      {
        ghostCanRead: (hash, id) => ledger.ghostCanRead(hash, id, db.client.drizzle),
        getBlobInfo: hash => ledger.getBlobInfo(hash, db.client.drizzle),
        blobUrl: (hash, ext) => hostBlobStore.blobUrl(hash, ext),
        blobAbsPath: (hash, ext) => hostBlobStore.resolveHashRef(hash, ext).absPath,
        statSize: absPath => fs.stat(absPath).then(s => s.size),
      },
      { ghostId: ghost.manifest.id, instanceId: storagePart },
    );
    captured.current();
    if (!resolved) throwIpcError('NOT_FOUND', '不是本意识名下的可用媒体');
    if (readMediaTargetToken(captured.runtime, storagePart) !== expectedTarget) {
      throwIpcError('NOT_FOUND', '媒体来源已变化，请从当前插件面板重试');
    }
    captured.registerReplyCheck(() => {
      try {
        captured.current();
        return readMediaTargetToken(captured.runtime, storagePart) === expectedTarget;
      } catch {
        return false;
      }
    });
    return resolved;
  }

  async function handoffList(
    caller: HostIpcHandlerContext,
    id: unknown,
    source?: unknown,
  ): Promise<PluginHandoffListing> {
    return handoff.list(caller, id, source);
  }

  async function openRetirement(
    caller: HostIpcHandlerContext,
    id: unknown,
  ): Promise<{ ok: true }> {
    const captured = capture(caller, false);
    if (typeof id !== 'string' || !isValidGhostId(id)) {
      throwIpcError('INVALID_PARAMS', 'Invalid plugin id');
    }
    if (!captured.runtime.isAvailableForSessionReadOnly(id)) {
      throwIpcError('PERMISSION_DENIED', 'This Plugin requires a Cindy account.');
    }
    const hasRetirement = () => captured.runtime.manager.listReadOnly().some(
      ghost => ghost.manifest.id === id && Boolean(ghost.retirement),
    );
    if (!hasRetirement()) {
      throwIpcError('NOT_FOUND', 'Retired plugin is not installed');
    }
    captured.registerReplyCheck(() => {
      try {
        captured.current();
        return captured.runtime.isAvailableForSessionReadOnly(id) && hasRetirement();
      } catch {
        return false;
      }
    });
    return { ok: true };
  }

  function invoke(caller: HostIpcHandlerContext, channel: Wave4PluginPanelChannel, args: readonly unknown[]) {
    switch (channel) {
      case 'ghosts:inspect':
        return inspect(caller, args[0], args[1]);
      case 'ghosts:acquire-panel-slot':
        return acquirePanelSlot(caller, args[0], args[1], args[2]);
      case 'ghosts:release-panel-slot':
        return releasePanelSlot(caller, args[0], args[1], args[2]);
      case 'ghosts:resolve-panel-media':
        return resolvePanelMedia(caller, args[0], args[1], args[2]);
      case 'ghosts:handoff-list':
        return handoffList(caller, args[0], args[1]);
      case 'ghosts:open-retirement':
        return openRetirement(caller, args[0]);
    }
  }

  function dispose() {
    activePanelState?.registry.dispose();
    activePanelState = null;
    activeRuntime = null;
  }

  return { invoke, dispose };
}
