import { isCodexGatewayWireModel } from '@cindy/model-providers/classification';
import { isCustomRoutedProvider } from '@cindy/model-providers/provider-identity';
import { getModel, modelSupportsFastMode, type ProviderView } from '@cindy/model-providers/registry';
import type { SectionModel } from '@cindy/model-providers/sections';
import type { AgentKind } from '@cindy/model-providers/types';

import { MOBILE_EFFORT_LABELS } from '@cindy/maker-shared/agent-capabilities';

import { i18n } from '@/i18n';

import type { MobileAgentCapabilities, MobileSessionRuntimeOptions } from './agentCapabilities';
import type { MobileModelMemoryAccessors } from './draftModelMemory';
import type { DeviceApiKeyStatus } from '@/device-link/deviceModelMetaCache';
import type { MobileModelPricingMap } from '@/device-link/mobileMakerTransport';

export function composerModelLabel(modelId: string, catalogName?: string | null, runtimeName?: string | null): string {
  const id = modelId.trim();
  const named = [catalogName, runtimeName].map((name) => name?.trim()).find((name) => name && name !== id);
  return named ?? (id.slice(id.lastIndexOf('/') + 1) || id);
}

export function budgetDisabledHint(): string {
  return i18n.t('models.picker.budgetDisabledHint');
}

export interface PickerRowModel {
  id: string;
  efforts: readonly string[];
  defaultEffort: string | null;
  effortDisplayNames?: Record<string, string>;
  supportsFastMode?: boolean;
  supportsUltrafastMode?: boolean;
}

export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : Number(m.toFixed(1))}M`;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return `${Number.isInteger(k) ? k : Number(k.toFixed(0))}K`;
  }
  return String(tokens);
}

const PROVIDER_TITLE: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  xd: 'Cindy AI',
};

export function providerDisplayTitle(p: Pick<ProviderView, 'id' | 'name'>): string {
  if (p.id === 'xd') return p.name?.startsWith('Cindy AI · ') ? p.name : PROVIDER_TITLE.xd;
  return PROVIDER_TITLE[p.id] ?? p.name;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizedCostDiscount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1
    ? value
    : undefined;
}

const COMPACT_NUMBER_2 = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 2,
  useGrouping: false,
});
const COMPACT_NUMBER_4 = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 4,
  useGrouping: false,
});

function compactNumber(value: number): string {
  return (value > 0 && value < 0.01 ? COMPACT_NUMBER_4 : COMPACT_NUMBER_2).format(value);
}

function formatUsd(value: number): string {
  return `$${compactNumber(value)}`;
}

function compactPercent(discount: number): string {
  return COMPACT_NUMBER_2.format(discount * 100);
}

const MIN_EFFECTIVE_PRICE_GAP = 0.0005;

function inferInputOutputDiscount(
  standardInput: number,
  standardOutput: number,
  effectiveInput: number,
  effectiveOutput: number,
): number | undefined {
  const gaps: number[] = [];
  for (const [standard, effective] of [
    [standardInput, effectiveInput],
    [standardOutput, effectiveOutput],
  ] as const) {
    if (standard === 0) {
      if (effective !== 0) return undefined;
      continue;
    }
    const gap = 1 - effective / standard;
    if (gap < MIN_EFFECTIVE_PRICE_GAP || gap > 1) return undefined;
    gaps.push(gap);
  }
  if (gaps.length === 0) return undefined;
  return gaps.every((gap) => Math.abs(gap - gaps[0]) < 1e-9) ? gaps[0] : undefined;
}

export function formatPriceLine(
  price: { inputUsdPerMtok: number; outputUsdPerMtok: number } | undefined,
): string | null {
  if (!price) return null;
  return i18n.t('models.picker.priceLine', {
    input: formatUsd(price.inputUsdPerMtok),
    output: formatUsd(price.outputUsdPerMtok),
  });
}

export interface PickerPricePresentation {
  title: string;
  amountsLine: string;
  discountLabel: string | null;
  discountPct?: number;
}

export function presentPickerPrice(args: {
  pricing: MobileModelPricingMap | null;
  provider: ProviderView | null;
  modelId: string;
  agentKind: AgentKind | null;
}): PickerPricePresentation | null {
  if (args.provider && args.provider.id !== 'xd') return null;
  const quote = args.pricing?.[args.modelId];
  if (
    !quote ||
    !isNonNegativeFinite(quote.inputUsdPerMtok) ||
    !isNonNegativeFinite(quote.outputUsdPerMtok)
  ) {
    return null;
  }

  let currentInput = quote.inputUsdPerMtok;
  let currentOutput = quote.outputUsdPerMtok;
  let discount: number | undefined;

  const catalogCost =
    args.provider && args.agentKind
      ? getModel(args.provider, args.modelId, args.agentKind)?.cost
      : undefined;
  const catalogInput = catalogCost?.input;
  const catalogOutput = catalogCost?.output;

  if (isNonNegativeFinite(catalogInput) && isNonNegativeFinite(catalogOutput)) {
    discount = inferInputOutputDiscount(
      quote.inputUsdPerMtok,
      quote.outputUsdPerMtok,
      catalogInput,
      catalogOutput,
    );
    if (discount !== undefined) {
      currentInput = catalogInput;
      currentOutput = catalogOutput;
    }
  } else {
    const fromQuote = normalizedCostDiscount(quote.costDiscount);
    if (fromQuote !== undefined) {
      discount = fromQuote;
      currentInput = quote.inputUsdPerMtok * (1 - fromQuote);
      currentOutput = quote.outputUsdPerMtok * (1 - fromQuote);
    }
  }

  const discountLabel =
    discount !== undefined
      ? i18n.t('models.picker.discountedVsStandard', { percent: compactPercent(discount) })
      : null;
  return {
    title: i18n.t('models.picker.priceTitle'),
    amountsLine: i18n.t('models.picker.priceAmounts', {
      input: formatUsd(currentInput),
      output: formatUsd(currentOutput),
    }),
    discountLabel,
    ...(discount !== undefined ? { discountPct: Math.round(discount * 100) } : {}),
  };
}

export function buildRowMetaLine(args: {
  provider: Pick<ProviderView, 'id' | 'name'> | null;
  model: Pick<SectionModel, 'id' | 'contextWindow' | 'supportsFastMode'>;
}): string | null {
  const parts: string[] = [];
  if (args.provider) parts.push(providerDisplayTitle(args.provider));
  if (args.model.contextWindow > 0) {
    parts.push(i18n.t('models.picker.contextSuffix', { size: formatContextWindow(args.model.contextWindow) }));
  }
  if (args.model.supportsFastMode) parts.push(i18n.t('models.picker.fastTag'));
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function effortLabelFor(
  model: Pick<PickerRowModel, 'effortDisplayNames'>,
  effort: string,
  capabilities: MobileAgentCapabilities | null,
): string {
  const localized = i18n.t(`models.options.effortLevels.${effort}`, { defaultValue: '' });
  if (localized) return localized;
  const override = model.effortDisplayNames?.[effort];
  if (override) return override;
  const level = capabilities?.effortLevels.find((l) => l.id === effort);
  return level?.label ?? MOBILE_EFFORT_LABELS[effort] ?? effort;
}


export function effortLabelFromRuntime(
  runtime: Pick<MobileSessionRuntimeOptions, 'currentModel' | 'effortOptions'>,
  effort: string | null | undefined,
): string {
  if (!effort) return '';
  return effortLabelFor(
    runtime.currentModel ?? { effortDisplayNames: {} },
    effort,
    {
      availableModels: [],
      effortLevels: runtime.effortOptions,
      permissionModes: [],
      hasFastMode: false,
      planModeSupported: false,
    },
  );
}

export function modelRowAccessibilityLabel(args: {
  baseLabel: string;
  subscriptionLabel?: string | null;
  effortLabel?: string | null;
  fastLabel?: string | null;
}): string {
  return [args.baseLabel, args.subscriptionLabel, args.effortLabel, args.fastLabel]
    .filter((label): label is string => !!label)
    .join(', ');
}

export function isSelectedRow(args: {
  providerId: string | null;
  modelId: string;
  activeModelId: string;
  activeSourceId: string | null;
}): boolean {
  return (
    args.modelId === args.activeModelId &&
    (args.providerId === null || args.providerId === args.activeSourceId)
  );
}

export function rowFastEditable(args: {
  provider: ProviderView | undefined;
  modelId: string;
  agentKind: AgentKind | null;
  hasFastModeCap: boolean;
}): boolean {
  if (!args.hasFastModeCap || !args.agentKind) return false;
  return modelSupportsFastMode(args.provider, args.modelId, args.agentKind);
}

export function rowEffortOf(args: {
  model: PickerRowModel;
  providerId: string | null;
  selected: boolean;
  liveEffort: string;
  agentKind: AgentKind | null;
  memory?: MobileModelMemoryAccessors;
}): string | null {
  const { model, providerId, selected, liveEffort, agentKind, memory } = args;
  if (!model.efforts || model.efforts.length === 0) return null;
  if (selected) {
    return model.efforts.includes(liveEffort) ? liveEffort : model.defaultEffort ?? model.efforts[0];
  }
  const remembered =
    agentKind && providerId ? memory?.getEffort(agentKind, providerId, model.id) : undefined;
  const cand = remembered ?? model.defaultEffort ?? undefined;
  return cand && model.efforts.includes(cand) ? cand : model.defaultEffort ?? model.efforts[0] ?? null;
}

export function rowFastOn(args: {
  model: PickerRowModel;
  providerId: string | null;
  selected: boolean;
  liveFastMode: boolean | 'ultrafast';
  agentKind: AgentKind | null;
  fastEditable: boolean;
  memory?: MobileModelMemoryAccessors;
}): boolean | 'ultrafast' {
  if (!args.fastEditable) return false;
  if (args.selected) return args.liveFastMode;
  if (!args.agentKind || !args.providerId) return false;
  return args.memory?.getFast(args.agentKind, args.providerId, args.model.id) ?? false;
}

export function budgetRowDisabled(
  modelId: string,
  keyStatus: DeviceApiKeyStatus,
  provider?: Pick<ProviderView, 'source'> | null,
): boolean {
  if (isCustomRoutedProvider(provider)) return false;
  return isCodexGatewayWireModel(modelId) && keyStatus === 'absent';
}
