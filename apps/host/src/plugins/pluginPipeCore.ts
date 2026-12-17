import type { Session } from '@cindy/maker-core';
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
import { maintenanceRetryMessage } from '../maintenance-drain.js';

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
    handle(id: string, payload: unknown, current: () => boolean): Promise<unknown>;
  };
  cards: {
    callInfoOf(callId: string): HostPluginPipeCardRecord | null | undefined;
    reopenForTool(
      sender: string,
      callId: string,
      sourceCallId: string,
      target: { ghostId: string; sessionId: string | null },
    ): boolean;
    handleCardUpdate(id: string, payload: unknown): void;
  };
  readCard(callId: string): Promise<HostPluginPipeCardRecord | null>;
  boundCallSession(id: string, callId: string): string | null;
  getSession(sessionId: string): Pick<Session, 'agentKind' | 'readCurrentContext'> | undefined;
  readDbSessionRows(sessionIds: string[]): ReturnType<typeof readGhostSessionStateRows>;
  isDbOwnerCurrent(): boolean;
  appContext(): GhostAppContextResult;
  hostCapabilities?(ghost: InstalledGhost): GhostHostCapabilitiesResult;
  hostVersion?: string;
  hasScheduler?: boolean;
  hasModelRegistry?: boolean | (() => boolean);
  catalogServicesForCapabilities?(): readonly GhostHostCatalogServiceEntry[];
  pluginWindowPrompts?: Pick<HostPluginWindowPrompts, 'handleFormRequest' | 'handleModelPickerRequest'>;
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
        nativeUi: false,
        pick: false,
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
        'tasks.hiddenTasks': false,
        'tasks.pluginDefaultModel': false,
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
        () => undefined,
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
    const hasCardSourceReopen = type === 'card-update' && request?.sourceCallId !== undefined;
    if (!hasCardSourceReopen) {
      const card = ports.receiveCardDelivery(ghost, payload);
      if (card) return Promise.resolve(card);
    }
    if (isRuntimeStopped()) return Promise.reject(new Error(HOST_PLUGIN_PIPE_STOPPED_MESSAGE));
    if (ports.maintenanceClosed?.()) {
      return Promise.reject(new Error(maintenanceRetryMessage));
    }
    const isLive = makeLiveGuard(ghost, id, signal, capturedEpoch);
    if (!isLive()) return Promise.reject(new Error(HOST_PLUGIN_PIPE_UNAVAILABLE_MESSAGE));

    const dispatch = async (): Promise<unknown> => {
      if (hasCardSourceReopen) {
        if (typeof request?.sourceCallId !== 'string' || typeof request?.callId !== 'string') {
          return { ok: true };
        }
        const target = ports.cards.callInfoOf(request.callId) ?? await ports.readCard(request.callId);
        if (!target || !isLive()) return { ok: true };
        if (!ports.cards.reopenForTool(id, request.callId, request.sourceCallId, {
          ghostId: target.ghostId,
          sessionId: target.sessionId ?? null,
        })) {
          return { ok: true };
        }
        const delivered = ports.receiveCardDelivery(ghost, payload);
        if (delivered) return delivered;
        ports.cards.handleCardUpdate(id, payload);
        return { ok: true };
      }
      const coreResult = ports.executeCore(id, payload, isLive);
      if (coreResult !== undefined) return await coreResult;

      if (type === 'browser-extension-request') {
        return await ports.handleBrowserExtension(id, payload);
      }
      if (type === 'event-verdict') {
        if (!isLive()) throw new Error(HOST_PLUGIN_PIPE_UNAVAILABLE_MESSAGE);
        ports.handleEventVerdict(id, payload);
        return { ok: true };
      }
      if (type === 'mail-draft-update' || type === 'mail-draft-read' || type === 'mail-draft-records') {
        const liveGhost = ports.getGhost(id);
        if (!liveGhost?.enabled || (liveGhost.manifest as { mail?: unknown }).mail !== true) {
          return { ok: false };
        }
        const isMailCurrent = () => isLive() && ports.canWriteProjection();
        return type === 'mail-draft-read'
          ? await ports.mailCards.restore(id, payload, isMailCurrent)
          : type === 'mail-draft-records'
            ? await ports.mailCards.handleRecords(id, payload, isMailCurrent)
            : await ports.mailCards.handle(id, payload, isMailCurrent);
      }
      if (type === 'card-update') {
        if (!isLive()) throw new Error(HOST_PLUGIN_PIPE_UNAVAILABLE_MESSAGE);
        ports.cards.handleCardUpdate(id, payload);
        return { ok: true };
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
      if (type === 'notify') {
        if (!isLive()) throw new Error(HOST_PLUGIN_PIPE_UNAVAILABLE_MESSAGE);
        return ports.handleNotify(id, payload);
      }
      if (type === 'badge') {
        if (!isLive()) throw new Error(HOST_PLUGIN_PIPE_UNAVAILABLE_MESSAGE);
        return ports.handleBadge(id, payload);
      }
      if (type === 'form-request' && ports.pluginWindowPrompts) {
        return await ports.pluginWindowPrompts.handleFormRequest(id, payload);
      }
      if (type === 'model-picker-request' && ports.pluginWindowPrompts) {
        return await ports.pluginWindowPrompts.handleModelPickerRequest(id, payload, isLive);
      }
      if (type === 'recommendations-update') {
        const liveGhost = ports.getGhost(id);
        if (!liveGhost || !liveGhost.enabled) return { ok: false, errorCode: 'GHOST_ASLEEP' };
        if (!isLive() || !ports.canWriteProjection()) {
          return ports.pauseFailure() ?? { ok: false, errorCode: 'PRECONDITION_FAILED' };
        }
        const updated = ports.replaceRecommendations(id, request?.items);
        if (updated.ok) ports.publishRecommendationsChanged();
        return updated;
      }
      throw new Error('UNSUPPORTED_CAPABILITY: this Host service is not connected');
    };

    return trackInFlight(id, dispatch().then(result => {
      if (isRuntimeStopped()) throw new Error(HOST_PLUGIN_PIPE_STOPPED_MESSAGE);
      return result;
    }));
  }

  async function drain(id?: string, timeoutMs?: number): Promise<boolean> {
    const deadline = timeoutMs !== undefined ? Date.now() + Math.max(0, timeoutMs) : undefined;
    for (;;) {
      const active = id === undefined ? [...inFlightAll] : [...(inFlightByPlugin.get(id) ?? [])];
      if (active.length === 0) return true;
      if (deadline === undefined) {
        await Promise.allSettled(active);
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      const timer = Promise.withResolvers<'timeout'>();
      const handle = setTimeout(() => timer.resolve('timeout'), remaining);
      try {
        const outcome = await Promise.race([
          Promise.allSettled(active).then(() => 'settled' as const),
          timer.promise,
        ]);
        if (outcome === 'timeout') return false;
      } finally {
        clearTimeout(handle);
      }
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
    },
    close() {
      closed = true;
      epoch += 1;
    },
    drain,
  };
}

export function createHostPluginSessionStateReader(
  getDb: () => Pick<DbClient, 'drizzle'>,
): (sessionIds: string[]) => ReturnType<typeof readGhostSessionStateRows> {
  return sessionIds => readGhostSessionStateRows(getDb(), sessionIds);
}
