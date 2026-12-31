import { ipcMain } from 'electron';

import { notifyAppSettingsChanged } from '../app-settings/changes.js';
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
import { reportAuxiliaryChainOutcome } from '../utility-model/auxiliaryChainOutcomeSink.js';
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
import { remoteUtilityText } from '../utility-model/remoteUtilityText.js';
import { getEffectiveAuxiliaryModelChain } from '../utility-model/resolveAuxiliaryModelChain.js';
import { dismissAuxiliaryModelNotice, getAuxiliaryModelHealthSnapshot, observeAuxiliarySettingsReads, recoverTestedAuxiliaryRoutes, retainAuxiliaryModelRoutes } from '../utility-model/auxiliary-model-health.js';
import { createAuxiliaryModelSettings } from './auxiliaryModelSettingsCore.js';

export { parseAuxiliaryModelSettingsPatch } from './auxiliaryModelSettingsCore.js';

const log = createLogger('maker-ipc/auxiliary-model-settings');

const desktopSettings = createAuxiliaryModelSettings({
  ownerScopeKey: () => activeOwnerScopeKey(),
  isSessionBoundaryPending: () => isAppSessionBoundaryPending(),
  getCatalog: () => getDesktopSelectableCatalog(),
  cindyAiProviderName: () => getCindyAiProviderName(),
  readModelDisableOverrides: () => readModelDisableOverrides(),
  readProviderOrder: () => readProviderOrder(),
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
  recoverTestedRoutes: (refs) => {
    recoverTestedAuxiliaryRoutes(refs);
    reportAuxiliaryChainOutcome('success');
  },
  retainRoutes: (chain, saved) => retainAuxiliaryModelRoutes(chain, saved),
  dismissNotice: (sessionId, noticeId) => dismissAuxiliaryModelNotice(sessionId, noticeId),
  refreshHealth: () => refreshAuxiliaryModelHealth(),
  remote: {
    options: () => remoteUtilityText.options(),
    describe: (route) => remoteUtilityText.describe(route),
    refresh: () => remoteUtilityText.refresh(),
    refreshInBackground: () => {
      void remoteUtilityText.refresh().then((changed) => {
        if (!changed) return;
        notifyAppSettingsChanged('auxiliary-models');
        refreshAuxiliaryModelHealth();
      }).catch((error: unknown) => log.warn('failed to refresh remote auxiliary models', { error }));
    },
  },
  log,
});
type Instance = typeof desktopSettings;

export function buildAuxiliaryModelOptions(...args: Parameters<Instance['buildAuxiliaryModelOptions']>): ReturnType<Instance['buildAuxiliaryModelOptions']> {
  return desktopSettings.buildAuxiliaryModelOptions(...args);
}

export function testAuxiliaryModelSettings(...args: Parameters<Instance['testAuxiliaryModelSettings']>): Promise<AuxiliaryModelSettingsTestResult> {
  return desktopSettings.testAuxiliaryModelSettings(...args);
}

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
