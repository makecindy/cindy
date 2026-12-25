import type { ProviderView } from '@cindy/model-providers/registry';

import { i18n } from '@/i18n';

import type { MobileModelOption } from './agentCapabilities';
import type { PickerRowModel } from './modelPickerRows';
import type { ProviderModelRow } from './providerModelSections';

export type ModelPickerSheetView =
  | { kind: 'models' }
  | { kind: 'options'; providerId: string | null; modelId: string }
  | { kind: 'permission' };

export function canUseFlatModelFallback(args: {
  providers: readonly ProviderView[];
  providersReady: boolean;
  providersUnsupported?: boolean;
  browsingOtherAgent: boolean;
  loading?: boolean;
}): boolean {
  return args.providersUnsupported === true && !args.loading && !args.providersReady && args.providers.length === 0 && !args.browsingOtherAgent;
}

export function settleModelPickerSheetBack(view: ModelPickerSheetView): {
  next: ModelPickerSheetView;
  close: boolean;
} {
  if (view.kind === 'models') return { next: view, close: true };
  return { next: { kind: 'models' }, close: false };
}

export interface ModelOptionsTarget {
  model: PickerRowModel;
  provider: ProviderView | null;
  displayName: string;
  contextWindow: number;
}

export function findOptionsTarget(
  view: ModelPickerSheetView,
  rows: readonly ProviderModelRow[],
  flatOptions: readonly MobileModelOption[],
): ModelOptionsTarget | null {
  if (view.kind !== 'options') return null;
  if (view.providerId !== null) {
    const row = rows.find(
      (r) => r.provider.id === view.providerId && r.model.id === view.modelId,
    );
    if (!row) return null;
    return {
      model: row.model,
      provider: row.provider,
      displayName: row.model.displayName,
      contextWindow: row.model.contextWindow,
    };
  }
  const option = flatOptions.find((o) => o.id === view.modelId);
  if (!option) return null;
  return {
    model: option,
    provider: null,
    displayName: option.label,
    contextWindow: 0,
  };
}

export function modelPickerSheetTitle(
  view: ModelPickerSheetView,
  rows: readonly ProviderModelRow[],
  flatOptions: readonly MobileModelOption[],
): string {
  if (view.kind === 'permission') return i18n.t('models.picker.permissionTitle');
  if (view.kind === 'options') {
    return findOptionsTarget(view, rows, flatOptions)?.displayName ?? view.modelId;
  }
  return i18n.t('models.picker.title');
}

export function filterFlatModelOptions(
  options: readonly MobileModelOption[],
  query: string,
): MobileModelOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...options];
  return options.filter(
    (m) => m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q),
  );
}
