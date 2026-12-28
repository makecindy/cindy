import type { Session } from '@cindy/maker-core';
import { GHOST_CARD_ACTION_ACK_TYPE } from '@cindy/maker-shared/ghost-card-action';
import {
  buildGhostHostCapabilities,
  GHOST_FEATURE_MODELS_PUBLIC_PRICES,
  type GhostHostCapabilitiesResult,
  type GhostHostCatalogServiceEntry,
} from '@cindy/plugin-protocol';
import type { GhostAppContextResult, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { readBoundContextUsage } from '../../../desktop/src/main/cindy-brain/contextUsageCore.js';
import { pingPluginLogic } from '../../../desktop/src/main/cindy-brain/pluginInteractionCommandsCore.js';
import {
  HOST_PLUGIN_PIPE_STOPPED_MESSAGE,
  HOST_PLUGIN_PIPE_UNAVAILABLE_MESSAGE,
} from '../../../desktop/src/main/cindy-brain/pluginPipeOwnershipCore.js';
import {
  GhostSessionStateSlot,
  readGhostSessionStateRows,
} from '../../../desktop/src/main/cindy-brain/sessionStateSlot.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { HostPluginWindowPrompts } from '../agent/wave4/pluginConfirmationsCore.js';
import type { HostPluginWindowOpens } from '../agent/wave4/pluginWindowOpensCore.js';
import type { HostPluginPickCall, HostPluginPickDialogs } from '../agent/wave4/pluginPickDialogsCore.js';
import type { HostPluginWorkspaceCall, HostPluginWorkspaceRequests } from '../agent/wave4/pluginWorkspaceRequestsCore.js';
import type { HostPluginAgentRequests } from './pluginAgentRequestCore.js';
import { maintenanceRetryMessage } from '../maintenance-drain.js';
import type { HostPluginChangeChecks } from './pluginChangeChecksCore.js';
import type { HostPluginCindyRequests } from './pluginCindyRequestCore.js';
import type { HostPluginNativeUi } from './pluginNativeUiCore.js';
import type { HostPluginPipeQueries } from './pluginPipeQueryCore.js';
import type { HostPluginRoutineEvents } from './pluginRoutineEventsCore.js';
import type { HostPluginDeviceSync } from './pluginDeviceSyncCore.js';

export interface HostPluginPipeCardRecord {
  ghostId: string;
  sessionId?: string | null;
}

export interface HostPluginPipePorts {
  ownerId: string;
  signal(): AbortSignal;
  isClosed(): boolean;
  maintenanceClosed?(): boolean;
  pauseFailure(): { ok: false; errorCode: string; message?: string; [key: string]: unknown } | null;
  canWriteProjection(): boolean;
  isWritable?(): boolean;
  hasCardDeliveryReceiver?(): boolean;
  flushCardWrites?(id?: string): Promise<void> | null;
  isCurrent(ghost: InstalledGhost): boolean;
  isAvailableForSession(id: string): boolean;
  admit(id: string): string | null;
  getGhost(id: string): InstalledGhost | null;
  getHostToolGhost(id: string): InstalledGhost | null;
  receiveCardDelivery(ghost: InstalledGhost, payload: unknown): unknown;
  executeCore(id: string, payload: unknown, current: () => boolean): Promise<unknown> | undefined;
  handleBrowserExtension(id: string, payload: unknown): Promise<unknown>;
  handleEventVerdict(id: string, payload: unknown): void;
  mailCards: {
    restore(id: string, payload: unknown, current: () => boolean): Promise<unknown>;
    handleRecords(id: string, payload: unknown, current: () => boolean): Promise<unknown>;
    handle(ghost: InstalledGhost, payload: unknown, current: () => boolean): Promise<unknown>;
  };
  cards: {
    callInfoOf(callId: string): HostPluginPipeCardRecord | null | undefined;
    reopenForTool(
      sender: string,
      callId: string,
      sourceCallId: string,
      target: { ghostId: string; sessionId: string | null },
    ): boolean;
    handleCardUpdate(id: string, payload: unknown): { accepted: boolean } | void;
  };
  readCard(callId: string): Promise<HostPluginPipeCardRecord | null>;
  boundCallSession(id: string, callId: string): string | null;
  getSession(sessionId: string): Pick<Session, 'agentKind' | 'readCurrentContext'> | undefined;
  readDbSessionRows(sessionIds: string[]): ReturnType<typeof readGhostSessionStateRows>;
  isDbOwnerCurrent(): boolean;
  isBoundaryPending?(): boolean;
  queries?: HostPluginPipeQueries;
  appContext(): GhostAppContextResult;
  hostCapabilities?(ghost: InstalledGhost): GhostHostCapabilitiesResult;
  hostVersion?: string;
  hasScheduler?: boolean;
  hasModelRegistry?: boolean | (() => boolean);
  catalogServicesForCapabilities?(): readonly GhostHostCatalogServiceEntry[];
  pluginWindowPrompts?: Pick<HostPluginWindowPrompts, 'liveScreens' | 'handleFormRequest' | 'handleModelPickerRequest' | 'handleConfirmRequest'>;
  windowOpens?: HostPluginWindowOpens;
  pickDialogs?: {
    dialogs: Pick<HostPluginPickDialogs, 'available' | 'handlePickRequest'>;
    call: Omit<HostPluginPickCall, 'getGhost' | 'isLive' | 'signal'>;
  };
  workspaceRequests?: {
    requests: Pick<HostPluginWorkspaceRequests, 'handleWorkspaceRequest'>;
    call: Omit<HostPluginWorkspaceCall, 'getGhost' | 'isLive' | 'signal'>;
  };
  cindyRequests?: HostPluginCindyRequests;
  agentRequests?: Pick<HostPluginAgentRequests, 'handleAgentRequest' | 'handleErrandRequest'>;
  routineEvents?: Pick<HostPluginRoutineEvents, 'handle'>;
  deviceSync?: Pick<HostPluginDeviceSync, 'handle'>;
  focusedSessionOf?(document: string): string | null;
  nativeUi?: Pick<HostPluginNativeUi, 'consumers' | 'publish'>;
  changeChecks?: Pick<HostPluginChangeChecks, 'request' | 'result'>;
  handleNotify(id: string, payload: unknown): unknown;
  handleBadge(id: string, payload: unknown): unknown;
  replaceRecommendations(id: string, items: unknown): { ok: boolean; [key: string]: unknown };
  publishRecommendationsChanged(): void;
  track?<T>(job: Promise<T>): Promise<T>;
}

export interface HostPluginPipeCore {
  ping(ghost: InstalledGhost): Promise<unknown>;
  send(ghost: InstalledGhost, payload: unknown): Promise<unknown>;
  isBusy(id: string): boolean;
  inFlightCount(id?: string): number;
  pause(): void;
  close(): void;
  drain(id?: string, timeoutMs?: number): Promise<boolean>;
}

export function createHostPluginPipeCore(ports: HostPluginPipePorts): HostPluginPipeCore {
  let closed = false;
  let epoch = 0;
  const inFlightAll = new Set<Promise<unknown>>();
  const inFlightByPlugin = new Map<string, Set<Promise<unknown>>>();
  const sessionStateSlot = new GhostSessionStateSlot({
    getGhost: id => ports.getGhost(id),
    readSessions: sessionIds => ports.readDbSessionRows(sessionIds),
  });

  const isRuntimeStopped = () => closed || ports.isClosed();
  const isWritable = () => ports.canWriteProjection() && (ports.isWritable?.() ?? true);
  const rejectionMessage = () => {
    if (isRuntimeStopped()) return HOST_PLUGIN_PIPE_STOPPED_MESSAGE;
    if (ports.maintenanceClosed?.()) return maintenanceRetryMessage;
    return HOST_PLUGIN_PIPE_UNAVAILABLE_MESSAGE;
  };

  const trackInFlight = <T>(id: string, work: Promise<T>): Promise<T> => {
    let bucket = inFlightByPlugin.get(id);
    if (!bucket) {
      bucket = new Set();
      inFlightByPlugin.set(id, bucket);
    }
    inFlightAll.add(work);
    bucket.add(work);
    const cleanup = () => {
      inFlightAll.delete(work);
      bucket.delete(work);
      if (bucket.size === 0 && inFlightByPlugin.get(id) === bucket) {
        inFlightByPlugin.delete(id);
      }
    };
    void work.then(cleanup, cleanup);
    return ports.track ? ports.track(work) : work;
  };

  const makeLiveGuard = (
    ghost: InstalledGhost,
    id: string,
    signal: AbortSignal,
    capturedEpoch: number,
  ) => () =>
    !isRuntimeStopped()
    && !signal.aborted
    && epoch === capturedEpoch
    && ports.maintenanceClosed?.() !== true
    && ports.pauseFailure() === null
    && ports.isCurrent(ghost)
    && ports.isAvailableForSession(id)
    && ports.admit(id) === null;

  function buildCapabilities(ghost: InstalledGhost): GhostHostCapabilitiesResult {
    if (ports.hostCapabilities) return ports.hostCapabilities(ghost);
    const hasScheduler = ports.hasScheduler === true;
    return buildGhostHostCapabilities({
      hostVersion: ports.hostVersion ?? '0.0.0',
      hostKind: 'headless',
      surfaces: {
        card: true,
        mcpApps: true,
        nativeUi: Boolean(ports.nativeUi),
        pick: ports.pickDialogs?.dialogs.available() === true,
        form: Boolean(ports.pluginWindowPrompts),
        mobileRelay: true,
      },
      features: {
        'task.autoRenameGuard': false,
        'task.contextSnapshot': true,
        'scheduler.dedicatedSession': hasScheduler,
        'scheduler.modelGroup': hasScheduler,
        'scheduler.prTrigger': false,
        'models.remoteRoutes': false,
        [GHOST_FEATURE_MODELS_PUBLIC_PRICES]: typeof ports.hasModelRegistry === 'function'
          ? ports.hasModelRegistry()
          : ports.hasModelRegistry === true,
        'tasks.hiddenTasks': true,
        'tasks.pluginDefaultModel': isWritable() && ports.queries?.canPluginDefaultModel?.() === true,
        'card.liveSlots': true,
        'card.taskArchive': true,
        'card.copyLink': true,
      },
      manifest: ghost.manifest,
      catalogServices: ports.catalogServicesForCapabilities?.() ?? [],
    });
  }

  function ping(ghost: InstalledGhost): Promise<unknown> {
    const id = installedGhostStoragePart(ghost);
    const signal = ports.signal();
    if (isRuntimeStopped()) return Promise.reject(new Error(HOST_PLUGIN_PIPE_STOPPED_MESSAGE));
    if (ports.maintenanceClosed?.()) {
      return Promise.reject(new Error(maintenanceRetryMessage));
    }
    const refusal = ports.pauseFailure();
    if (refusal) return Promise.resolve(refusal);
    if (signal.aborted || !ports.isCurrent(ghost) || ports.admit(id) !== null) {
      return Promise.reject(new Error(HOST_PLUGIN_PIPE_UNAVAILABLE_MESSAGE));
    }
    const run = Promise.resolve().then(() =>
      pingPluginLogic(
        id,
        pluginId => {
          if (isRuntimeStopped() || signal.aborted || !ports.isCurrent(ghost) || ports.admit(pluginId) !== null) {
            throwIpcError('PERMISSION_DENIED', HOST_PLUGIN_PIPE_UNAVAILABLE_MESSAGE);
          }
          if (!ports.isAvailableForSession(pluginId)) {
            throwIpcError('PERMISSION_DENIED', 'This Plugin requires a Cindy account.');
          }
        },
        pluginId => ports.nativeUi?.consumers(pluginId),
      ),
    );
    return trackInFlight(id, run);
  }

  function send(ghost: InstalledGhost, payload: unknown): Promise<unknown> {
    const id = installedGhostStoragePart(ghost);
    const signal = ports.signal();
    const capturedEpoch = epoch;
    const refusal = ports.pauseFailure();
    if (refusal) return Promise.resolve(refusal);
    const request = payload as { type?: unknown; kind?: unknown; items?: unknown; callId?: unknown; sourceCallId?: unknown } | null;
    const type = request?.type;
    if (type === GHOST_CARD_ACTION_ACK_TYPE) {
      const ack = ports.receiveCardDelivery(ghost, payload);
      return Promise.resolve(ack ?? { ok: false });
    }
    const isLive = makeLiveGuard(ghost, id, signal, capturedEpoch);
    const canWrite = () => isLive() && isWritable();
    const queryCtx = {
      isLive,
      canWrite,
      isDbOwnerCurrent: ports.isDbOwnerCurrent,
      isBoundaryPending: () => ports.isBoundaryPending?.() === true,
    };
    if (type === 'card-update') {
      const cardRefusal = () => {
        const paused = ports.pauseFailure();
        if (paused) return paused;
        if (ports.hasCardDeliveryReceiver?.()) return { ok: false };
        throw new Error(rejectionMessage());
      };
      if (!canWrite()) {
        const paused = ports.pauseFailure();
        if (paused) return Promise.resolve(paused);
        if (ports.hasCardDeliveryReceiver?.()) return Promise.resolve({ ok: false });
        return Promise.reject(new Error(rejectionMessage()));
      }
      const hasCardSourceReopen = request?.sourceCallId !== undefined;
      if (!hasCardSourceReopen) {
        const delivered = ports.receiveCardDelivery(ghost, payload);
        if (delivered) return Promise.resolve(delivered);
        if (!canWrite()) {
          const paused = ports.pauseFailure();
          if (paused) return Promise.resolve(paused);
          return Promise.reject(new Error(rejectionMessage()));
        }
        const result = ports.cards.handleCardUpdate(id, payload);
        return Promise.resolve({ ok: result ? result.accepted : true });
      }
      return trackInFlight(id, (async (): Promise<unknown> => {
        if (typeof request?.sourceCallId !== 'string' || typeof request?.callId !== 'string') {
          return { ok: false };
        }
        const target = ports.cards.callInfoOf(request.callId) ?? await ports.readCard(request.callId);
        if (!canWrite()) return cardRefusal();
        if (!target) return { ok: false };
        if (!ports.cards.reopenForTool(id, request.callId, request.sourceCallId, {
          ghostId: target.ghostId,
          sessionId: target.sessionId ?? null,
        })) {
          return { ok: false };
        }
        if (!canWrite()) return cardRefusal();
        const delivered = ports.receiveCardDelivery(ghost, payload);
        if (delivered) return delivered;
        if (!canWrite()) return cardRefusal();
        const result = ports.cards.handleCardUpdate(id, payload);
        return { ok: result ? result.accepted : true };
      })());
    }
    if (isRuntimeStopped()) return Promise.reject(new Error(HOST_PLUGIN_PIPE_STOPPED_MESSAGE));
    if (ports.maintenanceClosed?.()) {
      return Promise.reject(new Error(maintenanceRetryMessage));
    }
    if (!isLive()) return Promise.reject(new Error(HOST_PLUGIN_PIPE_UNAVAILABLE_MESSAGE));

    const dispatch = async (): Promise<unknown> => {
      const coreResult = ports.executeCore(id, payload, isLive);
      if (coreResult !== undefined) return await coreResult;

      if (type === 'browser-extension-request') {
        return await ports.handleBrowserExtension(id, payload);
      }
      if (type === 'event-verdict') {
        if (!isLive()) throw new Error(rejectionMessage());
        ports.handleEventVerdict(id, payload);
        return { ok: true };
      }
      if (type === 'mail-draft-update' || type === 'mail-draft-read' || type === 'mail-draft-records') {
        const liveGhost = ports.getGhost(id);
        if (!liveGhost?.enabled || (liveGhost.manifest as { mail?: unknown }).mail !== true) {
          return { ok: false };
        }
        const isMailCurrent = () => canWrite();
        return type === 'mail-draft-read'
          ? await ports.mailCards.restore(id, payload, isMailCurrent)
          : type === 'mail-draft-records'
            ? await ports.mailCards.handleRecords(id, payload, isMailCurrent)
            : await ports.mailCards.handle(ghost, payload, isMailCurrent);
      }
      if (type === 'context-usage-request') {
        if (!isLive() || !ports.isDbOwnerCurrent()) {
          return { ok: false, errorCode: 'PERMISSION_DENIED' };
        }
        return readBoundContextUsage(payload, {
          boundSession: callId => ports.boundCallSession(id, callId),
          subscriber: () => ports.getHostToolGhost(id),
          session: sessionId => ports.getSession(sessionId),
        });
      }
      if (type === 'session-state-request') {
        return await sessionStateSlot.handleRequest(id, payload, () => isLive() && ports.isDbOwnerCurrent());
      }
      if (type === 'host-request' && request?.kind === 'app-context') {
        return ports.appContext();
      }
      if (type === 'host-request' && request?.kind === 'capabilities') {
        return buildCapabilities(ghost);
      }
      if (type === 'host-request' && ports.queries) {
        return ports.queries.handleHostRequest(id, payload, queryCtx, signal);
      }
      if (type === 'observe-request' && ports.queries) {
        return await ports.queries.handleObserveRequest(id, payload, queryCtx);
      }
      if (type === 'companions-request' && ports.queries) {
        return await ports.queries.handleCompanionsRequest(id, payload, queryCtx);
      }
      if (type === 'targets-request' && ports.queries) {
        return await ports.queries.handleTargetsRequest(id, payload, queryCtx);
      }
      if (type === 'tasks-request' && ports.queries) {
        return await ports.queries.handleTasksRequest(id, payload, queryCtx);
      }
      if (type === 'notify') {
        if (!isLive()) throw new Error(rejectionMessage());
        return ports.handleNotify(id, payload);
      }
      if (type === 'badge') {
        if (!canWrite()) throw new Error(rejectionMessage());
        return ports.handleBadge(id, payload);
      }
      if (type === 'live-screen-view-request') {
        return ports.pluginWindowPrompts?.liveScreens?.handle(id, ghost, payload, canWrite)
          ?? { ok: false, errorCode: 'HOST_NOT_READY' };
      }
      if (type === 'form-request' && ports.pluginWindowPrompts) {
        return await ports.pluginWindowPrompts.handleFormRequest(id, payload);
      }
      if (type === 'confirm-request' && ports.pluginWindowPrompts) {
        return await ports.pluginWindowPrompts.handleConfirmRequest(id, payload, isLive);
      }
      if (type === 'model-picker-request' && ports.pluginWindowPrompts) {
        return await ports.pluginWindowPrompts.handleModelPickerRequest(id, payload, isLive);
      }
      if ((type === 'schedule-request' || type === 'task-view-request' || type === 'preview-request') && ports.windowOpens) {
        if (!(type === 'schedule-request' ? canWrite() : isLive())) throw new Error(rejectionMessage());
        const call = {
          getGhost: (pluginId: string) => ports.getGhost(pluginId),
          isLive,
          canWrite,
          focusedSessionOf: (document: string) => ports.focusedSessionOf?.(document) ?? null,
        };
        if (type === 'schedule-request') return ports.windowOpens.handleScheduleRequest(id, payload, call);
        if (type === 'task-view-request') return ports.windowOpens.handleTaskViewRequest(id, payload, call);
        return ports.windowOpens.handlePreviewRequest(id, payload, call);
      }
      if (type === 'pick-request' && ports.pickDialogs) {
        if (!canWrite()) throw new Error(rejectionMessage());
        return await ports.pickDialogs.dialogs.handlePickRequest(id, payload,
          { ...ports.pickDialogs.call, getGhost: pluginId => ports.getGhost(pluginId), isLive: canWrite, signal });
      }
      if (type === 'workspace-request' && ports.workspaceRequests) {
        if (!canWrite()) throw new Error(rejectionMessage());
        return await ports.workspaceRequests.requests.handleWorkspaceRequest(id, payload,
          { ...ports.workspaceRequests.call, getGhost: pluginId => ports.getGhost(pluginId), isLive: canWrite, signal });
      }
      if (type === 'agent-request' && ports.agentRequests) {
        if (!canWrite()) throw new Error(rejectionMessage());
        return await ports.agentRequests.handleAgentRequest(id, payload, { signal, isLive, canWrite });
      }
      if (type === 'agent-errand-request' && ports.agentRequests) {
        if (!(request?.kind === 'query' ? isLive() : canWrite())) throw new Error(rejectionMessage());
        return await ports.agentRequests.handleErrandRequest(id, payload, { signal, isLive, canWrite });
      }
      if (type === 'recommendations-update') {
        const liveGhost = ports.getGhost(id);
        if (!liveGhost || !liveGhost.enabled) return { ok: false, errorCode: 'GHOST_ASLEEP' };
        if (!canWrite()) {
          return ports.pauseFailure() ?? { ok: false, errorCode: 'PRECONDITION_FAILED' };
        }
        const updated = ports.replaceRecommendations(id, request?.items);
        if (updated.ok) ports.publishRecommendationsChanged();
        return updated;
      }
      if (type === 'device-sync-request' && ports.deviceSync) return await ports.deviceSync.handle(id, payload);
      if (type === 'routine-request' && ports.routineEvents) {
        return await ports.routineEvents.handle(ghost, payload, () => isLive() && isWritable());
      }
      if ((type === 'cindy-request' || type === 'model-request') && ports.cindyRequests?.handles(payload)) {
        if (!canWrite()) throw new Error(rejectionMessage());
        const wait = ports.queries?.mediaWaitSignal(id);
        return await ports.cindyRequests.handle(id, payload, canWrite, signal,
          wait ? AbortSignal.any([signal, wait]) : undefined);
      }
      if ((type === 'change-checks-request' || type === 'change-check-result') && ports.changeChecks) {
        if (!isLive()) throw new Error(rejectionMessage());
        if (type === 'change-check-result') {
          ports.changeChecks.result(id, payload);
          return { ok: true };
        }
        const checked = await ports.changeChecks.request(id, payload);
        return isLive() ? checked : { ok: false, errorCode: 'PERMISSION_DENIED' };
      }
      if (type === 'ui-state-update' && ports.nativeUi) {
        if (!canWrite()) throw new Error(rejectionMessage());
        return ports.nativeUi.publish(id, payload);
      }
      throw new Error('UNSUPPORTED_CAPABILITY: this Host service is not connected');
    };

    return trackInFlight(id, dispatch().then(result => {
      if (isRuntimeStopped()) throw new Error(HOST_PLUGIN_PIPE_STOPPED_MESSAGE);
      return result;
    }));
  }

  async function drain(id?: string, timeoutMs?: number): Promise<boolean> {
    ports.queries?.revalidate();
    const deadline = timeoutMs !== undefined ? Date.now() + Math.max(0, timeoutMs) : undefined;
    const waitStep = async (work: Promise<unknown>): Promise<boolean> => {
      if (deadline === undefined) {
        await work;
        return true;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const timer = Promise.withResolvers<'timeout'>();
      const handle = setTimeout(() => timer.resolve('timeout'), remaining);
      try {
        const outcome = await Promise.race([
          work.then(() => 'settled' as const, () => 'settled' as const),
          timer.promise,
        ]);
        return outcome === 'settled';
      } finally {
        clearTimeout(handle);
      }
    };
    for (;;) {
      const active = id === undefined ? [...inFlightAll] : [...(inFlightByPlugin.get(id) ?? [])];
      if (active.length > 0) {
        if (!await waitStep(Promise.allSettled(active))) return false;
        continue;
      }
      const pendingTasks = ports.queries?.flushTaskWrites?.(id);
      if (pendingTasks) {
        if (!await waitStep(pendingTasks)) return false;
        continue;
      }
      const pendingCardWrites = ports.flushCardWrites?.(id);
      if (pendingCardWrites) {
        if (!await waitStep(pendingCardWrites)) return false;
        continue;
      }
      return true;
    }
  }

  return {
    ping,
    send,
    isBusy(id: string) {
      return (inFlightByPlugin.get(id)?.size ?? 0) > 0;
    },
    inFlightCount(id?: string) {
      return id === undefined ? inFlightAll.size : (inFlightByPlugin.get(id)?.size ?? 0);
    },
    pause() {
      epoch += 1;
      ports.queries?.pause();
    },
    close() {
      closed = true;
      epoch += 1;
      ports.queries?.close();
    },
    drain,
  };
}

export function createHostPluginSessionStateReader(
  getDb: () => Pick<DbClient, 'drizzle'>,
): (sessionIds: string[]) => ReturnType<typeof readGhostSessionStateRows> {
  return sessionIds => readGhostSessionStateRows(getDb(), sessionIds);
}
