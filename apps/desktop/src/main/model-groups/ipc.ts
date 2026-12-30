import { recordDmThreadModelChoice } from '../localDb/botDmThreadModelCore.js';
import { applyModelGroupSwitchOffer, type SwitchOfferApplier } from './switchOfferCore.js';
import { and, asc, eq } from 'drizzle-orm';
import { BrowserWindow, ipcMain } from 'electron';

import { MODEL_GROUPS_IPC, type ModelGroupApplySwitchOfferResult } from '../../shared/modelGroups.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { isDeviceLinkInvoke, readDeviceLinkModelSelectionOrigin } from '../device-link/invoke-context.js';
import { getDbClient } from '../localDb/client/current.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { messages } from '../localDb/schema.js';
import { getSessionRowSnapshot, getSessionRowSnapshotStrict } from '../localDb/sessionDispatchSnapshot.js';
import { createLogger } from '../logger.js';
import { selectMakerBroadcastTargets } from '../maker-ipc/broadcastTargets.js';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import { bindSessionPluginEngineAccount } from '../plugin-engine-accounts/runtime.js';
import { markProviderGroupReleased } from '../provider-group/bindings.desktop.js';
import { readProviderGroup } from '../provider-group/store.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { bindSessionSubscriptionAccount } from '../subscription-accounts/runtime.js';
import {
  desktopModelGroupRuntime,
  readDesktopModelGroupTaskAccount,
  readSharedRouteQuota,
  registerDesktopModelGroupRemoteCatalogUpdatedNotifier,
  warmDesktopAutoUsageProfile,
} from './desktopResolver.js';
import { createModelGroupHandlers, type ModelGroupAccountRecovery, type ModelGroupHandlersPorts } from './handlersCore.js';
import type { ModelGroupRouteNotePorts } from './routeNote.js';

const log = createLogger('model-groups:ipc');

type PendingSelectionPorts = ModelGroupAccountRecovery & Pick<ModelGroupHandlersPorts, 'readPendingSessionTarget' | 'markPendingModelGroupPick'
  | 'withSelectionLock' | 'readSessionModelChoice' | 'saveDeferredRouteChoice' | 'cancelDeferredRouteChoice'>;
let pendingSelectionPorts: Partial<PendingSelectionPorts> = {};

export function registerModelGroupPendingSelection(ports: PendingSelectionPorts | null): void {
  pendingSelectionPorts = ports ?? {};
}

let switchOfferApplier: SwitchOfferApplier | null = null;

export function registerModelGroupSwitchOfferApplier(applier: SwitchOfferApplier): void {
  switchOfferApplier = applier;
}

const routeNotePorts: ModelGroupRouteNotePorts = {
  async sessionExists(sessionId) {
    return !!(await getSessionRowSnapshotStrict(sessionId));
  },
  async firstUserMessageAt(sessionId) {
    const [row] = await getDbClient().drizzle.select({ createdAt: messages.createdAt }).from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'user')))
      .orderBy(asc(messages.createdAt)).limit(1);
    const value = row?.createdAt as unknown;
    const at = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : Number.NaN;
    return Number.isFinite(at) ? at : null;
  },
  async createNote(sessionId, row) {
    await createMessage(sessionId, {
      clientId: row.clientId,
      role: 'assistant',
      content: '',
      agentMeta: { pluginModelRoute: row.note } as never,
      ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
    });
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export const desktopModelGroupHandlers = createModelGroupHandlers({
  runtime: () => desktopModelGroupRuntime,
  isDeviceLink: () => isDeviceLinkInvoke(),
  deviceLinkOrigin: () => readDeviceLinkModelSelectionOrigin(),
  readSessionTarget: (sessionId) => getSessionRowSnapshot(sessionId),
  readTaskAccount: (sessionId, providerId, nativeSessionId) =>
    readDesktopModelGroupTaskAccount(sessionId, providerId, nativeSessionId),
  readPendingSessionTarget: (sessionId) => pendingSelectionPorts.readPendingSessionTarget?.(sessionId) ?? null,
  onGroupSelected: sessionId => recordDmThreadModelChoice(getDbClient(), sessionId),
  markPendingModelGroupPick: (sessionId, pickedKey) => pendingSelectionPorts.markPendingModelGroupPick?.(sessionId, pickedKey),
  withSelectionLock: (sessionId, work) => pendingSelectionPorts.withSelectionLock?.(sessionId, work) ?? work(() => {}),
  readSessionModelChoice: async (sessionId) => pendingSelectionPorts.readSessionModelChoice?.(sessionId) ?? null,
  saveDeferredRouteChoice: async (...args) => {
    if (!pendingSelectionPorts.saveDeferredRouteChoice) throw new Error('Model selection is unavailable');
    await pendingSelectionPorts.saveDeferredRouteChoice(...args);
  },
  cancelDeferredRouteChoice: async (sessionId, beforeMutation, replacement) => {
    if (pendingSelectionPorts.cancelDeferredRouteChoice) return pendingSelectionPorts.cancelDeferredRouteChoice(sessionId, beforeMutation, replacement);
    await beforeMutation?.();
    return false;
  },
  hasLiveSession: sessionId => {
    if (!pendingSelectionPorts.hasLiveSession) throw new Error('Session recovery is unavailable');
    return pendingSelectionPorts.hasLiveSession(sessionId);
  },
  rebuildForAccountChange: async (sessionId, assertCurrent) => {
    if (!pendingSelectionPorts.rebuildForAccountChange) throw new Error('Session recovery is unavailable');
    await pendingSelectionPorts.rebuildForAccountChange(sessionId, assertCurrent);
  },
  pinLocalSource: async (sessionId, { providerId, accountId, ...options }) => {
    if (accountId) {
      const bind = pluginEngineKeyFromProviderId(providerId) ? bindSessionPluginEngineAccount : bindSessionSubscriptionAccount;
      const pinned = await bind(sessionId, providerId, accountId, options).catch(() => false);
      if (options.replace && !pinned) return false;
    }
    if (readProviderGroup(providerId)) {
      await markProviderGroupReleased(sessionId, { providerId }).catch(() => undefined);
    }
    return true;
  },
  routeNotePorts,
});

function notifyRemoteModelGroupCatalogUpdated(): void {
  const scope = captureDataOwnerBroadcastScope();
  if (!isDataOwnerBroadcastScopeCurrent(scope)) return;
  if (scope.ownerStamp?.dataOwnerId) {
    try {
      tapWindowBroadcast(MAKER_PUSH.PROVIDER_CHANGED, {}, scope.ownerStamp);
    } catch {
      log.warn('failed to notify remote devices of a background remote model-group refresh');
    }
  }
  const windows = typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : [];
  for (const win of selectMakerBroadcastTargets(windows)) {
    try {
      if (scope.ownerStamp === undefined) win.webContents.send(MAKER_PUSH.PROVIDER_CHANGED, {});
      else win.webContents.send(MAKER_PUSH.PROVIDER_CHANGED, {}, scope.ownerStamp);
    } catch {
      log.warn('failed to notify local window of a background remote model-group refresh');
    }
  }
}

export function registerModelGroupsIpc(): void {
  registerDesktopModelGroupRemoteCatalogUpdatedNotifier?.(notifyRemoteModelGroupCatalogUpdated);
  void desktopModelGroupRuntime.refreshAutoModelGroupRoutes();
  setTimeout(() => warmDesktopAutoUsageProfile(), 1_500).unref();
  ipcMain.handle(MODEL_GROUPS_IPC.GET, (event, rawOptions?: unknown) =>
    desktopModelGroupHandlers.get(rawOptions, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.SET, (event, raw: unknown) =>
    desktopModelGroupHandlers.set(raw, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.RESOLVE, (event, raw: unknown) =>
    desktopModelGroupHandlers.resolve(raw, () => assertTrustedAppRendererEvent(event), readSharedRouteQuota));
  ipcMain.handle(MODEL_GROUPS_IPC.COMMIT, (event, decisionId: unknown) =>
    desktopModelGroupHandlers.commit(decisionId, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.BIND_SESSION, (event, raw: unknown) =>
    desktopModelGroupHandlers.bindSession(raw, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.UNBIND_SESSION, (event, raw: unknown) =>
    desktopModelGroupHandlers.unbindSession(raw, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.GET_SESSION_BINDING, (event, raw: unknown) =>
    desktopModelGroupHandlers.getSessionBinding(raw, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.SWITCH_OFFER, (event, raw: unknown) =>
    desktopModelGroupHandlers.switchOffer(raw, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.APPLY_SWITCH_OFFER, async (event, raw: unknown): Promise<ModelGroupApplySwitchOfferResult> => {
    assertTrustedAppRendererEvent(event);
    return applyModelGroupSwitchOffer(raw, isDeviceLinkInvoke(), () => switchOfferApplier);
  });
  ipcMain.handle(MODEL_GROUPS_IPC.ROUTE_NOTE, (event, raw: unknown) =>
    desktopModelGroupHandlers.routeNote(raw, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.ALIGNMENT_PLAN, (event, raw: unknown) =>
    desktopModelGroupHandlers.alignmentPlan(raw, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.ALIGNMENT_APPLY, (event, raw: unknown) =>
    desktopModelGroupHandlers.alignmentApply(raw, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.ALIGNMENT_UNDO, (event, raw: unknown) =>
    desktopModelGroupHandlers.alignmentUndo(raw, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.ALIGNMENT_PENDING, (event, raw: unknown) =>
    desktopModelGroupHandlers.alignmentPending(raw, () => assertTrustedAppRendererEvent(event)));
}
