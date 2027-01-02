import { ipcMain } from 'electron';

import { AUXILIARY_MODEL_HEALTH_SECTION, type AuxiliaryModelHealth } from '../../shared/auxiliaryModelHealth.js';
import { notifyAppSettingsChanged } from '../app-settings/changes.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { getCindyAiProviderName } from '../cindyAiProviderName.js';
import { createLogger } from '../logger.js';
import { isXdGatewayPaymentRequiredRoute } from '../maker-host/active-catalog.js';
import { getDesktopAuxiliaryRoutingCatalog } from '../maker-host/createDesktopProviderService.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { readProviderOrder } from '../maker-host/provider-order-store.js';
import { MAKER_INVOKE } from '../maker-ipc/channels.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { setAuxiliaryChainOutcomeListener } from './auxiliaryChainOutcomeSink.js';
import { createAuxiliaryModelHealthService } from './auxiliaryModelHealthServiceCore.js';
import { hasAuxiliaryRoutingCredential } from './oneshotProviderUsability.js';
import { remoteUtilityText } from './remoteUtilityText.js';
import { getEffectiveAuxiliaryModelRefs } from './resolveAuxiliaryModelChain.js';

const desktopService = createAuxiliaryModelHealthService({
  getEffectiveRefs: () => getEffectiveAuxiliaryModelRefs(),
  getCatalog: () => getDesktopAuxiliaryRoutingCatalog(),
  readModelDisableOverrides: () => readModelDisableOverrides(),
  readProviderOrder: () => readProviderOrder(),
  hasCredential: (...args) => hasAuxiliaryRoutingCredential(...args),
  isCindyAiPaymentRequired: (model, agentKind) => isXdGatewayPaymentRequiredRoute(model, agentKind),
  cindyAiProviderName: () => getCindyAiProviderName(),
  describeRemote: (route) => remoteUtilityText.describe(route),
  notify: () => notifyAppSettingsChanged(AUXILIARY_MODEL_HEALTH_SECTION),
  ownerKey: () => activeOwnerScopeKey(),
  log: createLogger('utility-model/auxiliary-model-health'),
});

export function reportPluginTaskAuxiliaryFallback(
  route: { agentKind: string; providerId: string; model: string } | null,
): void {
  desktopService.reportPluginTaskAuxiliaryFallback(route);
}

export function refreshAuxiliaryModelHealth(): void {
  desktopService.refreshAuxiliaryModelHealth();
}

export function readAuxiliaryModelHealth(): AuxiliaryModelHealth {
  return desktopService.readAuxiliaryModelHealth();
}

export function registerAuxiliaryModelHealthIpc(): void {
  setAuxiliaryChainOutcomeListener((outcome) => desktopService.reportAuxiliaryChainOutcome(outcome));
  ipcMain.handle(MAKER_INVOKE.AUXILIARY_MODEL_HEALTH_GET, (event) => {
    assertTrustedAppRendererEvent(event);
    return desktopService.readAuxiliaryModelHealthForWindow();
  });
}
