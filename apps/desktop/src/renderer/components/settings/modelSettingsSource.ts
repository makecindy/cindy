import { createContext, useContext } from 'react';
import type { AgentKind, Effort, ProviderView } from '@cindy/model-providers';

import type {
  isModelEnabled,
  isModelVisibilityCustomized,
  resetModelVisibilities,
  setModelVisibilities,
} from '@/state/modelVisibilityPrefs';
import type { CustomModelEdit } from '../../../shared/customModelEdit';

type Maker = Window['electronAPI']['maker'];

export interface ModelSettingsSource {
  visibilityVersion: number;
  isModelEnabled: typeof isModelEnabled;
  isModelVisibilityCustomized: typeof isModelVisibilityCustomized;
  setModelVisibilities: typeof setModelVisibilities;
  resetModelVisibilities: typeof resetModelVisibilities;
  setModelDisable(input: Parameters<Maker['setModelDisable']>[0]): Promise<unknown>;
  getEffort(agent: AgentKind, providerId: string, modelId: string): Effort | undefined;
  setEffort(agent: AgentKind, providerId: string, modelId: string, effort: Effort | null): void;
  editModel(
    provider: ProviderView,
    agent: AgentKind,
    modelId: string,
    edit: CustomModelEdit,
  ): Promise<boolean>;
  maker: Pick<
    Maker,
    | 'getModelContextLimit'
    | 'setModelContextLimit'
    | 'resetModelContextLimit'
    | 'setModelCompaction'
    | 'getModelPriceOverride'
    | 'setModelPriceOverride'
    | 'resetModelPriceOverride'
  > &
    Partial<Pick<Maker, 'getModelImageInputOverride' | 'setModelImageInputOverride'>> &
    Partial<Pick<Maker, 'getModelCatalogThinking' | 'setModelCatalogThinking'>>;
}

export const ModelSettingsSourceContext = createContext<ModelSettingsSource | null>(null);

export function useModelSettingsSource(): ModelSettingsSource | null {
  return useContext(ModelSettingsSourceContext);
}
