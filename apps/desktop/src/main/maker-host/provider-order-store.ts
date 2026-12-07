/**
 * provider-order-store — owner-scoped provider display-order override.
 *
 * File: the active owner's namespace via ownerScopedUserDataPath('provider-order-prefs.json').
 * The persisted list is the order in which providers have appeared in Settings,
 * subsequently adjusted by explicit drag operations. Cindy AI seeds an empty list;
 * every other newly visible provider appends at the end.
 */

import {
  mergeObservedProviderOrder,
  normalizeProviderOrder,
} from '../../shared/providerOrder.js';
import { ownerScopedPath as ownerScopedUserDataPath } from '../ownerContext.js';
import { desktopMakerLogger } from './logger-adapter.js';
import { createOverrideSettingsFile, portableOverrideSettings } from './override-settings-file.js';

const log = desktopMakerLogger.child('provider-order-store');
const CINDY_AI_PROVIDER_ID = 'xd';

interface ProviderOrderPrefs {
  providerOrder: string[];
}

const DEFAULTS: ProviderOrderPrefs = { providerOrder: [] };

function normalize(raw: unknown): ProviderOrderPrefs {
  if (!raw || typeof raw !== 'object') return { providerOrder: [] };
  return {
    providerOrder: normalizeProviderOrder((raw as { providerOrder?: unknown }).providerOrder),
  };
}

const prefsPath = () => ownerScopedUserDataPath('provider-order-prefs.json');
function createStore(filePath: () => string) {
  return createOverrideSettingsFile<ProviderOrderPrefs>({
    filePath, defaults: DEFAULTS, normalize, log, label: 'provider-order',
  });
}
const store = createStore(prefsPath);

export function readProviderOrder(): string[] {
  store.invalidateIfChanged();
  const order = [...store.read().providerOrder];
  return order.includes(CINDY_AI_PROVIDER_ID) ? order : [CINDY_AI_PROVIDER_ID, ...order];
}

export function setProviderOrder(visibleProviderIds: readonly string[]): boolean {
  store.invalidateIfChanged();
  const current = readProviderOrder();
  const next = mergeObservedProviderOrder(current, normalizeProviderOrder(visibleProviderIds));
  if (next.length === current.length && next.every((id, index) => id === current[index])) {
    return false;
  }
  store.writePatch({ providerOrder: next });
  log.info('provider display order written', { count: next.length });
  return true;
}

/** Stage an exact slot removal; rollback preserves edits to the other slots. */
export function stageProviderOrderClear(providerId: string): () => boolean {
  // A failed DB deletion may settle after a switch of the active owner.
  const file = prefsPath();
  const ownerStore = createStore(() => file);
  const previous = ownerStore.readStrict().providerOrder;
  const index = previous.indexOf(providerId);
  if (index < 0) return () => true;
  ownerStore.writePatch({ providerOrder: previous.filter(id => id !== providerId) });
  return () => {
    try {
      const order = [...ownerStore.readStrict().providerOrder];
      if (!order.includes(providerId)) {
        order.splice(index, 0, providerId);
        ownerStore.writePatch({ providerOrder: order });
      }
      return true;
    } catch {
      log.warn('failed to restore deleted provider order slot', { providerId });
      return false;
    }
  };
}

export const __testing = { normalize, reset: () => store.reset() };

/** New-computer setup: values the user changed here (docs/product-rules/new-device-setup-migration.md). */
export const providerOrderPortableSettings = portableOverrideSettings(store);
