export const MIN_CONTEXT_WINDOW_BUDGET = 1_000;
export const MAX_CONTEXT_WINDOW_BUDGET = 100_000_000;

export function normalizeContextWindowBudget(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < MIN_CONTEXT_WINDOW_BUDGET) return null;
  return Math.min(MAX_CONTEXT_WINDOW_BUDGET, rounded);
}

export const MIN_PERCENT_TIER_TOKENS = 200_000;

const TIER_PERCENTS: readonly number[] = [25, 50, 100];

const MAX_PERCENT_TIERS = 2;

export interface ContextWindowBudgetOption {
  tokens: number;
  kind: 'default' | 'percent' | 'current';
}

export interface BuildContextWindowBudgetOptionsInput {
  defaultWindow: number | null | undefined;
  maxWindow?: number | null;
  modelLimit?: number | null;
}

export function resolveContextWindowBudgetBase(
  input: BuildContextWindowBudgetOptionsInput,
): number | null {
  const positive = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
  const ceilings = [positive(input.maxWindow), positive(input.modelLimit)]
    .filter((value): value is number => value !== null);
  const ceiling = ceilings.length > 0 ? Math.min(...ceilings) : null;
  return ceiling ?? positive(input.defaultWindow);
}

export function contextWindowBudgetTierPercent(
  tokens: number,
  base: number | null | undefined,
): number | null {
  if (typeof base !== 'number' || !Number.isFinite(base) || base <= 0) return null;
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  return Math.round((tokens / base) * 100);
}

export function buildContextWindowBudgetOptions(
  input: BuildContextWindowBudgetOptionsInput,
): ContextWindowBudgetOption[] {
  const positive = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;
  const defaultWindow = positive(input.defaultWindow);
  if (defaultWindow === null && positive(input.maxWindow) === null && positive(input.modelLimit) === null) {
    return [];
  }

  const base = resolveContextWindowBudgetBase(input);
  if (base === null) return [];

  const percentTiers: ContextWindowBudgetOption[] = [];
  if (defaultWindow !== null && defaultWindow < base) {
    const half = Math.round((base * 50) / 100);
    const middle = half >= Math.round(defaultWindow * 1.5)
      ? half
      : base >= defaultWindow * 2
        ? Math.round((defaultWindow + base) / 2)
        : null;
    if (middle !== null && middle >= MIN_PERCENT_TIER_TOKENS && middle > defaultWindow && middle < base) {
      percentTiers.push({ tokens: middle, kind: 'percent' });
    }
    if (base >= MIN_PERCENT_TIER_TOKENS) {
      percentTiers.push({ tokens: base, kind: 'percent' });
    }
  } else {
    for (const percent of TIER_PERCENTS) {
      const tokens = Math.round((base * percent) / 100);
      if (tokens < MIN_PERCENT_TIER_TOKENS) continue;
      if (tokens > base) continue;
      if (defaultWindow !== null && tokens === defaultWindow) continue;
      percentTiers.push({ tokens, kind: 'percent' });
    }
  }
  const picked = percentTiers.slice(-MAX_PERCENT_TIERS);

  const options = new Map<number, ContextWindowBudgetOption>();
  for (const option of picked) options.set(option.tokens, option);
  if (defaultWindow !== null) options.set(defaultWindow, { tokens: defaultWindow, kind: 'default' });

  return [...options.values()].sort((a, b) => a.tokens - b.tokens);
}

export interface ContextWindowBudgetTiersInput {
  defaultWindow: number | null;
  maxWindow: number | null;
  modelLimit: number | null;
  effectiveWindowsReported: boolean;
  maxEffectiveWindow: number | null;
  defaultEffectiveWindow: number | null;
  storedBudget: number | null;
}

export interface ContextWindowBudgetTiers {
  defaultTokens: number | null;
  ceiling: number | null;
  percentBase: number | null;
  options: ContextWindowBudgetOption[];
  selectedTokens: number | null;
}

export function resolveContextWindowBudgetTiers(input: ContextWindowBudgetTiersInput): ContextWindowBudgetTiers {
  const { defaultWindow, maxWindow, modelLimit, effectiveWindowsReported } = input;
  const conservativeWindow = defaultWindow !== null && modelLimit !== null
    ? Math.min(defaultWindow, modelLimit)
    : (modelLimit ?? defaultWindow);
  const effectiveMaxWindow = effectiveWindowsReported
    ? (input.maxEffectiveWindow ?? maxWindow)
    : (maxWindow ?? defaultWindow);
  const reportedMaxWindow = effectiveWindowsReported
    ? (input.maxEffectiveWindow ?? maxWindow)
    : maxWindow;
  const ceiling = [effectiveMaxWindow, modelLimit]
    .filter((value): value is number => typeof value === 'number' && value > 0)
    .reduce<number | null>((min, value) => (min === null || value < min ? value : min), null);
  const defaultTokens = effectiveWindowsReported
    ? (input.defaultEffectiveWindow ?? (modelLimit ?? defaultWindow))
    : conservativeWindow;

  let percentBase: number | null = null;
  if (reportedMaxWindow !== null || modelLimit !== null) {
    const base = resolveContextWindowBudgetBase({ defaultWindow: defaultTokens, maxWindow: reportedMaxWindow, modelLimit });
    percentBase = base === null || defaultTokens === null ? base : Math.max(base, defaultTokens);
  }

  let options: ContextWindowBudgetOption[] = [];
  if (defaultTokens !== null) {
    const base = buildContextWindowBudgetOptions(effectiveWindowsReported
      ? { defaultWindow: defaultTokens, maxWindow: reportedMaxWindow, modelLimit }
      : { defaultWindow: defaultTokens, maxWindow: effectiveMaxWindow, modelLimit });
    const raw = input.storedBudget ?? defaultTokens;
    const current = ceiling === null ? raw : Math.min(raw, ceiling);
    options = base.some((option) => option.tokens === current)
      ? base
      : [...base, { tokens: current, kind: 'current' as const }].sort((a, b) => a.tokens - b.tokens);
  }

  const selectedTokens = input.storedBudget === null
    ? defaultTokens
    : ceiling === null ? input.storedBudget : Math.min(input.storedBudget, ceiling);
  return { defaultTokens, ceiling, percentBase, options, selectedTokens };
}
