import type { AgentKind, CatalogModel, Effort } from './types.js';
import { isProviderConnectionIcon, isProviderConnectionImage } from './providerBranding.js';
import type { ProviderView } from './registry.js';
import { isAgentSelectableModel } from './classification.js';
import { deriveModelList, deriveModelSections } from './modelList.js';

export function isModelVisible(
  override: boolean | undefined,
  defaultEnabled: boolean | undefined,
): boolean {
  return override ?? defaultEnabled !== false;
}

export interface SectionModel {
  id: string;
  displayName: string;
  description?: string;
  efforts: readonly Effort[];
  displayEfforts?: readonly Effort[];
  defaultEffort: Effort | null;
  effortDisplayNames?: Record<string, string>;
  supportsFastMode?: boolean;
  supportsUltrafastMode?: boolean;
  thinkingToggle?: boolean;
  newSessionDefault?: CatalogModel['newSessionDefault'];
  codexCompatibilityWireProtocol?: CatalogModel['codexCompatibilityWireProtocol'];
  contextWindow: number;
  icon?: string;
  availability?: CatalogModel['availability'];
  upstreamAccess?: CatalogModel['upstreamAccess'];
  upstreamGuide?: CatalogModel['upstreamGuide'];
}

export interface ProviderSection {
  provider: ProviderView;
  models: SectionModel[];
}

export type ModelIconKind = 'claude' | 'codex' | 'cindy';

export function resolveModelIconKind(icon: string | undefined, providerLogoKind?: string, artwork?: string): ModelIconKind | null {
  if (!icon || isProviderConnectionIcon(providerLogoKind) || isProviderConnectionImage(artwork)) return null;
  switch (icon.trim().toLowerCase()) {
    case 'claude':
    case 'anthropic':
      return 'claude';
    case 'codex':
    case 'openai':
    case 'gpt':
      return 'codex';
    case 'cindy':
    case 'xd':
      return 'cindy';
    default:
      return null;
  }
}

export function visibleModelUnion(
  providers: readonly ProviderView[],
  agent: AgentKind,
  isVisible: (providerId: string, model: CatalogModel) => boolean,
  includeHiddenProviders = false,
): CatalogModel[] {
  return deriveModelList({
    providers,
    agent,
    providerScope: 'connected-for-agent',
    isVisible,
    dedupe: 'first-wins',
    includeHiddenProviders,
    excludeModel: (model, provider) =>
      !isAgentSelectableModel(model, { userProvider: provider.source === 'user' }),
  });
}

export function buildProviderSections(args: {
  providers: readonly ProviderView[];
  agent: AgentKind;
  selectedModelId?: string;
  selectedProviderId?: string | null;
  isVisible: (providerId: string, modelId: string) => boolean;
  query?: string;
  includePaymentRequired?: boolean;
}): ProviderSection[] {
  const sections = deriveModelSections({
    providers: args.providers,
    agent: args.agent,
    providerScope: 'as-given',
    excludeModel: (model, provider) =>
      !isAgentSelectableModel(model, { userProvider: provider.source === 'user' }),
    isVisible: (providerId, model) => args.isVisible(providerId, model.id),
    ...(args.selectedModelId !== undefined &&
    args.selectedProviderId !== undefined &&
    args.selectedProviderId !== null
      ? { keepSelected: { providerId: args.selectedProviderId, modelId: args.selectedModelId } }
      : {}),
    ...(args.query !== undefined ? { query: args.query } : {}),
    includePaymentRequired: args.includePaymentRequired === true,
  });
  return sections.map(({ provider, models }) => ({
    provider,
    models: models.map((m) => {
      const sm: SectionModel = {
        id: m.id,
        displayName: m.name,
        efforts: m.efforts,
        ...(m.displayEfforts ? { displayEfforts: m.displayEfforts } : {}),
        defaultEffort: m.defaultEffort,
        contextWindow: m.contextWindow,
      };
      if (m.description !== undefined) sm.description = m.description;
      if (m.effortDisplayNames !== undefined) sm.effortDisplayNames = m.effortDisplayNames;
      if (m.supportsFastMode !== undefined) sm.supportsFastMode = m.supportsFastMode;
      if (m.supportsUltrafastMode !== undefined) sm.supportsUltrafastMode = m.supportsUltrafastMode;
      if (m.thinkingToggle !== undefined) sm.thinkingToggle = m.thinkingToggle;
      if (m.newSessionDefault !== undefined) sm.newSessionDefault = m.newSessionDefault;
      if (m.codexCompatibilityWireProtocol !== undefined) {
        sm.codexCompatibilityWireProtocol = m.codexCompatibilityWireProtocol;
      }
      if (m.icon !== undefined) sm.icon = m.icon;
      if (m.availability !== undefined) sm.availability = m.availability;
      if (m.upstreamAccess !== undefined) sm.upstreamAccess = m.upstreamAccess;
      if (m.upstreamGuide !== undefined) sm.upstreamGuide = m.upstreamGuide;
      return sm;
    }),
  }));
}
