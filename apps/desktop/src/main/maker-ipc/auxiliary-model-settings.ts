/** Settings IPC for the shared auxiliary-model chain. */
// The settings live in auxiliaryModelSettingsCore.ts (shared with the Node Host). This module
// builds the single Desktop instance; its ports resolve the Desktop modules when called.

import { ipcMain } from 'electron';

import { registerRuntimeSettingsSection } from '../app-settings/runtime.js';
import type { AppSettingsWriteGuard } from '../app-settings/service.js';
import type { AuxiliaryModelSettingsTestResult } from '../../shared/auxiliaryModelSettings.js';
import { createLogger } from '../logger.js';
import { getDesktopSelectableCatalog } from '../maker-host/createDesktopProviderService.js';
import { getModelGroupStartBridge } from '../model-groups/startBridge.js';
import { getCindyAiProviderName } from '../cindyAiProviderName.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { readProviderOrder } from '../maker-host/provider-order-store.js';
import {
  readAuxiliaryModelSettings,
  readAuxiliaryModelSettingsState,
  writeAuxiliaryModelSettingsPatch,
} from '../utility-model/auxiliary-model-settings-store.js';
import { refreshAuxiliaryModelHealth, registerAuxiliaryModelHealthIpc } from '../utility-model/auxiliaryModelHealthService.js';
import { hasOneshotProviderCredential } from '../utility-model/oneshotProviderUsability.js';
import {
  captureAuxiliaryRoutes,
  isUtilityRouteDisabled,
  isUtilityRoutePaymentRequired,
  requestUtilityText,
} from '../utility-model/oneShotCandidates.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { MAKER_INVOKE } from './channels.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { buildAuxiliaryRouteOptions, expandAuxiliaryRouteRef } from '../utility-model/auxiliaryRouteRefs.js';
import { getEffectiveAuxiliaryModelChain } from '../utility-model/resolveAuxiliaryModelChain.js';
import { getRemoteUtilityTextClient } from '../utility-model/remote/registry.js';
import { dismissAuxiliaryModelNotice, getAuxiliaryModelHealthSnapshot, observeAuxiliarySettingsReads, recoverTestedAuxiliaryRoutes, retainAuxiliaryModelRoutes } from '../utility-model/auxiliary-model-health.js';
import { createAuxiliaryModelSettings } from './auxiliaryModelSettingsCore.js';

export { parseAuxiliaryModelSettingsPatch } from './auxiliaryModelSettingsCore.js';

const desktopSettings = createAuxiliaryModelSettings({
  ownerScopeKey: () => activeOwnerScopeKey(),
  isSessionBoundaryPending: () => isAppSessionBoundaryPending(),
  getCatalog: () => getDesktopSelectableCatalog(),
  cindyAiProviderName: () => getCindyAiProviderName(),
  readModelDisableOverrides: () => readModelDisableOverrides(),
  readProviderOrder: () => readProviderOrder(),
  readRemoteCapabilities: (deviceId) => getRemoteUtilityTextClient()?.readCapabilities(deviceId) ?? Promise.resolve(null),
  hasCredential: (...args) => hasOneshotProviderCredential(...args),
  isRouteDisabled: (...args) => isUtilityRouteDisabled(...args),
  isRoutePaymentRequired: (...args) => isUtilityRoutePaymentRequired(...args),
  readSettings: (...args) => readAuxiliaryModelSettings(...args),
  readSettingsState: (...args) => readAuxiliaryModelSettingsState(...args),
  writeSettingsPatch: (...args) => writeAuxiliaryModelSettingsPatch(...args),
  captureRoutes: (...args) => captureAuxiliaryRoutes(...args),
  requestText: (...args) => requestUtilityText(...args),
  getMaker: async () => (await import('../maker-host/index.js')).getMaker(),
  expandRouteRef: (routeId) => expandAuxiliaryRouteRef(routeId),
  buildRouteOptions: (...args) => buildAuxiliaryRouteOptions(...args),
  refreshModelGroups: () => getModelGroupStartBridge()?.refresh?.(),
  getEffectiveChain: () => getEffectiveAuxiliaryModelChain(),
  recoverTestedRoutes: (refs) => recoverTestedAuxiliaryRoutes(refs),
  retainRoutes: (chain, saved) => retainAuxiliaryModelRoutes(chain, saved),
  dismissNotice: (sessionId, noticeId) => dismissAuxiliaryModelNotice(sessionId, noticeId),
  refreshHealth: () => refreshAuxiliaryModelHealth(),
  log: createLogger('maker-ipc/auxiliary-model-settings'),
});
type Instance = typeof desktopSettings;

/**
 * Return currently usable choices plus any persisted-but-unavailable selections.
 * The latter remain visible and removable without becoming selectable elsewhere.
 */
export function buildAuxiliaryModelOptions(...args: Parameters<Instance['buildAuxiliaryModelOptions']>): ReturnType<Instance['buildAuxiliaryModelOptions']> {
  return desktopSettings.buildAuxiliaryModelOptions(...args);
}

export function testAuxiliaryModelSettings(...args: Parameters<Instance['testAuxiliaryModelSettings']>): Promise<AuxiliaryModelSettingsTestResult> {
  return desktopSettings.testAuxiliaryModelSettings(...args);
}

/**
 * The persistence boundary owns the connection test. Runtime settings and
 * future IPC callers therefore cannot write a new model chain without first
 * exercising every selected route through the real one-shot dispatcher.
 */
export function saveAuxiliaryModelSettings(
  rawPatch: unknown,
  allowedPins: ReadonlySet<string>,
  persistedPins?: ReadonlySet<string>,
  deps?: Parameters<Instance['testAuxiliaryModelSettings']>[3],
  guard?: AppSettingsWriteGuard,
): Promise<AuxiliaryModelSettingsTestResult> {
  return desktopSettings.saveAuxiliaryModelSettings(rawPatch, allowedPins, persistedPins, deps, guard);
}

export function registerAuxiliaryModelSettingsIpc(): void {
  observeAuxiliarySettingsReads();
  registerAuxiliaryModelHealthIpc();
  ipcMain.handle(MAKER_INVOKE.AUXILIARY_MODEL_HEALTH_DISMISS, (event, sessionId: unknown, noticeId: unknown) => {
    assertTrustedAppRendererEvent(event);
    desktopSettings.dismissNoticeForWindow(sessionId, noticeId);
  });
  ipcMain.handle(MAKER_INVOKE.AUXILIARY_MODEL_ROUTE_HEALTH_GET, (event, sessionId?: string) => {
    assertTrustedAppRendererEvent(event);
    return getAuxiliaryModelHealthSnapshot(sessionId);
  });
  ipcMain.handle(MAKER_INVOKE.AUXILIARY_MODEL_SETTINGS_GET, async (event) => {
    assertTrustedAppRendererEvent(event);
    return desktopSettings.readSettingsForWindow();
  });
  ipcMain.handle(MAKER_INVOKE.AUXILIARY_MODEL_SETTINGS_TEST, async (event, rawPatch: unknown) => {
    assertTrustedAppRendererEvent(event);
    return desktopSettings.testAuxiliarySettings(rawPatch);
  });
  ipcMain.handle(MAKER_INVOKE.AUXILIARY_MODEL_SETTINGS_SET, async (event, rawPatch: unknown) => {
    assertTrustedAppRendererEvent(event);
    return desktopSettings.updateAuxiliarySettings(rawPatch);
  });
  registerRuntimeSettingsSection(desktopSettings.runtimeSettingsSection);
}
