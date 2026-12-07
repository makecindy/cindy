/**
 * 模型组的桌面 IPC 薄装配(业务主体在 handlersCore.ts，供 Desktop 与 Node Host 共用)。
 */
import { and, asc, eq } from 'drizzle-orm';
import { ipcMain } from 'electron';

import { MODEL_GROUPS_IPC, type ModelGroupApplySwitchOfferResult, type ModelGroupSwitchOffer } from '../../shared/modelGroups.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { isDeviceLinkInvoke, readDeviceLinkModelSelectionOrigin } from '../device-link/invoke-context.js';
import { getDbClient } from '../localDb/client/current.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { messages } from '../localDb/schema.js';
import { getSessionRowSnapshot, getSessionRowSnapshotStrict } from '../localDb/sessionDispatchSnapshot.js';
import { bindSessionPluginEngineAccount } from '../plugin-engine-accounts/runtime.js';
import { markProviderGroupReleased } from '../provider-group/bindings.desktop.js';
import { readProviderGroup } from '../provider-group/store.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { bindSessionSubscriptionAccount } from '../subscription-accounts/runtime.js';
import { desktopModelGroupRuntime, warmDesktopAutoUsageProfile } from './desktopResolver.js';
import { createModelGroupHandlers, type ModelGroupHandlersPorts } from './handlersCore.js';
import type { ModelGroupRouteNotePorts } from './routeNote.js';

let pendingSelectionPorts: Pick<ModelGroupHandlersPorts, 'readPendingSessionTarget' | 'markPendingModelGroupPick' | 'withSelectionLock' | 'readSessionModelChoice' | 'saveDeferredRouteChoice' | 'cancelDeferredRouteChoice'> = {};

export function registerModelGroupPendingSelection(ports: typeof pendingSelectionPorts): void {
  pendingSelectionPorts = ports;
}

type SwitchOfferApplier = (
  sessionId: string,
  expected: ModelGroupSwitchOffer,
  hint: { providerGroupExhausted?: boolean },
) => Promise<ModelGroupApplySwitchOfferResult>;
let switchOfferApplier: SwitchOfferApplier | null = null;

/** register.ts 装上自动接替同一条切换(maybeApplySessionRuntimeFallback)；装上之前按没换成处理。 */
export function registerModelGroupSwitchOfferApplier(applier: SwitchOfferApplier): void {
  switchOfferApplier = applier;
}

function readExpectedSwitchOffer(raw: unknown): {
  sessionId: string;
  expected: ModelGroupSwitchOffer;
  hint: { providerGroupExhausted?: boolean };
} {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const offer = value.offer && typeof value.offer === 'object' ? value.offer as Record<string, unknown> : null;
  const text = (input: unknown) => typeof input === 'string' && input.length > 0 && input.length <= 512 ? input : undefined;
  const sessionId = text(value.sessionId);
  const selection = offer?.selection && typeof offer.selection === 'object' ? offer.selection as Record<string, unknown> : null;
  const agentKind = offer?.agentKind;
  if (!sessionId || !offer || !selection || !text(selection.type) || !text(selection.id) || !text(offer.providerId) || !text(offer.model)
    || (agentKind !== 'cc' && agentKind !== 'codex' && agentKind !== 'pi' && agentKind !== 'acp')) {
    throwIpcError('INVALID_PARAMS', 'model group switch offer is invalid');
  }
  return {
    sessionId,
    expected: offer as unknown as ModelGroupSwitchOffer,
    hint: value.providerGroupExhausted === true ? { providerGroupExhausted: true } : {},
  };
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
  readPendingSessionTarget: (sessionId) => pendingSelectionPorts.readPendingSessionTarget?.(sessionId) ?? null,
  markPendingModelGroupPick: (sessionId, pickedKey) => pendingSelectionPorts.markPendingModelGroupPick?.(sessionId, pickedKey),
  withSelectionLock: (sessionId, work) => pendingSelectionPorts.withSelectionLock?.(sessionId, work) ?? work(() => {}),
  readSessionModelChoice: async (sessionId) => pendingSelectionPorts.readSessionModelChoice?.(sessionId) ?? null,
  saveDeferredRouteChoice: async (...args) => {
    if (!pendingSelectionPorts.saveDeferredRouteChoice) throw new Error('Model selection is unavailable');
    await pendingSelectionPorts.saveDeferredRouteChoice(...args);
  },
  cancelDeferredRouteChoice: async (sessionId, beforeMutation) => {
    if (pendingSelectionPorts.cancelDeferredRouteChoice) return pendingSelectionPorts.cancelDeferredRouteChoice(sessionId, beforeMutation);
    await beforeMutation?.();
    return false;
  },
  pinLocalSource: async (sessionId, { providerId, accountId }) => {
    if (accountId) {
      if (pluginEngineKeyFromProviderId(providerId)) {
        await bindSessionPluginEngineAccount(sessionId, providerId, accountId).catch(() => undefined);
      } else {
        await bindSessionSubscriptionAccount(sessionId, providerId, accountId).catch(() => undefined);
      }
    }
    if (readProviderGroup(providerId)) {
      await markProviderGroupReleased(sessionId, { providerId }).catch(() => undefined);
    }
  },
  routeNotePorts,
});

export function registerModelGroupsIpc(): void {
  ipcMain.handle('model-groups:magpie-scan', async (event, draftId) => {
    assertTrustedAppRendererEvent(event);
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Local settings only');
    return (await import('./magpieImport.js')).scanMagpieRoutes(draftId);
  });
  ipcMain.handle('model-groups:magpie-import', async (event, token, ids, draftId) => {
    assertTrustedAppRendererEvent(event);
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'Local settings only');
    return (await import('./magpieImport.js')).importMagpieRoutes(token, ids, draftId);
  });
  // 启动后先读一次目录：重启前就在用供应商路由的任务，第一条消息之前就要认得它的路由。
  void desktopModelGroupRuntime.refreshAutoModelGroupRoutes();
  // 后台异步预热近 14 天本机用量画像，不阻塞启动和首次选模型。
  setTimeout(() => warmDesktopAutoUsageProfile(), 1_500).unref();
  ipcMain.handle(MODEL_GROUPS_IPC.GET, (event, rawOptions?: unknown) =>
    desktopModelGroupHandlers.get(rawOptions, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.SET, (event, raw: unknown) =>
    desktopModelGroupHandlers.set(raw, () => assertTrustedAppRendererEvent(event)));
  ipcMain.handle(MODEL_GROUPS_IPC.RESOLVE, (event, raw: unknown) =>
    desktopModelGroupHandlers.resolve(raw, () => assertTrustedAppRendererEvent(event)));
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
    if (isDeviceLinkInvoke()) throwIpcError('PERMISSION_DENIED', 'model group switch offer can only be applied locally');
    const { sessionId, expected, hint } = readExpectedSwitchOffer(raw);
    return switchOfferApplier ? switchOfferApplier(sessionId, expected, hint) : 'failed';
  });
  ipcMain.handle(MODEL_GROUPS_IPC.ROUTE_NOTE, (event, raw: unknown) =>
    desktopModelGroupHandlers.routeNote(raw, () => assertTrustedAppRendererEvent(event)));
}
