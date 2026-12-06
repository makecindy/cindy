/** Desktop instance of the auxiliary-model health tracker and its Settings IPC. */

import { ipcMain } from 'electron';

import { AUXILIARY_MODEL_HEALTH_SECTION, type AuxiliaryModelHealth } from '../../shared/auxiliaryModelHealth.js';
import { notifyAppSettingsChanged } from '../app-settings/changes.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { getCindyAiProviderName } from '../cindyAiProviderName.js';
import { createLogger } from '../logger.js';
import { isXdGatewayPaymentRequiredRoute } from '../maker-host/active-catalog.js';
import { getDesktopSelectableCatalog } from '../maker-host/createDesktopProviderService.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { readProviderOrder } from '../maker-host/provider-order-store.js';
import { MAKER_INVOKE } from '../maker-ipc/channels.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { setAuxiliaryChainOutcomeListener } from './auxiliaryChainOutcomeSink.js';
import { createAuxiliaryModelHealthService } from './auxiliaryModelHealthServiceCore.js';
import { hasOneshotProviderCredential } from './oneshotProviderUsability.js';
import { getEffectiveAuxiliaryModelRefs } from './resolveAuxiliaryModelChain.js';

// The service lives in auxiliaryModelHealthServiceCore.ts (shared with the Node Host).
const desktopService = createAuxiliaryModelHealthService({
  getEffectiveRefs: () => getEffectiveAuxiliaryModelRefs(),
  getCatalog: () => getDesktopSelectableCatalog(),
  readModelDisableOverrides: () => readModelDisableOverrides(),
  readProviderOrder: () => readProviderOrder(),
  hasCredential: (...args) => hasOneshotProviderCredential(...args),
  isCindyAiPaymentRequired: (model, agentKind) => isXdGatewayPaymentRequiredRoute(model, agentKind),
  cindyAiProviderName: () => getCindyAiProviderName(),
  notify: () => notifyAppSettingsChanged(AUXILIARY_MODEL_HEALTH_SECTION),
  ownerKey: () => activeOwnerScopeKey(),
  log: createLogger('utility-model/auxiliary-model-health'),
});

/** Plugin tasks fell back to `route` because no auxiliary candidate could run them; null once they can again. */
export function reportPluginTaskAuxiliaryFallback(
  route: { agentKind: string; providerId: string; model: string } | null,
): void {
  desktopService.reportPluginTaskAuxiliaryFallback(route);
}

/** Re-evaluate an observed configuration problem when the auxiliary chain is saved. */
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
