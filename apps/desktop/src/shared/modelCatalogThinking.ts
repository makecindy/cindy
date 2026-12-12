import type { ModelPriceOverrideTarget } from './modelPriceOverride';

export interface ModelCatalogThinkingTarget extends ModelPriceOverrideTarget {
  relatedTargets?: ModelPriceOverrideTarget[];
}

export interface ModelCatalogThinkingView {
  value: string[] | null;
  defaultEffort?: string | null;
  isCustomized: boolean;
  diverged?: boolean;
}
